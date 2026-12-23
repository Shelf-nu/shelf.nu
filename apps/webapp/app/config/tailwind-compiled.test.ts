// @vitest-environment node
/**
 * The CSS Tailwind actually generates from `tailwind.config.ts`, for the
 * colours that only show up there: a value Tailwind cannot read as a colour
 * falls back to its own default without a warning.
 *
 * @see {@link file://../../tailwind.config.ts}
 */
import postcss from "postcss";
import tailwindcss from "tailwindcss";
import { describe, expect, it } from "vitest";
import tailwindConfig from "../../tailwind.config";

/** Compiles the base layer and the utilities used in `markup`. */
async function compile(markup: string) {
  const result = await postcss([
    tailwindcss({
      ...tailwindConfig,
      content: [{ raw: markup }],
      safelist: [],
    }),
  ]).process("@tailwind base;\n@tailwind utilities;", { from: undefined });
  return result.css;
}

describe("compiled Tailwind CSS", () => {
  it("keeps the default focus ring (ring-2 with no colour) blue-500 at half opacity", async () => {
    const css = await compile('<button class="focus:ring-2"></button>');
    expect(css).toContain("--tw-ring-color: rgb(59 130 246 / 0.5)");
  }, 30_000);

  it("puts the surface colour, not white, between a field and its focus ring", async () => {
    const css = await compile(
      '<button class="focus:ring-2 focus:ring-offset-2"></button><input type="checkbox"><textarea></textarea>'
    );
    // The default every ring offset starts from.
    expect(css).toMatch(
      /\*, ::before, ::after \{[^}]*--tw-ring-offset-color: rgb\(var\(--color-surface\)\)/
    );
    // @tailwindcss/forms sets a white offset on every focused field; a later
    // rule with matching or higher specificity replaces it.
    const focusRule = css.match(
      /([^{}]*textarea:focus[^{}]*)\{\s*--tw-ring-offset-color: rgb\(var\(--color-surface\)\)/
    );
    expect(focusRule?.[1]).toContain("[type='text']:focus");
    expect(focusRule?.[1]).toContain("[type='checkbox']:focus");
  }, 30_000);
});
