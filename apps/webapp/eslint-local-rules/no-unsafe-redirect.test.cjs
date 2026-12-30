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
const indirect = { messageId: "indirectRedirect" };

/**
 * Prefixes `code` with the imports a route has: the checked "react-router"
 * calls and the shared `safeRedirect`.
 */
const withImport = (code) =>
  `import { redirect, redirectDocument, replace } from "react-router";\n` +
  `import { safeRedirect } from "~/utils/http.server";\n${code}`;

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
    // A field read off a constant table that is imported, or module-level.
    withImport(
      'import { ROLE_POLICIES } from "~/utils/permissions/role-access"; redirect(ROLE_POLICIES[resolveRole(roles)].ui.landing)'
    ),
    withImport(
      'const PATHS = { home: "/assets" }; function loader() { return redirect(PATHS.home); }'
    ),
    // A fallback that passes.
    withImport('redirect(safeRedirect(redirectTo, "/assets"))'),
    // Every branch passes.
    withImport('redirect(isNew ? "/assets/new" : `/assets/${id}`)'),
    withImport('redirect(safeRedirect(next) ?? "/assets")'),
    // A parameter that shadows the import is not the import, called or not.
    withImport("function run(replace, value) { return replace(value); }"),
    'import * as router from "react-router"; function run(router, value) { return router.replace(value); }',
    // A test asserting on the mocked import is not a way to call it.
    withImport('expect(vi.mocked(redirect)).toHaveBeenCalledWith("/assets")'),
    // A local that shadows the import is not the import.
    withImport(
      "function build() { const redirect = new Response(null); return wrap(redirect); }"
    ),
    // Other members of a namespace import are left alone.
    'import * as router from "react-router"; const body = router.data({ ok: true })',
    // A namespace import, with a fixed path.
    'import * as router from "react-router"; router.replace("/assets")',
    // `.replace` on anything else is not a redirect.
    'import * as router from "react-router"; title.replace(a, b)',
    // Hono's `c.redirect`, with a checked value.
    'import { safeRedirect } from "~/utils/http.server"; c.redirect(safeRedirect(redirectUrl), 301)',
    // The shared helper under another name, or by a relative path.
    'import { redirect } from "react-router"; import { safeRedirect as checked } from "~/utils/http.server"; redirect(checked(next))',
    'import { redirect } from "react-router"; import { safeRedirect } from "../utils/http.server"; redirect(safeRedirect(next))',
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
    // `safeRedirect` hands back its fallback unchecked.
    {
      code: withImport("redirect(safeRedirect(next, fallback))"),
      errors: [error],
    },
    {
      code: withImport(
        "function action() { const to = safeRedirect(next, params.next); return redirect(to); }"
      ),
      errors: [error],
    },
    // A function that only carries the helper's name is not the helper.
    {
      code: 'import { redirect } from "react-router"; const safeRedirect = (to) => to; redirect(safeRedirect(next))',
      errors: [error],
    },
    {
      code: 'import { redirect } from "react-router"; import { safeRedirect } from "./my-own"; redirect(safeRedirect(next))',
      errors: [error],
    },
    {
      code: withImport(
        "function action(safeRedirect) { return redirect(safeRedirect(next)); }"
      ),
      errors: [error],
    },
    // A spread into the helper hides which argument is the fallback.
    {
      code: withImport("redirect(safeRedirect(...args))"),
      errors: [error],
    },
    {
      code: withImport('redirect(safeRedirect(...args, "/assets"))'),
      errors: [error],
    },
    // A spread cannot be read.
    { code: withImport("redirect(...args)"), errors: [error] },
    // A constant-looking name declared inside a function can hold the request.
    {
      code: withImport(
        "function action() { const QUERY = Object.fromEntries(new URL(request.url).searchParams); return redirect(QUERY.next); }"
      ),
      errors: [error],
    },
    // A constant table that is not declared anywhere in the file.
    { code: withImport("redirect(UNKNOWN_TABLE.landing)"), errors: [error] },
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
    // Any use of the import other than a direct call hides the destination.
    {
      code: withImport("const go = redirect; go(next)"),
      errors: [indirect],
    },
    { code: withImport("redirect.call(null, next)"), errors: [indirect] },
    {
      code: withImport("Reflect.apply(redirect, null, [next])"),
      errors: [indirect],
    },
    { code: withImport("(0, redirect)(next)"), errors: [indirect] },
    { code: withImport("run(replace, next)"), errors: [indirect] },
    {
      code: 'import * as router from "react-router"; const r = router; r.redirectDocument(next)',
      errors: [indirect],
    },
    {
      code: 'import * as router from "react-router"; const { redirect } = router; redirect(next)',
      errors: [indirect],
    },
    {
      code: 'import * as router from "react-router"; const go = router.replace; go(next)',
      errors: [indirect],
    },
    {
      code: 'import * as router from "react-router"; router["redirect"](next)',
      errors: [indirect],
    },
    // URL parsers strip a tab or newline, so "/\t" + "/host" is "//host".
    { code: withImport("redirect(`/\\t${next}`)"), errors: [error] },
    { code: withImport('redirect("/\\t" + next)'), errors: [error] },
    { code: withImport("redirect(`/\\n${next}`)"), errors: [error] },
    { code: withImport('redirect("/\\r" + next)'), errors: [error] },
    // The import is found from inside a nested function.
    {
      code: withImport(
        "function outer() { return function inner() { return redirect(next); }; }"
      ),
      errors: [error],
    },
    // A namespace import handed onward takes its redirects out of sight.
    {
      code: 'import * as router from "react-router"; const run = (ns) => ns.replace(next); run(router)',
      errors: [indirect],
    },
    {
      code: 'import * as router from "react-router"; let r; r = router; r.redirectDocument(next)',
      errors: [indirect],
    },
    {
      code: 'import * as router from "react-router"; function get() { return router; } get().replace(next)',
      errors: [indirect],
    },
    // A namespace import covers all three.
    {
      code: 'import * as router from "react-router"; router.redirect(url)',
      errors: [error],
    },
    {
      code: 'import * as router from "react-router"; router.replace(url)',
      errors: [error],
    },
    {
      code: 'import * as router from "react-router"; router.redirectDocument(url)',
      errors: [error],
    },
    // Hono's `c.redirect`.
    { code: "c.redirect(location)", errors: [error] },
  ],
});
