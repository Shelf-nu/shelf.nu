/**
 * ESLint rule: a redirect may only go to a destination the code can vouch for.
 *
 * `redirect()` takes any string, so a destination read from the request (a
 * form field, a query param, a header) type-checks and passes every test
 * while sending a signed-in user to whatever site the request names.
 * `safeRedirect` (`~/utils/http.server`) is the check for such a value, and
 * this rule makes skipping it a lint error.
 *
 * Checked calls: `redirect`, `redirectDocument` and `replace` imported from
 * "react-router", and any `<object>.redirect(...)` (Hono's `c.redirect`).
 *
 * A destination passes when it is one of:
 * - a string literal, or a template or `+` join that starts with a fixed path
 *   segment (`/locations/${id}/assets`, `"/login?email=" + encoded`);
 * - a `safeRedirect(...)` call;
 * - a `const` whose value passes, or a constant named in SCREAMING_SNAKE_CASE
 *   (an imported path constant), or a field read off such a constant
 *   (`ROLE_POLICIES[role].ui.landing`);
 * - a ternary, `??` or `||` whose every branch passes.
 *
 * ❌ Bad:
 * return redirect(redirectTo);
 * return redirect(new URL(referer).pathname);
 * return redirect(`/${next}`);
 *
 * ✅ Good:
 * return redirect(safeRedirect(redirectTo, `/locations/${locationId}/assets`));
 * return redirect(`/locations/${locationId}/assets`);
 *
 * ✅ Good, the destination is deliberately another site, or is built by code
 * the rule cannot read. Say why:
 * // eslint-disable-next-line local-rules/no-unsafe-redirect -- why: <reason>
 * return redirect(stripeCheckoutUrl);
 *
 * The rule reads the shape of the argument, not where a value came from. A
 * destination returned by a helper or read off an object is reported because
 * it cannot be vouched for here, not because it is known to be unsafe.
 */

/** The "react-router" exports that send the browser to a destination. */
const ROUTER_REDIRECTS = new Set(["redirect", "redirectDocument", "replace"]);

/** A name written as a constant: `MFA_CHALLENGE_PATH`, `EXPIRED_REDIRECT`. */
const CONSTANT_NAME = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/;

/**
 * A path that stays on this origin: one leading slash, then anything but a
 * second slash or a backslash (browsers read `//host` and `/\host` as a host).
 */
const LOCAL_PATH_START = /^\/(?![/\\])/;

/** How many `const` hops are followed before giving up on a destination. */
const MAX_CONST_HOPS = 5;

/**
 * Strips TypeScript wrappers that do not change the value (`x as string`,
 * `x!`, `x satisfies T`).
 *
 * @param {any} node
 * @returns {any}
 */
function unwrap(node) {
  let current = node;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSTypeAssertion")
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * Finds the variable an identifier refers to, searching outwards from `scope`.
 *
 * @param {any} scope
 * @param {string} name
 * @returns {any | null}
 */
function findVariable(scope, name) {
  for (let current = scope; current; current = current.upper) {
    const variable = current.set.get(name);
    if (variable) return variable;
  }
  return null;
}

module.exports = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require redirect destinations to be fixed paths or to pass through safeRedirect",
      category: "Security",
      recommended: true,
    },
    messages: {
      unsafeRedirect:
        "This redirect destination cannot be vouched for. Pass it through `safeRedirect(value, fallback)` " +
        "from ~/utils/http.server, or use a fixed path. If it is deliberately another site, or built by " +
        "code that already checks it, disable this rule on the line with a `-- why:` reason.",
    },
    schema: [],
  },

  create(context) {
    const sourceCode = context.sourceCode ?? context.getSourceCode();

    /** Local names of the checked "react-router" imports in this file. */
    const routerRedirectNames = new Set();

    /**
     * Whether `node` is a destination the rule can vouch for.
     *
     * @param {any} rawNode - The argument, or a `const` initializer behind it
     * @param {any} scope - The scope the redirect call sits in
     * @param {number} hops - `const` hops left
     * @returns {boolean}
     */
    function isSafeDestination(rawNode, scope, hops) {
      const node = unwrap(rawNode);
      if (!node) return false;

      switch (node.type) {
        case "Literal":
          return typeof node.value === "string";

        case "TemplateLiteral": {
          if (node.expressions.length === 0) return true;
          const start = node.quasis[0].value.cooked ?? "";
          // "/" alone is not a fixed segment: `/${next}` becomes "//host".
          return start.length > 1 && LOCAL_PATH_START.test(start);
        }

        case "BinaryExpression": {
          // "/forgot-password?email=" + encodeURIComponent(email)
          if (node.operator !== "+") return false;
          let first = node;
          while (first.type === "BinaryExpression" && first.operator === "+") {
            first = unwrap(first.left);
          }
          return (
            first.type === "Literal" &&
            typeof first.value === "string" &&
            first.value.length > 1 &&
            LOCAL_PATH_START.test(first.value)
          );
        }

        case "MemberExpression": {
          // A field of a constant table: ROLE_POLICIES[role].ui.landing
          let root = node;
          while (root.type === "MemberExpression") root = unwrap(root.object);
          return root.type === "Identifier" && CONSTANT_NAME.test(root.name);
        }

        case "CallExpression":
          return (
            node.callee.type === "Identifier" &&
            node.callee.name === "safeRedirect"
          );

        case "ConditionalExpression":
          return (
            isSafeDestination(node.consequent, scope, hops) &&
            isSafeDestination(node.alternate, scope, hops)
          );

        case "LogicalExpression":
          return (
            isSafeDestination(node.left, scope, hops) &&
            isSafeDestination(node.right, scope, hops)
          );

        case "Identifier": {
          const variable = findVariable(scope, node.name);
          const def = variable?.defs.length === 1 ? variable.defs[0] : null;

          if (
            def?.type === "Variable" &&
            def.parent?.kind === "const" &&
            def.node.id.type === "Identifier" &&
            hops > 0
          ) {
            return isSafeDestination(def.node.init, variable.scope, hops - 1);
          }
          // An imported constant cannot be read here; its name is the signal.
          if (def?.type === "ImportBinding") {
            return CONSTANT_NAME.test(node.name);
          }
          return false;
        }

        default:
          return false;
      }
    }

    return {
      ImportDeclaration(node) {
        if (node.source.value !== "react-router") return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            ROUTER_REDIRECTS.has(specifier.imported.name)
          ) {
            routerRedirectNames.add(specifier.local.name);
          }
        }
      },

      CallExpression(node) {
        const callee = node.callee;
        const isRouterRedirect =
          callee.type === "Identifier" && routerRedirectNames.has(callee.name);
        const isMemberRedirect =
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.property.type === "Identifier" &&
          callee.property.name === "redirect";
        if (!isRouterRedirect && !isMemberRedirect) return;

        const destination = node.arguments[0];
        if (!destination || destination.type === "SpreadElement") return;

        const scope = sourceCode.getScope
          ? sourceCode.getScope(node)
          : context.getScope();
        if (!isSafeDestination(destination, scope, MAX_CONST_HOPS)) {
          context.report({ node: destination, messageId: "unsafeRedirect" });
        }
      },
    };
  },
};
