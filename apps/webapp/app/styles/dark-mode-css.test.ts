/**
 * Dark-mode rules that live in CSS and class strings rather than in the
 * palette: what a printed dark page restores, and Markdown text, whose
 * colours come from @tailwindcss/typography as fixed values.
 *
 * @see {@link file://./global.css}
 * @see {@link file://../config/theme-palette.ts} the colour variables
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// @vitest-environment node

const APP_DIR = join(__dirname, "..");
const css = readFileSync(join(__dirname, "global.css"), "utf8");

/** The declarations of the first rule for `selector` in `source`. */
function block(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`No rule for ${selector}`);
  return source.slice(start, source.indexOf("}", start));
}

/** `--name: value` pairs of a declaration block. */
function variables(declarations: string): Record<string, string> {
  return Object.fromEntries(
    [...declarations.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [
      m[1],
      m[2].trim(),
    ])
  );
}

describe("a dark page prints light", () => {
  const print = css.slice(css.indexOf("@media print {"));

  it("restates the light sidebar tokens", () => {
    const light = variables(block(css, ":root"));
    const printed = variables(block(print, ".dark"));
    const sidebar = Object.keys(light).filter((v) => v.startsWith("--sidebar"));

    expect(sidebar.length).toBeGreaterThan(0);
    for (const name of sidebar) {
      expect(printed[name]).toBe(light[name]);
    }
  });

  it("prints the light logo and the light chip text", () => {
    expect(block(print, ".dark .only-light-theme")).toContain(
      "display: revert"
    );
    expect(block(print, ".dark .only-dark-theme")).toContain("display: none");
    expect(block(print, ".dark .user-color-chip")).toContain(
      "var(--user-color-text-light)"
    );
  });

  it("prints placeholder images without the dark-theme inversion", () => {
    const reset = block(
      print,
      '.dark img[src$="/static/images/asset-placeholder.jpg"],\n  .dark img[src$="/static/images/default_pfp.jpg"]'
    );
    expect(reset).toContain("filter: none");
  });
});

describe("Markdown text in dark mode", () => {
  /** Every .tsx file under app/, outside tests. */
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return path.endsWith(".tsx") && !path.includes(".test.") ? [path] : [];
    });
  }

  /**
   * The value of every `className` attribute in `source`, whatever its form:
   * a quoted string, or an expression in braces (`cn(...)`, `tw(...)`, a
   * template literal), read to its matching closing brace.
   */
  function classNameValues(source: string): string[] {
    const values: string[] = [];
    for (const match of source.matchAll(/className=(["'{])/g)) {
      const open = match[1];
      const start = match.index + match[0].length;
      if (open !== "{") {
        values.push(source.slice(start, source.indexOf(open, start)));
        continue;
      }
      let depth = 1;
      let end = start;
      while (depth > 0 && end < source.length) {
        if (source[end] === "{") depth++;
        if (source[end] === "}") depth--;
        end++;
      }
      values.push(source.slice(start, end - 1));
    }
    return values;
  }

  /** A bare `prose` class, not `prose-gray`, `dark:prose-invert` or a word in a sentence. */
  const PROSE_CLASS = /(^|["'`\s])prose(?=$|["'`\s])/;

  it("finds prose classes in quoted, cn() and template literal classNames", () => {
    const sample = [
      `<div className="prose max-w-none" />`,
      `<div className='text-sm prose' />`,
      `<div className={cn("prose", open && "p-2")} />`,
      "<div className={`prose ${size}`} />",
      `<div className="prose-gray text-sm" />`,
    ].join("\n");

    expect(
      classNameValues(sample).filter((value) => PROSE_CLASS.test(value))
    ).toHaveLength(4);
  });

  it("inverts every prose container on screen only: its colours are fixed light-theme values and paper stays light", () => {
    const proseClassNames = sourceFiles(APP_DIR).flatMap((file) =>
      classNameValues(readFileSync(file, "utf8"))
        .filter((value) => PROSE_CLASS.test(value))
        .map((value) => ({ file, value }))
    );

    expect(proseClassNames.length).toBeGreaterThan(0);
    for (const { file, value } of proseClassNames) {
      expect({
        file,
        invert: value.includes("[@media_screen]:dark:prose-invert"),
      }).toEqual({
        file,
        invert: true,
      });
    }
  });
});
