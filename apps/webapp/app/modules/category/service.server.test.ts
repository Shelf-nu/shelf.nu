/**
 * Tests for the order and paging of the categories list.
 *
 * @see {@link file://./service.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { countFake, findManyFake } from "@helpers/find-many-fake";
import {
  NAMED_LIST_ORG,
  NAMED_LIST_ROWS,
  NAMED_LIST_SORT_CASES,
  TIED_LIST_ROWS,
} from "@helpers/named-list-sort-cases";
import { db } from "~/database/db.server";
import { getCategories } from "./service.server";

// @vitest-environment node

// why: no database in unit tests; an in-memory table answers the reads
vi.mock("~/database/db.server", () => ({
  db: { category: { findMany: vi.fn(), count: vi.fn() } },
}));

/** Puts `rows` in the mocked category table. */
function seedCategories(rows: { id: string; name: string }[]) {
  vi.mocked(db.category.findMany).mockImplementation(
    findManyFake(rows) as never
  );
  vi.mocked(db.category.count).mockImplementation(countFake(rows) as never);
}

/** Loads the list on a page large enough for every row, unless told. */
const list = (params: Partial<Parameters<typeof getCategories>[0]> = {}) =>
  getCategories({ organizationId: NAMED_LIST_ORG, perPage: 20, ...params });

describe("getCategories", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each(NAMED_LIST_SORT_CASES)(
    "sorts by orderBy=$orderBy, orderDirection=$orderDirection",
    async ({ orderBy, orderDirection, expected }) => {
      seedCategories(NAMED_LIST_ROWS);

      const { categories } = await list({ orderBy, orderDirection });

      expect(categories.map((category) => category.name)).toEqual(expected);
    }
  );

  it.each(["name", "createdAt"])(
    "shows every category once across pages when %s ties",
    async (orderBy) => {
      seedCategories(TIED_LIST_ROWS);

      const first = await list({ orderBy, page: 1, perPage: 3 });
      const second = await list({ orderBy, page: 2, perPage: 3 });

      expect(first.categories.map((c) => c.id)).toEqual(["a", "b", "c"]);
      expect(second.categories.map((c) => c.id)).toEqual(["d", "e"]);
      expect(second.totalCategories).toBe(5);
    }
  );

  it("lists and counts only the categories matching the search", async () => {
    seedCategories(NAMED_LIST_ROWS);

    const { categories, totalCategories } = await list({ search: "zone" });

    expect(categories.map((c) => c.name)).toEqual(["ZZ Zone 2", "ZZ Zone 10"]);
    expect(totalCategories).toBe(2);
  });

  it("applies the search and the organization to the page's rows too", async () => {
    seedCategories(NAMED_LIST_ROWS);
    // The names are read first; by the second read one category has been
    // renamed and one belongs to another organization.
    vi.mocked(db.category.findMany)
      .mockImplementationOnce(findManyFake(NAMED_LIST_ROWS) as never)
      .mockImplementationOnce(
        findManyFake([
          { ...NAMED_LIST_ROWS[0], organizationId: "org-2" },
          { ...NAMED_LIST_ROWS[1], name: "Renamed" },
          NAMED_LIST_ROWS[4],
        ]) as never
      );

    const { categories } = await list({ search: "zz" });

    expect(categories.map((c) => c.name)).toEqual(["ZZ Zone 2"]);
  });

  it.each(["name", "createdAt"])(
    "counts each category's active assets when sorted by %s",
    async (orderBy) => {
      seedCategories(NAMED_LIST_ROWS);

      await list({ orderBy });

      expect(db.category.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          include: {
            _count: { select: { assets: { where: { archivedAt: null } } } },
          },
        })
      );
    }
  );
});
