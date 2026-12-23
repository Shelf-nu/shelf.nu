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
import { buildThemeBaseStyles } from "~/config/theme-palette";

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

/**
 * The declarations of every rule outside `@media print` whose selector list
 * names `selector`, whitespace ignored.
 */
function screenRules(selector: string): string {
  const screen = css.slice(0, css.indexOf("@media print {"));
  const normal = (text: string) => text.replace(/\s+/g, " ").trim();
  const wanted = normal(selector);
  return [...screen.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) =>
      selectorList(m[1].replace(/\/\*[\s\S]*?\*\//g, "")).some(
        (s) => normal(s) === wanted
      )
    )
    .map((m) => m[2])
    .join("\n");
}

/** A selector list split at its top-level commas, not those inside `:is()`. */
function selectorList(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "(") depth++;
    else if (list[i] === ")") depth--;
    else if (list[i] === "," && depth === 0) {
      parts.push(list.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(list.slice(start));
  return parts;
}

/** Stock pictures that are pale on their own and are inverted on dark pages. */
const PALE_PICTURES = [
  "asset-placeholder.jpg",
  "default_pfp.jpg",
  "empty-state.svg",
  "no-notes.svg",
];

describe("a light page on screen", () => {
  it("gives user-colour chips their dark text, multiplied into the page", () => {
    const rules = screenRules(".user-color-chip");
    expect(rules).toContain("color: var(--user-color-text-light)");
    expect(rules).toContain("mix-blend-mode: multiply");
  });
});

describe("a dark page on screen", () => {
  it("inverts the pale stock pictures", () => {
    for (const image of PALE_PICTURES) {
      expect(
        screenRules(`.dark img[src$="/static/images/${image}"]`)
      ).toContain("filter: invert(0.9) hue-rotate(180deg)");
    }
  });

  it("gives user-colour chips their dark text", () => {
    expect(screenRules(".dark .user-color-chip")).toContain(
      "color: var(--user-color-text-dark)"
    );
  });

  it("shows one logo per theme", () => {
    expect(screenRules(".dark .only-light-theme")).toContain("display: none");
    expect(screenRules(":root:not(.dark) .only-dark-theme")).toContain(
      "display: none"
    );
  });
});

describe("a light preview inside a dark page", () => {
  const preview = ".dark :is(.theme-light, .pdf-wrapper)";

  it("shows the light logo, not the dark one", () => {
    expect(screenRules(`${preview} .only-light-theme`)).toContain(
      "display: revert"
    );
    expect(screenRules(`${preview} .only-dark-theme`)).toContain(
      "display: none"
    );
  });

  it("keeps chips and placeholder pictures as they print", () => {
    expect(screenRules(`${preview} .user-color-chip`)).toContain(
      "color: var(--user-color-text-light)"
    );
    for (const image of PALE_PICTURES) {
      expect(
        screenRules(`${preview} img[src$="/static/images/${image}"]`)
      ).toContain("filter: none");
    }
  });

  it("restates the light body text colour", () => {
    expect(buildThemeBaseStyles()[".theme-light, .pdf-wrapper"]).toEqual({
      color: "rgb(var(--color-gray-900))",
    });
  });
});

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
      PALE_PICTURES.map(
        (image) => `.dark img[src$="/static/images/${image}"]`
      ).join(",\n  ")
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
