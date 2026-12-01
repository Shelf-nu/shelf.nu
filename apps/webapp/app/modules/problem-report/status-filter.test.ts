/**
 * The `status` URL value of the Problem reports list.
 *
 * @see {@link file://./status-filter.ts}
 */
import { describe, expect, it } from "vitest";
import { parseProblemReportStatusFilter } from "./status-filter";

describe("parseProblemReportStatusFilter", () => {
  it("opens on the open reports when the URL says nothing", () => {
    expect(parseProblemReportStatusFilter(null)).toBe("open");
    expect(parseProblemReportStatusFilter("")).toBe("open");
  });

  it.each(["open", "resolved", "all"] as const)("reads %s", (value) => {
    expect(parseProblemReportStatusFilter(value)).toBe(value);
    expect(parseProblemReportStatusFilter(value.toUpperCase())).toBe(value);
  });

  it("shows open reports for a value it does not know", () => {
    expect(parseProblemReportStatusFilter("closed")).toBe("open");
  });
});
