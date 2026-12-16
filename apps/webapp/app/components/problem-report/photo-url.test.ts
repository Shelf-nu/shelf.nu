/**
 * Tests for {@link problemReportPhotoUrl}: every view links a report photo
 * through the one route that checks the reader's grant.
 *
 * @see {@link file://./photo-url.ts}
 */
import { describe, expect, it } from "vitest";

import { problemReportPhotoUrl } from "./photo-url";

describe("problemReportPhotoUrl", () => {
  it("points at the full photo by default", () => {
    expect(problemReportPhotoUrl("report-1", "photo-1")).toBe(
      "/api/problem-reports/report-1/photos/photo-1"
    );
  });

  it("asks for the square preview when the thumbnail is wanted", () => {
    expect(problemReportPhotoUrl("report-1", "photo-1", "thumbnail")).toBe(
      "/api/problem-reports/report-1/photos/photo-1?size=thumbnail"
    );
  });

  it("keeps an id inside its own path segment", () => {
    expect(problemReportPhotoUrl("a/b", "c?d")).toBe(
      "/api/problem-reports/a%2Fb/photos/c%3Fd"
    );
  });
});
