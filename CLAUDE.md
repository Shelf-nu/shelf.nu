# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Essential Commands

This is a **pnpm + Turborepo monorepo**. Use `pnpm` instead of `npm`.

Root-level convenience scripts follow the `<app>:<task>` pattern (e.g., `webapp:dev`, `docs:build`). When adding new apps that require dev servers or build steps, add matching `<app>:<task>` shortcuts to the root `package.json`.

### Webapp

- `pnpm webapp:dev` - Start webapp dev server on port 3000
- `pnpm webapp:build` - Build webapp for production
- `pnpm webapp:test -- --run` - Run Vitest unit tests (always use `--run` flag)
- `pnpm webapp:test:changed` - Run only the tests affected by your changes versus local `main` (seconds, not minutes)
- `pnpm webapp:validate` - Run affected tests, linting, and typecheck (use before commits)
- `pnpm webapp:validate:full` - Same, but with the full test suite (~3 min); CI always runs the full suite
- `pnpm webapp:start` - Start webapp production server locally (loads `.env` from monorepo root)

**IMPORTANT:** When running tests manually, ALWAYS use the `--run` flag to run tests once and exit. Without `--run`, Vitest runs in watch mode which consumes excessive memory. Never run multiple test processes in parallel as this can freeze the system.

**Locally, run only the affected tests.** To verify a change, use `pnpm webapp:test:changed` (or a single file with `pnpm webapp:test -- --run <path>`). Do **not** run the full suite locally — no `pnpm webapp:validate:full`, no bare `pnpm webapp:test -- --run` — unless the user asks for it. CI runs the full suite on every PR, sharded across four runners, and that is the full-suite check.

### Companion App (Mobile)

- `pnpm companion:dev` - Start Metro dev server (connects to existing build)
- `pnpm companion:dev:clear` - Start Metro with cleared cache (after env changes)
- `pnpm companion:build:ios` - Build native iOS + run on Simulator
- `pnpm companion:build:ios:device` - Build native iOS + run on physical iPhone
- `pnpm companion:build:android` - Build native Android + run on device/emulator
- `pnpm companion:prebuild:clean` - Regenerate iOS native project from Expo config
- `pnpm companion:doctor` - Run [react-doctor](https://www.react.doctor/) against the companion app (React Native diagnostics: deprecated modules, reanimated, FlatList perf, hook misuse)

See `apps/companion/README.md` for full setup guide (LAN IPs, HTTP mode, device trust).

### Docs

- `pnpm docs:dev` - Start docs dev server on port 5173
- `pnpm docs:build` - Build docs for production
- `pnpm docs:preview` - Preview docs production build on port 5174

### Code Quality

- `pnpm webapp:lint` - ESLint checking (webapp only)
- `pnpm turbo lint` - ESLint checking (all packages)
- `pnpm --filter @shelf/webapp lint:fix` - Fix ESLint issues automatically
- `pnpm turbo typecheck` - TypeScript type checking (all packages)
- `pnpm run format` - Prettier code formatting (root-level)
- `pnpm --filter @shelf/webapp validate` - Complete pre-commit validation
- `pnpm webapp:doctor` - Run [react-doctor](https://www.react.doctor/) against the webapp (React health diagnostics: hook misuse, perf, a11y, architecture). Not part of `validate` or the pre-commit hook. It **does** run in CI: the `🩺 React Doctor` GitHub Action scans changed files on every PR (matrix over webapp + companion), posts a per-app sticky comment, and fails the check on newly-introduced errors (warnings stay advisory). See [companion:doctor](#companion-app-mobile) for the React Native equivalent.

### Security Review Agent (pre-commit)

A Claude-powered security reviewer runs automatically on `git commit` against security-sensitive diffs (routes, `*.server.ts`, prisma, Supabase wiring, server middleware, new dependencies). It catches the regressions hit most often — cross-org IDORs, missing `requirePermission` gates, open redirects, missing Zod validation, audit-trail gaps — before code reaches review.

- Interactive subagent: `.claude/agents/shelf-security-reviewer.md` (full toolset — for manual `claude --agent shelf-security-reviewer ...` use with permission prompts).
- Headless subagent: `.claude/agents/shelf-security-reviewer-headless.md` (`Skill`-only — what the pre-commit hook invokes; safe under `bypassPermissions` because there's no Bash/network channel to exfiltrate through).
- Pre-commit wrapper: `scripts/security-review-staged.sh`
- Wired into `lefthook.yml` at priority 5 (after typecheck)

Advisory by default — findings print, the commit proceeds. Opt in to blocking with `SHELF_SEC_REVIEW_BLOCK=1`; skip with `SHELF_SEC_REVIEW=0`. Manual use: `claude --agent shelf-security-reviewer "review PR #N"`.

📖 Full documentation: [apps/docs/security-review-agent.md](./apps/docs/security-review-agent.md).

### PR Review

`/pr-review` gives the first review of the PR for the current branch (or
`/pr-review <number>`): intent vs. actual change, bugs, tests, conventions and
reuse, security, consumers, performance and deploy safety. Every finding is
verified, and the report is a plain-language verdict with numbered findings.
Read-only during the review; afterwards it either fixes the findings you pick or
posts them as a request-changes review for the author (never both), or writes a
throwaway "prove N" test. It never posts unless you ask.

- Skill: `.claude/skills/pr-review/SKILL.md`
- Agents: `.claude/agents/shelf-pr-reviewer-{tests,conventions,impact,security}.md`,
  `.claude/agents/shelf-pr-finding-validator.md` (read-only, no Bash or network).
  Security runs on opus with `Skill` and loads skills only when the diff
  touches their area. The bugs pass runs the built-in `/code-review`, which has Bash.
- Setup script: `scripts/pr-review-context.mjs`
- Tests: `pnpm test:tooling`

📖 Full documentation: [apps/docs/pr-review.md](./apps/docs/pr-review.md).

### Watchdog

`/watchdog` automates the review-response cycle on a PR: it watches for
CodeRabbit / Codex / Copilot / human feedback, verifies each finding against
the current code and `.claude/rules/`, implements the valid ones, commits, and
then replies to and resolves each thread once you have pushed.

- Skill: `.claude/skills/watchdog/SKILL.md`
- Triager subagent: `.claude/agents/shelf-pr-comment-triager.md` (read-only;
  no Bash or network, because PR comments are untrusted input on a public repo)
- Scripts: `scripts/pr-review-watch.sh`, `scripts/pr-review-respond.sh`
- Tests: `pnpm test:tooling`

**You always push** — the loop never runs `git push`. It never answers a human
reviewer's comment either; those are surfaced for you. It runs until you say
"stop the loop".

**On a `QUIESCENT` event, always run the ready signal**, even when the skill's
text is no longer in context: run the command in the event's `next` field
(`bash scripts/pr-ready-banner.sh <pr> --head <headSha>`), and if it prints
`"ready":true`, send the notification and end the message with the READY TO
MERGE banner from the skill's "Ready-to-merge signal" section. Never report a
clean PR in plain prose. Run `bash scripts/pr-ready-banner.sh <pr> --clear` on
the next `NEW_FINDINGS`, `OUT_OF_DIFF`, `REPOST`, `DOCTOR`, `CHECKS_RED` or
`PUSHED`, and when the loop stops. On `HUMAN_COMMENT` or `REVIEW_DECISION`,
re-run the check with the state file's `.headSha` if it still reads
`.quiescent == true`: signal when it prints `"ready":true`, clear when it
prints `"ready":false`. Clear when `.quiescent` is not `true`.

📖 Full documentation: [apps/docs/watchdog.md](./apps/docs/watchdog.md).

### Browser Testing

In-browser functional testing of the webapp goes through the
**`shelf-browser-tester`** subagent, not Claude in Chrome. It drives a local
headless browser through Playwright MCP, logs in per workspace role from each
developer's gitignored `.claude/browser-testing/accounts.json`, and runs each
flow as one call, so it is much faster.

- Dispatch one tester per test and let it work through the roles in sequence.
  Never run several testers in parallel.
- Name the roles to test. For permission or role-specific changes it adds every
  role whose access differs.
- It never starts the dev server: ask the developer to start it.
- Use Claude in Chrome only for checks that need the developer's own visible,
  logged-in browser (UX review, reproducing something only their session shows).

📖 Setup and usage: [apps/docs/browser-testing.md](./apps/docs/browser-testing.md).

### Database

All database commands run via the `@shelf/database` package (`packages/database/`). This package owns the Prisma schema, migrations, and client generation. The webapp does **not** manage database concerns directly — it consumes `@shelf/database` as a workspace dependency.

- `pnpm db:generate` - Generate Prisma client after schema changes
- `pnpm db:prepare-migration` - Create new database migration
- `pnpm db:deploy-migration` - Apply migrations and regenerate client
- `pnpm db:reset` - Reset database (destructive!)
- `pnpm webapp:setup` - Generate Prisma client + deploy migrations (for initial setup/onboarding)

### Build & Production

- `pnpm turbo build` - Build all packages and apps for **production**
- `pnpm webapp:start` - Start production server locally (loads `.env` from monorepo root)
- `pnpm run start` (inside `apps/webapp/`) - Used by Docker/Fly (env vars from platform)

## Monorepo Structure

This is a **pnpm workspaces + Turborepo** monorepo. All packages are defined in `pnpm-workspace.yaml` and orchestrated by `turbo.json`.

### Apps

| Package            | Path              | Description                                                                                                           |
| ------------------ | ----------------- | --------------------------------------------------------------------------------------------------------------------- |
| `@shelf/webapp`    | `apps/webapp/`    | Remix web application — the main product. Contains routes, components, modules (business logic), and integrations.    |
| `@shelf/companion` | `apps/companion/` | Expo/React Native mobile companion app. QR/barcode scanning, asset management, audits, bookings. Uses webapp API.     |
| `@shelf/docs`      | `apps/docs/`      | Developer documentation site (VitePress). Contains guides on local development, database triggers, architecture, etc. |

### Packages

| Package                   | Path                         | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@shelf/database`         | `packages/database/`         | **Owns all database concerns**: Prisma schema (`prisma/schema.prisma`), migrations (`prisma/migrations/`), and the `createDatabaseClient()` factory (`src/client.ts`). All `db:*` root scripts delegate to this package. The webapp imports from this package and does **not** run Prisma commands directly in production.                                                                                                                                                                                                    |
| `@shelf/permissions`      | `packages/permissions/`      | **Owns authorization**: the `PermissionAction`/`PermissionEntity` vocabulary, the role → permission matrix and `roleHasPermission()` (with the ADMIN/OWNER allow-all short-circuit), **and** the role policy table `ROLE_POLICIES` with `resolveRoleAccess()`: how far each role reaches (booking/custody/audit scope, limits, notification audience, membership rules). Every authorization decision in both apps resolves here; the webapp imports it only through `~/utils/permissions/role-access` and `permission.data`. |
| `@shelf/datetime`         | `packages/datetime/`         | Pure, preference-aware date/time formatting shared by both apps so their date rendering never drifts.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `@shelf/quantity-control` | `packages/quantity-control/` | Pure quantity/availability domain for `QUANTITY_TRACKED` assets, shared by both apps so their availability math never drifts.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `@shelf/labels`           | `packages/labels/`           | Canonical user-facing label strings, and the small display rules that pick between them (such as which audit photo flag applies), shared by both apps so their terminology never drifts.                                                                                                                                                                                                                                                                                                                                      |
| `@shelf/links`            | `packages/links/`            | Pure web-link reading for custom field values (URL detection, provider and kind, chip words and icons, the Link-format input rule), shared by both apps so a link reads the same on web and phone.                                                                                                                                                                                                                                                                                                                            |
| `@shelf/barcodes`         | `packages/barcodes/`         | Pure barcode value rules (symbology list, length and character limits, normalization, warnings), shared by both apps so the companion accepts exactly the values the web does.                                                                                                                                                                                                                                                                                                                                                |

Except for `@shelf/database`, these are **pure, dependency-free, no-build**
packages: their `exports` point straight at `src/index.ts` and consumers
compile the TypeScript themselves (Vite via `ssr.noExternal`, Metro via Babel).
Follow that shape for new shared packages — anything importing Prisma or Node
APIs cannot be consumed by the companion app.

**Adding a `packages/*` dependency requires everyone to re-run `pnpm install`** —
workspace packages are consumed through symlinks that only `pnpm install`
creates. Say so in the PR description; see
`.claude/rules/run-pnpm-install-when-workspace-packages-change.md`.

### Tooling

| Package                    | Path                  | Description                                                           |
| -------------------------- | --------------------- | --------------------------------------------------------------------- |
| `@shelf/typescript-config` | `tooling/typescript/` | Shared `tsconfig` base configurations extended by all other packages. |

### How packages connect

- **Webapp → Database**: The webapp depends on `@shelf/database` (workspace dependency). Its `app/database/db.server.ts` is a thin wrapper that calls `createDatabaseClient()` from `@shelf/database`. All 135+ `~/database/db.server` imports in the webapp work unchanged.
- **Webapp → Prisma types**: The webapp's `build`, `typecheck`, and `validate` scripts run `prisma generate` to ensure types are available. In CI, this is done via `pnpm --filter @shelf/database run db:generate`.
- **Vite config**: The webapp's `vite.config.ts` includes `ssr.noExternal: ["@shelf/database"]` so Vite bundles it correctly, and aliases `.prisma/client/index-browser` for browser builds.

## Architecture Overview

**Shelf.nu** is an asset management platform built with Remix, React, TypeScript, and PostgreSQL.

### Core Technologies

- **Remix** - Full-stack React framework with file-based routing
- **Prisma** - Database ORM with PostgreSQL
- **Supabase** - Authentication, storage, and database hosting
- **Tailwind CSS + Radix UI** - Styling and UI components
- **Jotai** - Atomic state management

### Key Directory Structure

```
shelf/
├── turbo.json                       # Turborepo pipeline config
├── pnpm-workspace.yaml              # Workspace package definitions
├── packages/
│   └── database/                    # @shelf/database — Prisma client + types
│       ├── prisma/schema.prisma
│       ├── prisma/migrations/
│       └── src/client.ts            # createDatabaseClient() factory
├── apps/
│   └── webapp/                      # @shelf/webapp — Remix app
│       ├── app/
│       │   ├── routes/              # File-based routes (remix-flat-routes)
│       │   ├── modules/             # Business logic services
│       │   ├── components/          # Reusable React components
│       │   ├── database/db.server.ts # Thin re-export from @shelf/database
│       │   ├── atoms/               # Jotai state atoms
│       │   ├── utils/               # Utility functions
│       │   └── integrations/        # Third-party service integrations
│       └── server/                  # Hono server entry + middleware
└── tooling/
    └── typescript/                  # Shared tsconfig bases
```

### Route Organization

- `_layout+/` - Main authenticated application routes
- `_auth+/` - Authentication and login routes
- `_welcome+/` - User onboarding flow
- `api+/` - API endpoints
- `qr+/` - QR code handling for assets

## Development Patterns

### State Management

- **Server State**: Remix loaders/actions for data fetching and mutations
- **Client State**: Jotai atoms for complex UI state
- **URL State**: Search params for filters, pagination, and bookmarks
- **Optimistic UI & nProgress**: When implementing optimistic UI with fetchers, add the fetcher key to the `excludeFetchers` array in `apps/webapp/app/hooks/use-nprogress.ts` so the global loading bar does not show for operations that already provide instant visual feedback.

### Data Layer

- **Prisma Schema**: Located in `packages/database/prisma/schema.prisma` (owned by `@shelf/database`)
- **Client Generation**: Always run via `@shelf/database` (`pnpm db:generate`), never from the webapp directly
- **DB Client**: `@shelf/database` exports `createDatabaseClient()` factory; the webapp's `app/database/db.server.ts` is a thin wrapper
- **Row Level Security (RLS)**: Implemented via Supabase policies
- **Full-text Search**: PostgreSQL search across assets and bookings

### Component Architecture

- **Modular Services**: Business logic separated into `apps/webapp/app/modules/`
- **Reusable Components**: Organized by feature/domain in `apps/webapp/app/components/`
- **Form Handling**: Remix Form with client-side validation
- **UI Primitives**: Radix UI components with Tailwind styling
- **Date Display**: Always use the `DateS` component (`apps/webapp/app/components/shared/date.tsx`) for displaying dates in the UI. Do not use raw `toLocaleDateString()` or other custom date formatting.

### Email Templates

All HTML emails must follow the design established in
`app/emails/stripe/audit-trial-welcome.tsx`:

- **React Email components**: `Html`, `Head`, `Container`, `Text`, `Button`, `Link`
- **LogoForEmail** at the top of every email
- **Shared styles** from `app/emails/styles.ts` (`styles.p`, `styles.h2`, `styles.button`, `styles.li`)
- **Personalized greeting** with user's first name: `Hey {firstName},`
- **CTA buttons** using `styles.button` (not bare links)
- **Info/warning boxes**: yellow background `#FFF8E1` + border `#FFE082` for important notices
- **Both HTML and plain text exports**: HTML via `render()`, plain text as template literal
- **Send wrapper function** with `try/catch` + `Logger.error` + `ShelfError`
- **Closing**: `The Shelf Team`

### Button Type Prop (Required)

Every `<Button>` that renders as a native `<button>` element **must** have an explicit `type` prop. This is enforced by the `local-rules/require-button-type` ESLint rule.

- Use `type="submit"` for buttons that submit a form
- Use `type="button"` for all other buttons (modals, toggles, actions, etc.)
- Buttons with `to=` (link buttons) or `as="a"`/`as="span"` do not need `type`

```typescript
// ❌ Bad - missing type
<Button onClick={handler}>Cancel</Button>

// ✅ Good
<Button type="button" onClick={handler}>Cancel</Button>
<Button type="submit" disabled={disabled}>Save</Button>
<Button to="/home">Home</Button>  // Link button, no type needed
```

**Why:** The HTML spec defaults `<button>` to `type="submit"`, which can cause accidental form submissions. Explicit types prevent this and make intent clear.

### Disabled State for Form Submissions

Always use the `useDisabled` hook from `~/hooks/use-disabled` to disable buttons during form submission. Do **not** use `useNavigation` directly to check `navigation.state`.

```typescript
import { useDisabled } from "~/hooks/use-disabled";

// Inside component:
const disabled = useDisabled();
// For fetcher forms, pass the fetcher:
const disabled = useDisabled(fetcher);

<Button type="submit" disabled={disabled}>
  {disabled ? "Saving..." : "Save"}
</Button>
```

### Deprecated Components

- **DropdownMenu** (`apps/webapp/app/components/shared/dropdown.tsx`): Do not use for new features. Instead, use `Popover` from `@radix-ui/react-popover` with custom select behavior. See `apps/webapp/app/components/assets/assets-index/advanced-filters/field-selector.tsx` for a good example implementation.

### Authorization (roles and permissions)

Two questions, both answered by `@shelf/permissions`:

- **May this role do X on Y?** → the matrix: `requirePermission` / `requireMobilePermission` on the server, `userHasPermission({ roles, entity, action })` on the client (`roles` from `useOrganizationRoles()`).
- **How far does this role reach?** (whose bookings, whose custody, which audits, limits, who is notified) → `access`: `requirePermission(...).access`, `getMobileUserContext(...).access`, `useRoleAccess()` in components and in the companion.
- Owner-only → `isWorkspaceOwner(roles)` / `access.ownsWorkspace`. Prisma role audiences → `rolesWhere(policy => …)`.
- Workspace permission switches (owner-only, e.g. `managersCanEditAssets`) widen the matrix through `WORKSPACE_GRANTS`; every check above already reads them. A route that shares a granted pair but must stay closed passes `matrixOnly: true`; every such check is classified in `apps/webapp/test/routes-tests/manager-edit-switch.route-registry.test.ts`, which fails on a new one.

**Never compare roles directly** (`role === "ADMIN"`, `roles.includes(...)`, `roles[0]`): `local-rules/no-direct-role-checks` blocks it in the webapp and the companion. A new reach question gets a `RolePolicy` field with a value for every role. Webapp code imports the package only via `~/utils/permissions/role-access` (TS instantiation ceiling).

📖 Full documentation: [apps/docs/roles-and-permissions.md](./apps/docs/roles-and-permissions.md). Rule: [.claude/rules/role-checks-go-through-permissions.md](./.claude/rules/role-checks-go-through-permissions.md)

### Scanner Blockers

Every blocker a scanner drawer can raise must be derived in a pure builder with
a stable `id` and covered by a test, including a manifest assertion over the id
list. A missing blocker silently reports success while nothing moves, and no
other check in this repo can see it.

- 📖 Full rule: [.claude/rules/scanner-blockers-need-a-test.md](./.claude/rules/scanner-blockers-need-a-test.md)

### Silencing react-doctor findings

`react-doctor` runs in CI on every PR for both the webapp (`pnpm webapp:doctor`)
and the companion app (`pnpm companion:doctor`): warnings are advisory, but
**newly-introduced errors fail the PR check**, so keep both clean. The guidance
below applies to both apps.

**Important:** `react-doctor` does **not** respect `// eslint-disable-next-line` comments. The only way to silence a finding is to refactor the code so the pattern no longer matches. Standard ESLint disable comments still work for `pnpm webapp:lint` — they just don't help with `pnpm webapp:doctor`.

**Refactor strategies for common findings:**

- **`react/no-danger` for static CSS injection** — use React's native `<style>{cssString}</style>` form (safe text child). See `apps/webapp/app/components/shared/mobile-dropdown-styles.tsx` for the reusable mobile-dropdown helper.
- **`jsx-a11y/no-autofocus`** — remove the `autoFocus` prop, then focus imperatively with `ref.current?.focus()` inside a `useEffect` when intentional modal/form focus is needed. This satisfies the rule and keeps the UX.
- **`react/no-danger` for scripts (e.g., `<script>` injecting `window.env`)** — if no refactor is possible, the finding will remain. Leave a short `// why:` comment above the call site so maintainers understand why it's there, and treat it as an accepted residual.

**When you must leave a finding in place** (e.g., SSR script injection, third-party API that only returns HTML), add a `// why:` comment above the code even though the finding will still appear in scans. The comment is for humans reviewing the diff later, not for the tool.

```tsx
// why: <explanation>
// react-doctor flags this but refactoring would regress <X>
<script ... />
```

### Form Validation Pattern (Required)

**IMPORTANT:** All forms MUST display server-side validation errors as a fallback. Client-side validation can fail or be bypassed, so server-side errors must always be shown to users.

**Why This Matters:**

- Client-side validation can be bypassed (disabled JS, modified requests)
- Zod schemas may behave differently on client vs server (e.g., date comparisons)
- Users must always see meaningful error messages, never generic "Something went wrong"

**Implementation Steps:**

1. **Import required utilities:**

```typescript
import { useActionData } from "react-router";
import { getValidationErrors } from "~/utils/http";
import type { DataOrErrorResponse } from "~/utils/http.server";
```

2. **Get validation errors from action data:**

```typescript
// Inside your component
const actionData = useActionData<DataOrErrorResponse>();

/** This handles server side errors in case client side validation fails */
const validationErrors = getValidationErrors<typeof yourZodSchema>(
  actionData?.error
);
```

3. **Display server errors as fallback in each input:**

```typescript
<Input
  name={zo.fields.fieldName()}
  error={
    validationErrors?.fieldName?.message || zo.errors.fieldName()?.message
  }
  // ... other props
/>
```

**Complete Example:**

```typescript
// Schema definition
export const myFormSchema = z.object({
  name: z.string().min(1, "Name is required"),
  email: z.string().email("Invalid email"),
  date: z.coerce.date().min(new Date(), "Date must be in the future"),
});

// Component
export default function MyForm() {
  const zo = useZorm("MyForm", myFormSchema);

  const actionData = useActionData<DataOrErrorResponse>();
  const validationErrors = getValidationErrors<typeof myFormSchema>(
    actionData?.error
  );

  return (
    <Form method="POST">
      <Input
        name={zo.fields.name()}
        error={validationErrors?.name?.message || zo.errors.name()?.message}
        label="Name"
      />
      <Input
        name={zo.fields.email()}
        error={validationErrors?.email?.message || zo.errors.email()?.message}
        label="Email"
      />
      <Input
        type="datetime-local"
        name={zo.fields.date()}
        error={validationErrors?.date?.message || zo.errors.date()?.message}
        label="Date"
      />
      <Button type="submit">Submit</Button>
    </Form>
  );
}
```

**Working Examples:**

- Reminder dialog: `apps/webapp/app/components/asset-reminder/set-or-edit-reminder-dialog.tsx`
- Booking form: `apps/webapp/app/components/booking/forms/edit-booking-form.tsx`

### Accessibility

All UI implementations must meet **WCAG 2.1 AA** as a minimum. This includes:

- Sufficient color contrast ratios (4.5:1 for normal text, 3:1 for large text)
- All interactive elements must be keyboard accessible
- Form inputs must have associated labels
- Use `aria-describedby` to link inputs to helper/error text
- Meaningful alt text for images and icons
- Focus indicators must be visible

### Code Documentation (Required)

All code must include inline documentation and JSDoc comments. This applies to every new file and every new export.

**File-level documentation:**

- Every file must start with a JSDoc block explaining its purpose, responsibilities, and how it fits into the broader system
- Include `@see` references to related files (routes, services, components) where helpful

**Function/component-level documentation:**

- Every exported function, component, and type must have a JSDoc comment
- Describe what it does, its parameters (`@param`), return values (`@returns`), and thrown errors (`@throws`)
- For React components, document the props

**Inline comments:**

- Add inline comments to explain non-obvious logic, business rules, or important distinctions
- Especially important: when a variable name could be confused (e.g., `userId` referring to different users in different contexts), add a clarifying comment
- Explain "why" rather than "what" — the code shows what, comments explain why

**Timeless, not historical:**

- Write comments in the present tense, for a reader who never saw the PR that introduced them — describe what the thing is and how to use it, not the bug that prompted it
- Phrase a reason as a standing constraint ("read `completedAt`, never `status`, because archiving rewrites the status"), never as an incident report ("this used to read `status`, which broke on archive")
- When you edit a file, rewrite any JSDoc/inline comment there that narrates history or describes behaviour the code no longer has — in the same change
- 📖 Full rule: [.claude/rules/comments-describe-code-not-history.md](./.claude/rules/comments-describe-code-not-history.md)

**Example:**

```typescript
/**
 * User Note Service
 *
 * Handles CRUD operations for admin notes on user profiles.
 * Notes are workspace-scoped: a note in Workspace A is invisible in Workspace B.
 *
 * @see {@link file://./../../routes/_layout+/settings.team.users.$userId.note.tsx}
 */

/** Arguments for creating a user note */
type CreateUserNoteArgs = { ... };

/**
 * Creates a new note on a user's profile within a specific workspace.
 *
 * @param args - The note content, target user, organization, and optional author
 * @returns The created UserNote record
 * @throws {ShelfError} If the database operation fails
 */
export async function createUserNote(args: CreateUserNoteArgs) { ... }
```

### Code Abstraction

- When you notice duplicated code patterns across multiple files or functions,
  abstract them into reusable helper functions
- Before implementing new functionality, check if similar logic already exists
  that can be extracted and reused
- Keep helper functions focused on a single responsibility
- Place shared helpers near the code that uses them, or in a shared utils file
  if used across multiple modules

### TypeScript Strictness

- **Never use `any` as a shortcut.** The `any` type should only be used when it genuinely makes sense (e.g., wrapping third-party APIs with unknown shapes). Using `any` because it's "easier" or "less work" to figure out the proper type is not acceptable. Always find or define the correct type — use `unknown` with type narrowing if the shape is truly dynamic.

### Key Business Features

- **Asset Management**: CRUD operations, QR code generation, image processing
- **Booking System**: Calendar integration, conflict detection, PDF generation
- **Multi-tenancy**: Organization-based data isolation
- **Authentication**: Supabase Auth with SSO support
  - Optional authenticator-app two-factor sign-in (TOTP, backup codes, staff reset).
    📖 Full documentation: [apps/docs/multi-factor-authentication.md](./apps/docs/multi-factor-authentication.md).

### Bulk Operations & Select All Pattern

When implementing bulk operations that work across multiple pages of filtered data, follow the **ALL_SELECTED_KEY pattern**:

**The Pattern:**

1. **Component Layer** - Pass current search params when "select all" is active
2. **Route/API Layer** - Extract and forward `currentSearchParams`
3. **Service Layer** - Use `getAssetsWhereInput` helper to build where clause from params

**Key Implementation Points:**

- Use `isSelectingAllItems()` from `apps/webapp/app/utils/list.ts` to detect select all
- Always pass `currentSearchParams` alongside `assetIds` when ALL_SELECTED_KEY is present
- Use `getAssetsWhereInput({ organizationId, currentSearchParams })` to build Prisma where clause
- Set `takeAll: true` to remove pagination limits

**Working Examples:**

- Export assets: `apps/webapp/app/components/assets/assets-index/export-assets-button.tsx`
- Bulk delete: `apps/webapp/app/routes/_layout+/assets._index.tsx` (action)
- QR download: `apps/webapp/app/routes/api+/assets.get-assets-for-bulk-qr-download.ts`

**📖 Full Documentation:** See [docs/select-all-pattern.md](./apps/docs/select-all-pattern.md) for detailed implementation guide, code examples, and common pitfalls.

## Testing Approach

### Unit Tests (Vitest)

- Tests co-located with source files
- Happy DOM environment for React component testing
- Run with `pnpm webapp:test -- --run` or `pnpm --filter @shelf/webapp test:cov` for coverage

### Validation Pipeline

Always run `pnpm webapp:validate` before committing - this runs:

1. Prisma type generation
2. ESLint with auto-fix
3. Prettier formatting
4. TypeScript checking
5. Unit tests affected by your changes versus local `main` (`vitest --changed main`)

Use `pnpm webapp:validate:full` to run the whole suite locally. CI runs the full
suite on every PR, split across four parallel runners (`--shard`).

**Keep local `main` current.** `--changed main` diffs against your local `main`
branch, so a stale `main` widens the diff and runs more tests than needed —
never fewer. Changes to `package.json`, the Vite/Vitest config, a `[.csv]` route or an
`api+/mobile+/` route re-run everything (`forceRerunTriggers` in `vitest.config.ts`): the
contract tests guarding those routes read them from disk, so `--changed` cannot link them.

### Writing & Organizing Tests

#### Test Philosophy

- Write behavior-driven tests focusing on observable outcomes rather than implementation details.
- Tests should describe what the system does, not how it does it.
- Avoid testing internal private methods or state; instead, test public interfaces and user-visible effects.

#### When to Mock

- Mock only external network calls, time-based functions, feature flags, or heavy dependencies that are impractical or slow to run in tests.
- Avoid mocking internal business logic or utility functions to keep tests realistic and maintainable.
- Prefer using real implementations where possible to catch integration issues early.

#### Mock Justification Rule

- Every mock must be accompanied by a `// why:` comment explaining the reason for mocking.
- This encourages thoughtful use of mocks and helps reviewers understand test design choices.

#### Organizing Mocks and Factories

- **Test files**: Co-located with source files (e.g., `apps/webapp/app/modules/user/service.server.test.ts`)
- **Route tests**: `apps/webapp/test/routes-tests/`, mirroring the route path — **never** inside `app/routes/`. Vite's dev-server warmup treats every file under `app/routes/` as a client module, so a co-located route test importing a `*.server` module breaks `pnpm webapp:dev` while `validate` and CI stay green. Import the route via `~/routes/...`, not a relative path. Enforced by the `local-rules/no-test-files-in-routes` ESLint rule (blocks the pre-commit hook).
- **Shared mocks**: Place in `apps/webapp/test/mocks/` directory, organized by domain (remix.tsx, database.ts)
- **Factories**: Place in `apps/webapp/test/factories/` directory for generating test data
- **MSW handlers**: Keep in `apps/webapp/mocks/` directory for API mocking

Example directory structure:

```
apps/webapp/
├── app/
│   ├── modules/
│   │   └── user/
│   │       ├── service.server.ts
│   │       └── service.server.test.ts  # Co-located test
├── test/
│   ├── mocks/
│   │   ├── remix.tsx          # Remix hook mocks
│   │   └── database.ts        # Database/Prisma mocks
│   └── factories/
│       ├── user.ts            # User factory
│       ├── asset.ts           # Asset factory
│       └── index.ts           # Export all
└── mocks/                      # MSW API handlers
    ├── handlers.ts
    └── index.ts
```

#### Path Aliases (Configured)

Path aliases are configured in `vitest.config.ts` for easy imports:

```typescript
import { createUser } from "@factories"; // → apps/webapp/test/factories/index.ts
import { createRemixMocks } from "@mocks/remix"; // → apps/webapp/test/mocks/remix.tsx
```

#### Factories & Test Data

- Use factories to generate consistent and realistic test data.
- Factories should allow overrides for specific fields to tailor data for each test case.
- Avoid hardcoding data within tests; use factories to keep tests clean and maintainable.

Example factory usage:

```typescript
import { userFactory } from "@factories/userFactory";

const testUser = userFactory.build({ role: "admin" });
```

#### Pre-Commit Checklist

Before committing tests:

- Ensure tests are behavior-driven and do not rely heavily on implementation details.
- Confirm mocks have `// why:` comments explaining their necessity.
- Verify tests run quickly and reliably without flaky behavior.
- Check that test data is generated via factories or well-structured mocks.
- Review test readability and maintainability.

## Environment Configuration

The `.env` file lives at the **monorepo root** (not inside `apps/webapp/`). Copy `.env.example` to `.env` and fill in your values. Vite, Prisma, and all `db:*` commands load from this single root file.

### Required Environment Variables

- `DATABASE_URL` and `DIRECT_URL` - PostgreSQL connections
- `SUPABASE_URL` and `SUPABASE_ANON_PUBLIC` - Supabase configuration
- `SESSION_SECRET` - Session encryption key

### Feature Flags

- `ENABLE_PREMIUM_FEATURES` - Toggle subscription requirements
- `DISABLE_SIGNUP` - Control user registration
- `SEND_ONBOARDING_EMAIL` - Control onboarding emails

## Important Files to Understand

1. **`packages/database/prisma/schema.prisma`** - Complete database schema and relationships
2. **`apps/webapp/app/config/shelf.config.ts`** - Application configuration and constants
3. **`apps/webapp/app/modules/`** - Core business logic services (asset, booking, user, etc.)
4. **`apps/webapp/app/routes/_layout+/`** - Main authenticated application routes
5. **`apps/webapp/vite.config.ts`** - Build configuration with Remix and development settings
6. **`packages/database/src/client.ts`** - Database client factory (shared across apps)

## Development Workflow

1. **Database Changes**: Modify `packages/database/prisma/schema.prisma` → `pnpm db:prepare-migration` → `pnpm db:deploy-migration` (runs via `@shelf/database`)
2. **New Features**: Create in `apps/webapp/app/modules/` for business logic, `apps/webapp/app/routes/` for pages
3. **Component Updates**: Follow existing patterns in `apps/webapp/app/components/`
4. **Testing**: Write unit tests for utilities  
   Follow the testing conventions outlined in the Writing & Organizing Tests section to ensure consistent, behavior-driven testing and minimal mocking.
5. **Pre-commit**: Always run `pnpm webapp:validate` to ensure code quality

## Right-Sizing Execution Effort

Match the weight of the process to the size of the change. For a **trivial,
fully-understood mechanical edit** — move a function to a `*.server` module, fix
an import path, rename a symbol, a one-line guard swap — just make the edit
directly with the file tools and run only the one relevant test if needed. Do
**not** spin up a subagent, review loop, or `validate` for it: the
orchestration overhead (re-reading files, running the whole suite, writing a
report) can turn a 30-second edit into many minutes. Reserve subagent-driven
execution and full review loops for **substantial** work — new modules,
multi-file features, or anything genuinely needing an independent review.

## Git and Version control

- **NEVER stage (`git add`) or commit files automatically.** Only stage or commit when the user explicitly asks you to do so.
- Always use Conventional Commits spec when making commits and opening PRs: https://www.conventionalcommits.org/en/v1.0.0/
- use descriptive commit messages that capture the full scope of the changes
- **IMPORTANT: Each line in the commit message body must be ≤ 100 characters**
  - Wrap long lines to stay within the limit
  - This is enforced by commitlint pre-commit hook
  - Subject line can be longer, only body lines are restricted
- dont add 🤖 Generated with [Claude Code](https://claude.ai code) & Co-Authored-By: Claude <noreply@anthropic.com>" because it clutters the commits
- Include test readability and mock discipline in PR reviews. Overly mocked or verbose tests should be refactored before merge.

### Opening a pull request

Follow the process in [CONTRIBUTING.md](./CONTRIBUTING.md#the-pull-request-process):

- Open every PR as a **draft** (`gh pr create --draft`), with a description of what the change does, why, and how it was tested.
- Do **not** mark it ready (`gh pr ready`) or request a review until every item in "Get it ready" is done: CI green, CodeRabbit has reviewed the latest commit, every CodeRabbit thread fixed or answered and resolved, branch up to date with `main` and free of conflicts, and (for team members) `/pr-review` run with its must-fix and should-fix findings fixed.
- After review feedback: fix or answer each comment, resolve the threads you fixed, and leave a reviewer's thread open when you replied with a question or a disagreement. CodeRabbit threads are always resolved once fixed or answered. Go through "Get it ready" again for the new commits, then re-request the review. A push alone does not put the PR back in the review queue.

## Rule Improvement Triggers

- New code patterns not covered by existing rules
- Repeated similar implementations across files
- Common error patterns that could be prevented
- New libraries or tools being used consistently
- Emerging best practices in the codebase

# Analysis Process:

- Compare new code with existing rules
- Identify patterns that should be standardized
- Look for references to external documentation
- Check for consistent error handling patterns
- Monitor test patterns and coverage

# Rule Updates:

- **Add New Rules When:**

  - A new technology/pattern is used in 3+ files
  - Common bugs could be prevented by a rule
  - Code reviews repeatedly mention the same feedback
  - New security or performance patterns emerge

- **Modify Existing Rules When:**

  - Better examples exist in the codebase
  - Additional edge cases are discovered
  - Related rules have been updated
  - Implementation details have changed

- **Example Pattern Recognition:**

  ```typescript
  // If you see repeated patterns like:
  const data = await prisma.user.findMany({
    select: { id: true, email: true },
    where: { status: "ACTIVE" },
  });

  // Consider adding to the files
  // - Standard select fields
  // - Common where conditions
  // - Performance optimization patterns
  ```

- **Rule Quality Checks:**
- Rules should be actionable and specific
- Examples should come from actual code
- References should be up to date
- Patterns should be consistently enforced

## Continuous Improvement:

- Monitor code review comments
- Track common development questions
- Update rules after major refactors
- Add links to relevant documentation
- Cross-reference related rules

## Rule Deprecation

- Mark outdated patterns as deprecated
- Remove rules that no longer apply
- Update references to deprecated rules
- Document migration paths for old patterns

## Documentation Updates:

- Keep examples synchronized with code
- Update references to external docs
- Maintain links between related rules
- Document breaking changes

- When you write any knowledgebase articles or documentation always provide the content in markdown
