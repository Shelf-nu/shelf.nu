/**
 * Test suite for the shared simple-mode asset search helpers in search.server.
 *
 * Pins `splitAssetSearchTerms` (comma-splitting + the term-count cap) and
 * `assertAssetSearchIdCeiling` (the bind-param ceiling guard), both consumed by
 * the web `getAssets` fetcher and the mobile assets endpoint — a change here
 * shifts search behaviour on every id-materializing surface at once. Pure
 * module, no mocks needed (the test env's `SERVER_URL` is
 * `http://localhost:3000`, the origin a label link points at).
 *
 * @see {@link file://./search.server.ts}
 */
import { ShelfError } from "~/utils/error";
import {
  MAX_MATCHED_ASSET_SEARCH_IDS,
  assertAssetSearchIdCeiling,
  buildAssetStatusWhere,
  splitAssetSearchTerms,
} from "./search.server";

// @vitest-environment node

describe("splitAssetSearchTerms", () => {
  it("lowercases, trims, splits on commas and drops empties", () => {
    expect(splitAssetSearchTerms("  Tripod, Canon EOS ,,")).toEqual([
      "tripod",
      "canon eos",
    ]);
  });

  it("returns an empty array for empty and whitespace-only input", () => {
    expect(splitAssetSearchTerms("")).toEqual([]);
    expect(splitAssetSearchTerms("   ")).toEqual([]);
    expect(splitAssetSearchTerms(" , , ")).toEqual([]);
  });

  // why: a keyboard barcode scanner types the whole label link into the
  // search box; the search matches `Qr.id`, so the link must become its id.
  it("turns a scanned Shelf label link into its QR id", () => {
    expect(
      splitAssetSearchTerms("http://localhost:3000/qr/abc1234567")
    ).toEqual(["abc1234567"]);
    expect(
      splitAssetSearchTerms(" http://localhost:3000/qr/abc1234567 , Tripod")
    ).toEqual(["abc1234567", "tripod"]);
  });

  it("keeps links that are not Shelf labels as typed (lowercased)", () => {
    expect(splitAssetSearchTerms("https://Example.com/qr/abc1234567")).toEqual([
      "https://example.com/qr/abc1234567",
    ]);
  });

  it("caps the number of honored terms as a query-cost guard", () => {
    const fifteen = Array.from({ length: 15 }, (_, i) => `term${i}`).join(",");
    expect(splitAssetSearchTerms(fifteen)).toHaveLength(10);
  });
});

describe("assertAssetSearchIdCeiling", () => {
  it("does not throw at or below the bind-param ceiling", () => {
    expect(() => assertAssetSearchIdCeiling(0)).not.toThrow();
    expect(() => assertAssetSearchIdCeiling(1)).not.toThrow();
    expect(() =>
      assertAssetSearchIdCeiling(MAX_MATCHED_ASSET_SEARCH_IDS)
    ).not.toThrow();
  });

  it("throws a user-input 400 above the ceiling (not a captured 500)", () => {
    let thrown: unknown;
    try {
      assertAssetSearchIdCeiling(MAX_MATCHED_ASSET_SEARCH_IDS + 1);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShelfError);
    // A 400 so the client sees a "refine your search" message, not "something
    // went wrong"; shouldBeCaptured false so an over-broad search never pages.
    expect((thrown as ShelfError).status).toBe(400);
    expect((thrown as ShelfError).shouldBeCaptured).toBe(false);
  });

  it("does not report how many assets matched", () => {
    let thrown: unknown;
    try {
      assertAssetSearchIdCeiling(MAX_MATCHED_ASSET_SEARCH_IDS + 123);
    } catch (error) {
      thrown = error;
    }

    // The error's additional data reaches the client, so it carries only
    // the fixed ceiling: never a count derived from the workspace's assets.
    expect(JSON.stringify((thrown as ShelfError).additionalData)).not.toContain(
      String(MAX_MATCHED_ASSET_SEARCH_IDS + 123)
    );
  });
});

describe("buildAssetStatusWhere", () => {
  it("leaves out-of-service assets out of Available, quantity-tracked rows included", () => {
    expect(buildAssetStatusWhere("AVAILABLE")).toEqual({
      outOfServiceAt: null,
      OR: [
        { type: "INDIVIDUAL", status: "AVAILABLE" },
        { type: "QUANTITY_TRACKED" },
      ],
    });
  });

  it("matches every out-of-service asset for OUT_OF_SERVICE, never comparing status", () => {
    expect(buildAssetStatusWhere("OUT_OF_SERVICE")).toEqual({
      outOfServiceAt: { not: null },
    });
  });

  it.each(["IN_CUSTODY", "CHECKED_OUT"] as const)(
    "keeps %s an equality that includes out-of-service assets",
    (status) => {
      expect(buildAssetStatusWhere(status)).toEqual({ status });
    }
  );
});
