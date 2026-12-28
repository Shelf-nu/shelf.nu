/**
 * The asset index's `id` filter: the link a list builds and what the simple
 * index reads back from it.
 *
 * @see {@link file://./id-filter.ts}
 */
import { describe, expect, it } from "vitest";
import {
  MAX_ASSET_ID_FILTER_IDS,
  buildAssetIdFilterHref,
  parseAssetIdFilter,
  resolveAssetIdFilterLink,
} from "./id-filter";

/** `count` distinct asset ids. */
const ids = (count: number) =>
  Array.from({ length: count }, (_, index) => `asset-${index}`);

/** The params of an index href. */
const paramsOf = (href: string) => new URLSearchParams(href.split("?")[1]);

describe("parseAssetIdFilter", () => {
  it("reads back the ids a built link carries", () => {
    const href = buildAssetIdFilterHref(["a1", "a2"]);

    expect(href.startsWith("/assets?")).toBe(true);
    expect(paramsOf(href).get("id")).toBe("matchesAny:a1,a2");
    expect(parseAssetIdFilter(paramsOf(href))).toEqual(["a1", "a2"]);
  });

  it("asks the index for archived assets too", () => {
    const href = buildAssetIdFilterHref(["a1"]);

    expect(paramsOf(href).get("archived")).toBe("all");
  });

  it("reads a repeated id once", () => {
    expect(
      parseAssetIdFilter(new URLSearchParams("id=matchesAny:a1,a2,a1"))
    ).toEqual(["a1", "a2"]);
  });

  it("reads a single id written with `is`", () => {
    expect(parseAssetIdFilter(new URLSearchParams("id=is:a1"))).toEqual(["a1"]);
  });

  it("applies no filter when the URL has none it reads", () => {
    expect(parseAssetIdFilter(new URLSearchParams("s=laptop"))).toBeNull();
    // Not operator form, and an operator that does not name whole ids.
    expect(parseAssetIdFilter(new URLSearchParams("id=a1"))).toBeNull();
    expect(
      parseAssetIdFilter(new URLSearchParams("id=contains:a1"))
    ).toBeNull();
  });

  it("matches nothing for an id filter that names no id", () => {
    expect(parseAssetIdFilter(new URLSearchParams("id=matchesAny:"))).toEqual(
      []
    );
  });
});

describe("resolveAssetIdFilterLink", () => {
  it("links to every listed asset when nothing is selected", () => {
    const link = resolveAssetIdFilterLink({
      listedIds: ["a1", "a2", "a3"],
      selectedIds: [],
    });

    expect(link).toEqual({
      kind: "link",
      count: 3,
      selectionOnly: false,
      href: buildAssetIdFilterHref(["a1", "a2", "a3"]),
    });
  });

  it("links to the selected assets only", () => {
    const link = resolveAssetIdFilterLink({
      listedIds: ["a1", "a2", "a3"],
      // `gone` is a selection the list no longer shows.
      selectedIds: ["a3", "a1", "gone"],
    });

    expect(link).toEqual({
      kind: "link",
      count: 2,
      selectionOnly: true,
      href: buildAssetIdFilterHref(["a3", "a1"]),
    });
  });

  it("is unavailable for an empty list", () => {
    expect(
      resolveAssetIdFilterLink({ listedIds: [], selectedIds: [] }).kind
    ).toBe("disabled");
  });

  it("allows exactly the limit and refuses one more", () => {
    expect(
      resolveAssetIdFilterLink({
        listedIds: ids(MAX_ASSET_ID_FILTER_IDS),
        selectedIds: [],
      }).kind
    ).toBe("link");

    const overLimit = resolveAssetIdFilterLink({
      listedIds: ids(MAX_ASSET_ID_FILTER_IDS + 1),
      selectedIds: [],
    });
    expect(overLimit).toEqual({
      kind: "disabled",
      reason: expect.stringContaining(`${MAX_ASSET_ID_FILTER_IDS} or fewer`),
    });
  });

  it("is available again once a long list is narrowed by a selection", () => {
    const listedIds = ids(MAX_ASSET_ID_FILTER_IDS + 50);

    expect(
      resolveAssetIdFilterLink({
        listedIds,
        selectedIds: listedIds.slice(0, 2),
      })
    ).toMatchObject({ kind: "link", count: 2 });
  });
});
