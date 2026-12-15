/**
 * ESLint rule: no hand-typed colours in Tailwind class strings.
 *
 * Colours switch between light and dark mode through the theme tokens in
 * `tailwind.config.ts`, which read CSS variables set on `:root` (light) and
 * `.dark` (dark). A Tailwind arbitrary colour such as `bg-[#FFF8E1]` or
 * `text-[rgb(1,2,3)]` skips those variables, so it renders the same colour in
 * both modes.
 *
 * Reported: a class whose utility takes a colour (`bg`, `text`, `border` and
 * its sides, `ring`, `ring-offset`, `outline`, `fill`, `stroke`, `from`, `via`,
 * `to`, `divide`, `decoration`, `accent`, `caret`, `placeholder`, `shadow`) and
 * whose arbitrary value starts with `#`, `rgb(`, `rgba(`, `hsl(`, `hsla(`,
 * `hwb(`, `lab(`, `lch(`, `oklab(`, `oklch(`, `color-mix(` or `color(`, or a
 * `color:` hint followed by one of those. Variant prefixes (`hover:`, `md:`,
 * `[&_.x]:`), the important marker (`!`) and an opacity suffix (`/70`) are
 * stripped before matching.
 *
 * Not reported:
 * - Values that read a CSS variable (`bg-[hsl(var(--sidebar))]`,
 *   `text-[color:var(--x)]`): the variable follows the theme.
 * - Non-colour arbitrary values (`w-[210mm]`, `text-[13px]`, `bg-[url(...)]`,
 *   `bg-[radial-gradient(...)]`, `border-b-[1.1px]`).
 * - Composite shadows (`shadow-[0_1px_2px_rgba(16,24,40,0.05)]`): the value
 *   starts with an offset, not a colour, and a faint black shadow reads the
 *   same on both backgrounds. `shadow-[#000]` alone is a colour and is reported.
 *
 * Where class strings are read: string literals and template literal quasis
 * inside a JSX `class`/`className`/`*ClassName` attribute, inside the
 * arguments of a class helper (`tw`, `cn`, `clsx`, `twMerge`, `twJoin`, `cva`,
 * `classNames`, including object keys and values), and inside a variable or
 * object property whose name ends in `class`, `classes` or `className`. The
 * walk stops at any other function call and at function boundaries.
 *
 * Printed and emailed surfaces keep fixed colours on purpose. They are turned
 * off for this rule in the allowlist override in `apps/webapp/.eslintrc`.
 *
 * @see {@link file://./no-hardcoded-colors.test.cjs}
 * @see {@link file://./../.eslintrc}
 */

/** Utilities whose arbitrary value is a colour. */
const COLOR_UTILITY =
  "bg|text|border(?:-[trblxyse])?|ring-offset|ring|outline|fill|stroke|from|via|to|divide|decoration|accent|caret|placeholder|shadow";

/** `<utility>-[<value>]` with an optional `/opacity` suffix. */
const ARBITRARY_COLOR_CLASS = new RegExp(
  `^(?:${COLOR_UTILITY})-\\[([^\\]]+)\\](?:\\/\\S+)?$`
);

/** A literal colour value, optionally behind the `color:` type hint. */
const LITERAL_COLOR_VALUE =
  /^(?:color:)?(?:#|rgba?\(|hsla?\(|hwb\(|lab\(|lch\(|oklab\(|oklch\(|color-mix\(|color\()/i;

/** Names (attributes, variables, properties) that hold class strings. */
const CLASS_NAME_RE = /(?:^class|classnames?|classes)$/i;

/** Helpers that join or build class strings. */
const CLASS_HELPERS = new Set([
  "tw",
  "cn",
  "clsx",
  "twMerge",
  "twJoin",
  "cva",
  "classNames",
]);

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

/**
 * Returns the utility part of a class token: variant prefixes, the important
 * marker and a leading negative sign removed.
 *
 * @param {string} token - One whitespace-separated class, e.g. `md:!bg-[#fff]/70`
 * @returns {string} The bare utility, e.g. `bg-[#fff]/70`
 */
function bareUtility(token) {
  // The last `:` outside square brackets ends the variant chain, so a
  // bracketed variant like `[&_.dot]:` or a `color:` hint inside the value
  // is not mistaken for a separator.
  let depth = 0;
  let start = 0;
  for (let i = 0; i < token.length; i++) {
    const ch = token[i];
    if (ch === "[") depth++;
    else if (ch === "]") depth--;
    else if (ch === ":" && depth === 0) start = i + 1;
  }
  return token
    .slice(start)
    .replace(/^!/, "")
    .replace(/!$/, "")
    .replace(/^-/, "");
}

/**
 * Lists the classes in a class string that hard-code a colour.
 *
 * @param {string} text - A class string or a fragment of one
 * @returns {string[]} The offending class tokens, as written
 */
function findHardcodedColors(text) {
  return text.split(/\s+/).filter((token) => {
    const match = ARBITRARY_COLOR_CLASS.exec(bareUtility(token));
    if (!match) return false;
    const value = match[1];
    return LITERAL_COLOR_VALUE.test(value) && !value.includes("var(");
  });
}

/**
 * Reads a JSX attribute, variable or property name as a string.
 *
 * @param {object | null | undefined} node - The name or key node
 * @returns {string | null} The name, or null when it is computed
 */
function nameOf(node) {
  if (!node) return null;
  if (node.type === "JSXIdentifier" || node.type === "Identifier") {
    return node.name;
  }
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return null;
}

/**
 * Decides whether a string node sits where its text is used as classes.
 *
 * @param {object} node - A string Literal or a TemplateElement
 * @returns {boolean} True inside a class attribute, helper call, or a
 *   class-named variable or property
 */
function isInClassContext(node) {
  let child = node;
  let current = node.parent;
  while (current) {
    if (FUNCTION_TYPES.has(current.type)) return false;
    switch (current.type) {
      case "JSXAttribute":
        return CLASS_NAME_RE.test(nameOf(current.name) || "");
      case "CallExpression":
      case "NewExpression": {
        const callee = nameOf(current.callee);
        return (
          CLASS_HELPERS.has(callee || "") && current.arguments.includes(child)
        );
      }
      case "VariableDeclarator":
        return (
          current.init === child && CLASS_NAME_RE.test(nameOf(current.id) || "")
        );
      case "Property":
        // A class-named key (`{ className: "..." }`) marks its value. Any
        // other property keeps walking, so objects inside `cva()` or a
        // `fooClasses` constant are still read.
        if (
          current.value === child &&
          !current.computed &&
          CLASS_NAME_RE.test(nameOf(current.key) || "")
        ) {
          return true;
        }
        break;
      case "Program":
        return false;
      default:
        break;
    }
    child = current;
    current = current.parent;
  }
  return false;
}

module.exports = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow hand-typed colours in Tailwind class strings, which do not follow dark mode",
      recommended: true,
    },
    schema: [],
    messages: {
      hardcodedColor:
        '"{{className}}" hard-codes a colour, so it looks the same in light and dark mode. Use a theme token from tailwind.config.ts (gray, primary, error, warning, success, or the white surface) so the colour follows dark mode. If this file is printed or emailed, add it to the no-hardcoded-colors allowlist in apps/webapp/.eslintrc.',
    },
  },

  create(context) {
    /**
     * Reports every hard-coded colour class in a string node.
     *
     * @param {object} node - The node to report on
     * @param {string} text - The node's string content
     */
    function check(node, text) {
      if (!text || !text.includes("[")) return;
      if (!isInClassContext(node)) return;
      for (const className of findHardcodedColors(text)) {
        context.report({
          node,
          messageId: "hardcodedColor",
          data: { className },
        });
      }
    }

    return {
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.cooked || "");
      },
    };
  },
};
