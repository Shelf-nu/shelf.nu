/**
 * Tests for name order and for reading a page in that order.
 *
 * @see {@link file://./sort-by-name.ts}
 */
import { describe, expect, it, vi } from "vitest";
import { compareByName, findNameSortedPage, sortByName } from "./sort-by-name";

/** Rows named by `names`, with ids that give no hint of the order. */
const rows = (...names: string[]) =>
  names.map((name, index) => ({ id: `id-${index}`, name }));

const names = (sorted: { name: string }[]) => sorted.map((row) => row.name);

describe("sortByName", () => {
  it("puts capitals and lowercase names together", () => {
    expect(
      names(sortByName(rows("ZZ cable", "ZZ Drill", "ZZ Bolt", "ZZ amp")))
    ).toEqual(["ZZ amp", "ZZ Bolt", "ZZ cable", "ZZ Drill"]);
  });

  it("puts an accented letter beside its plain letter", () => {
    expect(
      names(sortByName(rows("Filter", "Étagère", "Extender", "Easel")))
    ).toEqual(["Easel", "Étagère", "Extender", "Filter"]);
  });

  it("reads digits as numbers", () => {
    expect(
      names(sortByName(rows("Zone 10", "Zone 1", "Zone 2", "Zone 20")))
    ).toEqual(["Zone 1", "Zone 2", "Zone 10", "Zone 20"]);
  });

  it("orders equal names by id, ascending in both directions", () => {
    const table = [
      { id: "b", name: "ZZ Same" },
      { id: "z", name: "ZZ Alpha" },
      { id: "c", name: "ZZ Same" },
      { id: "a", name: "ZZ Same" },
    ];

    expect(sortByName(table).map((row) => row.id)).toEqual([
      "z",
      "a",
      "b",
      "c",
    ]);
    expect(sortByName(table, "desc").map((row) => row.id)).toEqual([
      "a",
      "b",
      "c",
      "z",
    ]);
  });

  it("leaves its input alone", () => {
    const table = rows("ZZ b", "ZZ a");

    sortByName(table);

    expect(names(table)).toEqual(["ZZ b", "ZZ a"]);
  });
});

describe("compareByName", () => {
  it("sorts rows that hold the named record in a property", () => {
    const values = [
      { field: { id: "f1", name: "Zone 10" } },
      { field: { id: "f2", name: "Zone 2" } },
      { field: { id: "f3", name: "asset owner" } },
    ];

    expect(
      values
        .sort((a, b) => compareByName(a.field, b.field))
        .map((value) => value.field.name)
    ).toEqual(["asset owner", "Zone 2", "Zone 10"]);
  });
});

describe("findNameSortedPage", () => {
  /** Reads a page of `table`, returning full rows in the table's own order. */
  const readPage = (
    table: { id: string; name: string }[],
    page: { skip?: number; take?: number } = {}
  ) =>
    findNameSortedPage({
      readNames: () => Promise.resolve(table),
      readRows: (ids) =>
        Promise.resolve(
          table
            .filter((row) => ids.includes(row.id))
            .map((row) => ({ ...row, color: "#fff" }))
        ),
      ...page,
    });

  it("covers every row once across pages, even when names are equal", async () => {
    const table = [
      { id: "e", name: "ZZ Same" },
      { id: "b", name: "ZZ Same" },
      { id: "d", name: "ZZ other" },
      { id: "a", name: "ZZ Same" },
      { id: "c", name: "ZZ Same" },
    ];

    const first = await readPage(table, { skip: 0, take: 3 });
    const second = await readPage(table, { skip: 3, take: 3 });

    expect(first.map((row) => row.id)).toEqual(["d", "a", "b"]);
    expect(second.map((row) => row.id)).toEqual(["c", "e"]);
  });

  it("returns the full rows, and every one of them without a page size", async () => {
    expect(await readPage(rows("ZZ b", "ZZ a"))).toEqual([
      { id: "id-1", name: "ZZ a", color: "#fff" },
      { id: "id-0", name: "ZZ b", color: "#fff" },
    ]);
  });

  it("leaves out a row deleted between the two reads", async () => {
    const page = await findNameSortedPage({
      readNames: () => Promise.resolve(rows("ZZ c", "ZZ b", "ZZ a")),
      readRows: () =>
        Promise.resolve([
          { id: "id-0", name: "ZZ c" },
          { id: "id-2", name: "ZZ a" },
        ]),
    });

    expect(names(page)).toEqual(["ZZ a", "ZZ c"]);
  });

  it("does not read rows for an empty page", async () => {
    const readRows = vi.fn();

    const page = await findNameSortedPage({
      readNames: () => Promise.resolve(rows("ZZ a")),
      readRows,
      skip: 10,
      take: 10,
    });

    expect(page).toEqual([]);
    expect(readRows).not.toHaveBeenCalled();
  });

  it("keeps the first comparison in place when names are reversed", async () => {
    const table = [
      { id: "1", name: "ZZ a", active: false },
      { id: "2", name: "ZZ b", active: true },
      { id: "3", name: "ZZ c", active: false },
      { id: "4", name: "ZZ d", active: true },
    ];
    const read = (orderDirection: "asc" | "desc") =>
      findNameSortedPage({
        readNames: () => Promise.resolve(table),
        readRows: (ids) =>
          Promise.resolve(table.filter((row) => ids.includes(row.id))),
        compareFirst: (a, b) => Number(b.active) - Number(a.active),
        orderDirection,
      });

    expect(names(await read("asc"))).toEqual(["ZZ b", "ZZ d", "ZZ a", "ZZ c"]);
    expect(names(await read("desc"))).toEqual(["ZZ d", "ZZ b", "ZZ c", "ZZ a"]);
  });
});
