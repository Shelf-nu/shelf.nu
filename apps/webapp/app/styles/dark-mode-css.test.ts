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
import ts from "typescript";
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

/**
 * Every Markdown container must invert on screen only.
 *
 * Scope: every string literal and template text written in app/ .ts and .tsx
 * files (className values, `cn()` arguments, constants, imported constants
 * defined under app/). A string holding a `prose` class (bare or behind a
 * variant) must hold the invert class itself, so both sit in the same branch.
 * Out of scope: classes assembled at runtime from pieces, values from outside
 * app/ (packages, node_modules) and JSX text.
 */
describe("Markdown text in dark mode", () => {
  const INVERT = "[@media_screen]:dark:prose-invert";

  /** Every .ts and .tsx file under app/, outside tests and type declarations. */
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return /\.tsx?$/.test(path) &&
        !path.endsWith(".d.ts") &&
        !path.includes(".test.")
        ? [path]
        : [];
    });
  }

  /**
   * Every string literal and template text in `source`, wherever it is
   * written: a className attribute, a `cn()` argument, a constant, a helper's
   * return value. Parsed by TypeScript, so quotes, escapes and braces inside
   * strings are read as the compiler reads them. JSX text is not a string
   * literal, so copy that mentions the word is left alone. A `.ts` file is
   * parsed as TypeScript, since TSX would read a generic arrow such as
   * `<T>(value: T) => value` as JSX.
   */
  function sourceStrings(source: string, fileName = "source.tsx"): string[] {
    const file = ts.createSourceFile(
      fileName,
      source,
      ts.ScriptTarget.Latest,
      false,
      fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    const strings: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        strings.push(node.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return strings;
  }

  /** The whole class tokens of one class string. */
  const classTokens = (classes: string) => classes.split(/\s+/);

  /** A `prose` class, bare or behind a variant such as `md:prose`. */
  const hasProse = (classes: string) =>
    classTokens(classes).some(
      (token) => token === "prose" || token.endsWith(":prose")
    );

  /**
   * A string holding a `prose` class must hold the screen-only invert
   * class too. Requiring both in the same string keeps them in the same
   * branch of a ternary or `cn()` condition.
   */
  const missesInvert = (classes: string) =>
    hasProse(classes) && !classTokens(classes).includes(INVERT);

  it("reads class strings in every form and flags prose without the invert", () => {
    const flagged = (jsx: string) =>
      sourceStrings(jsx).filter(missesInvert).length;

    expect(flagged(`<div className="prose ${INVERT}" />`)).toBe(0);
    expect(
      flagged(`<div className={cn("prose ${INVERT}", open && "p-2")} />`)
    ).toBe(0);
    expect(flagged(`<div className='text-sm prose' />`)).toBe(1);
    expect(flagged("<div className={`prose ${size}`} />")).toBe(1);
    expect(flagged(`<div className={cn("}", "prose")} />`)).toBe(1);
    expect(flagged(`<div className={cn("a\\"}", "prose")} />`)).toBe(1);
    expect(
      flagged(
        '<><p className={`it\'s ${x}`} /><div className="prose" /><div className="' +
          INVERT +
          '" /></>'
      )
    ).toBe(1);
    expect(flagged(`<div className={open ? "prose" : "${INVERT}"} />`)).toBe(1);
    expect(flagged(`<div className="prose hover:${INVERT}" />`)).toBe(1);
    expect(flagged(`<div className="prose dark:prose-invert" />`)).toBe(1);
    expect(flagged(`<div className="md:prose text-sm" />`)).toBe(1);
    expect(flagged(`<div className="md:prose ${INVERT}" />`)).toBe(0);
    expect(
      flagged(
        `const PROSE = "prose";\nconst C = () => <div className={PROSE} />;`
      )
    ).toBe(1);
    expect(flagged(`<p>Plain prose reads well.</p>`)).toBe(0);
    expect(flagged(`<div className="prose-gray text-sm" />`)).toBe(0);
    expect(
      sourceStrings(
        `const identity = <T>(value: T) => value;\nexport const PROSE = "prose";`,
        "classes.ts"
      ).filter(missesInvert)
    ).toEqual(["prose"]);
  });

  it("inverts every prose container on screen only: its colours are fixed light-theme values and paper stays light", () => {
    const prose = sourceFiles(APP_DIR).flatMap((file) =>
      sourceStrings(readFileSync(file, "utf8"), file)
        .filter(hasProse)
        .map((classes) => ({ file, classes }))
    );

    expect(prose.length).toBeGreaterThan(0);
    for (const { file, classes } of prose) {
      expect({ file, missesInvert: missesInvert(classes) }).toEqual({
        file,
        missesInvert: false,
      });
    }
    // why: parsing every source file takes several seconds on a busy runner
  }, 30_000);
});
