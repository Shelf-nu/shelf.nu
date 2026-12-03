/**
 * The names the "Book selection" refusal gives for out-of-service assets,
 * read from the selected index rows.
 *
 * @see {@link file://./book-selected-assets-dropdown.tsx}
 */
import { describe, expect, it } from "vitest";
import { outOfServiceTitlesOf } from "./book-selected-assets-dropdown";

const BROKEN_SINCE = "2026-11-30T09:00:00.000Z";

describe("outOfServiceTitlesOf", () => {
  it("names the out-of-service rows in selection order, leaving archived and in-service rows out", () => {
    expect(
      outOfServiceTitlesOf([
        {
          id: "a1",
          title: "Drill",
          archivedAt: null,
          outOfServiceAt: BROKEN_SINCE,
        },
        {
          id: "a2",
          title: "Old saw",
          archivedAt: "2026-11-01T09:00:00.000Z",
          outOfServiceAt: BROKEN_SINCE,
        },
        { id: "a3", title: "Level", archivedAt: null, outOfServiceAt: null },
        {
          id: "a4",
          title: "Tripod",
          archivedAt: null,
          outOfServiceAt: BROKEN_SINCE,
        },
      ])
    ).toEqual(["Drill", "Tripod"]);
  });
});
