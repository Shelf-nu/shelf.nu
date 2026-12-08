/**
 * Tests for the shared git push guard hook.
 *
 * Every spelling in ASKS has been reported (by reviewers or bots) as a way
 * past an earlier version of the guard, so each one is pinned here. SILENT
 * pins the other half of the contract: ordinary pushes and unrelated commands
 * get no decision. The process tests run the hook the way Claude Code does,
 * including from a checkout path that needs URL encoding.
 *
 * @see {@link file://./../../.claude/hooks/git-push-guard.mjs}
 * @see {@link file://./../../.claude/hooks/git-push-guard-lib.mjs}
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findDestructivePush } from "../../.claude/hooks/git-push-guard-lib.mjs";

const HOOK_DIR = fileURLToPath(
  new URL("../../.claude/hooks/", import.meta.url)
);
const HOOK = join(HOOK_DIR, "git-push-guard.mjs");

const ASKS = [
  // Force and delete options, in any position, abbreviated or combined.
  "git push --force",
  "git push -f",
  "git push --force-with-lease origin feat",
  "git push origin feat --force",
  "git push origin feat -f",
  "git push -uf origin feat",
  "git push -fu origin feat",
  "git push origin feat -uf",
  "git push --forc origin feat",
  "git push --mirror",
  "git push --mirro origin",
  "git push --delete origin feat",
  "git push --delet origin feat",
  "git push -d origin feat",
  "git push -df origin feat",
  "git push -du origin feat",
  "git push -ud origin feat",
  "git push --prune origin 'refs/heads/*:refs/heads/*'",
  "git push --prun origin",
  "git push --signed --force origin main",
  // Force and delete refspecs.
  "git push origin +HEAD:feat",
  "git push origin feat +main",
  "git push origin :feat",
  "git push --repo=origin +HEAD:main",
  // Git global options and config before push.
  "git -C /repo push --force origin main",
  "git --git-dir=/repo/.git push -f",
  "git --no-pager push -f",
  "git -c remote.origin.mirror=true push origin",
  "git -c remote.origin.push=+HEAD:refs/heads/main push origin",
  "git -c remote.origin.push=:refs/heads/main push origin",
  "git --config-env=remote.origin.push=PUSHSPEC push origin",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.mirror GIT_CONFIG_VALUE_0=true git push",
  "git config remote.origin.mirror true && git push",
  // Aliases and plumbing.
  "git -c alias.p=push p --force origin main",
  "git p --force origin main",
  "git send-pack --force ../remote.git HEAD:main",
  // Shell forms: chains, wrappers, substitutions, nested shells, variables.
  "pnpm exec git push --force origin main",
  "xargs -a branches -I{} git push --force origin {}",
  "git status && git push -f",
  "echo hi; git push --mirror",
  "echo $(git push -f)",
  'result="$(git push --force origin main)"',
  'result="`git push --force origin main`"',
  'bash -c "git push --force origin main"',
  "sh -c 'git push --mirror'",
  'eval "git push --force"',
  "node -e \"require('child_process').execSync('git push --force')\"",
  "git push $'--force' origin main",
  "git push $FLAG origin main",
  "$(command -v git) push -f",
  "/usr/bin/git push -f",
  // Shell and git indirection: the guard cannot know what git receives.
  "git push $'\\x2d\\x2dforce' origin main",
  "git push $'--\\x66orce' origin main",
  'git push "$(printf %s --force)" origin main',
  "git push $(echo --force) origin main",
  "git config alias.p '!git push --force origin main' && git p",
  "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.mirror GIT_CONFIG_VALUE_0=true; git push origin",
  'git config remote.origin.mirror true && bash -c "git push origin"',
  "git branch --show-current | xargs git push origin",
  "find . -name x -exec git push --force {} \\;",
  "git -c include.path=/tmp/evil push origin",
  "git push origin +:",
  "git remote -v add --mirror=push backup https://example.com/r.git && git push backup",
  'git "remote" add --mirror=push backup https://example.com/r.git && git push backup',
  "git remote -v && git push origin feat",
  "git re'mote' add --mirror=push backup https://example.com/r.git && git push backup",
  "git -C . r\\emote add --mirror=push backup https://example.com/r.git && git push backup",
  'git "con"fig remote.origin.mirror true && git push origin',
  "git remote add --mirror=push backup https://example.com/r.git && git push backup",
  // Redirections glued to words, brace expansion, quoted config keys,
  // variable program names and value-taking global options.
  "git>/tmp/push.log push -f origin main",
  "git push --force>push.log origin main",
  "git push origin {+HEAD:main,+HEAD:release}",
  "git -c in'clude'.path=/tmp/x push origin",
  "$GIT push -f origin main",
  "git --attr-source HEAD remote add --mirror=push b https://example.com/r.git && git push b",
  "x'args' git push origin < branches",
  // A quoted string that spells a destructive push: the guard cannot tell
  // whether it will be run (bash -c and eval look the same), so it asks.
  "echo 'git push -f'",
  "git push \\\n  --force origin main",
  "git push 2>&1 --force origin main",
  "git push >&2 -f origin main",
  'git -c credential."https://github.com".helper="!gh auth git-credential" push https://github.com/Shelf-nu/shelf.nu.git +HEAD:refs/heads/feat',
  // Pathname globs, writes into .git/, quoted push words, wrappers by path
  // or with a version suffix.
  "/usr/bin/gi[t] push --force origin main",
  "/usr/bin/g?t push -f origin main",
  "printf '[remote \"origin\"]\\n\\tmirror = true' >> .git/config; git push",
  "git pu'sh' origin {+HEAD:main,+HEAD:release}",
  "/usr/bin/python3 -c 'import os; os.system(\"git push --force\")'",
  "python3.12 -c 'import os; os.system(\"git push --force\")'",
  "git branch --show-current | /usr/bin/xargs git push origin",
  "cd .git && printf '[remote \"origin\"]\\n\\tmirror = true' >> config; cd ..; git push",
  "printf '[remote \"origin\"]\\n\\tmirror = true' >> ~/.gitconfig; git push",
  "tee -a ~/.config/git/config < evil; git push origin",
  "GIT_DIR=/tmp/other/.git git push origin",
  "printf x >> '.g'it/config; git push",
  "cd ~/.config/git && echo x>config; git push",
  "cd ~/.con'fig'/git && echo x>config; git push",
  "echo x > notes; git push origin feat",
  "cp evil cfg && git push origin feat",
  "git pu?h -f origin main",
  "git push origin 'refs/heads/*'",
  "GIT=1 /usr/bin/gi* push origin",
];

const SILENT = [
  "git push",
  "git push origin HEAD",
  "git push -u origin feat",
  "git push origin :",
  "git push origin fix/remote-x",
  "git push origin fix/config-loader",
  "git push origin fix/bash-completion",
  "git push origin feat >push.log",
  "git push --set-upstream origin feat",
  "git push --dry-run origin feat",
  "git push -n origin feat",
  "git push origin HEAD:refs/heads/feat",
  "git push --no-verify origin feat",
  "git push --no-force-with-lease origin feat",
  "git push --signed origin feat",
  "git push -o ci.skip origin feat",
  "git push -o ci.skip origin feat-delete",
  "git push --push-option ci.skip origin feat",
  "git push --follow-tags origin feat",
  "git push origin fix/force-the-thing",
  "git push origin feat 2>&1",
  "git push origin feat > /tmp/push.log",
  "git status && git push origin feat",
  "git push origin feat 2>&1 | tail -2",
  "git -C /repo push origin feat",
  "git -c fetch.prune=true push origin HEAD",
  "git -c remote.origin.push=HEAD:refs/heads/feat push origin",
  'git -c credential."https://github.com".helper="!gh auth git-credential" push https://github.com/Shelf-nu/shelf.nu.git HEAD:refs/heads/feat',
  "git commit -m 'force push docs' && git status",
  "git stash push -m wip",
  "git branch -d old-branch",
  "git tag -d v1",
  "gh pr view 3499",
  "git log --format=%s -- push.md",
  "git log -- 'push*.md'",
  "ls docs/push-*.md",
  "git push " + "{".repeat(50000) + "x",
  "grep -rn push scripts",
  "ls -la",
];

for (const command of ASKS) {
  test(`asks: ${command}`, () => {
    assert.notEqual(findDestructivePush(command), null);
  });
}

for (const command of SILENT) {
  test(`stays silent: ${command}`, () => {
    assert.equal(findDestructivePush(command), null);
  });
}

/**
 * Runs a hook file as Claude Code does: payload on stdin, decision on stdout.
 *
 * @param {string} hookPath - The entry point to run
 * @param {string} payload - Raw stdin
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
function runHook(hookPath, payload) {
  return spawnSync(process.execPath, [hookPath], {
    input: payload,
    encoding: "utf8",
  });
}

/**
 * Builds a PreToolUse payload for a Bash command.
 *
 * @param {string} command - The Bash command
 * @returns {string}
 */
function payloadFor(command) {
  return JSON.stringify({ tool_input: { command } });
}

test("hook prints an ask decision for a destructive push", () => {
  const result = runHook(HOOK, payloadFor("git push origin :feat"));
  assert.equal(result.status, 0);
  const output = JSON.parse(result.stdout);
  assert.equal(output.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(output.hookSpecificOutput.permissionDecision, "ask");
  assert.match(
    output.hookSpecificOutput.permissionDecisionReason,
    /refspec :feat/
  );
});

test("hook prints nothing for an ordinary push", () => {
  const result = runHook(HOOK, payloadFor("git push -u origin feat"));
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
});

test("hook prints nothing and exits cleanly on malformed input", () => {
  const result = runHook(HOOK, "not json");
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
});

test("hook still asks when the checkout path has spaces and a #", () => {
  const root = mkdtempSync(join(tmpdir(), "push guard "));
  try {
    const dir = join(root, "my project #1", ".claude", "hooks");
    mkdirSync(dir, { recursive: true });
    for (const file of ["git-push-guard.mjs", "git-push-guard-lib.mjs"]) {
      copyFileSync(join(HOOK_DIR, file), join(dir, file));
    }
    const result = runHook(
      join(dir, "git-push-guard.mjs"),
      payloadFor("git push -f origin main")
    );
    assert.equal(result.status, 0);
    assert.equal(
      JSON.parse(result.stdout).hookSpecificOutput.permissionDecision,
      "ask"
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
