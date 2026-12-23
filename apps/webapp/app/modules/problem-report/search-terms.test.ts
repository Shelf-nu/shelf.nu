/**
 * How the Issues list reads its search box: commas split keywords, quotes
 * make a keyword exact, and the asset card's link reads back as one exact
 * keyword whatever the asset is called.
 *
 * @see {@link file://./search-terms.ts}
 */
import { describe, expect, it } from "vitest";
import {
  exactProblemReportSearch,
  parseProblemReportSearch,
} from "./search-terms";

describe("parseProblemReportSearch", () => {
  it("splits plain keywords on commas and drops empty ones", () => {
    expect(parseProblemReportSearch(" lens, ,tripod ", 5)).toEqual([
      { text: "lens", exact: false },
      { text: "tripod", exact: false },
    ]);
  });

  it("reads a quoted keyword as exact, commas inside it included", () => {
    expect(parseProblemReportSearch('"Camera, Canon", strap', 5)).toEqual([
      { text: "Camera, Canon", exact: true },
      { text: "strap", exact: false },
    ]);
  });

  it("keeps the spaces inside quotes, and drops the ones outside", () => {
    expect(parseProblemReportSearch('  " Lens "  , tripod ', 5)).toEqual([
      { text: " Lens ", exact: true },
      { text: "tripod", exact: false },
    ]);
  });

  it("treats an unclosed quote as part of a plain keyword", () => {
    expect(parseProblemReportSearch('"lens', 5)).toEqual([
      { text: "lens", exact: false },
    ]);
  });

  it("keeps no more keywords than allowed", () => {
    expect(parseProblemReportSearch("a,b,c,d", 2)).toHaveLength(2);
  });

  it("reads nothing from an empty search", () => {
    expect(parseProblemReportSearch(null, 5)).toEqual([]);
    expect(parseProblemReportSearch('""', 5)).toEqual([]);
    expect(parseProblemReportSearch('"   "', 5)).toEqual([]);
  });
});

describe("exactProblemReportSearch", () => {
  it.each([
    "Lens",
    "Camera, Canon",
    '12" monitor',
    "  spaced  ",
    'Foo", Bar',
    'Foo"',
    'Say ""hi""',
  ])("reads back as one exact keyword for an asset called %j", (title) => {
    expect(
      parseProblemReportSearch(exactProblemReportSearch(title), 5)
    ).toEqual([{ text: title, exact: true }]);
  });
});
