#!/usr/bin/env node
/**
 * Git Push Guard (shared Claude Code PreToolUse hook for Bash)
 *
 * Asks for confirmation before any `git push` that can rewrite or delete
 * remote history, or that it cannot read with certainty, and stays silent for
 * every other command, ordinary pushes included. Silence means "no opinion":
 * the call then goes through Claude Code's normal permission flow, so a
 * contributor's own allow rules or hooks decide ordinary pushes.
 *
 * A hook "ask" cannot be overridden by another hook's "allow", so a
 * destructive push prompts for everyone, whatever their local settings.
 *
 * This file is only the entry point: it always runs, so no path comparison
 * can switch it off. The analysis lives in `git-push-guard-lib.mjs`.
 * Registered in `.claude/settings.json`; tested by
 * `scripts/__tests__/git-push-guard.test.mjs` (`pnpm test:tooling`).
 *
 * @see {@link file://./git-push-guard-lib.mjs}
 */
import { findDestructivePush } from "./git-push-guard-lib.mjs";

/**
 * Prints an "ask" decision with the given reason.
 *
 * @param {string} reason - Why the push needs confirmation
 */
function ask(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: `${reason}: this can rewrite or delete remote history`,
      },
    })
  );
}

let raw = "";
for await (const chunk of process.stdin) raw += chunk;

let command = "";
try {
  command = JSON.parse(raw)?.tool_input?.command ?? "";
} catch {
  // Not a tool payload: no opinion, so the normal permission flow applies.
  command = "";
}

if (typeof command === "string" && command) {
  try {
    const reason = findDestructivePush(command);
    if (reason) ask(reason);
  } catch {
    // Fail closed: a command mentioning a push that the guard cannot parse is asked.
    if (/push|send-pack/.test(command)) ask("a push the guard could not parse");
  }
}
