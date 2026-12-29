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
 *   Playwright fills in the values and redacts them in its output. (The agent
 *   still reads accounts.json itself during preflight, so the values do reach
 *   its own transcript.)
 * - Pins the Playwright MCP version and the lean flags (no snapshot after every
 *   action, no generated-code echo, errors-only console).
 * - Never fails startup over a missing or broken accounts file: it starts
 *   without secrets and explains on stderr. Stdout belongs to the MCP protocol,
 *   so this script never writes to it.
 *
 * @see {@link file://./../.claude/agents/shelf-browser-tester.md}
 * @see {@link file://./../.claude/browser-testing/accounts.example.json}
 * @see {@link file://./../apps/docs/browser-testing.md}
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Pinned so every contributor drives the same Playwright MCP build. */
const PLAYWRIGHT_MCP = "@playwright/mcp@0.0.88";

/** Where the accounts file lives, relative to a checkout root. */
const ACCOUNTS_PATH = join(".claude", "browser-testing", "accounts.json");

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
  return { accounts: data, error: null };
}

/**
 * Quotes a value for the dotenv parser Playwright uses. That parser has no
 * escape for quote characters, so the value is wrapped in a quote character it
 * does not contain. Values with a newline, or with all three quote characters,
 * cannot be written and return null.
 *
 * @param {string} value - Raw value
 * @returns {string | null} Quoted value, or null if it cannot be represented
 */
function quoteDotenv(value) {
  if (value.includes("\n") || value.includes("\r")) return null;
  const quote = ["'", "`", '"'].find((q) => !value.includes(q));
  return quote ? `${quote}${value}${quote}` : null;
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
  const name = role.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return [`${name}_EMAIL=${email}`, `${name}_PASSWORD=${password}`];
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
 * Builds the `npx -y` arguments that start Playwright MCP.
 *
 * @param {object} args
 * @param {boolean} args.headed - Show the browser window
 * @param {string | null} args.secretsPath - Dotenv secrets file, or null for none
 * @returns {string[]} Arguments, starting with the pinned package
 */
export function buildArgs({ headed, secretsPath }) {
  const args = [
    PLAYWRIGHT_MCP,
    // In-memory profile: parallel sessions never collide; each starts logged out.
    "--isolated",
    // Local dev may use a mkcert or self-signed certificate.
    "--ignore-https-errors",
    // The agent asks for a snapshot when it needs one, not after every action.
    "--snapshot-mode",
    "none",
    "--codegen",
    "none",
    "--console-level",
    "error",
    "--viewport-size",
    "1440x900",
  ];
  if (!headed) args.push("--headless");
  if (secretsPath) args.push("--secrets", secretsPath);
  return args;
}

/**
 * Writes the secrets to a temp file only the current user can read.
 *
 * @param {string} content - Dotenv contents
 * @returns {string} Path of the new file
 */
export function writeSecretsFile(content) {
  const path = join(
    tmpdir(),
    `shelf-browser-${randomBytes(8).toString("hex")}.env`
  );
  writeFileSync(path, content, { mode: 0o600, flag: "wx" });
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

/** Starts Playwright MCP with the developer's accounts as secrets. */
function main() {
  // The repository root is the parent of this script's folder, whatever the cwd.
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const accountsFile = findAccountsFile({
    cwd: repoRoot,
    mainCheckout: mainCheckoutRoot(repoRoot),
    exists: existsSync,
  });

  let accounts = null;
  if (accountsFile) {
    const parsed = parseAccounts(readFileSync(accountsFile, "utf8"));
    if (parsed.error) warn(`${parsed.error}; starting without logins`);
    accounts = parsed.accounts;
  } else {
    warn("no .claude/browser-testing/accounts.json; starting without logins");
  }

  const skipped = accounts ? unusableRoles(accounts.roles) : [];
  if (skipped.length) {
    warn(
      `roles left out (missing email or password, or a value with a newline ` +
        `or all three quote characters): ${skipped.join(", ")}`
    );
  }
  const dotenv = accounts ? toDotenv(accounts.roles) : "";
  const secretsPath = dotenv ? writeSecretsFile(dotenv) : null;
  const cleanup = () => {
    if (secretsPath) rmSync(secretsPath, { force: true });
  };

  const child = spawn(
    "npx",
    ["-y", ...buildArgs({ headed: accounts?.headed === true, secretsPath })],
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

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
