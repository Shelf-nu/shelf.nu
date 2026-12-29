# Browser Testing

`shelf-browser-tester` is a Claude Code subagent that tests the webapp in a
real browser for you. Ask Claude to check a flow ("create a booking as BASE and
check it shows on the calendar") and it hands the job to this agent. The agent
logs in as each workspace role you need, runs the flow in a local headless
Chrome, and reports back in a few lines.

Use it for every functional, in-browser check of a webapp change. It replaces
Claude in Chrome for that job.

## Why it exists

Testing through the Claude in Chrome extension is slow. Every action is a round
trip through the browser extension (about 3 seconds even for trivial calls),
and the model usually takes one turn per click on top of that.

This agent is faster because:

- **The browser is local.** It drives a headless Chrome through
  [Playwright MCP](https://github.com/microsoft/playwright-mcp), with no
  extension in the loop.
- **It takes few turns.** It reads a page once (as text, not screenshots) to
  find the buttons and fields, then runs the whole flow, with its checks, as one
  Playwright snippet in a single call.
- **Re-tests are one call.** Each flow is saved to a file, so after a fix it
  runs the same file again.
- **Your main conversation stays small.** The browser tools load only inside
  the agent, never in your main session.

## Requirements

- Claude Code 2.1.238 or newer.
- Node.js (already required by the repo).
- Google Chrome installed (the browser server uses the Chrome channel, not
  Playwright's bundled Chromium). Without Chrome, install it, or run
  `npx playwright install chrome` once.
- The repository folder trusted in Claude Code. The agent's browser server is
  defined in the agent file, and Claude Code only starts it in a trusted folder.
- The webapp running locally (`pnpm webapp:dev`). The agent never starts it for
  you.

## Setup

### 1. Create a test account for each role

Shelf has five workspace roles: **Owner**, **Administrator**, **Manager**,
**Base** and **Self service**. To test role-specific behaviour, the agent needs
one login per role.

In your **local** app:

1. Create a workspace for testing, for example `Browser Test Workspace`. The
   account that creates it is your Owner.
2. Invite four more accounts into it, one per remaining role, and accept each
   invite.
3. Give every account a password. Do not enable two-factor authentication on
   these accounts: the agent signs in with email and password only.
4. Use long, unusual passwords (at least 12 characters, not words like `test`
   or `password`). The browser server hides every occurrence of each password
   and email in what the agent reads, so a password that is also a common word
   would blank that word out all over the page.

Any email addresses work as long as your local Supabase accepts them (local
Supabase catches emails in its Inbucket/Mailpit inbox).

### 2. Write the accounts file

Copy the example file and fill it in:

```bash
cp .claude/browser-testing/accounts.example.json .claude/browser-testing/accounts.json
```

```json
{
  "baseUrl": "https://localhost:3000",
  "workspace": "Browser Test Workspace",
  "headed": false,
  "roles": {
    "OWNER": { "email": "owner@example.com", "password": "..." },
    "ADMIN": { "email": "admin@example.com", "password": "..." },
    "MANAGER": { "email": "manager@example.com", "password": "..." },
    "BASE": { "email": "base@example.com", "password": "..." },
    "SELF_SERVICE": { "email": "selfservice@example.com", "password": "..." }
  }
}
```

::: warning Local development only
Use throwaway accounts on your local database. Never put real or production
credentials in this file. It is gitignored, but it is stored in plain text, and
the agent can read it.
:::

- `accounts.json` is gitignored and never committed.
- **Worktrees:** put the file in your **main** checkout. When you work in a git
  worktree without its own copy, the agent and its browser server find the one
  in the main checkout, so one file serves every worktree.
- `baseUrl` is optional. Without it the agent uses `https://localhost:3000` if
  you set up local SSL certificates (see
  [Local Development](./local-development.md)), else `http://localhost:3000`.
- `workspace` is the workspace the agent makes sure it is in after each login.
- `headed: true` shows the browser window, if you want to watch it work. The
  setting is read when the agent starts.
- You can add more accounts under `roles` (for example `"MANAGER_EDIT"` for a
  manager in a workspace where managers can edit assets). Ask for them by name.
  Keep keys in plain letters, digits and underscores: the agent's secret names
  are the key upper-cased with any other character turned into `_`
  (`"manager edit"` becomes `MANAGER_EDIT_PASSWORD`), so two keys that differ
  only in case or punctuation collide.
- When the browser server starts, it names any role it left out (missing email
  or password, or a value with a newline) in its log.

## Using it

Ask Claude in plain words. Claude passes the job to the agent:

- "Test the new booking form as BASE and SELF_SERVICE."
- "Check that a manager can't see the delete button on an asset."
- "Re-run the flow you saved for the kit check-in."

**Which roles it tests:**

- The roles you name. If you name none, it uses Owner.
- For a change about permissions or role-specific behaviour, it also tests each
  role whose access differs for that feature, based on the role rules in
  `packages/permissions`.
- All five only when you ask for all of them.
- It works through roles one after another in a single run. Claude should not
  start several testers at once: each one starts its own browser, which costs
  memory on a laptop already running the dev server, and the runs would be
  harder to follow than one sequential report.

**What you get back:** a short table of role, step and result, the check that
failed with what it expected and what it saw, any console errors, and the path
of the saved flow.

**Saved flows** live in `.claude/browser-testing/flows/` in the checkout you are
working in (gitignored). Each is a plain Playwright function you can read.

### Passwords

The agent never types a password itself. It types a name such as
`ADMIN_PASSWORD`, and the browser server fills in the real value from your
accounts file. If the value appears in a page, the agent sees
`<secret>ADMIN_PASSWORD</secret>` instead. That keeps passwords out of what the
agent types and what it reads back from the browser, and so out of its report
and anything written from it, such as PR descriptions.

It does not keep them out of every transcript: the agent reads `accounts.json`
itself to learn the base URL, workspace and roles, so the values appear in the
agent's own saved transcript under `~/.claude/projects/`. This is one more
reason to use throwaway local accounts only.

## When to use Claude in Chrome instead

Only when the check needs **your own** visible, logged-in browser: judging how
something looks and feels, or reproducing something that only happens in your
session. For whether something works, use the browser tester.

## Troubleshooting

| What you see                                                     | What to do                                                                                                                                               |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What you see                                                     | What to do                                                                                                                                               |
| ---                                                              | ---                                                                                                                                                      |
| BLOCKED because the page did not load (`ERR_CONNECTION_REFUSED`) | Start the webapp with `pnpm webapp:dev` and ask again. If it is running over https from another checkout, set `baseUrl` in the accounts file.            |
| BLOCKED because there is no accounts file                        | Create `.claude/browser-testing/accounts.json` in your main checkout (see Setup).                                                                        |
| A role is "not configured"                                       | Add that role under `roles` in the accounts file.                                                                                                        |
| Login fails for one role                                         | Check that the role has both `email` and `password` in the file, then sign in by hand with them. Make sure the account has no two-factor authentication. |
| It lands in the wrong workspace                                  | Check that `workspace` matches the workspace name exactly and that the account is a member.                                                              |
| The agent has no browser tools                                   | Trust the repository folder in Claude Code, and check your Claude Code version.                                                                          |
| Chrome not found                                                 | Install Google Chrome, or run `npx playwright install chrome`.                                                                                           |

## How it works

| File                                            | Purpose                                                                                                                                                                                                                            |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.claude/agents/shelf-browser-tester.md`        | The agent: when to use it, how it logs in, runs flows and reports. Defines the browser server inline.                                                                                                                              |
| `scripts/shelf-browser-mcp.mjs`                 | Starts a pinned Playwright MCP. Finds your accounts file, turns it into Playwright secrets in a private temp file (deleted on exit), and sets lean output options. A missing or broken accounts file never stops it from starting. |
| `.claude/browser-testing/accounts.example.json` | The shape of the accounts file.                                                                                                                                                                                                    |
| `scripts/__tests__/shelf-browser-mcp.test.mjs`  | Tests for the launcher (`pnpm test:tooling`).                                                                                                                                                                                      |

The browser runs with an in-memory profile, so every run starts logged out and
several Claude sessions can test at the same time without sharing cookies.
