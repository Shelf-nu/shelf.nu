/**
 * Tests for the shared git push guard hook.
 *
 * Every spelling below has been reported (by reviewers or bots) as a way past
 * a pattern-based ask list, so each one is pinned here. The ordinary pushes
 * pin the other half of the contract: the guard stays silent for them.
 *
 * @see {@link file://./../../.claude/hooks/git-push-guard.mjs}
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findDestructivePush } from "../../.claude/hooks/git-push-guard.mjs";

const HOOK = fileURLToPath(
  new URL("../../.claude/hooks/git-push-guard.mjs", import.meta.url)
);

const DESTRUCTIVE = [
  "git push --force",
  "git push -f",
  "git push --force-with-lease origin feat",
  "git push origin feat --force",
  "git push origin feat -f",
  "git push -uf origin feat",
  "git push -fu origin feat",
  "git push origin feat -uf",
  "git push --forc origin feat",
  "git push origin +HEAD:feat",
  "git push origin feat +main",
  "git push --mirror",
  "git push --mirro origin",
  "git push --delete origin feat",
  "git push --delet origin feat",
  "git push -d origin feat",
  "git push -df origin feat",
  "git push -du origin feat",
  "git push -ud origin feat",
  "git push origin :feat",
  "git push --prune origin 'refs/heads/*:refs/heads/*'",
  "git push --prun origin",
  "git -C /repo push --force origin main",
  "git --git-dir=/repo/.git push -f",
  "git --no-pager push -f",
  "git -c push.default=matching -c remote.origin.mirror=true push origin",
  "pnpm exec git push --force origin main",
  "xargs -a branches -I{} git push --force origin {}",
  "git status && git push -f",
  "echo hi; git push --mirror",
  "echo $(git push -f)",
  "/usr/bin/git push -f",
  'git -c credential."https://github.com".helper="!gh auth git-credential" push https://github.com/Shelf-nu/shelf.nu.git +HEAD:refs/heads/feat',
];

const ORDINARY = [
  "git push",
  "git push origin HEAD",
  "git push -u origin feat",
  "git push --set-upstream origin feat",
  "git push --dry-run origin feat",
  "git push -n origin feat",
  "git push origin HEAD:refs/heads/feat",
  "git push --no-verify origin feat",
  "git push --no-force-with-lease origin feat",
  "git push -o ci.skip origin feat",
  "git push -o ci.skip origin feat-delete",
  "git push --push-option ci.skip origin feat",
  "git push --follow-tags origin feat",
  "git push origin fix/force-the-thing",
  "git -C /repo push origin feat",
  'git -c credential."https://github.com".helper="!gh auth git-credential" push https://github.com/Shelf-nu/shelf.nu.git HEAD:refs/heads/feat',
  "git commit -m 'force push docs' && git status",
  "echo 'git push -f'",
  "gh pr view 3499",
  "git log --format=%s -- push.md",
];

for (const command of DESTRUCTIVE) {
  test(`asks: ${command}`, () => {
    assert.notEqual(findDestructivePush(command), null);
  });
}

for (const command of ORDINARY) {
  test(`stays silent: ${command}`, () => {
    assert.equal(findDestructivePush(command), null);
  });
}

/**
 * Runs the hook as Claude Code does: payload on stdin, decision on stdout.
 *
 * @param {string} payload - Raw stdin
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
function runHook(payload) {
  return spawnSync(process.execPath, [HOOK], {
    input: payload,
    encoding: "utf8",
  });
}

test("hook prints an ask decision for a destructive push", () => {
  const result = runHook(
    JSON.stringify({ tool_input: { command: "git push origin :feat" } })
  );
  assert.equal(result.status, 0);
  const output = JSON.parse(result.stdout);
  assert.equal(output.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(output.hookSpecificOutput.permissionDecision, "ask");
  assert.match(
    output.hookSpecificOutput.permissionDecisionReason,
    /delete refspec :feat/
  );
});

test("hook prints nothing for an ordinary push", () => {
  const result = runHook(
    JSON.stringify({ tool_input: { command: "git push -u origin feat" } })
  );
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
});

test("hook prints nothing and exits cleanly on malformed input", () => {
  const result = runHook("not json");
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
});
