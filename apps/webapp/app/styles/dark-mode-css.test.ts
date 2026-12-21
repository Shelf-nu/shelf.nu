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

  it("inverts every prose container on screen only: its colours are fixed light-theme values and paper stays light", () => {
    const proseClassNames = sourceFiles(APP_DIR).flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/className="([^"]*)"/g)]
        .map((m) => m[1])
        .filter((classes) => classes.split(/\s+/).includes("prose"))
        .map((classes) => ({ file, classes }))
    );

    expect(proseClassNames.length).toBeGreaterThan(0);
    for (const { file, classes } of proseClassNames) {
      expect({
        file,
        invert: classes
          .split(/\s+/)
          .includes("[@media_screen]:dark:prose-invert"),
      }).toEqual({
        file,
        invert: true,
      });
    }
  });
});
