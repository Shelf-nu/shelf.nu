# Custom ESLint Rules

This directory contains custom ESLint rules for the Shelf project.

## Rules

### `require-satisfies-on-nested-prisma-selects`

**Purpose**: Enforce type safety for all Prisma selects/includes in `getUserByID` calls.

**Problem**: TypeScript's generic constraints (`T extends Prisma.UserSelect`) don't perform strict property checking on wrapper functions. This means invalid field names in selects won't be caught at compile time, even for flat (non-nested) fields.

**Solution**: This rule requires developers to use the `satisfies` operator when calling `getUserByID` with any select or include. This forces TypeScript to validate all field names before type inference.

#### Examples

❌ **Bad** (will cause ESLint error):

```typescript
// Flat fields - TypeScript won't catch invalid fields without satisfies
const user = await getUserByID(id, {
  select: {
    id: true,
    invalidField: true, // TypeScript won't catch this!
  },
});

// Nested fields - also not validated
const user = await getUserByID(id, {
  select: {
    id: true,
    qrCodes: {
      select: {
        id: true,
        invalidField: true, // TypeScript won't catch this either!
      },
    },
  },
});
```

✅ **Good** (passes ESLint and TypeScript validates all fields):

```typescript
// Flat fields with satisfies
const user = await getUserByID(id, {
  select: {
    id: true,
    invalidField: true, // TypeScript ERROR! Field doesn't exist ✓
  },
} satisfies Prisma.UserSelect);

// Nested fields with satisfies
const user = await getUserByID(id, {
  select: {
    id: true,
    qrCodes: {
      select: {
        id: true,
        invalidField: true, // TypeScript ERROR! Field doesn't exist ✓
      },
    },
  },
} satisfies Prisma.UserSelect);
```

#### When does the rule trigger?

The rule triggers when:

1. The function called is `getUserByID`
2. It has a second argument with `select` or `include` property

**All** selects and includes must use `satisfies`, whether flat or nested.

#### Accepted patterns

The rule accepts:

- `satisfies Prisma.UserSelect`
- `satisfies Prisma.UserInclude`
- `satisfies Prisma.UserFindUniqueArgs`
- `as const satisfies Prisma.UserSelect`

### `require-deleted-at-check-on-custom-field-queries`

**Purpose**: Ensure all CustomField queries filter out soft-deleted fields.

**Problem**: CustomField uses soft delete (deletedAt field). Developers might forget to filter out soft-deleted fields, causing deleted fields to appear in queries.

**Solution**: This rule requires all `db.customField` or `tx.customField` queries to include `deletedAt` in the where clause.

#### Examples

❌ **Bad** (will cause ESLint error):

```typescript
// Missing deletedAt filter
const fields = await db.customField.findMany({
  where: { organizationId },
});

// No where clause at all
const count = await db.customField.count();

// Ternary with missing deletedAt in one branch
const fields = await db.customField.findMany({
  where: selectAll ? { organizationId, deletedAt: null } : { id: { in: ids } }, // ❌ Missing deletedAt!
});
```

✅ **Good** (passes ESLint):

```typescript
// Filtering for active (non-deleted) fields
const fields = await db.customField.findMany({
  where: { organizationId, deletedAt: null },
});

// Querying for deleted fields
const deleted = await db.customField.findMany({
  where: { organizationId, deletedAt: { not: null } },
});

// In transactions
const field = await tx.customField.findFirst({
  where: { id, organizationId, deletedAt: null },
});

// Ternary with deletedAt in both branches
const fields = await db.customField.findMany({
  where: selectAll
    ? { organizationId, deletedAt: null }
    : { id: { in: ids }, deletedAt: null }, // ✅ Both branches have deletedAt
});
```

#### When does the rule trigger?

The rule triggers when:

1. Calling query methods on `db.customField` or `tx.customField`
2. Query methods: `findMany`, `findFirst`, `findUnique`, `findUniqueOrThrow`, `findFirstOrThrow`, `count`, `aggregate`
3. The `where` clause doesn't include a `deletedAt` filter
4. **Ternary operators**: Both branches of a ternary expression are checked independently

### `require-archived-at-check-on-asset-queries`

**Purpose**: Make every Asset read say which side of the archive it wants.

**Problem**: Archived assets (issue #382) are out of service: hidden from lists, counts, pickers and snapshot reports, and refused by bookings, kits and custody. A query that forgets the filter quietly counts or offers them again, and nothing notices: typecheck passes and the result is still a valid list.

**Solution**: Every `<client>.asset.findMany / findFirst / findUnique / count / aggregate / groupBy` (and the `OrThrow` variants) with a literal `where` must name `archivedAt`. Covers `db`, `tx` and any other client identifier.

#### Examples

❌ **Bad**:

```typescript
const assets = await db.asset.findMany({ where: { organizationId } });
const total = await db.asset.count();
```

✅ **Good**:

```typescript
// Active assets, the default everywhere
db.asset.findMany({ where: { organizationId, archivedAt: null } });

// Deliberately archived ones
db.asset.findMany({ where: { organizationId, archivedAt: { not: null } } });

// The query must reach archived assets too: say why
// eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: the asset's own detail page shows archived assets with a badge
db.asset.findFirst({ where: { id, organizationId } });
```

**Reach archived on purpose when** the surface shows assets that are already part of a record or a physical label: the asset's own pages, a booking that holds it, a location or kit page, audits, QR/barcode scan resolution and history reports. Also guards that read the archive state, and ID allocation (sequential ids must count archived rows).

**Not checked**: a `where` built elsewhere (a variable or a helper such as `getAssetsWhereInput`, which applies the view itself), spreads inside the literal, and writes (the archived freeze in `updateAsset` and the bulk services guards those).

### `no-unsafe-redirect`

**Purpose**: A redirect may only go to a destination the code can vouch for.

**Problem**: `redirect()` takes any string. A destination read from the request (a form field, a query param, a header) type-checks and passes every test, while sending a signed-in user to whatever site the request names.

**Solution**: `redirect`, `redirectDocument` and `replace` from `react-router` (imported by name or through a namespace import), and any `<object>.redirect(...)` (Hono's `c.redirect`), must be given a destination that is one of:

- a string literal, or a template or `+` join that starts with a fixed path segment;
- a call to `safeRedirect` imported from `~/utils/http.server` (under any local name), whose fallback, when given, passes too;
- a `const` whose value passes, or an imported constant named in `SCREAMING_SNAKE_CASE`;
- a field read off an imported or module-level `SCREAMING_SNAKE_CASE` constant;
- a ternary, `??` or `||` whose every branch passes.

#### Examples

❌ **Bad**:

```typescript
return redirect(redirectTo);
return redirect(new URL(referer).pathname);
return redirect(`/${next}`); // `next` may start with a slash: "//host"
```

✅ **Good**:

```typescript
return redirect(safeRedirect(redirectTo, `/locations/${locationId}/assets`));
return redirect(`/locations/${locationId}/assets`);
return redirect(MFA_CHALLENGE_PATH);

// Deliberately another site, or built by code the rule cannot read: say why
// eslint-disable-next-line local-rules/no-unsafe-redirect -- why: Stripe's checkout URL, returned by the Stripe API
return redirect(stripeRedirectUrl);
```

**Not checked**: where a value came from. The rule reads the shape of the argument, so a destination returned by a helper or read off an object is reported because it cannot be vouched for at the call, not because it is known to be unsafe. A `let` and a spread argument are always reported: wrap the value in `safeRedirect` at the call. An imported constant is trusted by its name, because the rule reads one file at a time. A redirect sent another way (a hand-written `Location` or `X-Remix-Redirect` header) is not covered.

**Call the import directly.** Any other use of a `react-router` redirect import is reported too (`const go = redirect`, `redirect.call(...)`, passing it as an argument, `const { redirect } = router`), because the destination of the eventual call cannot be read. `vi.mocked(redirect)` in a test is allowed. A re-export (`export { redirect } from "react-router"`) and an aliased Hono `c.redirect` are not covered.

### `require-button-type`

**Purpose**: Enforce explicit `type` prop on all `<Button>` components rendering as native buttons.

**Problem**: The HTML spec defaults `<button>` to `type="submit"`, which can cause accidental form submissions when a button is inside a `<form>` without an explicit type.

**Solution**: This rule requires every `<Button>` to have an explicit `type` prop (`"button"`, `"submit"`, or `"reset"`) unless it renders as a non-button element.

#### Examples

❌ **Bad** (will cause ESLint error):

```tsx
<Button onClick={handler}>Cancel</Button>
<Button variant="secondary">Close</Button>
```

✅ **Good** (passes ESLint):

```tsx
<Button type="button" onClick={handler}>Cancel</Button>
<Button type="submit" disabled={disabled}>Save</Button>
<Button to="/home">Home</Button>           // Link button, no type needed
<Button as="a" href="mailto:...">Email</Button>  // Anchor element, no type needed
```

#### When does the rule skip checking?

The rule does NOT flag:

1. **Link buttons**: `<Button to="...">` (renders as `<Link>`, not `<button>`)
2. **Custom elements**: `<Button as="a">`, `<Button as="span">` (not a native button)
3. **Custom components**: `<Button as={SomeComponent}>` (not a native button)
4. **Spread props**: `<Button {...props}>` (can't statically verify)
5. **React Email buttons**: `Button` imported from `@react-email/components` (different component)

### `no-test-files-in-routes`

**Purpose**: Keep test files out of `app/routes/`.

**Problem**: Vite's dev-server warmup (`server.warmup.clientFiles` in `vite.config.ts`) pulls **every** file under `app/routes/` into the **client** module graph. A co-located test is not a route — `ignoredRouteFiles` in `app/routes.ts` excludes it from the route tree — but warmup does not care, so as soon as it imports a `*.server` module React Router fails the transform:

```
Pre-transform error: Server-only module referenced by client
  '~/modules/api/mobile-auth.server' imported by
  'app/routes/api+/mobile+/qr.claim.test.ts'
```

Route tests exist to test loaders/actions, so they essentially always import a `*.server` module — every co-located route test breaks `pnpm webapp:dev`. Typecheck, lint and the unit suite all pass, so `validate` and CI never catch it. This has regressed more than once.

**Solution**: Route tests live in `apps/webapp/test/routes-tests/`, mirroring the route path, and import the route via the `~/routes/...` alias.

#### Examples

❌ **Bad**:

```ts
// app/routes/api+/mobile+/qr.claim.test.ts
import { action } from "./qr.claim";
```

✅ **Good**:

```ts
// test/routes-tests/api+/mobile+/qr.claim.test.ts
import { action } from "~/routes/api+/mobile+/qr.claim";
```

The `*.test.server.ts` spelling is banned too — that infix only ever existed to dodge the warmup glob. The error message names the exact destination path to move the file to.

### `no-direct-role-checks`

**Purpose**: Every role decision goes through `@shelf/permissions`.

**Problem**: A role comparison decides for the roles it names and guesses for
the rest. A deny-list (`role === SELF_SERVICE || role === BASE`) treats any
other role as an admin; an allow-list (`roles.includes(ADMIN)`) treats it as
restricted. Both styles compile and pass tests, and they disagree silently as
soon as a role is added.

**Reports**: a role name (`"OWNER" | "ADMIN" | "SELF_SERVICE" | "BASE" |
"MANAGER"` or `OrganizationRoles.X`, including aliases) used as an
operand of `===`/`!==`/`==`/`!=`, a `case` test, an argument of
`.includes/.indexOf/.lastIndexOf/.has/.some` (or an element of the array they
are called on), the value of a Prisma `has`, an element of a Prisma
`hasSome/hasEvery/in/notIn/equals` array, or one of two or more role keys of an
object literal; and any `roles[0]`.

**Not reported**: role writes (`roles: [OrganizationRoles.OWNER]`,
`set: [newRole]`), role names as object values, types.

**Allowed files**: `packages/permissions/**`, parity files, tests, `test/`,
mocks, factories, fixtures, and the effective-access probes.

#### Examples

❌ **Bad**:

```ts
if (
  role === OrganizationRoles.SELF_SERVICE ||
  role === OrganizationRoles.BASE
) {
}
where: {
  roles: {
    hasSome: [OrganizationRoles.OWNER, OrganizationRoles.ADMIN];
  }
}
const label = organizationRolesMap[userOrg.roles[0]];
```

✅ **Good**:

```ts
if (!access.bookings.writeAll) {
}
where: {
  roles: {
    hasSome: rolesWhere((p) => p.notifications.orgBookingBroadcasts);
  }
}
const label = ROLE_LABELS[resolveRole(userOrg.roles)];
```

Also enforced in `apps/companion` (its flat config imports this file).

### `no-hand-coerced-numeric-transform`

**Purpose**: Keep hand-rolled numeric coercion out of zod `.transform()` callbacks.

**Problem**: `Number("")`, `Number("   ")` and `Number("0")` all return `0`, and `+""` is `0` too, so a bare coercion inside `.transform()` cannot tell an untouched form field from a deliberate zero. The truthiness guard usually wrapped around it only half helps: in `val ? +val : null` the string `"0"` is truthy so a real zero survives, and `""` is falsy so a missing value becomes null, but `"   "` is truthy as well and coerces to `0`. A field the operator only put spaces in is therefore stored as a deliberate zero, which is how a whitespace submission becomes a valuation of nothing.

**Solution**: `optionalNumberFromString()` and `requiredNumberFromString()` in `app/utils/zod-numeric.ts` decide blank vs zero on the **string**, before any coercion, and handle trimming and `NaN` along the way. Use them instead of coercing by hand.

#### Examples

❌ **Bad** (will cause ESLint error):

```ts
// Truthiness guard: a real 0 becomes null
valuation: z.string().optional().transform((val) => (val ? +val : null)),

// Bare coercion: "" and "0" are indistinguishable
maxOrganizations: z.string().transform((val) => +val),

// Same trap, other spellings
count: z.string().transform((val) => Number(val)),
limit: z.string().transform((val) => parseInt(val, 10)),
```

✅ **Good** (passes ESLint):

```ts
valuation: optionalNumberFromString({ blank: null }),
maxOrganizations: requiredNumberFromString({ fieldName: "Max organizations" }),
```

✅ **Also good** (no coercion, never flagged):

```ts
z.string().transform((val) => val === "on"); // checkbox field
z.string().transform((val) => val.trim()); // text field
z.coerce.number().transform((val) => (Number.isNaN(val) ? undefined : val)); // guard
```

#### When does the rule trigger?

The rule triggers when:

1. The call is `.transform(...)`, matched by property name only (a zod chain spans many lines and is assembled from helpers, so proving the receiver statically is what would make this rule brittle)
2. The first argument is an arrow function with an **expression body**
3. Its first parameter is a plain identifier
4. That parameter is coerced somewhere in the body by `+val`, `Number(val)`, `parseInt(val)`, `parseFloat(val)`, `Number.parseInt(val)` or `Number.parseFloat(val)`

The report lands on the coercion itself, not on the whole `.transform()` call, so the squiggle points at the thing to replace.

#### When does the rule skip checking?

The rule does NOT flag:

1. **Coercion outside a `.transform()`**: `Number(csvValue)` in `app/utils/import-update-diff.ts` compares CSV cells against stored values, which is a different job
2. **A different value**: `.transform((val) => Number(somethingElse))` coerces something the callback did not receive
3. **Guards**: `Number.isNaN(val)` and `Number.isFinite(val)` return a boolean and coerce nothing
4. **Function references**: `.transform(Number)`, `.transform(toNumber)` carry no body to read at the call site
5. **Block bodies**: `.transform((val) => { ... })` can branch, reassign and return from several places, so the rule bails rather than risk a false positive
6. **Destructured or rest parameters**: `.transform(({ val }) => ...)` has no single name to match a coercion against
7. **Nested callbacks**: an inner function can rebind the parameter name, so its body is not walked
8. **`app/utils/zod-numeric.ts`**: the helper module coerces on purpose, after its own blank check, so that one file is exempt while every caller stays covered

### `no-hardcoded-colors`

**Purpose**: Keep hand-typed colours out of Tailwind class strings, so every colour follows dark mode.

**Problem**: Colours switch between light and dark mode through the theme tokens in `tailwind.config.ts`, which read CSS variables set on `:root` (light) and `.dark` (dark). An arbitrary colour such as `bg-[#FFF8E1]` skips those variables and renders the same colour in both modes.

**Solution**: Use a theme token (gray, primary, error, warning, success, or the white surface). Printed and emailed surfaces keep fixed colours on purpose and are turned off for this rule in the allowlist override in `.eslintrc`: `app/emails/**`, `app/components/**/*-pdf.tsx` and `app/routes/_layout+/settings.emails.tsx` (its macOS title bar dots).

#### Examples

❌ **Bad**:

```tsx
<div className="border-[#FFE082] bg-[#FFF8E1]" />
<div className={tw("hover:text-[rgb(1,2,3)]", "!bg-[#364054]/70")} />
const PENDING_CLASSES = ["md:bg-[#FFF3E0]"];
```

✅ **Good**:

```tsx
<div className="border-warning-200 bg-warning-25" />
<div className="bg-[rgb(var(--color-gray-700))]" /> // a CSS variable follows the theme
```

#### When does the rule trigger?

1. The utility takes a colour: `bg`, `text`, `border` (and `border-t/r/b/l/x/y/s/e`), `ring`, `ring-offset`, `outline`, `fill`, `stroke`, `from`, `via`, `to`, `divide`, `decoration`, `accent`, `caret`, `placeholder`, `shadow`
2. Its arbitrary value starts with `#`, `rgb(`, `rgba(`, `hsl(`, `hsla(`, `hwb(`, `lab(`, `lch(`, `oklab(`, `oklch(`, `color-mix(` or `color(`, or `color:` followed by one of those, and contains no `var(`
3. Variant prefixes (`hover:`, `md:`, `[&_.x]:`), the `!` marker and an `/opacity` suffix are stripped first
4. The string sits in a JSX `class`/`className`/`*ClassName` attribute, in the arguments of `tw`, `cn`, `clsx`, `twMerge`, `twJoin`, `cva` or `classNames` (object keys and values included), or in a variable or object property whose name ends in `class`, `classes` or `className`

#### When does the rule skip checking?

1. **CSS variables**: `text-[color:var(--x)]`, `bg-[hsl(var(--sidebar))]`
2. **Non-colour values**: `w-[210mm]`, `text-[13px]`, `bg-[url(...)]`, `bg-[radial-gradient(...)]`
3. **Composite shadows**: `shadow-[0_1px_2px_rgba(16,24,40,0.05)]` starts with an offset; a faint black shadow reads the same on both backgrounds. `shadow-[#000]` alone is reported
4. **Strings passed to any other function**, and strings inside a nested function body
5. **Inline `style` colours**: not read by this rule, but they skip dark mode too, so use a class instead

## Development

To add new rules:

1. Create a new `.cjs` file in `eslint-local-rules/`
2. Export the rule using standard ESLint rule format
3. Add the rule to `eslint-local-rules/index.cjs`
4. Add the rule to `.eslintrc` rules section
5. Document the rule in this README
6. Restart your IDE or ESLint server for changes to take effect

## Why `.cjs` files?

This project uses ES modules (`"type": "module"` in `package.json`), but ESLint requires CommonJS modules. Files must use `.cjs` extension to be treated as CommonJS.
