/**
 * Tests for the shelf-browser MCP launcher.
 *
 * Covers the pure parts the launcher is built from: finding the developer's
 * accounts file (worktree first, then the main checkout), reading it without
 * ever crashing, turning roles into Playwright secret names, the exact
 * Playwright MCP arguments, and the private temp secrets file.
 *
 * @see {@link file://./../shelf-browser-mcp.mjs}
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

import {
  buildArgs,
  findAccountsFile,
  parseAccounts,
  toDotenv,
  unusableRoles,
  writeSecretsFile,
} from "../shelf-browser-mcp.mjs";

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

test("buildArgs gives the lean headless flags plus secrets", () => {
  assert.deepEqual(buildArgs({ headed: false, secretsPath: "/tmp/s.env" }), [
    "@playwright/mcp@0.0.88",
    "--isolated",
    "--ignore-https-errors",
    "--snapshot-mode",
    "none",
    "--codegen",
    "none",
    "--console-level",
    "error",
    "--viewport-size",
    "1440x900",
    "--headless",
    "--secrets",
    "/tmp/s.env",
  ]);
});

test("buildArgs omits headless and secrets when not wanted", () => {
  const args = buildArgs({ headed: true, secretsPath: null });
  assert.ok(!args.includes("--headless"));
  assert.ok(!args.includes("--secrets"));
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
