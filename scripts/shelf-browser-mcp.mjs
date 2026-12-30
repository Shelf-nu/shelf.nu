#!/usr/bin/env node
/**
 * shelf-browser MCP launcher
 *
 * Starts the Playwright MCP server that the `shelf-browser-tester` agent drives.
 * The agent file defines this script as its inline MCP server, so it runs only
 * while that agent runs, and its browser tools never load into the main
 * conversation.
 *
 * What it adds on top of a plain `npx @playwright/mcp`:
 * - Finds the developer's role accounts (`.claude/browser-testing/accounts.json`),
 *   first in this checkout, then in the main checkout, so one file serves every
 *   git worktree.
 * - Converts the accounts JSON into the dotenv secrets file Playwright reads
 *   (`<ROLE>_EMAIL`, `<ROLE>_PASSWORD`). The agent types those names and
 *   Playwright replaces exact matches of the values in its output.
 * - Writes `.claude/browser-testing/session.json` in this checkout: base URL,
 *   workspace and role names, never an email or password. The agent reads that
 *   file; `.claude/settings.json` blocks Claude's file tools from the accounts
 *   file (shell commands can still read it).
 * - Locks the browser to the base URL's origin (plus local Supabase) and skips
 *   certificate checks only for a loopback base URL.
 * - Pins the Playwright MCP version and the lean flags (no snapshot after every
 *   action, no generated-code echo, errors-only console).
 * - Removes the secrets file when it exits, and on start removes old ones a
 *   killed launcher left behind.
 * - Never fails startup over a missing or broken accounts file: it starts
 *   without secrets and explains on stderr. Stdout belongs to the MCP protocol,
 *   so this script never writes to it.
 *
 * @see {@link file://./../.claude/agents/shelf-browser-tester.md}
 * @see {@link file://./../.claude/browser-testing/accounts.example.json}
 * @see {@link file://./../apps/docs/browser-testing.md}
 */
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Pinned so every contributor drives the same Playwright MCP build. */
const PLAYWRIGHT_MCP = "@playwright/mcp@0.0.88";

/** Where the accounts file lives, relative to a checkout root. */
const ACCOUNTS_PATH = join(".claude", "browser-testing", "accounts.json");

/** The password-free file the agent reads, relative to a checkout root. */
const SESSION_PATH = join(".claude", "browser-testing", "session.json");

/**
 * Origins the browser may load besides the base URL: the local Supabase API
 * (storage images, auth) on its default port.
 */
const LOCAL_SUPABASE_ORIGINS = [
  "http://127.0.0.1:54321",
  "http://localhost:54321",
];

/** Secrets files have this name; anything else in tmpdir is never touched. */
const SECRETS_FILE_NAME = /^shelf-browser-[0-9a-f]{16}\.env$/;

/**
 * Playwright reads the secrets file once at startup, so a file older than this
 * is no longer needed by any running launcher and can be removed.
 */
const STALE_SECRETS_MS = 10 * 60_000;

/**
 * @typedef {{ email: string, password: string }} RoleAccount
 * @typedef {{
 *   baseUrl?: string,
 *   workspace?: string,
 *   headed?: boolean,
 *   roles: Record<string, RoleAccount>
 * }} Accounts
 */

/**
 * Finds the accounts file: the given checkout first, then the main checkout.
 *
 * @param {object} args
 * @param {string} args.cwd - Root of the checkout the session runs in
 * @param {string | null} args.mainCheckout - Root of the main checkout, or null if unknown
 * @param {(path: string) => boolean} args.exists - File existence check
 * @returns {string | null} Absolute path of the first file found, or null
 */
export function findAccountsFile({ cwd, mainCheckout, exists }) {
  const candidates = [join(cwd, ACCOUNTS_PATH)];
  if (mainCheckout) candidates.push(join(mainCheckout, ACCOUNTS_PATH));
  return candidates.find((path) => exists(path)) ?? null;
}

/**
 * Reads the accounts JSON without throwing.
 *
 * @param {string} text - File contents
 * @returns {{ accounts: Accounts | null, error: string | null }} The accounts,
 *   or a one-line reason they cannot be used
 */
export function parseAccounts(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // The parser's message quotes nearby file text, which can be a password.
    return { accounts: null, error: "accounts.json is not valid JSON" };
  }
  if (!data || typeof data.roles !== "object" || data.roles === null) {
    return { accounts: null, error: 'accounts.json needs a "roles" object' };
  }
  if (data.baseUrl !== undefined && !isHttpUrl(data.baseUrl)) {
    // The value is not echoed: the file holds passwords.
    return {
      accounts: null,
      error: 'accounts.json "baseUrl" must be an http(s) URL',
    };
  }
  return { accounts: data, error: null };
}

/**
 * Whether a value is a string that parses as an http or https URL with a
 * plain host and no credentials. The origin goes into Playwright's
 * `--allowed-origins`, which reads `*` as a glob and `;` as a separator, so a
 * host carrying either would widen the browser's origin lock.
 *
 * @param {unknown} value - Candidate base URL
 * @returns {boolean} True for a usable http(s) URL
 */
function isHttpUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const { protocol, hostname, username, password } = new URL(value);
    if (protocol !== "http:" && protocol !== "https:") return false;
    if (username || password) return false;
    // A DNS name or IPv4 address, or a bracketed IPv6 address.
    return /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])$/i.test(hostname);
  } catch {
    return false;
  }
}

/**
 * Quotes a value for the dotenv parser Playwright uses. That parser has no
 * escape for quote characters, so the value is wrapped in a quote character it
 * does not contain. Values with a newline, with all three quote characters, or
 * with a literal `\n` or `\r` that would need double quotes (where the parser
 * expands it) cannot be written and return null.
 *
 * @param {string} value - Raw value
 * @returns {string | null} Quoted value, or null if it cannot be represented
 */
function quoteDotenv(value) {
  if (value.includes("\n") || value.includes("\r")) return null;
  const quote = ["'", "`", '"'].find((q) => !value.includes(q));
  if (!quote) return null;
  // Inside double quotes the parser turns a literal \n or \r into a real one.
  if (quote === '"' && /\\[nr]/.test(value)) return null;
  return `${quote}${value}${quote}`;
}

/**
 * The two dotenv lines for one role, or null when the role cannot be used: an
 * email or password is missing, or a value is one dotenv cannot hold.
 *
 * @param {string} role - Role key from accounts.json
 * @param {RoleAccount | null | undefined} account - That role's account
 * @returns {string[] | null}
 */
function roleLines(role, account) {
  if (!account?.email || !account?.password) return null;
  const email = quoteDotenv(String(account.email));
  const password = quoteDotenv(String(account.password));
  if (!email || !password) return null;
  const name = secretPrefix(role);
  return [`${name}_EMAIL=${email}`, `${name}_PASSWORD=${password}`];
}

/**
 * The secret name prefix for a role key: upper-cased, every other character
 * turned into `_`. `manager edit` gives `MANAGER_EDIT`.
 *
 * @param {string} role - Role key from accounts.json
 * @returns {string}
 */
function secretPrefix(role) {
  return role.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

/**
 * Converts role accounts to dotenv lines named `<ROLE>_EMAIL` and
 * `<ROLE>_PASSWORD`. Role keys are upper-cased and non-alphanumerics become
 * `_`, so extra accounts such as "manager edit" work too. Roles that cannot be
 * used are left out; `unusableRoles` names them.
 *
 * @param {Accounts["roles"]} roles - Accounts keyed by role
 * @returns {string} Dotenv file contents
 */
export function toDotenv(roles) {
  const lines = Object.entries(roles).flatMap(
    ([role, account]) => roleLines(role, account) ?? []
  );
  return lines.length ? `${lines.join("\n")}\n` : "";
}

/**
 * Names the roles `toDotenv` leaves out, so the launcher can say so. Without
 * the warning, the agent would type a secret name that does not exist and the
 * literal name would be filled in, which reads as a wrong password.
 *
 * @param {Accounts["roles"]} roles - Accounts keyed by role
 * @returns {string[]} Role keys as written in accounts.json
 */
export function unusableRoles(roles) {
  return Object.entries(roles)
    .filter(([role, account]) => !roleLines(role, account))
    .map(([role]) => role);
}

/**
 * Whether a hostname is this machine: only then may certificate errors be
 * ignored (a local mkcert or self-signed certificate).
 *
 * @param {string} hostname - URL hostname, IPv6 in brackets as URL gives it
 * @returns {boolean}
 */
function isLoopbackHost(hostname) {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]"
  );
}

/**
 * The base URL the agent tests: the configured one, else the local dev server
 * (https when the local certificate exists).
 *
 * @param {object} args
 * @param {string | undefined} args.configured - `baseUrl` from accounts.json
 * @param {boolean} args.certExists - Whether `apps/webapp/.cert/cert.pem` exists
 * @returns {string} URL without a trailing slash
 */
export function resolveBaseUrl({ configured, certExists }) {
  const url =
    configured ||
    (certExists ? "https://localhost:3000" : "http://localhost:3000");
  return url.replace(/\/+$/, "");
}

/**
 * What the agent may know about the accounts: no email, no password.
 *
 * @param {object} args
 * @param {boolean} args.accountsFound - Whether an accounts file was found
 * @param {Accounts | null} args.accounts - Parsed accounts, or null
 * @param {string} args.baseUrl - Resolved base URL
 * @returns {{ accountsFound: boolean, baseUrl: string, workspace: string | null,
 *   roles: Record<string, string>, leftOut: string[] }} Role key to secret prefix
 */
export function sessionInfo({ accountsFound, accounts, baseUrl }) {
  const roles = {};
  for (const [role, account] of Object.entries(accounts?.roles ?? {})) {
    if (roleLines(role, account)) roles[role] = secretPrefix(role);
  }
  return {
    accountsFound,
    baseUrl,
    workspace: accounts?.workspace ?? null,
    roles,
    leftOut: accounts ? unusableRoles(accounts.roles) : [],
  };
}

/**
 * Names of secrets files a killed launcher left behind: launcher-named regular
 * files owned by this user and older than any live launcher still needs.
 *
 * @param {{ name: string, mtimeMs: number, uid: number, isFile: boolean }[]} entries
 * @param {{ now: number, uid: number }} options
 * @returns {string[]}
 */
export function staleSecretFiles(entries, { now, uid }) {
  return entries
    .filter(
      (entry) =>
        SECRETS_FILE_NAME.test(entry.name) &&
        entry.isFile &&
        entry.uid === uid &&
        now - entry.mtimeMs > STALE_SECRETS_MS
    )
    .map((entry) => entry.name);
}

/**
 * Builds the `npx -y` arguments that start Playwright MCP.
 *
 * @param {object} args
 * @param {boolean} args.headed - Show the browser window
 * @param {string | null} args.secretsPath - Dotenv secrets file, or null for none
 * @param {string} args.baseUrl - The app under test; the browser is kept to its
 *   origin plus local Supabase
 * @returns {string[]} Arguments, starting with the pinned package
 */
export function buildArgs({ headed, secretsPath, baseUrl }) {
  const url = new URL(baseUrl);
  const args = [
    PLAYWRIGHT_MCP,
    // In-memory profile: parallel sessions never collide; each starts logged out.
    "--isolated",
    // The agent asks for a snapshot when it needs one, not after every action.
    "--snapshot-mode",
    "none",
    "--codegen",
    "none",
    "--console-level",
    "error",
    "--viewport-size",
    "1440x900",
    // Requests to any other site fail, so page text cannot send the agent (and
    // a secret it fills) elsewhere. Playwright does not apply this to
    // redirects, so it is one layer, next to the agent's own rule.
    "--allowed-origins",
    [url.origin, ...LOCAL_SUPABASE_ORIGINS].join(";"),
  ];
  // Only the local dev server may use a mkcert or self-signed certificate.
  if (isLoopbackHost(url.hostname)) args.push("--ignore-https-errors");
  if (!headed) args.push("--headless");
  if (secretsPath) args.push("--secrets", secretsPath);
  return args;
}

/**
 * Writes the session metadata the agent reads. If the file cannot be written,
 * any old copy is removed, so the agent finds no session instead of trusting
 * a previous run's base URL and roles; the launcher still starts.
 *
 * @param {string} path - Where session.json goes
 * @param {object} info - The password-free session info
 * @param {object} [options]
 * @param {(path: string, content: string) => void} [options.write] - Writes
 *   the file; replaceable in tests
 * @returns {boolean} True if the current metadata was written
 */
export function writeSessionFile(path, info, { write = writeFileSync } = {}) {
  try {
    write(path, `${JSON.stringify(info, null, 2)}\n`);
    return true;
  } catch (error) {
    rmSync(path, { force: true });
    warn(
      `cannot write session.json (${error.code}); removed it, so the tester ` +
        `will report no session`
    );
    return false;
  }
}

/**
 * Writes the secrets to a temp file only the current user can read. If the
 * write fails after the file was created, the partial file is removed before
 * the error is thrown; a name that already exists is never touched.
 *
 * @param {string} content - Dotenv contents
 * @param {object} [options]
 * @param {string} [options.dir] - Folder for the file (default: the OS temp dir)
 * @param {(fd: number, content: string) => void} [options.write] - Writes the
 *   content to the open file; replaceable in tests
 * @returns {string} Path of the new file
 * @throws The open or write error
 */
export function writeSecretsFile(
  content,
  { dir = tmpdir(), write = writeFileSync } = {}
) {
  const path = join(dir, `shelf-browser-${randomBytes(8).toString("hex")}.env`);
  // Exclusive create: throws if the name exists, before this call owns a file.
  const fd = openSync(path, "wx", 0o600);
  try {
    write(fd, content);
  } catch (error) {
    closeSync(fd);
    rmSync(path, { force: true });
    throw error;
  }
  closeSync(fd);
  return path;
}

/**
 * Root of the main checkout, from git's common dir. Null outside git.
 *
 * @param {string} cwd - Any directory inside the repository
 * @returns {string | null}
 */
function mainCheckoutRoot(cwd) {
  const result = spawnSync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd, encoding: "utf8" }
  );
  if (result.status !== 0 || !result.stdout.trim()) return null;
  return dirname(result.stdout.trim());
}

/** Writes one diagnostic line to stderr (stdout is the MCP channel). */
function warn(message) {
  process.stderr.write(`shelf-browser: ${message}\n`);
}

/** Removes secrets files a killed launcher left in tmpdir. Never throws. */
function removeStaleSecrets() {
  try {
    const dir = tmpdir();
    const entries = readdirSync(dir)
      .filter((name) => SECRETS_FILE_NAME.test(name))
      .map((name) => {
        // lstat: a symlink is never followed, and is not a regular file.
        const stat = lstatSync(join(dir, name));
        return {
          name,
          mtimeMs: stat.mtimeMs,
          uid: stat.uid,
          isFile: stat.isFile(),
        };
      });
    const uid = process.getuid?.() ?? -1;
    for (const name of staleSecretFiles(entries, { now: Date.now(), uid })) {
      rmSync(join(dir, name), { force: true });
    }
  } catch {
    // Best effort: a sweep failure must not stop the browser from starting.
  }
}

/** Starts Playwright MCP with the developer's accounts as secrets. */
function main() {
  removeStaleSecrets();

  // The repository root is the parent of this script's folder, whatever the cwd.
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const mainCheckout = mainCheckoutRoot(repoRoot);
  const accountsFile = findAccountsFile({
    cwd: repoRoot,
    mainCheckout,
    exists: existsSync,
  });

  let accounts = null;
  if (accountsFile) {
    let text = null;
    try {
      text = readFileSync(accountsFile, "utf8");
    } catch (error) {
      warn(
        `cannot read accounts.json (${error.code}); starting without logins`
      );
    }
    if (text !== null) {
      const parsed = parseAccounts(text);
      if (parsed.error) warn(`${parsed.error}; starting without logins`);
      accounts = parsed.accounts;
    }
  } else {
    warn("no .claude/browser-testing/accounts.json; starting without logins");
  }

  // A worktree often lacks the gitignored certificate, so check both checkouts.
  const cert = join("apps", "webapp", ".cert", "cert.pem");
  const baseUrl = resolveBaseUrl({
    configured: accounts?.baseUrl,
    certExists: [repoRoot, mainCheckout].some(
      (root) => root && existsSync(join(root, cert))
    ),
  });
  writeSessionFile(
    join(repoRoot, SESSION_PATH),
    sessionInfo({ accountsFound: Boolean(accountsFile), accounts, baseUrl })
  );

  const skipped = accounts ? unusableRoles(accounts.roles) : [];
  if (skipped.length) {
    warn(
      `roles left out (missing email or password, or a value with a newline, ` +
        `all three quote characters, or both quote kinds plus a literal \\n): ` +
        skipped.join(", ")
    );
  }
  const dotenv = accounts ? toDotenv(accounts.roles) : "";
  const secretsPath = dotenv ? writeSecretsFile(dotenv) : null;
  const cleanup = () => {
    if (secretsPath) rmSync(secretsPath, { force: true });
  };
  // Covers every exit path that runs JavaScript, including an uncaught error.
  // A SIGKILL runs nothing; the next start's sweep removes that file.
  process.on("exit", cleanup);

  const child = spawn(
    "npx",
    [
      "-y",
      ...buildArgs({ headed: accounts?.headed === true, secretsPath, baseUrl }),
    ],
    { stdio: "inherit" }
  );
  child.on("exit", (code, signal) => {
    cleanup();
    process.exit(code ?? (signal ? 1 : 0));
  });
  child.on("error", (error) => {
    cleanup();
    warn(`could not start Playwright MCP (${error.message})`);
    process.exit(1);
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      cleanup();
      child.kill(signal);
    });
  }
}

// Run only when executed directly. Compare real paths: a checkout reached
// through a symlink gives argv[1] and import.meta.url different spellings.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
