/**
 * Order of the categories and tags the asset forms and filters offer.
 *
 * The dropdowns are seeded with a short first page, so the order decides which
 * options a person sees without searching: the selected ones first, then the
 * first 12 A to Z.
 *
 * @see {@link file://./service.server.ts}
 */
import { TagUseFor } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { countFake, findManyFake } from "@helpers/find-many-fake";
import { db } from "~/database/db.server";
import {
  getAllEntriesForCreateAndEdit,
  getCategoriesForCreateAndEdit,
  getEntitiesWithSelectedValues,
} from "./service.server";

// @vitest-environment node

// why: no database in unit tests; in-memory tables answer the category and tag
// reads, and the locations and asset models these functions also load are empty
vi.mock("~/database/db.server", () => {
  const model = () => ({ findMany: vi.fn(), count: vi.fn() });
  return {
    db: {
      category: model(),
      tag: model(),
      location: model(),
      assetModel: model(),
    },
  };
});

const ORG = "org-1";

/** 15 names, out of order in every way the forms have to get right. */
const NAMES = [
  "ZZ Zone 10",
  "ZZ Zone 2",
  "ZZ Filter",
  "ZZ Étagère",
  "zz easel",
  "ZZ Drill",
  "zz cable",
  "ZZ Bolt",
  "zz amp",
  "ZZ Shelf 12",
  "ZZ Shelf 3",
  "ZZ Shelf 1",
  "ZZ Ramp",
  "zz light",
  "ZZ Mixer",
];

/** The first 12 of them A to Z. */
const FIRST_TWELVE = [
  "zz amp",
  "ZZ Bolt",
  "zz cable",
  "ZZ Drill",
  "zz easel",
  "ZZ Étagère",
  "ZZ Filter",
  "zz light",
  "ZZ Mixer",
  "ZZ Ramp",
  "ZZ Shelf 1",
  "ZZ Shelf 3",
];

/**
 * `NAMES` as rows of one organization, with the name as the id, and a row of
 * another organization that would come first in every list.
 */
const rows = [
  ...NAMES.map((name) => ({ id: name, name, organizationId: ORG })),
  { id: "other-org", name: "ZZ Aardvark", organizationId: "org-2" },
].map((row) => ({ ...row, useFor: [TagUseFor.ASSET] }));

const names = (options: { name: string }[]) =>
  options.map((option) => option.name);

const request = (query = "") => new Request(`http://localhost/assets${query}`);

beforeEach(() => {
  vi.resetAllMocks();
  for (const [model, table] of [
    [db.category, rows],
    [db.tag, rows],
    [db.location, []],
    [db.assetModel, []],
  ] as const) {
    vi.mocked(model.findMany).mockImplementation(findManyFake(table) as never);
    vi.mocked(model.count).mockImplementation(countFake(table) as never);
  }
});

describe("getCategoriesForCreateAndEdit", () => {
  it("offers the first 12 A to Z", async () => {
    const { categories, totalCategories } = await getCategoriesForCreateAndEdit(
      { organizationId: ORG, request: request() }
    );

    expect(names(categories)).toEqual(FIRST_TWELVE);
    expect(totalCategories).toBe(15);
  });

  it("puts a selected category from outside the first 12 on top", async () => {
    const { categories } = await getCategoriesForCreateAndEdit({
      organizationId: ORG,
      request: request(),
      defaultCategory: "ZZ Zone 10",
    });

    expect(names(categories)).toEqual(["ZZ Zone 10", ...FIRST_TWELVE]);
  });

  it("sorts several selected categories among themselves", async () => {
    const { categories } = await getCategoriesForCreateAndEdit({
      organizationId: ORG,
      request: request(),
      defaultCategory: ["ZZ Zone 10", "ZZ Zone 2", "zz amp"],
    });

    expect(names(categories)).toEqual([
      "zz amp",
      "ZZ Zone 2",
      "ZZ Zone 10",
      "ZZ Bolt",
      "zz cable",
      "ZZ Drill",
      "zz easel",
      "ZZ Étagère",
      "ZZ Filter",
      "zz light",
      "ZZ Mixer",
      "ZZ Ramp",
      "ZZ Shelf 1",
      "ZZ Shelf 3",
      "ZZ Shelf 12",
    ]);
  });

  it("offers every category A to Z when the form asks for all of them", async () => {
    const { categories } = await getCategoriesForCreateAndEdit({
      organizationId: ORG,
      request: request("?getAll=category"),
    });

    expect(names(categories)).toEqual([
      ...FIRST_TWELVE,
      "ZZ Shelf 12",
      "ZZ Zone 2",
      "ZZ Zone 10",
    ]);
  });
});

describe("getEntitiesWithSelectedValues", () => {
  it("offers categories and tags selected first, then the first 12 A to Z", async () => {
    const { categories, tags, totalCategories, totalTags } =
      await getEntitiesWithSelectedValues({
        organizationId: ORG,
        allSelectedEntries: [],
        selectedCategoryIds: ["ZZ Zone 10", "ZZ Zone 2"],
        selectedTagIds: ["ZZ Zone 10", "ZZ Shelf 12"],
        selectedLocationIds: [],
      });

    expect(names(categories)).toEqual([
      "ZZ Zone 2",
      "ZZ Zone 10",
      ...FIRST_TWELVE,
    ]);
    expect(names(tags)).toEqual(["ZZ Shelf 12", "ZZ Zone 10", ...FIRST_TWELVE]);
    expect([totalCategories, totalTags]).toEqual([15, 15]);
  });

  it("leaves out tags an asset may not carry", async () => {
    const table = [
      ...rows.slice(0, 2),
      { ...rows[2], useFor: [TagUseFor.BOOKING] },
      { ...rows[3], useFor: [] },
    ];
    vi.mocked(db.tag.findMany).mockImplementation(findManyFake(table) as never);

    const { tags } = await getEntitiesWithSelectedValues({
      organizationId: ORG,
      allSelectedEntries: ["tag"],
      selectedCategoryIds: [],
      selectedTagIds: [],
      selectedLocationIds: [],
    });

    expect(names(tags)).toEqual(["ZZ Étagère", "ZZ Zone 2", "ZZ Zone 10"]);
  });
});

describe("getAllEntriesForCreateAndEdit", () => {
  it("offers every tag of the asset form A to Z", async () => {
    const { tags } = await getAllEntriesForCreateAndEdit({
      organizationId: ORG,
      request: request(),
      tagUseFor: TagUseFor.ASSET,
    });

    expect(names(tags)).toEqual([
      ...FIRST_TWELVE,
      "ZZ Shelf 12",
      "ZZ Zone 2",
      "ZZ Zone 10",
    ]);
  });
});
