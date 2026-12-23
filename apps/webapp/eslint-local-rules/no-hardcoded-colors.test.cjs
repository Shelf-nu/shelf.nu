/**
 * RuleTester coverage for `no-hardcoded-colors`.
 *
 * The invalid cases cover each colour utility, each colour syntax, variant
 * prefixes, the important marker, the opacity suffix, and every place a class
 * string is read (JSX attributes, class helpers, class-named variables and
 * properties). The valid cases pin what must stay quiet: theme tokens, CSS
 * variables, non-colour arbitrary values, composite shadows, and colour-looking
 * strings that are not classes.
 *
 * Run via the webapp test runner:
 * `pnpm webapp:test -- --run eslint-local-rules/no-hardcoded-colors.test.cjs`.
 *
 * @see {@link file://./no-hardcoded-colors.cjs}
 */

const { RuleTester } = require("eslint");
const rule = require("./no-hardcoded-colors.cjs");

const ruleTester = new RuleTester({
  parser: require.resolve("@typescript-eslint/parser"),
  parserOptions: {
    ecmaVersion: 2022,
    sourceType: "module",
    ecmaFeatures: { jsx: true },
  },
});

/** One expected report for the given class token. */
const hit = (className) => ({
  messageId: "hardcodedColor",
  data: { className },
});

ruleTester.run("no-hardcoded-colors", rule, {
  valid: [
    // Theme tokens.
    {
      code: `<div className="bg-gray-50 text-primary-700 border-error-300" />`,
    },
    {
      code: `<div className={tw("bg-white", isActive && "ring-primary-500")} />`,
    },

    // CSS variables follow the theme.
    { code: `<div className="text-[color:var(--brand)]" />` },
    { code: `<div className="bg-[var(--surface)]" />` },
    { code: `<div className="bg-[hsl(var(--sidebar-background))]" />` },
    { code: `<div className="bg-[rgb(var(--color-gray-700))]" />` },

    // Non-colour arbitrary values.
    { code: `<div className="w-[210mm] text-[13px] border-b-[1.1px]" />` },
    { code: `<div className="bg-[url(/images/bg.png)]" />` },
    {
      code: `<div className="bg-[radial-gradient(circle_at_center,rgba(59,130,246,0.3)_0,rgba(59,130,246,0)_50%)]" />`,
    },
    { code: `<div className="ring-[3px] outline-[2px] divide-x-[2px]" />` },

    // Composite shadows start with an offset, not a colour.
    {
      code: `<div className="shadow-[0px_1px_2px_0px_rgba(16,24,40,0.05)]" />`,
    },
    {
      code: `<div className="hover:shadow-[0_0_0_1px_hsl(var(--sidebar-accent))]" />`,
    },

    // Colour-looking strings that are not classes.
    { code: `const color = "bg-[#fff]";` },
    { code: `<div title="bg-[#fff]" />` },
    { code: `<div style={{ background: "#fff" }} />` },
    { code: `<div className={getTone("bg-[#fff]")} />` },
    { code: `const labelClasses = () => "bg-[#fff]";` },
    { code: `fetch("bg-[#fff]");` },
  ],

  invalid: [
    // A singular `Class` suffix on a variable or a property.
    { code: `const buttonClass = "bg-[#fff]";`, errors: [hit("bg-[#fff]")] },
    {
      code: `const styles = { buttonClass: "bg-[#fff]" };`,
      errors: [hit("bg-[#fff]")],
    },
    // Each colour syntax.
    {
      code: `<div className="bg-[oklch(0.9_0.05_80)]" />`,
      errors: [hit("bg-[oklch(0.9_0.05_80)]")],
    },
    {
      code: `<div className="text-[hwb(10_20%_30%)]" />`,
      errors: [hit("text-[hwb(10_20%_30%)]")],
    },
    {
      code: `<div className="bg-[color-mix(in_srgb,#fff_50%,#000)]" />`,
      errors: [hit("bg-[color-mix(in_srgb,#fff_50%,#000)]")],
    },
    { code: `<div className="bg-[#FFF8E1]" />`, errors: [hit("bg-[#FFF8E1]")] },
    {
      code: `<div className="text-[rgb(1,2,3)]" />`,
      errors: [hit("text-[rgb(1,2,3)]")],
    },
    {
      code: `<div className="bg-[rgba(1,2,3,0.5)]" />`,
      errors: [hit("bg-[rgba(1,2,3,0.5)]")],
    },
    {
      code: `<div className="border-[hsl(10,20%,30%)]" />`,
      errors: [hit("border-[hsl(10,20%,30%)]")],
    },
    {
      code: `<div className="fill-[hsla(10,20%,30%,0.4)]" />`,
      errors: [hit("fill-[hsla(10,20%,30%,0.4)]")],
    },
    {
      code: `<div className="text-[color:#000]" />`,
      errors: [hit("text-[color:#000]")],
    },

    // Each colour utility.
    {
      code: `<div className="border-t-[#111] border-x-[#222] border-s-[#333]" />`,
      errors: [
        hit("border-t-[#111]"),
        hit("border-x-[#222]"),
        hit("border-s-[#333]"),
      ],
    },
    {
      code: `<div className="ring-[#111] ring-offset-[#222] outline-[#333]" />`,
      errors: [
        hit("ring-[#111]"),
        hit("ring-offset-[#222]"),
        hit("outline-[#333]"),
      ],
    },
    {
      code: `<svg className="stroke-[#111] from-[#222] via-[#333] to-[#444]" />`,
      errors: [
        hit("stroke-[#111]"),
        hit("from-[#222]"),
        hit("via-[#333]"),
        hit("to-[#444]"),
      ],
    },
    {
      code: `<div className="divide-[#111] decoration-[#222] accent-[#333] caret-[#444]" />`,
      errors: [
        hit("divide-[#111]"),
        hit("decoration-[#222]"),
        hit("accent-[#333]"),
        hit("caret-[#444]"),
      ],
    },
    {
      code: `<input className="placeholder-[#111] shadow-[#222]" />`,
      errors: [hit("placeholder-[#111]"), hit("shadow-[#222]")],
    },

    // Variants, important marker, opacity suffix.
    {
      code: `<div className="hover:bg-[#fff] md:text-[#000]" />`,
      errors: [hit("hover:bg-[#fff]"), hit("md:text-[#000]")],
    },
    {
      code: `<div className="dialog-backdrop !bg-[#364054]/70" />`,
      errors: [hit("!bg-[#364054]/70")],
    },
    {
      code: `<div className="md:focus:!bg-[#FDE7C8] [&_.dot]:!border-[#B54708]" />`,
      errors: [
        hit("md:focus:!bg-[#FDE7C8]"),
        hit("[&_.dot]:!border-[#B54708]"),
      ],
    },

    // JSX attribute shapes.
    { code: `<div class="bg-[#fff]" />`, errors: [hit("bg-[#fff]")] },
    {
      code: `<Panel contentClassName="bg-[#fff]" />`,
      errors: [hit("bg-[#fff]")],
    },
    {
      code: `<div className={active ? "bg-[#fff]" : "bg-gray-50"} />`,
      errors: [hit("bg-[#fff]")],
    },
    {
      code: "<div className={`p-2 ${size} text-[#123456]`} />",
      errors: [hit("text-[#123456]")],
    },

    // Class helpers, including object keys and values.
    {
      code: `<div className={tw("rounded", "border-[#E3E4E8]")} />`,
      errors: [hit("border-[#E3E4E8]")],
    },
    { code: `const c = cn("bg-[#fff]");`, errors: [hit("bg-[#fff]")] },
    {
      code: `const c = clsx({ "bg-[#fff]": isOn });`,
      errors: [hit("bg-[#fff]")],
    },
    {
      code: `const c = twMerge(["text-[#000]"]);`,
      errors: [hit("text-[#000]")],
    },
    {
      code: `const v = cva("p-2", { variants: { tone: { warn: "bg-[#FFF3E0]" } } });`,
      errors: [hit("bg-[#FFF3E0]")],
    },

    // Class-named variables and properties.
    {
      code: `const PENDING_APPROVAL_CLASSES = ["md:bg-[#FFF3E0]", "md:!border-dashed"];`,
      errors: [hit("md:bg-[#FFF3E0]")],
    },
    {
      code: `export const badgeClassName = "text-[#B54708]" as const;`,
      errors: [hit("text-[#B54708]")],
    },
    {
      code: `const toneClasses = { warn: "bg-[#FFF8E1]" };`,
      errors: [hit("bg-[#FFF8E1]")],
    },
    {
      code: `render({ className: "bg-[#fff]" });`,
      errors: [hit("bg-[#fff]")],
    },
  ],
});
