/**
 * Tests for the shelf-browser MCP launcher.
 *
 * Covers the pure parts the launcher is built from: finding the developer's
 * accounts file (worktree first, then the main checkout), reading it without
 * ever crashing, turning roles into Playwright secret names, the exact
 * Playwright MCP arguments (origin lock, loopback-only certificate bypass),
 * the password-free session file, the stale secrets sweep and the private temp
 * secrets file. One end-to-end case runs the launcher against a fake `npx` and
 * checks the secrets file is gone afterwards.
 *
 * @see {@link file://./../shelf-browser-mcp.mjs}
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import {
  buildArgs,
  findAccountsFile,
  parseAccounts,
  resolveBaseUrl,
  sessionInfo,
  staleSecretFiles,
  toDotenv,
  unusableRoles,
  writeSecretsFile,
  writeSessionFile,
} from "../shelf-browser-mcp.mjs";

/** The launcher under test, copied into a scratch repo for the end-to-end case. */
const LAUNCHER = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "shelf-browser-mcp.mjs"
);

const REL = join(".claude", "browser-testing", "accounts.json");

test("findAccountsFile prefers the current checkout", () => {
  const found = findAccountsFile({
    cwd: "/wt",
    mainCheckout: "/main",
    exists: () => true,
  });
  assert.equal(found, join("/wt", REL));
});

test("findAccountsFile falls back to the main checkout", () => {
  const found = findAccountsFile({
    cwd: "/wt",
    mainCheckout: "/main",
    exists: (p) => p === join("/main", REL),
  });
  assert.equal(found, join("/main", REL));
});

test("findAccountsFile returns null when no file exists", () => {
  assert.equal(
    findAccountsFile({
      cwd: "/wt",
      mainCheckout: "/main",
      exists: () => false,
    }),
    null
  );
  assert.equal(
    findAccountsFile({ cwd: "/wt", mainCheckout: null, exists: () => false }),
    null
  );
});

test("parseAccounts reports invalid JSON instead of throwing", () => {
  const result = parseAccounts("{nope");
  assert.equal(result.accounts, null);
  assert.ok(result.error && result.error.length > 0);
});

test("parseAccounts never echoes file contents in its error", () => {
  const result = parseAccounts(
    '{"roles":{"OWNER":{"password":hunter2secret}}}'
  );
  assert.equal(result.accounts, null);
  assert.ok(!(result.error ?? "").includes("hunter2"));
});

test("parseAccounts requires a roles object", () => {
  const result = parseAccounts("{}");
  assert.equal(result.accounts, null);
  assert.match(result.error ?? "", /roles/);
});

test("parseAccounts rejects a baseUrl that is not an http(s) URL", () => {
  for (const baseUrl of [
    3000,
    "not a url",
    "file:///etc/passwd",
    // Playwright reads * and ; in --allowed-origins as a glob and a separator.
    "https://*",
    "http://a;*.evil.example",
    "https://user:pass@localhost:3000",
  ]) {
    const result = parseAccounts(JSON.stringify({ baseUrl, roles: {} }));
    assert.equal(result.accounts, null);
    assert.match(result.error ?? "", /baseUrl/);
    assert.doesNotMatch(result.error ?? "", /passwd|not a url|3000|evil|pass@/);
  }
  for (const baseUrl of [
    "https://localhost:3000",
    "http://127.0.0.1:3000",
    "http://[::1]:3000",
    "https://shelf.localhost",
    "https://staging.example.com",
  ]) {
    const ok = parseAccounts(JSON.stringify({ baseUrl, roles: {} }));
    assert.equal(ok.error, null, baseUrl);
  }
});

test("writeSessionFile removes a stale file it cannot replace", () => {
  const dir = mkdtempSync(join(tmpdir(), "shelf-browser-test-"));
  const path = join(dir, "session.json");
  try {
    writeFileSync(path, '{"baseUrl":"https://old.example"}\n');
    // An injected failing write works for every user; a read-only file does
    // not stop root.
    const failingWrite = () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    };
    assert.equal(
      writeSessionFile(
        path,
        { baseUrl: "https://new" },
        { write: failingWrite }
      ),
      false
    );
    assert.equal(existsSync(path), false);
    assert.equal(writeSessionFile(path, { baseUrl: "https://new" }), true);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).baseUrl, "https://new");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseAccounts returns the accounts when valid", () => {
  const result = parseAccounts(
    JSON.stringify({
      headed: true,
      roles: { OWNER: { email: "o", password: "p" } },
    })
  );
  assert.equal(result.error, null);
  assert.equal(result.accounts?.headed, true);
});

test("toDotenv round-trips passwords with special characters", () => {
  const tricky = "p=#\"x y'\\z";
  const env = parseEnv(
    toDotenv({ OWNER: { email: "o@example.com", password: tricky } })
  );
  assert.equal(env.OWNER_EMAIL, "o@example.com");
  assert.equal(env.OWNER_PASSWORD, tricky);
});

test("toDotenv normalises role keys and skips incomplete roles", () => {
  const env = parseEnv(
    toDotenv({
      "manager edit": { email: "m@example.com", password: "pw" },
      BASE: { email: "b@example.com", password: "" },
    })
  );
  assert.equal(env.MANAGER_EDIT_EMAIL, "m@example.com");
  assert.equal(env.MANAGER_EDIT_PASSWORD, "pw");
  assert.equal(env.BASE_EMAIL, undefined);
  assert.equal(env.BASE_PASSWORD, undefined);
});

test("toDotenv skips values that dotenv cannot hold", () => {
  const env = parseEnv(
    toDotenv({
      NEWLINE: { email: "n@example.com", password: "a\nb" },
      ALLQUOTES: { email: "q@example.com", password: "'\"`" },
      OWNER: { email: "o@example.com", password: "ok" },
    })
  );
  assert.equal(env.NEWLINE_PASSWORD, undefined);
  assert.equal(env.ALLQUOTES_PASSWORD, undefined);
  assert.equal(env.OWNER_PASSWORD, "ok");
});

test("toDotenv skips a backslash-n value that needs double quotes", () => {
  // Inside double quotes the parser turns a literal \n or \r into a real one.
  const roles = {
    ESCAPED: { email: "e@example.com", password: "it's`a\\nb" },
    SINGLE: { email: "s@example.com", password: "a\\nb`" },
  };
  const env = parseEnv(toDotenv(roles));
  assert.equal(env.ESCAPED_PASSWORD, undefined);
  assert.equal(env.SINGLE_PASSWORD, "a\\nb`");
  assert.deepEqual(unusableRoles(roles), ["ESCAPED"]);
});

test("unusableRoles names the roles left out of the secrets", () => {
  assert.deepEqual(
    unusableRoles({
      OWNER: { email: "o@example.com", password: "ok" },
      ADMIN: { email: "a@example.com" },
      BASE: { email: "b@example.com", password: "a\nb" },
      MANAGER: null,
    }),
    ["ADMIN", "BASE", "MANAGER"]
  );
});

test("buildArgs gives the lean headless flags, origin lock and secrets", () => {
  assert.deepEqual(
    buildArgs({
      headed: false,
      secretsPath: "/tmp/s.env",
      baseUrl: "https://localhost:3000",
    }),
    [
      "@playwright/mcp@0.0.88",
      "--isolated",
      "--snapshot-mode",
      "none",
      "--codegen",
      "none",
      "--console-level",
      "error",
      "--viewport-size",
      "1440x900",
      "--allowed-origins",
      "https://localhost:3000;http://127.0.0.1:54321;http://localhost:54321",
      "--ignore-https-errors",
      "--headless",
      "--secrets",
      "/tmp/s.env",
    ]
  );
});

test("buildArgs omits headless and secrets when not wanted", () => {
  const args = buildArgs({
    headed: true,
    secretsPath: null,
    baseUrl: "http://localhost:3000",
  });
  assert.ok(!args.includes("--headless"));
  assert.ok(!args.includes("--secrets"));
});

test("buildArgs ignores certificate errors only for a loopback base URL", () => {
  for (const baseUrl of [
    "https://localhost:3000",
    "https://127.0.0.1:3000",
    "https://[::1]:3000",
    "https://shelf.localhost",
  ]) {
    assert.ok(
      buildArgs({ headed: false, secretsPath: null, baseUrl }).includes(
        "--ignore-https-errors"
      ),
      baseUrl
    );
  }
  const remote = buildArgs({
    headed: false,
    secretsPath: null,
    baseUrl: "https://staging.example.com",
  });
  assert.ok(!remote.includes("--ignore-https-errors"));
  assert.equal(
    remote[remote.indexOf("--allowed-origins") + 1].split(";")[0],
    "https://staging.example.com"
  );
});

test("resolveBaseUrl prefers the configured URL, then https with a cert", () => {
  assert.equal(
    resolveBaseUrl({ configured: "http://x.localhost/", certExists: true }),
    "http://x.localhost"
  );
  assert.equal(
    resolveBaseUrl({ configured: undefined, certExists: true }),
    "https://localhost:3000"
  );
  assert.equal(
    resolveBaseUrl({ configured: undefined, certExists: false }),
    "http://localhost:3000"
  );
});

test("sessionInfo carries no email or password", () => {
  const info = sessionInfo({
    accountsFound: true,
    accounts: {
      workspace: "ZZ Test",
      roles: {
        OWNER: { email: "owner@example.com", password: "hunter2secret" },
        "manager edit": { email: "m@example.com", password: "pw2secret" },
        BASE: { email: "b@example.com" },
      },
    },
    baseUrl: "https://localhost:3000",
  });
  assert.deepEqual(info, {
    accountsFound: true,
    baseUrl: "https://localhost:3000",
    workspace: "ZZ Test",
    roles: { OWNER: "OWNER", "manager edit": "MANAGER_EDIT" },
    leftOut: ["BASE"],
  });
  const text = JSON.stringify(info);
  assert.ok(!text.includes("hunter2secret") && !text.includes("@example.com"));
});

test("staleSecretFiles picks only old launcher files owned by this user", () => {
  const now = 1_000_000_000;
  const old = now - 11 * 60_000;
  const names = staleSecretFiles(
    [
      {
        name: "shelf-browser-0123456789abcdef.env",
        mtimeMs: old,
        uid: 501,
        isFile: true,
      },
      {
        name: "shelf-browser-fedcba9876543210.env",
        mtimeMs: now - 1000,
        uid: 501,
        isFile: true,
      },
      {
        name: "shelf-browser-aaaaaaaaaaaaaaaa.env",
        mtimeMs: old,
        uid: 0,
        isFile: true,
      },
      {
        name: "shelf-browser-bbbbbbbbbbbbbbbb.env",
        mtimeMs: old,
        uid: 501,
        isFile: false,
      },
      {
        name: "other-0123456789abcdef.env",
        mtimeMs: old,
        uid: 501,
        isFile: true,
      },
    ],
    { now, uid: 501 }
  );
  assert.deepEqual(names, ["shelf-browser-0123456789abcdef.env"]);
});

test("launcher removes its secrets file and writes a password-free session file", async () => {
  const root = mkdtempSync(join(tmpdir(), "shelf-browser-test-"));
  try {
    const scriptDir = join(root, "scripts");
    const accountsDir = join(root, ".claude", "browser-testing");
    const binDir = join(root, "bin");
    for (const dir of [scriptDir, accountsDir, binDir]) {
      mkdirSync(dir, { recursive: true });
    }
    copyFileSync(LAUNCHER, join(scriptDir, "shelf-browser-mcp.mjs"));
    writeFileSync(
      join(accountsDir, "accounts.json"),
      JSON.stringify({
        baseUrl: "https://localhost:3000",
        workspace: "ZZ Test",
        roles: {
          OWNER: { email: "owner@example.com", password: "hunter2secret" },
          ADMIN: { email: "admin@example.com" },
        },
      })
    );
    // Fake npx: records its arguments and whether the secrets file exists.
    const record = join(root, "record.json");
    const fakeNpx = join(binDir, "npx");
    writeFileSync(
      fakeNpx,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const secrets = args[args.indexOf("--secrets") + 1];
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({
  args, secrets, existed: fs.existsSync(secrets),
}));
`
    );
    chmodSync(fakeNpx, 0o755);

    const result = spawnSync(
      process.execPath,
      [join(scriptDir, "shelf-browser-mcp.mjs")],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      }
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /roles left out.*ADMIN/);
    const seen = JSON.parse(readFileSync(record, "utf8"));
    assert.ok(seen.existed, "secrets file existed while Playwright ran");
    assert.ok(!existsSync(seen.secrets), "secrets file removed after exit");
    assert.ok(seen.args.includes("--ignore-https-errors"));
    assert.ok(seen.args.includes("--headless"));
    const session = readFileSync(join(accountsDir, "session.json"), "utf8");
    assert.ok(!session.includes("hunter2secret"));
    assert.equal(JSON.parse(session).workspace, "ZZ Test");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("writeSecretsFile writes a file only the owner can read", () => {
  const path = writeSecretsFile("A=1\n");
  try {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(readFileSync(path, "utf8"), "A=1\n");
  } finally {
    rmSync(path, { force: true });
  }
});

test("writeSecretsFile removes its own file when the write fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "shelf-browser-test-"));
  try {
    assert.throws(
      () =>
        writeSecretsFile("A=1\n", {
          dir,
          write: () => {
            throw new Error("EFBIG");
          },
        }),
      /EFBIG/
    );
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
