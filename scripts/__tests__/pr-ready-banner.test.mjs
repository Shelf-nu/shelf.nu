/**
 * Tests for the watchdog's merge-readiness signal.
 *
 * Runs `scripts/pr-ready-banner.sh` against the `gh` test double with a
 * `pr view` fixture per case, and points the terminal output at a temp file so
 * the tab-title escape it writes can be asserted.
 *
 * why: `gh` is replaced by the fixture-serving double in `./bin` because the
 * script's only input is GitHub's view of a PR; a live call would need the
 * network, a token and a PR in exactly the state each case describes.
 *
 * @see {@link file://./../pr-ready-banner.sh}
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../pr-ready-banner.sh", import.meta.url));
const FAKE_BIN = fileURLToPath(new URL("./bin", import.meta.url));

/** A PR that is open, mergeable and waiting only for an approval. */
const BASE = {
  number: 3499,
  title: "chore(claude): example",
  url: "https://github.com/Shelf-nu/shelf.nu/pull/3499",
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "BLOCKED",
  reviewDecision: "REVIEW_REQUIRED",
  headRefOid: "abc1234def5678",
  statusCheckRollup: [
    {
      __typename: "CheckRun",
      name: "tests",
      status: "COMPLETED",
      conclusion: "SUCCESS",
    },
    { __typename: "StatusContext", context: "CodeRabbit", state: "SUCCESS" },
  ],
};

/**
 * Environment shared by every run: the gh double first on PATH, no retry wait.
 *
 * @param {string} dir - Fixture directory the gh double serves from
 * @param {string} tty - Where the script writes terminal escapes, or "none"
 * @returns {NodeJS.ProcessEnv}
 */
function envFor(dir, tty) {
  return {
    ...process.env,
    // why: put the fixture-serving gh double ahead of the real CLI.
    PATH: `${FAKE_BIN}:${process.env.PATH}`,
    GH_FIXTURE_DIR: dir,
    PR_READY_BANNER_TTY: tty,
    PR_READY_BANNER_RETRY_DELAY: "0",
  };
}

/**
 * Runs the script against a `pr view` fixture.
 *
 * @param {object} prView - Fields overriding BASE
 * @param {string[]} [extraArgs] - Arguments after the PR number
 * @returns {{ status: number | null, verdict: any, tty: string }}
 */
function run(prView, extraArgs = []) {
  const dir = mkdtempSync(join(tmpdir(), "pr-ready-banner-"));
  try {
    writeFileSync(
      join(dir, "pr-view.json"),
      JSON.stringify({ ...BASE, ...prView })
    );
    const ttyFile = join(dir, "tty");
    writeFileSync(ttyFile, "");
    const result = spawnSync("bash", [SCRIPT, "3499", ...extraArgs], {
      encoding: "utf8",
      env: envFor(dir, ttyFile),
    });
    const stdout = result.stdout.trim();
    return {
      status: result.status,
      verdict: stdout ? JSON.parse(stdout) : null,
      tty: readFileSync(ttyFile, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("ready when only an approval is missing: sets the tab title and rings the bell", () => {
  const { status, verdict, tty } = run({});
  assert.equal(status, 0);
  assert.equal(verdict.ready, true);
  assert.equal(verdict.stage, "approval");
  assert.equal(verdict.signalled, true);
  assert.equal(tty, "\u001b]2;✅ READY TO MERGE #3499\u0007\u0007");
});

test("an approved PR is ready to merge, with its own title", () => {
  const { verdict, tty } = run({
    reviewDecision: "APPROVED",
    mergeStateStatus: "CLEAN",
  });
  assert.equal(verdict.ready, true);
  assert.equal(verdict.stage, "merge");
  assert.match(tty, /APPROVED: merge #3499/);
});

test("ready when --head matches the PR head", () => {
  const { verdict } = run({}, ["--head", "abc1234"]);
  assert.equal(verdict.ready, true);
});

test("a draft is ready to be marked ready, with its own title", () => {
  const { verdict, tty } = run({ isDraft: true, mergeStateStatus: "DRAFT" });
  assert.equal(verdict.ready, true);
  assert.equal(verdict.stage, "mark-ready");
  assert.match(tty, /READY: mark #3499 ready/);
});

for (const [name, fields, reason] of [
  [
    "conflicts",
    { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" },
    /conflicts/,
  ],
  ["behind main", { mergeStateStatus: "BEHIND" }, /behind/],
  [
    "mergeability unknown",
    { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" },
    /not computed/,
  ],
  [
    "changes requested",
    { reviewDecision: "CHANGES_REQUESTED" },
    /requested changes/,
  ],
  ["closed", { state: "CLOSED" }, /closed/],
  [
    "a check failed",
    {
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          name: "lint",
          status: "COMPLETED",
          conclusion: "FAILURE",
        },
      ],
    },
    /checks not green: lint/,
  ],
  [
    "a check is still running",
    {
      statusCheckRollup: [
        { __typename: "CheckRun", name: "tests", status: "IN_PROGRESS" },
      ],
    },
    /checks not green: tests/,
  ],
  [
    "a commit status is pending",
    {
      statusCheckRollup: [
        { __typename: "StatusContext", context: "deploy", state: "PENDING" },
      ],
    },
    /checks not green: deploy/,
  ],
  ["GitHub reports unstable", { mergeStateStatus: "UNSTABLE" }, /checks/],
  ["merged", { state: "MERGED" }, /merged/],
]) {
  test(`not ready when ${name}, and the terminal is left alone`, () => {
    const { status, verdict, tty } = run(fields);
    assert.equal(status, 0);
    assert.equal(verdict.ready, false);
    assert.match(verdict.reason, reason);
    assert.equal(tty, "");
  });
}

test("not ready when the head moved since the quiet check", () => {
  const { verdict, tty } = run({}, ["--head", "fff9999"]);
  assert.equal(verdict.ready, false);
  assert.match(verdict.reason, /new commits/);
  assert.equal(tty, "");
});

test("--clear hands the tab title back", () => {
  const { status, verdict, tty } = run({}, ["--clear"]);
  assert.equal(status, 0);
  assert.equal(verdict.cleared, true);
  assert.equal(tty, "\u001b]2;\u0007");
});

test("PR_READY_BANNER_TTY=none reports ready without signalling", () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-ready-banner-"));
  try {
    writeFileSync(join(dir, "pr-view.json"), JSON.stringify(BASE));
    const result = spawnSync("bash", [SCRIPT, "3499"], {
      encoding: "utf8",
      env: envFor(dir, "none"),
    });
    const verdict = JSON.parse(result.stdout);
    assert.equal(verdict.ready, true);
    assert.equal(verdict.signalled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retries while GitHub is still computing mergeability", () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-ready-banner-"));
  try {
    const unknown = {
      ...BASE,
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
    };
    writeFileSync(join(dir, "pr-view.1.json"), JSON.stringify(unknown));
    writeFileSync(join(dir, "pr-view.json"), JSON.stringify(BASE));
    const result = spawnSync("bash", [SCRIPT, "3499"], {
      encoding: "utf8",
      env: envFor(dir, "none"),
    });
    assert.equal(JSON.parse(result.stdout).ready, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects a missing or non-numeric PR", () => {
  const result = spawnSync("bash", [SCRIPT, "abc"], { encoding: "utf8" });
  assert.equal(result.status, 2);
});

test("rejects --head without a commit sha", () => {
  const result = spawnSync("bash", [SCRIPT, "3499", "--head"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 2);
});
