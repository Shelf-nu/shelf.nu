/**
 * Badge colours come from `BADGE_COLORS` or a hex value, never a colour name:
 * a name such as "blue" cannot be read by the user-colour chip maths and
 * renders as the raw named colour, about 2:1 on the dark surface.
 *
 * @see {@link file://./badge.tsx}
 * @see {@link file://../../utils/badge-colors.ts}
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** Every .tsx file under `dir`, tests left out. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith(".tsx") && !name.includes(".test.") ? [path] : [];
  });
}

describe("Badge colours", () => {
  it("never pass a colour name to Badge", () => {
    const appDir = join(__dirname, "..", "..");
    const namedColour = /<Badge\b[^>]*?\bcolor=\{?"[a-z]+"/;
    const offenders = sourceFiles(appDir).filter((path) =>
      namedColour.test(readFileSync(path, "utf8"))
    );
    expect(offenders).toEqual([]);
  });
});
