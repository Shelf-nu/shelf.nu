import { BookingStatus, TagUseFor } from "@prisma/client";
import { describe, vitest } from "vitest";
import { USER_ID, ORGANIZATION_ID } from "@factories";
import { countFake, findManyFake } from "@helpers/find-many-fake";
import {
  NAMED_LIST_ORG,
  NAMED_LIST_ROWS,
  NAMED_LIST_SORT_CASES,
  TIED_LIST_ROWS,
} from "@helpers/named-list-sort-cases";
import { db } from "~/database/db.server";
import { bookingDraftVisibilityClause } from "~/modules/booking/draft-visibility";
import {
  createTag,
  getTags,
  getTagsForAssetTagsFilter,
  getTagsForBookingTagsFilter,
  updateTag,
} from "~/modules/tag/service.server";

// why: avoid database dependency and test tag service business logic in isolation
vitest.mock("~/database/db.server", () => ({
  db: {
    $transaction: vitest.fn().mockImplementation((callback) => callback(db)),
    tag: {
      create: vitest.fn().mockResolvedValue({}),
      update: vitest.fn().mockResolvedValue({}),
      findMany: vitest.fn().mockResolvedValue([]),
      count: vitest.fn().mockResolvedValue(0),
    },
  },
}));

describe("tag service", () => {
  beforeEach(() => {
    vitest.resetAllMocks();
  });

  describe("create", () => {
    it("should create tag", async () => {
      await createTag({
        description: "my test tag",
        organizationId: ORGANIZATION_ID,
        userId: USER_ID,
        name: "test_tag",
        color: "#ffffff",
        useFor: [TagUseFor.ASSET],
      });
      expectTagToBeCreated({
        name: "test_tag",
        description: "my test tag",
        color: "#ffffff",
        useFor: [TagUseFor.ASSET],
      });
    });

    it("should trim tag name", async () => {
      await createTag({
        description: "my test tag",
        organizationId: ORGANIZATION_ID,
        userId: USER_ID,
        name: " test_tag ",
        color: "#ffffff",
        useFor: [TagUseFor.ASSET],
      });
      expectTagToBeCreated({
        name: "test_tag",
        description: "my test tag",
        color: "#ffffff",
        useFor: [TagUseFor.ASSET],
      });
    });
  });

  describe("getTags", () => {
    /** Puts `rows` in the mocked tag table. */
    const seedTags = (rows: Record<string, unknown>[]) => {
      const table = rows.map((row) => ({ useFor: [], ...row }));
      vitest
        .mocked(db.tag.findMany)
        .mockImplementation(findManyFake(table) as never);
      vitest.mocked(db.tag.count).mockImplementation(countFake(table) as never);
    };

    /** Loads the list as the route does, from a `/tags` URL. */
    const list = (
      params: Partial<Parameters<typeof getTags>[0]> = {},
      query = ""
    ) =>
      getTags({
        organizationId: NAMED_LIST_ORG,
        userId: USER_ID,
        request: new Request(`http://localhost/tags${query}`),
        perPage: 20,
        ...params,
      });

    it.each(NAMED_LIST_SORT_CASES)(
      "sorts by orderBy=$orderBy, orderDirection=$orderDirection",
      async ({ orderBy, orderDirection, expected }) => {
        seedTags(NAMED_LIST_ROWS);

        const { tags } = await list({ orderBy, orderDirection });

        expect(tags.map((tag) => tag.name)).toEqual(expected);
      }
    );

    it.each(["name", "createdAt"])(
      "shows every tag once across pages when %s ties",
      async (orderBy) => {
        seedTags(TIED_LIST_ROWS);

        const first = await list({ orderBy, page: 1, perPage: 3 });
        const second = await list({ orderBy, page: 2, perPage: 3 });

        expect(first.tags.map((tag) => tag.id)).toEqual(["a", "b", "c"]);
        expect(second.tags.map((tag) => tag.id)).toEqual(["d", "e"]);
        expect(second.totalTags).toBe(5);
      }
    );

    it("lists and counts only the tags matching the search and the use", async () => {
      seedTags([
        { ...NAMED_LIST_ROWS[0], useFor: [TagUseFor.BOOKING] },
        { ...NAMED_LIST_ROWS[3], useFor: [TagUseFor.BOOKING] },
        { ...NAMED_LIST_ROWS[4], useFor: [TagUseFor.ASSET] },
        { ...NAMED_LIST_ROWS[4], id: "r6", useFor: [TagUseFor.BOOKING] },
      ]);

      const { tags, totalTags } = await list(
        { search: "zone" },
        "?useFor=BOOKING"
      );

      expect(tags.map((tag) => tag.id)).toEqual(["r6", "r1"]);
      expect(totalTags).toBe(2);
    });

    it("applies the search and the organization to the page's rows too", async () => {
      seedTags(NAMED_LIST_ROWS);
      // The names are read first; by the second read one tag has been renamed
      // and one belongs to another organization.
      vitest
        .mocked(db.tag.findMany)
        .mockImplementationOnce(findManyFake(NAMED_LIST_ROWS) as never)
        .mockImplementationOnce(
          findManyFake([
            { ...NAMED_LIST_ROWS[0], organizationId: "org-2" },
            { ...NAMED_LIST_ROWS[1], name: "Renamed" },
            NAMED_LIST_ROWS[4],
          ]) as never
        );

      const { tags } = await list({ search: "zz" });

      expect(tags.map((tag) => tag.name)).toEqual(["ZZ Zone 2"]);
    });

    it.each(["name", "createdAt"])(
      "counts the assets and bookings the linked lists show by default, sorted by %s",
      async (orderBy) => {
        seedTags(NAMED_LIST_ROWS);

        await list({ orderBy });

        // The tags list links each count to the asset and bookings indexes, so
        // each count must match what those lists show the viewer.
        expect(db.tag.findMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            include: {
              _count: {
                select: {
                  assets: { where: { archivedAt: null } },
                  bookings: {
                    where: {
                      status: {
                        notIn: [
                          BookingStatus.ARCHIVED,
                          BookingStatus.CANCELLED,
                        ],
                      },
                      ...bookingDraftVisibilityClause(USER_ID),
                    },
                  },
                },
              },
            },
          })
        );
      }
    );
  });

  describe("tag pickers", () => {
    it.each([
      {
        picker: "booking",
        getPickerTags: getTagsForBookingTagsFilter,
        expected: ["zz all", "ZZ Booking 2", "ZZ Booking 10"],
      },
      {
        picker: "asset",
        getPickerTags: getTagsForAssetTagsFilter,
        expected: ["zz all", "ZZ Asset 2", "ZZ Asset 10"],
      },
    ])(
      "offers the $picker tags A to Z",
      async ({ getPickerTags, expected }) => {
        vitest.mocked(db.tag.findMany).mockImplementation(
          findManyFake(
            [
              { id: "1", name: "ZZ Booking 10", useFor: [TagUseFor.BOOKING] },
              { id: "2", name: "ZZ Asset 10", useFor: [TagUseFor.ASSET] },
              { id: "3", name: "ZZ Booking 2", useFor: [TagUseFor.BOOKING] },
              { id: "4", name: "ZZ Asset 2", useFor: [TagUseFor.ASSET] },
              { id: "5", name: "zz all", useFor: [] },
            ].map((tag) => ({ ...tag, organizationId: NAMED_LIST_ORG }))
          ) as never
        );

        const { tags, totalTags } = await getPickerTags({
          organizationId: NAMED_LIST_ORG,
        });

        expect(tags.map((tag) => tag.name)).toEqual(expected);
        expect(totalTags).toBe(3);
      }
    );
  });

  describe("update", () => {
    it("should update tag", async () => {
      await updateTag({
        description: "my test tag",
        organizationId: ORGANIZATION_ID,
        id: USER_ID,
        name: "test_tag",
        color: "#ffffff",
      });
      expectTagToBeUpdated({
        name: "test_tag",
        description: "my test tag",
        organizationId: ORGANIZATION_ID,
        id: USER_ID,
        color: "#ffffff",
      });
    });

    it("should trim tag name on update", async () => {
      await updateTag({
        description: "my test tag",
        organizationId: ORGANIZATION_ID,
        id: USER_ID,
        name: " test_tag ",
        color: "#ffffff",
      });
      expectTagToBeUpdated({
        name: "test_tag",
        description: "my test tag",
        organizationId: ORGANIZATION_ID,
        id: USER_ID,
        color: "#ffffff",
      });
    });

    it("should update tag with useFor", async () => {
      await updateTag({
        description: "my test tag",
        organizationId: ORGANIZATION_ID,
        id: USER_ID,
        name: "test_tag",
        color: "#ffffff",
        useFor: [TagUseFor.ASSET],
      });
      expectTagToBeUpdated({
        name: "test_tag",
        description: "my test tag",
        organizationId: ORGANIZATION_ID,
        id: USER_ID,
        color: "#ffffff",
        useFor: [TagUseFor.ASSET],
      });
    });
  });
});

function expectTagToBeCreated({
  name,
  description,
  color,
  useFor,
}: {
  name: string;
  description: string;
  color: string;
  useFor: TagUseFor[];
}): void {
  expect(db.tag.create).toHaveBeenCalledWith({
    data: {
      name,
      description,
      color,
      useFor,
      user: {
        connect: {
          id: USER_ID,
        },
      },
      organization: {
        connect: {
          id: ORGANIZATION_ID,
        },
      },
    },
  });
}

function expectTagToBeUpdated({
  name,
  description,
  id,
  organizationId,
  color,
  useFor,
}: {
  name: string;
  description: string;
  id: string;
  organizationId: string;
  color: string;
  useFor?: TagUseFor[];
}): void {
  expect(db.tag.update).toHaveBeenCalledWith({
    where: {
      id,
      organizationId,
    },
    data: {
      name,
      description,
      color,
      useFor: {
        set: useFor,
      },
    },
  });
}
