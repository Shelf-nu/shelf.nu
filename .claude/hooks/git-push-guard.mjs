#!/usr/bin/env node
/**
 * Git Push Guard (shared Claude Code PreToolUse hook for Bash)
 *
 * Asks for confirmation before any `git push` that can rewrite or delete
 * remote history, and stays silent for every other command, ordinary pushes
 * included. Silence means "no opinion": the call then goes through Claude
 * Code's normal permission flow, so a contributor's own allow rules or hooks
 * decide ordinary pushes.
 *
 * It reads the command the way git does instead of matching spellings, so it
 * sees a push wherever it sits:
 * - behind git global options (`git -C dir push`, `git -c k=v push`),
 * - inside wrappers and chains (`pnpm exec git push`, `a && git push`),
 * - with abbreviated long options (`--mirro`, `--delet`, `--forc`),
 * - with combined short flags (`-uf`, `-df`),
 * - with force (`+src:dst`) or delete (`:dst`) refspecs.
 *
 * A hook "ask" cannot be overridden by another hook's "allow", so a
 * destructive push prompts for everyone, whatever their local settings.
 * Registered in `.claude/settings.json`; tested by
 * `scripts/__tests__/git-push-guard.test.mjs` (`pnpm test:tooling`).
 */

/** Long push options that rewrite or delete remote refs. */
const DESTRUCTIVE_LONG = [
  "force",
  "force-with-lease",
  "mirror",
  "delete",
  "prune",
];

/** Short push flags that rewrite (`f`) or delete (`d`) remote refs. */
const DESTRUCTIVE_SHORT = new Set(["f", "d"]);

/** Short push flags whose value follows them (attached or as the next word). */
const SHORT_WITH_VALUE = new Set(["o"]);

/** Long push options whose value can be the next word. */
const LONG_WITH_VALUE = [
  "push-option",
  "repo",
  "receive-pack",
  "exec",
  "signed",
];

/** Git global options (before the subcommand) whose value is the next word. */
const GLOBAL_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
]);

/** `-c` config keys that turn an ordinary push destructive. */
const DESTRUCTIVE_CONFIG = /mirror|prune|force/i;

/**
 * Splits a shell command into simple commands, each a list of words.
 * Handles single and double quotes and backslash escapes, and treats
 * `;`, `&`, `|`, newlines, parentheses and backticks as command breaks, so
 * a push inside a chain, a pipeline or a command substitution is still seen.
 *
 * @param {string} command - The full Bash command string
 * @returns {string[][]} One word list per simple command
 */
export function splitCommands(command) {
  const commands = [];
  let words = [];
  let word = "";
  let inWord = false;
  let quote = null;

  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < command.length) word += command[++i];
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === "\\" && i + 1 < command.length) {
      word += command[++i];
      inWord = true;
    } else if (/\s/.test(ch) && ch !== "\n") {
      endWord();
    } else if (";&|\n()`".includes(ch)) {
      endCommand();
    } else if (ch === "$" && command[i + 1] === "(") {
      endCommand();
      i++;
    } else {
      word += ch;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

/**
 * Whether `token` (a `--name` or `--name=value` word) names `option`, either
 * in full or as the abbreviation git accepts for long options.
 *
 * @param {string} token - A word starting with `--`
 * @param {string} option - A long option name without dashes
 * @returns {boolean}
 */
function namesLongOption(token, option) {
  const name = token.slice(2).split("=")[0];
  return name.length > 0 && option.startsWith(name);
}

/**
 * Finds why the push arguments are destructive, if they are.
 *
 * @param {string[]} args - The words after `push`
 * @returns {string | null} A short reason, or null for an ordinary push
 */
export function destructivePushReason(args) {
  const positional = [];
  let optionsEnded = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (optionsEnded || !arg.startsWith("-") || arg === "-") {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (arg.startsWith("--")) {
      // `--no-force-with-lease`, `--no-verify` and friends never rewrite anything.
      if (arg.startsWith("--no-")) continue;
      const hit = DESTRUCTIVE_LONG.find((option) =>
        namesLongOption(arg, option)
      );
      if (hit) return `--${hit}`;
      if (
        !arg.includes("=") &&
        LONG_WITH_VALUE.some((o) => namesLongOption(arg, o))
      )
        i++;
      continue;
    }
    // A short-flag cluster such as `-uf`: read it flag by flag until a flag
    // that takes a value swallows the rest of the word.
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j];
      if (DESTRUCTIVE_SHORT.has(flag)) return `-${flag}`;
      if (SHORT_WITH_VALUE.has(flag)) {
        if (j === arg.length - 1) i++;
        break;
      }
    }
  }

  // positional[0] is the remote; the rest are refspecs.
  for (const refspec of positional.slice(1)) {
    if (refspec.startsWith("+")) return `force refspec ${refspec}`;
    if (refspec.startsWith(":")) return `delete refspec ${refspec}`;
  }
  return null;
}

/**
 * Finds a destructive `git push` anywhere in a Bash command.
 *
 * @param {string} command - The full Bash command string
 * @returns {string | null} A reason to ask, or null when no destructive push is present
 */
export function findDestructivePush(command) {
  for (const words of splitCommands(command)) {
    for (let start = 0; start < words.length; start++) {
      if (words[start] !== "git" && !words[start].endsWith("/git")) continue;
      let i = start + 1;
      let config = "";
      // Skip git's global options to reach the subcommand.
      while (i < words.length && words[i].startsWith("-")) {
        const option = words[i];
        if (option === "-c") config += ` ${words[i + 1] ?? ""}`;
        if (option.startsWith("-c") && option.length > 2)
          config += ` ${option.slice(2)}`;
        i += GLOBAL_WITH_VALUE.has(option) ? 2 : 1;
      }
      if (words[i] !== "push") continue;
      if (DESTRUCTIVE_CONFIG.test(config))
        return `git push with config${config}`;
      const reason = destructivePushReason(words.slice(i + 1));
      if (reason) return `git push with ${reason}`;
    }
  }
  return null;
}

/**
 * Hook entry point: reads the PreToolUse payload from stdin and prints an
 * "ask" decision for a destructive push. Prints nothing otherwise, and
 * nothing on malformed input, so a broken payload falls back to the normal
 * permission flow instead of blocking every Bash call.
 */
async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  let command = "";
  try {
    command = JSON.parse(raw)?.tool_input?.command ?? "";
  } catch {
    return;
  }
  if (typeof command !== "string" || !command.includes("push")) return;
  const reason = findDestructivePush(command);
  if (!reason) return;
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

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
