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
 * "react-router" by name or through a namespace import, and any
 * `<object>.redirect(...)` (Hono's `c.redirect`).
 *
 * A destination passes when it is one of:
 * - a string literal, or a template or `+` join that starts with a fixed path
 *   segment (`/locations/${id}/assets`, `"/login?email=" + encoded`);
 * - a call to `safeRedirect` imported from `~/utils/http.server`, whose
 *   fallback, when given, passes too;
 * - a `const` whose value passes, or an imported constant named in
 *   SCREAMING_SNAKE_CASE (a path constant);
 * - a field read off an imported or module-level SCREAMING_SNAKE_CASE
 *   constant (`ROLE_POLICIES[role].ui.landing`);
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
 *
 * The react-router redirects must be called directly. Any other use of the
 * import (`const go = redirect`, `redirect.call(...)`, passing it as an
 * argument, `const { redirect } = router`) is reported, because the
 * destination of the eventual call cannot be read. `vi.mocked(redirect)` in a
 * test is the one allowed reference.
 */

/** The "react-router" exports that send the browser to a destination. */
const ROUTER_REDIRECTS = new Set(["redirect", "redirectDocument", "replace"]);

/** A name written as a constant: `MFA_CHALLENGE_PATH`, `EXPIRED_REDIRECT`. */
const CONSTANT_NAME = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/;

/**
 * A fixed start that keeps a path on this origin: one leading slash, then a
 * letter, digit, `_` or `-`. Browsers read `//host` and `/\host` as a host,
 * and URL parsers strip a tab or newline, so `/\t` followed by `/host` is one
 * too. `/` alone is not a fixed segment either.
 */
const LOCAL_PATH_START = /^\/[A-Za-z0-9_-]/;

/** The module that exports `safeRedirect`, by alias or by relative path. */
const SAFE_REDIRECT_MODULE = /^(~|\.{1,2}(\/.*)?)\/utils\/http\.server$/;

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

/**
 * Whether `callee` is the shared `safeRedirect`, under any local name: an
 * import of that export from `~/utils/http.server` (or a relative path to
 * it). A function that merely carries the name does not count.
 *
 * @param {any} callee
 * @param {any} scope
 * @returns {boolean}
 */
function isSafeRedirectHelper(callee, scope) {
  if (callee.type !== "Identifier") return false;
  const variable = findVariable(scope, callee.name);
  const def = variable?.defs.length === 1 ? variable.defs[0] : null;
  return (
    def?.type === "ImportBinding" &&
    def.node.type === "ImportSpecifier" &&
    def.node.imported.name === "safeRedirect" &&
    SAFE_REDIRECT_MODULE.test(String(def.parent.source.value))
  );
}

/**
 * Whether a reference to an imported react-router redirect is anything other
 * than a direct call. A type query and `vi.mocked(redirect)` are not calls
 * and are left alone.
 *
 * @param {any} identifier - The referencing Identifier node
 * @returns {boolean}
 */
function isIndirectUse(identifier) {
  const parent = identifier.parent;
  if (parent.type === "TSTypeQuery") return false;
  if (parent.type !== "CallExpression") return true;
  if (parent.callee === identifier) return false;
  const callee = parent.callee;
  return !(
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "vi" &&
    callee.property.name === "mocked"
  );
}

/**
 * Whether a reference to a react-router namespace import can reach one of
 * its redirects without a direct `ns.redirect(...)` call. Every use counts
 * (copied, destructured, passed, returned, a computed member, a redirect
 * member read but not called) except the three that cannot: a type position,
 * a JSX member (`<ns.Form>`), and a plain member that is not a redirect
 * (`ns.data`).
 *
 * @param {any} identifier - The referencing Identifier node
 * @returns {boolean}
 */
function isIndirectNamespaceUse(identifier) {
  const parent = identifier.parent;
  if (
    parent.type === "TSQualifiedName" ||
    parent.type === "TSTypeQuery" ||
    parent.type === "JSXMemberExpression"
  ) {
    return false;
  }
  if (parent.type !== "MemberExpression" || parent.object !== identifier) {
    return true;
  }
  if (parent.computed) return true;
  if (!ROUTER_REDIRECTS.has(parent.property.name)) return false;
  const call = parent.parent;
  return !(call.type === "CallExpression" && call.callee === parent);
}

/**
 * The "react-router" import specifier `identifier` is bound to in `scope`,
 * or null when it is bound to anything else (a parameter, a local, another
 * module's export).
 *
 * @param {any} identifier
 * @param {any} scope
 * @returns {any | null}
 */
function routerSpecifier(identifier, scope) {
  const variable = findVariable(scope, identifier.name);
  const def = variable?.defs.length === 1 ? variable.defs[0] : null;
  return def?.type === "ImportBinding" &&
    def.parent.source.value === "react-router"
    ? def.node
    : null;
}

/**
 * Whether an import specifier names one of the react-router redirects.
 *
 * @param {any | null} specifier
 * @returns {boolean}
 */
function isRouterRedirectImport(specifier) {
  return (
    specifier?.type === "ImportSpecifier" &&
    ROUTER_REDIRECTS.has(specifier.imported.name)
  );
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
      indirectRedirect:
        "Call this react-router redirect directly (`redirect(destination)`), so its destination can be " +
        "checked. Through an alias, `.call`/`.apply` or as a passed function, the destination is not read.",
    },
    schema: [],
  },

  create(context) {
    const sourceCode = context.sourceCode ?? context.getSourceCode();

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
          if (root.type !== "Identifier" || !CONSTANT_NAME.test(root.name)) {
            return false;
          }
          // The name alone is not enough: a `const QUERY` inside an action
          // can hold the request. An import or a module-level const is
          // evaluated outside any request.
          const variable = findVariable(scope, root.name);
          const def = variable?.defs.length === 1 ? variable.defs[0] : null;
          return (
            def?.type === "ImportBinding" ||
            (def?.type === "Variable" &&
              def.parent?.kind === "const" &&
              variable.scope.type === "module")
          );
        }

        case "CallExpression":
          // `safeRedirect(to, fallback)` returns the fallback unchecked, so
          // the fallback has to pass as well. A spread hides which argument
          // is the fallback, so a call with one is not vouched for.
          return (
            isSafeRedirectHelper(node.callee, scope) &&
            !node.arguments.some(
              (argument) => argument.type === "SpreadElement"
            ) &&
            (node.arguments.length < 2 ||
              isSafeDestination(node.arguments[1], scope, hops))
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
          const isRedirectImport =
            specifier.type === "ImportSpecifier" &&
            ROUTER_REDIRECTS.has(specifier.imported.name);
          const isNamespace = specifier.type === "ImportNamespaceSpecifier";
          if (!isRedirectImport && !isNamespace) continue;

          // Every use of the binding must be a direct call, or the
          // destination of the eventual call is out of this rule's sight.
          const declared = sourceCode.getDeclaredVariables
            ? sourceCode.getDeclaredVariables(specifier)
            : context.getDeclaredVariables(specifier);
          for (const variable of declared) {
            for (const { identifier } of variable.references) {
              const indirect = isRedirectImport
                ? isIndirectUse(identifier)
                : isIndirectNamespaceUse(identifier);
              if (indirect) {
                context.report({
                  node: identifier,
                  messageId: "indirectRedirect",
                });
              }
            }
          }
        }
      },

      CallExpression(node) {
        const callee = node.callee;
        const memberName =
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.property.type === "Identifier"
            ? callee.property.name
            : null;
        // Cheap exit before any scope lookup: most calls are neither.
        if (
          callee.type !== "Identifier" &&
          (memberName === null || !ROUTER_REDIRECTS.has(memberName))
        ) {
          return;
        }

        const scope = sourceCode.getScope
          ? sourceCode.getScope(node)
          : context.getScope();

        // The callee is resolved to its binding, so a parameter or local
        // that shadows the import is not taken for it.
        const isRouterRedirect =
          callee.type === "Identifier" &&
          isRouterRedirectImport(routerSpecifier(callee, scope));
        // `.redirect(...)` on any object; `.replace` and `.redirectDocument`
        // only on a react-router namespace (`"a".replace(...)` is a string).
        const isMemberRedirect =
          memberName === "redirect" ||
          (memberName !== null &&
            callee.object.type === "Identifier" &&
            routerSpecifier(callee.object, scope)?.type ===
              "ImportNamespaceSpecifier");
        if (!isRouterRedirect && !isMemberRedirect) return;

        const destination = node.arguments[0];
        // A spread destination cannot be read, so it is reported like any
        // other value the rule cannot vouch for.
        if (!destination) return;

        if (!isSafeDestination(destination, scope, MAX_CONST_HOPS)) {
          context.report({ node: destination, messageId: "unsafeRedirect" });
        }
      },
    };
  },
};
