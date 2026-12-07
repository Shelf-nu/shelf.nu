#!/usr/bin/env bash
#
# Merge-readiness signal for the /watchdog loop.
#
# The watcher's QUIESCENT event says the review loop is done: bots caught up,
# every thread answered, checks green. This script asks GitHub whether the PR
# is now only waiting on a human (approval, or marking a draft ready), prints
# the verdict as JSON for the skill, and makes it hard to miss in the terminal
# tab running the session: sets the tab title and rings the bell. The skill
# adds the green banner to its chat message.
#
# Usage:
#   scripts/pr-ready-banner.sh <PR>                # check, then signal the tab if ready
#   scripts/pr-ready-banner.sh <PR> --head <sha>   # same, but only for this head commit
#   scripts/pr-ready-banner.sh <PR> --clear        # reset the tab title (no longer ready)
#   PR_READY_BANNER_TTY=none ...                   # never touch a terminal (tests)
#   PR_READY_BANNER_RETRIES / _RETRY_DELAY         # UNKNOWN mergeability retries (3, 5s)
#
# Pass --head with the headSha of the QUIESCENT event: a commit pushed after
# the quiet check has not been reviewed, so a different head is not ready.
#
# Output (stdout, one JSON line):
#   {"ready":true,"stage":"approval|merge|mark-ready","pr":N,"title":"...","url":"...",
#    "signalled":true|false}
#   {"ready":false,"reason":"...","pr":N,...}
# "signalled":false means no terminal could be written to: the chat banner is
# then the only signal.
#
# Exit 0 whenever a verdict was printed; 2 on bad usage or a failed gh call.
#
# See .claude/skills/watchdog/SKILL.md (QUIESCENT) and
# scripts/__tests__/pr-ready-banner.test.mjs.

set -uo pipefail

pr="${1:-}"
mode="check"
expected_head=""
case "${2:-}" in
  "") ;;
  --clear) mode="--clear" ;;
  --head) expected_head="${3:-}" ;;
  *) pr="" ;;
esac
if [[ ! "$pr" =~ ^[0-9]+$ || ( "${2:-}" == "--head" && ! "$expected_head" =~ ^[0-9a-f]{7,40}$ ) ]]; then
  echo "usage: pr-ready-banner.sh <PR number> [--clear | --head <sha>]" >&2
  exit 2
fi

# Finds the terminal device of the nearest ancestor process that owns one
# (the Claude Code process), since this script runs in a shell without a tty.
find_tty() {
  local pid=$$ ppid tty
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    read -r ppid tty < <(ps -o ppid=,tty= -p "$pid" 2>/dev/null) || return 1
    if [[ -n "$tty" && "$tty" != "??" && -w "/dev/$tty" ]]; then
      printf '/dev/%s' "$tty"
      return 0
    fi
    [[ -z "$ppid" || "$ppid" == "0" || "$ppid" == "1" ]] && return 1
    pid="$ppid"
  done
  return 1
}

# Writes raw escape sequences to the session's terminal. Returns 1 when there
# is no terminal to write to, or PR_READY_BANNER_TTY=none.
to_tty() {
  local dev="${PR_READY_BANNER_TTY:-}"
  [[ "$dev" == "none" ]] && return 1
  [[ -z "$dev" ]] && { dev="$(find_tty)" || return 1; }
  printf '%b' "$1" > "$dev" 2>/dev/null
}

if [[ "$mode" == "--clear" ]]; then
  # An empty OSC 2 title hands the tab title back to the terminal and Claude Code.
  to_tty '\033]2;\007' && echo '{"cleared":true}' || echo '{"cleared":false}'
  exit 0
fi

fields="number,title,url,state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefOid,statusCheckRollup"
retries="${PR_READY_BANNER_RETRIES:-3}"
delay="${PR_READY_BANNER_RETRY_DELAY:-5}"

# GitHub computes mergeability lazily: UNKNOWN means "ask again shortly", so
# a fresh push is retried a few times before it is reported as not ready.
for ((attempt = 0; ; attempt++)); do
  view="$(gh pr view "$pr" --json "$fields" 2>/dev/null)" || {
    echo "pr-ready-banner: gh pr view $pr failed" >&2
    exit 2
  }
  [[ "$(jq -r '.mergeable' <<<"$view")" != "UNKNOWN" ]] && break
  ((attempt >= retries)) && break
  sleep "$delay"
done

# A check counts as passing only when it finished with success, neutral or
# skipped (check runs) or success (commit statuses). Anything pending or red
# means the PR is not ready yet.
verdict="$(jq -c --arg head "$expected_head" '
  def out(ready; extra): {ready: ready, pr: .number, title: .title, url: .url} + extra;
  def failing: [(.statusCheckRollup // [])[]
    | select(
        if .__typename == "StatusContext" then .state != "SUCCESS"
        else .status != "COMPLETED" or ((.conclusion // "") | IN("SUCCESS", "NEUTRAL", "SKIPPED") | not)
        end)
    | (.name // .context)];
  if .state != "OPEN" then out(false; {reason: "PR is \(.state | ascii_downcase)"})
  elif $head != "" and ((.headRefOid // "") | startswith($head) | not) then out(false; {reason: "new commits since the quiet check (head \(.headRefOid[0:7]))"})
  elif .mergeable == "CONFLICTING" or .mergeStateStatus == "DIRTY" then out(false; {reason: "merge conflicts with the base branch"})
  elif .mergeStateStatus == "BEHIND" then out(false; {reason: "branch is behind the base branch"})
  elif .mergeable != "MERGEABLE" then out(false; {reason: "GitHub has not computed mergeability yet (\(.mergeable))"})
  elif (failing | length) > 0 then out(false; {reason: "checks not green: \(failing | join(", "))"})
  elif .mergeStateStatus == "UNSTABLE" then out(false; {reason: "checks not green"})
  elif .reviewDecision == "CHANGES_REQUESTED" then out(false; {reason: "a reviewer requested changes"})
  elif .isDraft then out(true; {stage: "mark-ready"})
  elif .reviewDecision == "APPROVED" then out(true; {stage: "merge"})
  else out(true; {stage: "approval"})
  end' <<<"$view")"

if [[ "$(jq -r '.ready' <<<"$verdict")" == "true" ]]; then
  case "$(jq -r '.stage' <<<"$verdict")" in
    mark-ready) label="✅ READY: mark #$pr ready" ;;
    merge) label="✅ APPROVED: merge #$pr" ;;
    *) label="✅ READY TO MERGE #$pr" ;;
  esac
  # OSC 2 sets the tab title; BEL makes most terminals badge the tab.
  if to_tty "\\033]2;${label}\\007\\a"; then
    verdict="$(jq -c '. + {signalled: true}' <<<"$verdict")"
  else
    verdict="$(jq -c '. + {signalled: false}' <<<"$verdict")"
  fi
fi

printf '%s\n' "$verdict"
