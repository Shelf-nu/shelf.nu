/**
 * RuleTester coverage for `no-unsafe-redirect`.
 *
 * Run via the normal webapp test runner: `pnpm webapp:test -- --run
 * eslint-local-rules/no-unsafe-redirect.test.cjs`.
 *
 * @see {@link file://./no-unsafe-redirect.cjs}
 */

const { RuleTester } = require("eslint");
const rule = require("./no-unsafe-redirect.cjs");

const ruleTester = new RuleTester({
  parserOptions: { ecmaVersion: 2022, sourceType: "module" },
});

const error = { messageId: "unsafeRedirect" };

/** Prefixes `code` with the import that makes `redirect` a checked call. */
const withImport = (code) =>
  `import { redirect, redirectDocument, replace } from "react-router";\n${code}`;

ruleTester.run("no-unsafe-redirect", rule, {
  valid: [
    // A fixed path.
    withImport('redirect("/assets")'),
    // A template that starts with a fixed path segment.
    withImport("redirect(`/locations/${locationId}/assets`)"),
    withImport("redirect(`/assets`)"),
    // The checked value.
    withImport("redirect(safeRedirect(redirectTo, `/locations/${id}/kits`))"),
    // A const that holds a checked value, or a fixed path.
    withImport(
      "function action() { const to = safeRedirect(redirectTo); return redirect(to, { headers }); }"
    ),
    withImport('const LOGIN = "/login"; redirect(LOGIN)'),
    // A const pointing at another const is followed.
    withImport("const a = `/kits/${id}`; const b = a; redirect(b)"),
    // An imported constant is trusted by its name.
    withImport(
      'import { MFA_CHALLENGE_PATH } from "~/utils/mfa"; redirect(MFA_CHALLENGE_PATH)'
    ),
    // A `+` join that starts with a fixed path segment.
    withImport('redirect("/forgot-password?email=" + encodeURIComponent(e))'),
    // A field read off a constant table.
    withImport("redirect(ROLE_POLICIES[resolveRole(roles)].ui.landing)"),
    // Every branch passes.
    withImport('redirect(isNew ? "/assets/new" : `/assets/${id}`)'),
    withImport('redirect(safeRedirect(next) ?? "/assets")'),
    // Hono's `c.redirect`, with a checked value.
    "c.redirect(safeRedirect(redirectUrl), 301)",
    // A `redirect` that is not React Router's is not checked.
    "redirect(anything)",
    'import { redirect } from "./my-own"; redirect(anything)',
    // Other calls are not checked.
    withImport("navigate(redirectTo)"),
  ],
  invalid: [
    // A value straight from the request.
    { code: withImport("redirect(redirectTo)"), errors: [error] },
    {
      code: withImport(
        "function action() { const { redirectTo } = parseData(formData, schema); return redirect(redirectTo); }"
      ),
      errors: [error],
    },
    // A path taken from a header can still name another host.
    {
      code: withImport("redirect(new URL(referer).pathname)"),
      errors: [error],
    },
    // A reassigned variable cannot be vouched for.
    {
      code: withImport(
        'let to = "/assets"; to = new URL(referer).pathname; redirect(to)'
      ),
      errors: [error],
    },
    // "/" alone is not a fixed segment: the value may start with a slash.
    { code: withImport("redirect(`/${next}`)"), errors: [error] },
    { code: withImport("redirect(`${base}/assets`)"), errors: [error] },
    // A `+` join that starts with the value, or with "/" alone.
    { code: withImport('redirect(next + "?saved=1")'), errors: [error] },
    { code: withImport('redirect("/" + next)'), errors: [error] },
    // A function parameter, a property, a helper's return value.
    {
      code: withImport("function go(to) { return redirect(to); }"),
      errors: [error],
    },
    { code: withImport("redirect(target.location)"), errors: [error] },
    { code: withImport("redirect(buildUrl(id))"), errors: [error] },
    // One unchecked branch is enough.
    {
      code: withImport('redirect(redirectTo ?? "/assets")'),
      errors: [error],
    },
    {
      code: withImport('redirect(ok ? "/assets" : redirectTo)'),
      errors: [error],
    },
    // An imported value that is not named as a constant.
    {
      code: withImport('import { next } from "./x"; redirect(next)'),
      errors: [error],
    },
    // The other React Router redirects, and a renamed import.
    { code: withImport("redirectDocument(url)"), errors: [error] },
    { code: withImport("replace(url)"), errors: [error] },
    {
      code: 'import { redirect as go } from "react-router"; go(url)',
      errors: [error],
    },
    // Hono's `c.redirect`.
    { code: "c.redirect(location)", errors: [error] },
  ],
});
