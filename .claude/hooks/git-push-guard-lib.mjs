/**
 * Git Push Guard: command analysis
 *
 * Decides whether a Bash command contains a `git push` that can rewrite or
 * delete remote refs. Used by the shared PreToolUse hook
 * `.claude/hooks/git-push-guard.mjs`, which asks for confirmation when this
 * returns a reason and stays silent otherwise.
 *
 * The analysis fails closed. A command that mentions a push is only treated as
 * ordinary when every push in it can be read with certainty: a plain
 * `git [global options] push [options] [remote] [refspecs]` written in
 * literal words. A push combined with any shell or git feature that can
 * change what git receives (see RAW_INDIRECTION and WRAPPERS) is asked without further
 * reading, and so are aliases and plumbing such as `send-pack`. The detailed
 * reader then handles the literal forms: chains, quotes, line continuations,
 * redirections, abbreviated and combined flags, and refspecs.
 *
 * Out of reach by design: pushes run from a script file, and persistent git
 * config written by an earlier command (`git config remote.origin.mirror true`
 * in a previous call). The hook only sees one command string.
 *
 * @see {@link file://./git-push-guard.mjs}
 * @see {@link file://./../../scripts/__tests__/git-push-guard.test.mjs}
 */

/** Long push options that rewrite or delete remote refs (git accepts unambiguous prefixes). */
const DESTRUCTIVE_LONG = [
  "force",
  "force-with-lease",
  "mirror",
  "delete",
  "prune",
];

/** Short push flags that rewrite (`f`) or delete (`d`) remote refs. */
const DESTRUCTIVE_SHORT = new Set(["f", "d"]);

/** Short push flags whose value follows them (attached, or as the next word). */
const SHORT_WITH_VALUE = new Set(["o"]);

/**
 * Long push options whose value can be the next word. `--signed` is not here:
 * its value is optional and only ever attached with `=`.
 */
const LONG_WITH_VALUE = ["push-option", "repo", "receive-pack", "exec"];

/** Git global options (before the subcommand) whose value is the next word. */
const GLOBAL_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
  "--exec-path",
  "--attr-source",
  "--list-cmds",
]);

/** Git subcommands that move refs on a remote. `push` is read in detail; the rest always ask. */
const REMOTE_WRITERS = new Set(["send-pack", "http-push"]);

/**
 * Built-in git subcommands. A subcommand outside this list may be an alias,
 * so its arguments are read as if it were a push.
 */
const KNOWN_SUBCOMMANDS = new Set(
  (
    "add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore " +
    "checkout cherry cherry-pick clean clone commit commit-tree config count-objects describe " +
    "diff diff-files diff-index diff-tree difftool fetch for-each-ref format-patch fsck gc grep " +
    "hash-object help init log ls-files ls-remote ls-tree merge merge-base mergetool mv notes " +
    "pull push range-diff rebase reflog remote repack replace reset restore rev-list rev-parse " +
    "revert rm shortlog show show-branch show-ref sparse-checkout stash status submodule switch " +
    "symbolic-ref tag update-index update-ref var verify-commit verify-tag version whatchanged " +
    "worktree write-tree maintenance credential lfs"
  ).split(" ")
);

/**
 * Splits a shell command into simple commands, each a list of words.
 *
 * Follows the shell closely enough for this check: single quotes are
 * literal, `$'...'` is a quoted string, double quotes allow `\` escapes and
 * command substitution (`"$(...)"` and backticks inside are parsed as
 * commands of their own), backslash-newline is a line continuation, and
 * `;`, `&`, `|`, newlines, parentheses and backticks end a command. An `&`
 * inside a redirection (`2>&1`, `>&2`, `&>file`) is kept in its word.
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
  /** Returns the index of the `)` matching the `(` at `open`, or the end. */
  const matchParen = (open) => {
    let depth = 0;
    for (let k = open; k < command.length; k++) {
      if (command[k] === "(") depth++;
      else if (command[k] === ")" && --depth === 0) return k;
    }
    return command.length;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (quote === "$'") {
      if (ch === "\\" && next !== undefined) word += command[++i];
      else if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && next === "\n") i++;
      else if (ch === "\\" && next !== undefined) word += command[++i];
      else if (ch === "$" && next === "(") {
        const close = matchParen(i + 1);
        commands.push(...splitCommands(command.slice(i + 2, close)));
        i = close;
      } else if (ch === "`") {
        const close = command.indexOf("`", i + 1);
        const end = close === -1 ? command.length : close;
        commands.push(...splitCommands(command.slice(i + 1, end)));
        i = end;
      } else word += ch;
      continue;
    }
    if (ch === "\\" && next === "\n") {
      i++;
    } else if (ch === "$" && next === "'") {
      quote = "$'";
      inWord = true;
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === "\\" && next !== undefined) {
      word += command[++i];
      inWord = true;
    } else if (
      ch === "&" &&
      (word.endsWith(">") || word.endsWith("<") || next === ">")
    ) {
      word += ch;
      inWord = true;
    } else if (
      (ch === ">" || ch === "<") &&
      inWord &&
      !/^(\d+|&)$/.test(word)
    ) {
      // `git>log` and `--force>log`: the operator starts a redirection word.
      endWord();
      word = ch;
      inWord = true;
    } else if (/\s/.test(ch) && ch !== "\n") {
      endWord();
    } else if (";&|\n()`".includes(ch)) {
      endCommand();
    } else if (ch === "$" && next === "(") {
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
 * Drops shell redirections (`2>&1`, `>out`, `> out`, `&>log`, `<in`) from a
 * word list, so they are not read as push arguments.
 *
 * @param {string[]} words - One simple command
 * @returns {string[]} The words without redirections
 */
function withoutRedirections(words) {
  const kept = [];
  for (let i = 0; i < words.length; i++) {
    const match = /^(\d+|&)?(>>|>|<)(.*)$/.exec(words[i]);
    if (!match) {
      kept.push(words[i]);
      continue;
    }
    // A bare operator (`>`) takes the next word as its target.
    if (match[3] === "") i++;
  }
  return kept;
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
 * Whether a refspec forces (`+src:dst`) or deletes (`:dst`) a remote ref.
 *
 * @param {string} refspec - A refspec word
 * @returns {boolean}
 */
function isDestructiveRefspec(refspec) {
  // A bare `:` means "push matching branches": no force, no delete.
  return (
    refspec.startsWith("+") || (refspec.startsWith(":") && refspec.length > 1)
  );
}

/** Words that name a command able to update a remote. */
const PUSH_WORD = /\b(push|send-pack|http-push)\b/;

/**
 * Shell features, read on the raw text, that change what git receives in ways
 * the parsed words do not show: `$` (variables, `$(...)`, `$'...'`),
 * backticks, any `GIT_*` environment variable (`GIT_CONFIG*`, `GIT_DIR`), and
 * any path to git config: a `.git` path component, `.gitconfig` or
 * `git/config` (a redirect such as `>> .git/config` can turn the next push
 * into a mirror push). A remote URL ending in `.git` is not a path component.
 * Every alternative is linear: no nested or unbounded backtracking.
 */
const RAW_INDIRECTION =
  /[$`]|GIT_\w+|(^|[^\w.-])\.git\b|gitconfig|git\/config/i;

/** Pathname expansion characters. */
const GLOB = /[*?[\]]/;

/**
 * Whether a whitespace-free run of text holds a brace expansion: a `{` with
 * a later `}` and a `,` or `..` between them (`{a,b}`, `{1..3}`). Found with
 * index lookups rather than a regex, so a long run of `{` stays linear.
 *
 * @param {string} token - Text with no whitespace
 * @returns {boolean}
 */
function hasBraceExpansion(token) {
  const open = token.indexOf("{");
  const close = token.lastIndexOf("}");
  if (open < 0 || close < open) return false;
  const inner = token.slice(open + 1, close);
  return inner.includes(",") || inner.includes("..");
}

/**
 * Whether pathname expansion could change which program runs or what a push
 * receives: a glob in the program word (`/usr/bin/gi[t]`), in a git
 * subcommand (`git pu?h`), or anywhere in a push. A glob in another git
 * command's operands (`git log -- 'push*.md'`) cannot reach a push.
 *
 * @param {string[]} words - One simple command
 * @returns {boolean}
 */
function globReachesPush(words) {
  let i = 0;
  while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i])) i++;
  const program = words[i] ?? "";
  if (GLOB.test(program)) return true;
  if (program.slice(program.lastIndexOf("/") + 1) !== "git") return false;
  for (let j = i + 1; j < words.length; j++) {
    const word = words[j];
    if (word.startsWith("-")) {
      if (GLOBAL_WITH_VALUE.has(word)) j++;
      continue;
    }
    if (GLOB.test(word)) return true;
    return PUSH_WORD.test(word) && words.slice(j + 1).some((w) => GLOB.test(w));
  }
  return false;
}

/**
 * A path to git config, read on unquoted words so quoting such as `'.g'it`
 * cannot hide it: a `.git` path component, `.gitconfig`, or a `git/config`
 * or `.config/git` path.
 */
const CONFIG_PATH = /(^|[^\w.-])\.git\b|gitconfig|git\/config|\.config\/git\b/i;

/**
 * Programs that write or move files, or change the directory later commands
 * write into. Next to a push, any of them could rewrite the config that push
 * reads, and following each one's arguments is not worth the risk.
 */
const FILE_WRITERS = new Set([
  "cd",
  "pushd",
  "popd",
  "tee",
  "cp",
  "mv",
  "ln",
  "dd",
  "install",
  "rsync",
  "truncate",
  "sed",
  "awk",
  "gawk",
]);

/**
 * Whether a word is an output redirection to a file (`>`, `>>`, `>file`,
 * `2>file`, `&>file`), as opposed to duplicating a descriptor (`2>&1`, `>&2`).
 *
 * @param {string} word - One unquoted word
 * @returns {boolean}
 */
function isOutputRedirect(word) {
  return /^(\d*|&)>/.test(word) && !/^\d*>&\d*-?$/.test(word);
}

/**
 * Whether a simple command writes files: an output redirection, or a program
 * from FILE_WRITERS (by basename).
 *
 * @param {string[]} words - One simple command
 * @returns {boolean}
 */
function writesFiles(words) {
  const program = words[0] ?? "";
  return (
    FILE_WRITERS.has(program.slice(program.lastIndexOf("/") + 1)) ||
    words.some(isOutputRedirect)
  );
}

/**
 * Whether a word names a wrapper or interpreter, also when it is given by
 * path (`/usr/bin/xargs`) or with a version suffix (`python3.12`, `node22`).
 *
 * @param {string} word - One unquoted word
 * @returns {boolean}
 */
function isWrapper(word) {
  const base = word.slice(word.lastIndexOf("/") + 1);
  return WRAPPERS.has(base) || WRAPPERS.has(base.replace(/[\d.]+$/, ""));
}

/**
 * Programs that run other commands, append arguments or change the
 * environment: when one appears as a word (quotes removed) in a command that
 * also pushes, the guard cannot know the push's real arguments.
 */
const WRAPPERS = new Set([
  "eval",
  "source",
  ".",
  "exec",
  "export",
  "env",
  "xargs",
  "parallel",
  "-exec",
  "-execdir",
  "bash",
  "sh",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "node",
  "python",
  "python3",
  "perl",
  "ruby",
  "deno",
  "bun",
]);

/**
 * Finds why the arguments of a push are destructive or unreadable, if they are.
 *
 * @param {string[]} args - The words after `push`
 * @returns {string | null} A short reason, or null for an ordinary push
 */
export function destructivePushReason(args) {
  const positional = [];
  let optionsEnded = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    // A variable or leftover substitution: the shell decides what git sees.
    if (arg.includes("$")) return `an argument the guard cannot read (${arg})`;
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

  // Remotes never start with `+` or `:`, so every positional word can be
  // checked; this also covers `--repo=x` pushes, where all of them are refspecs.
  const refspec = positional.find(isDestructiveRefspec);
  return refspec ? `refspec ${refspec}` : null;
}

/**
 * Finds why `-c` / `--config-env` settings make a push destructive or
 * unreadable: a configured force or delete refspec, mirror mode, an alias
 * that may run a push, or a value taken from the environment.
 *
 * @param {string[]} settings - `key=value` strings, or `key=ENV` for `--config-env`
 * @param {boolean} fromEnv - Whether the values come from environment variables
 * @returns {string | null}
 */
function destructiveConfigReason(settings, fromEnv) {
  for (const setting of settings) {
    const eq = setting.indexOf("=");
    const key = (eq === -1 ? setting : setting.slice(0, eq)).toLowerCase();
    const value = eq === -1 ? "true" : setting.slice(eq + 1);
    if (key.startsWith("include.") || key.startsWith("includeif.")) {
      return `config ${key} (includes config the guard cannot read)`;
    }
    if (fromEnv) return `config ${key} read from the environment`;
    if (key.startsWith("alias."))
      return `config ${key} (an alias may run a push)`;
    if (/^remote\..+\.(push|mirror)$/.test(key)) {
      if (fromEnv) return `config ${key} read from the environment`;
      if (key.endsWith(".mirror") && !/^(false|no|off|0)$/i.test(value)) {
        return `config ${key}=${value}`;
      }
      if (key.endsWith(".push") && isDestructiveRefspec(value))
        return `config ${key}=${value}`;
    }
  }
  return null;
}

/**
 * Reads one simple command for a destructive or unreadable git push.
 *
 * @param {string[]} rawWords - One simple command
 * @param {boolean} commandMentionsGitConfig - Whether another part of the same
 *   command writes remote or alias config with `git config`
 * @returns {string | null}
 */
function simpleCommandReason(rawWords, commandMentionsGitConfig) {
  const words = withoutRedirections(rawWords);

  // A word holding a whole command (`bash -c "git push -f"`, `eval "..."`,
  // `node -e "...('git push -f')"`): read it as a command of its own.
  for (const word of words) {
    if (/\s/.test(word) && /\b(push|send-pack|http-push)\b/.test(word)) {
      const nested = findDestructivePush(word);
      if (nested) return nested;
    }
  }

  // A push reached through indirection, such as `$(command -v git) push -f`,
  // which leaves `push` at the start of a command.
  if (words[0] === "push" || REMOTE_WRITERS.has(words[0])) {
    return "a push the guard cannot attribute to a plain git command";
  }

  const envConfig = words.some((w) => /^GIT_CONFIG(_|=)/.test(w));

  for (let start = 0; start < words.length; start++) {
    const program = words[start];
    if (program !== "git" && !program.endsWith("/git")) continue;
    let i = start + 1;
    const settings = [];
    const envSettings = [];
    // Skip git's global options to reach the subcommand, collecting config.
    while (i < words.length && words[i].startsWith("-")) {
      const option = words[i];
      if (option === "-c") settings.push(words[i + 1] ?? "");
      else if (option.startsWith("-c")) settings.push(option.slice(2));
      if (option === "--config-env") envSettings.push(words[i + 1] ?? "");
      else if (option.startsWith("--config-env="))
        envSettings.push(option.slice(13));
      i += GLOBAL_WITH_VALUE.has(option) ? 2 : 1;
    }
    const subcommand = words[i];
    if (subcommand === undefined) continue;
    const args = words.slice(i + 1);

    if (subcommand.includes("$"))
      return `a git subcommand the guard cannot read (${subcommand})`;
    if (REMOTE_WRITERS.has(subcommand)) return `git ${subcommand}`;

    const configReason =
      destructiveConfigReason(settings, false) ??
      destructiveConfigReason(envSettings, true);

    if (subcommand === "push") {
      if (configReason) return `git push with ${configReason}`;
      if (envConfig) return "git push with config from GIT_CONFIG_* variables";
      if (commandMentionsGitConfig)
        return "git push after git config in the same command";
      const reason = destructivePushReason(args);
      if (reason) return `git push with ${reason}`;
      continue;
    }

    if (!KNOWN_SUBCOMMANDS.has(subcommand)) {
      // Possibly an alias for push: ask when it is defined inline or its
      // arguments would be destructive for a push.
      if (configReason) return `git ${subcommand} with ${configReason}`;
      if (commandMentionsGitConfig) {
        return `git ${subcommand} (possibly an alias) after git config or git remote`;
      }
      const reason = destructivePushReason(args);
      if (reason)
        return `git ${subcommand} (possibly an alias for push) with ${reason}`;
    }
  }
  return null;
}

/**
 * Whether any simple command has a `config` or `remote` word after `git`,
 * read from the unquoted words so `git re'mote' add` or `git "config"` count.
 * Either can change what a later push in the same command does (mirror mode,
 * push refspecs, aliases), so a command that also pushes is asked.
 *
 * @param {string[][]} commands - The simple commands of one Bash command
 * @returns {boolean}
 */
function writesPushConfig(commands) {
  return commands.some((words) => {
    for (let start = 0; start < words.length; start++) {
      if (words[start] !== "git" && !words[start].endsWith("/git")) continue;
      // Any `config` or `remote` word after git counts, not just the parsed
      // subcommand: a global option that takes a value git knows and this
      // guard does not would otherwise shift the subcommand out of view.
      if (words.slice(start + 1).some((w) => w === "config" || w === "remote"))
        return true;
    }
    return false;
  });
}

/**
 * Finds a destructive or unreadable `git push` anywhere in a Bash command.
 *
 * @param {string} command - The full Bash command string
 * @returns {string | null} A reason to ask, or null when every push in the
 *   command is a plainly readable, ordinary push (or there is none)
 */
export function findDestructivePush(command) {
  // Only plain literal pushes are read in detail. When a command that mentions
  // a git push also uses a shell feature that can change what git receives
  // (expansion, escapes, substitution, env or config changes, argument-
  // appending wrappers, interpreters), the guard cannot know the real
  // arguments, so it asks.
  const commands = splitCommands(command);
  // Read the push both in the raw text and in the unquoted words, so a
  // quoted spelling such as `pu'sh'` still counts as a push.
  const mentionsPush =
    PUSH_WORD.test(command) ||
    commands.some((words) => words.some((w) => PUSH_WORD.test(w)));
  if (
    mentionsPush &&
    (RAW_INDIRECTION.test(command) ||
      command.split(/\s+/).some(hasBraceExpansion) ||
      commands.some(globReachesPush))
  ) {
    return "a push combined with shell expansion the guard does not read";
  }
  if (
    mentionsPush &&
    commands.some((words) => words.some((w) => CONFIG_PATH.test(w)))
  ) {
    return "a push combined with a path to git config";
  }
  // A push next to another command that writes files: that command could
  // rewrite the config the push reads, wherever it points. The push's own
  // redirection (`git push >push.log`) is allowed.
  if (
    mentionsPush &&
    commands.some(
      (words) => !words.some((w) => PUSH_WORD.test(w)) && writesFiles(words)
    )
  ) {
    return "a push combined with a command that writes files";
  }
  if (mentionsPush && commands.some((words) => words.some(isWrapper))) {
    return "a push combined with a wrapper, interpreter or environment change";
  }
  const configWritten = writesPushConfig(commands);
  for (const words of commands) {
    const reason = simpleCommandReason(words, configWritten);
    if (reason) return reason;
  }
  return null;
}
