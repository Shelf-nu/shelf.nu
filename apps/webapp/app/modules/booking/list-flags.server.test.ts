/**
 * Tests for the bookings-list row flags.
 *
 * The "Includes unavailable assets" badge used to be computed in the browser
 * by walking each row's `bookingAssets`; it now lives in a Prisma `where`.
 * That move is exactly why these tests assert on MEANING and not only on
 * shape: a clause can be present and still be composed so that something else
 * widens it away, and a badge that silently starts flagging every
 * quantity-tracked booking is the regression this file exists to prevent — it
 * scared a customer off a booking that had already checked out cleanly.
 *
 * The three asset cases below are ported from
 * `list-bookings-content.test.tsx`, which owned them while the check was
 * client-side.
 *
 * @see {@link file://./list-flags.server.ts}
 */
import type { Prisma } from "@prisma/client";

import { db } from "~/database/db.server";
import { BOOKING_DISPOSITION_CATEGORIES } from "./checkout-attribution";
import {
  getBookingIdsWithCheckinReceipt,
  getBookingIdsWithItemsToCheckOut,
  decorateBookingsForList,
  getBookingIdsWithOutOfServiceAssets,
  getBookingIdsWithUnavailableAssets,
} from "./list-flags.server";
import { decorateBookingsWithStockConflicts } from "./stock-conflicts.server";

// @vitest-environment node
// 👋 see https://vitest.dev/guide/environment.html#environments-for-specific-files

// why: the subject is the `where` this module builds, not what a database
// returns, so the client is mocked to capture the argument.
vitest.mock("~/database/db.server", () => ({
  db: {
    booking: {
      findMany: vitest.fn().mockResolvedValue([]),
    },
    consumptionLog: {
      findMany: vitest.fn().mockResolvedValue([]),
    },
    assetKit: {
      findMany: vitest.fn().mockResolvedValue([]),
    },
    bookingAsset: {
      // A field reference, compared by identity in the captured `where`.
      fields: { quantity: "BookingAsset.quantity" },
      findMany: vitest.fn().mockResolvedValue([]),
    },
    bookingAssetSource: {
      findMany: vitest.fn().mockResolvedValue([]),
    },
  },
}));

// why: `decorateBookingsForList` composes the stock-conflict decorator, which
// has its own 1000-line suite. Mocking it keeps these tests about the second
// flag and the composition, not about stock maths.
vitest.mock("./stock-conflicts.server", () => ({
  decorateBookingsWithStockConflicts: vitest.fn(),
}));

const findManyMock = db.booking.findMany as unknown as ReturnType<
  typeof vitest.fn
>;
const logFindManyMock = db.consumptionLog.findMany as unknown as ReturnType<
  typeof vitest.fn
>;
const stockDecoratorMock =
  decorateBookingsWithStockConflicts as unknown as ReturnType<typeof vitest.fn>;

const ORG_ID = "org-1";

/** The subset of asset columns the unavailability predicate reads. */
type CandidateAsset = {
  type: "INDIVIDUAL" | "QUANTITY_TRACKED";
  availableToBook: boolean;
  custody: unknown[];
};

/**
 * Evaluates the captured asset predicate against a candidate asset.
 *
 * Models only the operator subset {@link getBookingIdsWithUnavailableAssets}
 * emits and **throws on anything else**, so an unmodelled operator fails
 * loudly instead of quietly reporting a match.
 *
 * @param clause - A node of the captured `asset` where-input
 * @param asset - The candidate asset
 * @returns Whether the clause matches
 */
function assetMatches(
  clause: Prisma.AssetWhereInput,
  asset: CandidateAsset
): boolean {
  const entries = Object.entries(clause);
  if (entries.length === 0) {
    return true;
  }

  return entries.every(([key, value]) => {
    switch (key) {
      case "OR":
        return (value as Prisma.AssetWhereInput[]).some((sub) =>
          assetMatches(sub, asset)
        );
      case "AND":
        return (value as Prisma.AssetWhereInput[]).every((sub) =>
          assetMatches(sub, asset)
        );
      case "availableToBook":
        return asset.availableToBook === value;
      case "type": {
        const operator = value as { not?: string };
        if (typeof operator?.not !== "string") {
          throw new Error(`Unmodelled type operator: ${JSON.stringify(value)}`);
        }
        return asset.type !== operator.not;
      }
      case "custody": {
        const operator = value as { some?: Record<string, unknown> };
        if (!operator?.some || Object.keys(operator.some).length > 0) {
          throw new Error(
            `Unmodelled custody operator: ${JSON.stringify(value)}`
          );
        }
        return asset.custody.length > 0;
      }
      default:
        throw new Error(`Unmodelled asset clause: ${key}`);
    }
  });
}

/**
 * Runs the lookup and returns the `asset` predicate it handed to Prisma.
 *
 * @returns The captured asset where-input
 */
async function captureAssetPredicate(): Promise<Prisma.AssetWhereInput> {
  await getBookingIdsWithUnavailableAssets({
    bookingIds: ["booking-1"],
    organizationId: ORG_ID,
  });

  const where = findManyMock.mock.calls[0][0].where as Prisma.BookingWhereInput;

  return (
    where.bookingAssets as {
      some: { asset: Prisma.AssetWhereInput };
    }
  ).some.asset;
}

beforeEach(() => {
  vitest.clearAllMocks();
  findManyMock.mockResolvedValue([]);
  stockDecoratorMock.mockImplementation(
    ({ bookings }: { bookings: Array<{ id: string }> }) =>
      Promise.resolve(
        bookings.map((booking) => ({ ...booking, hasStockConflict: false }))
      )
  );
});

describe("getBookingIdsWithUnavailableAssets — which assets count", () => {
  it("does NOT flag a quantity-tracked asset that merely has units on custody", async () => {
    const predicate = await captureAssetPredicate();

    // 20 of 29 units are with a custodian; the booking drew on the free 9.
    expect(
      assetMatches(predicate, {
        type: "QUANTITY_TRACKED",
        availableToBook: true,
        custody: [{ id: "custody-1", quantity: 20 }],
      })
    ).toBe(false);
  });

  it("DOES flag an individual asset in custody — one custodian holds the one thing", async () => {
    const predicate = await captureAssetPredicate();

    expect(
      assetMatches(predicate, {
        type: "INDIVIDUAL",
        availableToBook: true,
        custody: [{ id: "custody-1" }],
      })
    ).toBe(true);
  });

  it("DOES flag a quantity-tracked asset marked as not available to book", async () => {
    const predicate = await captureAssetPredicate();

    // `availableToBook` is type-agnostic: the flag means "never bookable".
    expect(
      assetMatches(predicate, {
        type: "QUANTITY_TRACKED",
        availableToBook: false,
        custody: [],
      })
    ).toBe(true);
  });

  it("does NOT flag a bookable asset nobody holds", async () => {
    const predicate = await captureAssetPredicate();

    expect(
      assetMatches(predicate, {
        type: "INDIVIDUAL",
        availableToBook: true,
        custody: [],
      })
    ).toBe(false);
  });
});

describe("getBookingIdsWithUnavailableAssets — scoping", () => {
  it("scopes to the caller's organization", async () => {
    await getBookingIdsWithUnavailableAssets({
      bookingIds: ["booking-1"],
      organizationId: ORG_ID,
    });

    const where = findManyMock.mock.calls[0][0]
      .where as Prisma.BookingWhereInput;

    expect(where.organizationId).toBe(ORG_ID);
    expect(where.id).toEqual({ in: ["booking-1"] });
  });

  it("leaves settled bookings unflagged — a finished booking has no problem to report", async () => {
    await getBookingIdsWithUnavailableAssets({
      bookingIds: ["booking-1"],
      organizationId: ORG_ID,
    });

    const where = findManyMock.mock.calls[0][0]
      .where as Prisma.BookingWhereInput;

    expect(where.status).toEqual({
      notIn: ["COMPLETE", "CANCELLED", "ARCHIVED"],
    });
  });

  it("issues no query at all for an empty page", async () => {
    const flagged = await getBookingIdsWithUnavailableAssets({
      bookingIds: [],
      organizationId: ORG_ID,
    });

    expect(findManyMock).not.toHaveBeenCalled();
    expect(flagged.size).toBe(0);
  });

  it("returns the ids the query matched", async () => {
    findManyMock.mockResolvedValue([{ id: "booking-2" }]);

    const flagged = await getBookingIdsWithUnavailableAssets({
      bookingIds: ["booking-1", "booking-2"],
      organizationId: ORG_ID,
    });

    expect([...flagged]).toEqual(["booking-2"]);
  });
});

/**
 * The row's "Check out remaining" button is offered only when the server's
 * "Check out remaining" would find something to send: a quantity-tracked
 * slice with units left, or an individual item that is Available and was not
 * returned by a partial check-in. The query narrows to candidate slices; the
 * partial check-in exclusion runs on its result.
 */
describe("getBookingIdsWithItemsToCheckOut", () => {
  /** One slice as the lookup returns it. */
  type Slice = {
    id: string;
    assetId: string;
    quantity: number;
    assetKitId: string | null;
    checkedOutAt: Date | null;
    checkedInAt: Date | null;
    sourceAllocation?: "LEGACY" | "AUTO" | "MANUAL" | "KIT";
    asset: { type: "INDIVIDUAL" | "QUANTITY_TRACKED"; status: string };
  };

  const OUT = new Date("2026-10-01T09:00:00Z");
  const BACK = new Date("2026-10-02T09:00:00Z");

  /** A slice with sensible defaults: one unit, standalone, never sent out. */
  function slice(overrides: Partial<Slice> & Pick<Slice, "id" | "assetId">) {
    return {
      quantity: 1,
      assetKitId: null,
      checkedOutAt: null,
      checkedInAt: null,
      asset: { type: "INDIVIDUAL" as const, status: "AVAILABLE" },
      ...overrides,
    };
  }

  /** A booking as the lookup returns it. */
  function lookupRow(
    id: string,
    {
      slices = [],
      checkouts = [],
      returned = [],
    }: {
      slices?: Slice[];
      checkouts?: {
        assetIds: string[];
        quantities: number[];
        bookingAssetIds: string[];
      }[];
      returned?: string[];
    } = {}
  ) {
    return {
      id,
      bookingAssets: slices,
      partialCheckouts: checkouts,
      partialCheckins: returned.length ? [{ assetIds: returned }] : [],
    };
  }

  async function flagged(row: ReturnType<typeof lookupRow>) {
    findManyMock.mockResolvedValue([row]);
    return getBookingIdsWithItemsToCheckOut({
      bookingIds: [row.id],
      organizationId: ORG_ID,
    });
  }

  it("flags a booking with an individual item that is free to go out", async () => {
    const ids = await flagged(
      lookupRow("b1", { slices: [slice({ id: "s1", assetId: "a1" })] })
    );

    expect(ids).toEqual(new Set(["b1"]));
  });

  it("does not flag an item a partial check-in already returned", async () => {
    const ids = await flagged(
      lookupRow("b1", {
        slices: [slice({ id: "s1", assetId: "a1" })],
        returned: ["a1"],
      })
    );

    expect(ids.size).toBe(0);
  });

  it("does not flag a booking with no candidate slice, such as an item busy elsewhere", async () => {
    // An individual item in custody or out on another booking is not
    // Available, so the query returns no slice for it.
    const ids = await flagged(lookupRow("b1"));

    expect(ids.size).toBe(0);
  });

  it("does not flag a quantity-tracked slice sent out in full with one click", async () => {
    const ids = await flagged(
      lookupRow("b1", {
        slices: [
          slice({
            id: "s1",
            assetId: "q1",
            quantity: 10,
            checkedOutAt: OUT,
            asset: { type: "QUANTITY_TRACKED", status: "CHECKED_OUT" },
          }),
        ],
      })
    );

    expect(ids.size).toBe(0);
  });

  it("flags a quantity-tracked slice only partly sent out by scanning", async () => {
    const ids = await flagged(
      lookupRow("b1", {
        slices: [
          slice({
            id: "s1",
            assetId: "q1",
            quantity: 10,
            checkedOutAt: OUT,
            asset: { type: "QUANTITY_TRACKED", status: "CHECKED_OUT" },
          }),
        ],
        checkouts: [
          { assetIds: ["q1"], quantities: [3], bookingAssetIds: ["s1"] },
        ],
      })
    );

    expect(ids).toEqual(new Set(["b1"]));
  });

  it("flags a quantity-tracked slice that came back in full while a sibling slice is still out", async () => {
    // Two slices of one pool, sent out together with one click. A partial
    // check-in returned the kit slice in full; the standalone slice still
    // owes its units, so the asset is not on the check-in's list. The server
    // offers to send the returned slice again, so the row has to as well.
    const ids = await flagged(
      lookupRow("b1", {
        slices: [
          slice({
            id: "s-loose",
            assetId: "q1",
            quantity: 4,
            checkedOutAt: OUT,
            asset: { type: "QUANTITY_TRACKED", status: "CHECKED_OUT" },
          }),
          slice({
            id: "s-kit",
            assetId: "q1",
            quantity: 2,
            assetKitId: "ak1",
            checkedOutAt: OUT,
            checkedInAt: BACK,
            asset: { type: "QUANTITY_TRACKED", status: "CHECKED_OUT" },
          }),
        ],
      })
    );

    expect(ids).toEqual(new Set(["b1"]));
  });

  it("asks for underway bookings, their candidate slices and both kinds of session", async () => {
    findManyMock.mockResolvedValue([]);

    await getBookingIdsWithItemsToCheckOut({
      bookingIds: ["booking-1", "booking-2"],
      organizationId: ORG_ID,
    });

    const [{ where, select }] = findManyMock.mock.calls[0] as [
      { where: Record<string, unknown>; select: Record<string, unknown> },
    ];
    expect(where).toEqual({
      id: { in: ["booking-1", "booking-2"] },
      organizationId: ORG_ID,
      status: { in: ["ONGOING", "OVERDUE"] },
    });
    expect(select).toMatchObject({
      bookingAssets: {
        // Every slice of a quantity-tracked pool (the claim attribution needs
        // the siblings), and individual items only while they are Available.
        where: {
          OR: [
            { asset: { type: "QUANTITY_TRACKED" } },
            { asset: { type: "INDIVIDUAL", status: "AVAILABLE" } },
          ],
        },
      },
      partialCheckouts: {
        select: { assetIds: true, quantities: true, bookingAssetIds: true },
      },
      partialCheckins: { select: { assetIds: true } },
    });
  });

  it("flags a converted pool slice raised while out, by its pending source units", async () => {
    // Booked 5, all 5 sent with the Check out button, then raised to 8.
    const sourceFindMany = db.bookingAssetSource
      .findMany as unknown as ReturnType<typeof vitest.fn>;
    sourceFindMany.mockResolvedValueOnce([
      {
        bookingAssetId: "s1",
        quantity: 5,
        outQuantity: 5,
        releasedQuantity: 0,
      },
      {
        bookingAssetId: "s1",
        quantity: 3,
        outQuantity: 0,
        releasedQuantity: 0,
      },
    ]);

    const ids = await flagged(
      lookupRow("b1", {
        slices: [
          slice({
            id: "s1",
            assetId: "pens",
            quantity: 8,
            checkedOutAt: OUT,
            sourceAllocation: "AUTO",
            asset: { type: "QUANTITY_TRACKED", status: "CHECKED_OUT" },
          }),
        ],
      })
    );

    expect(ids).toEqual(new Set(["b1"]));
    expect(sourceFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: ORG_ID, bookingAssetId: { in: ["s1"] } },
      })
    );
  });

  it("skips the query for an empty page", async () => {
    const ids = await getBookingIdsWithItemsToCheckOut({
      bookingIds: [],
      organizationId: ORG_ID,
    });

    expect(ids.size).toBe(0);
    expect(findManyMock).not.toHaveBeenCalled();
  });
});

describe("decorateBookingsForList", () => {
  const BOOKINGS = [
    { id: "booking-1", status: "RESERVED", from: null, to: null },
    { id: "booking-2", status: "RESERVED", from: null, to: null },
  ] as unknown as Parameters<typeof decorateBookingsForList>[0]["bookings"];

  /**
   * The booking lookups share `db.booking.findMany`; tell them apart by their
   * `where` and `select`. The unavailable lookup filters slices by asset, the
   * receipt lookups by slice marker, and the items lookup reads the partial
   * check-ins.
   */
  function answerLookups({
    unavailable,
    itemsToCheckOut,
  }: {
    unavailable: string[];
    itemsToCheckOut: string[];
  }) {
    findManyMock.mockImplementation(
      ({
        where,
        select,
      }: {
        where: { bookingAssets?: { some: Record<string, unknown> } };
        select: Record<string, unknown>;
      }) => {
        const slice = where.bookingAssets?.some;
        if (slice && "asset" in slice) {
          return Promise.resolve(unavailable.map((id) => ({ id })));
        }
        // The receipt lookups: booking-2 went out and has been checked in.
        if (slice && "checkedOutAt" in slice) {
          return Promise.resolve([
            { id: "booking-2", status: "COMPLETE", bookingAssets: [] },
          ]);
        }
        if (slice && "checkedInAt" in slice) {
          return Promise.resolve([{ id: "booking-2" }]);
        }
        if (!("partialCheckins" in select)) {
          throw new Error("Unexpected booking lookup");
        }
        return Promise.resolve(
          itemsToCheckOut.map((id) => ({
            id,
            bookingAssets: [
              {
                id: `${id}-slice`,
                assetId: `${id}-asset`,
                quantity: 1,
                assetKitId: null,
                checkedOutAt: null,
                checkedInAt: null,
                asset: { type: "INDIVIDUAL", status: "AVAILABLE" },
              },
            ],
            partialCheckouts: [],
            partialCheckins: [],
          }))
        );
      }
    );
  }

  it("attaches all four flags, preserving the row's own fields", async () => {
    answerLookups({
      unavailable: ["booking-2"],
      itemsToCheckOut: ["booking-1"],
    });

    const rows = await decorateBookingsForList({
      bookings: BOOKINGS,
      organizationId: ORG_ID,
    });

    expect(rows).toEqual([
      expect.objectContaining({
        id: "booking-1",
        status: "RESERVED",
        hasStockConflict: false,
        hasUnavailableAssets: false,
        hasItemsToCheckOut: true,
        canPrintCheckinReceipt: false,
      }),
      expect.objectContaining({
        id: "booking-2",
        hasStockConflict: false,
        hasUnavailableAssets: true,
        hasItemsToCheckOut: false,
        canPrintCheckinReceipt: true,
      }),
    ]);
  });

  it("renders the list unflagged rather than throwing when a lookup fails", async () => {
    // A decorative flag must never 500 a bookings list.
    findManyMock.mockRejectedValue(new Error("connection lost"));

    const rows = await decorateBookingsForList({
      bookings: BOOKINGS,
      organizationId: ORG_ID,
    });

    expect(rows.map((row) => row.hasUnavailableAssets)).toEqual([false, false]);
    expect(rows.map((row) => row.hasItemsToCheckOut)).toEqual([false, false]);
  });

  it("attaches the out-of-service flag from its own lookup", async () => {
    // Only the out-of-service lookup filters slices by `outOfServiceAt`; it
    // matches booking-1, and every other lookup matches nothing.
    findManyMock.mockImplementation(
      ({
        where,
      }: {
        where: {
          bookingAssets?: { some?: { asset?: { outOfServiceAt?: unknown } } };
        };
      }) =>
        Promise.resolve(
          where.bookingAssets?.some?.asset?.outOfServiceAt
            ? [{ id: "booking-1" }]
            : []
        )
    );

    const rows = await decorateBookingsForList({
      bookings: BOOKINGS,
      organizationId: ORG_ID,
    });

    expect(rows.map((row) => [row.id, row.hasOutOfServiceAssets])).toEqual([
      ["booking-1", true],
      ["booking-2", false],
    ]);
  });
});

describe("getBookingIdsWithCheckinReceipt", () => {
  beforeEach(() => {
    findManyMock.mockReset();
    logFindManyMock.mockReset();
  });

  /**
   * What the database holds for one booking on the page: its status and its
   * slices, each with its asset type and two markers.
   */
  type StoredBooking = {
    id: string;
    status: string;
    slices: Array<{
      assetId: string;
      type: "INDIVIDUAL" | "QUANTITY_TRACKED";
      checkedOutAt: Date | null;
      checkedInAt: Date | null;
    }>;
  };

  /**
   * Answers the two booking lookups the way Prisma would over `stored`,
   * evaluating the `some` marker filter and the quantity-tracked slice select
   * each lookup sends. Any other filter shape throws, so a query that stops
   * using existence filters fails here instead of passing on a loose mock.
   */
  function answerFrom(stored: StoredBooking[]) {
    findManyMock.mockImplementation(
      ({
        where,
        select,
      }: {
        where: {
          id: { in: string[] };
          bookingAssets: {
            some: Record<"checkedOutAt" | "checkedInAt", { not: null }>;
          };
        };
        select: { bookingAssets?: unknown };
      }) => {
        const [marker, ...rest] = Object.keys(
          where.bookingAssets.some
        ) as Array<"checkedOutAt" | "checkedInAt">;
        if (rest.length > 0 || where.bookingAssets.some[marker]?.not !== null) {
          throw new Error(
            `Unmodelled slice filter: ${JSON.stringify(where.bookingAssets)}`
          );
        }
        const matching = stored.filter(
          (booking) =>
            where.id.in.includes(booking.id) &&
            booking.slices.some((slice) => slice[marker] !== null)
        );
        return Promise.resolve(
          matching.map((booking) =>
            select.bookingAssets
              ? {
                  id: booking.id,
                  status: booking.status,
                  bookingAssets: booking.slices
                    .filter((slice) => slice.type === "QUANTITY_TRACKED")
                    .map((slice) => ({ assetId: slice.assetId })),
                }
              : { id: booking.id }
          )
        );
      }
    );
  }

  const OUT = new Date("2026-09-01T09:00:00.000Z");
  const IN = new Date("2026-09-02T10:00:00.000Z");

  /** The bookings the parity cases cover, one per branch of the rule. */
  const STORED: StoredBooking[] = [
    {
      id: "returned",
      status: "ONGOING",
      slices: [
        {
          assetId: "a",
          type: "INDIVIDUAL",
          checkedOutAt: OUT,
          checkedInAt: IN,
        },
      ],
    },
    {
      id: "still-out",
      status: "ONGOING",
      slices: [
        {
          assetId: "b",
          type: "QUANTITY_TRACKED",
          checkedOutAt: OUT,
          checkedInAt: null,
        },
      ],
    },
    {
      id: "part-returned-quantity",
      status: "ONGOING",
      slices: [
        {
          assetId: "c",
          type: "QUANTITY_TRACKED",
          checkedOutAt: OUT,
          checkedInAt: null,
        },
      ],
    },
    {
      id: "finished-nothing-in",
      status: "COMPLETE",
      slices: [
        {
          assetId: "e",
          type: "INDIVIDUAL",
          checkedOutAt: OUT,
          checkedInAt: null,
        },
      ],
    },
    {
      id: "archived-never-out",
      status: "ARCHIVED",
      slices: [
        {
          assetId: "d",
          type: "QUANTITY_TRACKED",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    },
  ];

  it("flags each booking the receipt rule accepts, with three page-wide queries", async () => {
    answerFrom(STORED);
    logFindManyMock.mockResolvedValue([
      { bookingId: "part-returned-quantity", assetId: "c" },
    ]);
    const bookingIds = STORED.map((booking) => booking.id);

    const ids = await getBookingIdsWithCheckinReceipt({
      bookingIds,
      organizationId: ORG_ID,
    });

    expect([...ids].sort()).toEqual([
      "finished-nothing-in",
      "part-returned-quantity",
      "returned",
    ]);
    // Two booking lookups and one log lookup for the whole page, never one
    // per row.
    expect(findManyMock).toHaveBeenCalledTimes(2);
    expect(logFindManyMock).toHaveBeenCalledTimes(1);
    expect(logFindManyMock.mock.calls[0][0].where).toMatchObject({
      bookingId: { in: bookingIds },
      booking: { organizationId: ORG_ID },
      // Every disposition the booking page counts as accounted units, so the
      // list never greys out a receipt the page would print.
      category: { in: [...BOOKING_DISPOSITION_CATEGORIES] },
    });
  });

  it("asks with existence filters on the page's ids, reading only quantity-tracked asset ids", async () => {
    answerFrom([]);
    logFindManyMock.mockResolvedValue([]);
    const bookingIds = ["booking-1", "booking-2"];

    await getBookingIdsWithCheckinReceipt({
      bookingIds,
      organizationId: ORG_ID,
    });

    const calls = findManyMock.mock.calls.map(([args]) => args);
    expect(calls).toEqual(
      expect.arrayContaining([
        {
          where: {
            id: { in: bookingIds },
            organizationId: ORG_ID,
            bookingAssets: { some: { checkedOutAt: { not: null } } },
          },
          select: {
            id: true,
            status: true,
            bookingAssets: {
              where: { asset: { type: "QUANTITY_TRACKED" } },
              select: { assetId: true },
            },
          },
        },
        {
          where: {
            id: { in: bookingIds },
            organizationId: ORG_ID,
            bookingAssets: { some: { checkedInAt: { not: null } } },
          },
          select: { id: true },
        },
      ])
    );
  });

  it("does not count a log whose asset is no longer on the booking", async () => {
    answerFrom([STORED[2]]);
    logFindManyMock.mockResolvedValue([
      { bookingId: "part-returned-quantity", assetId: "gone" },
    ]);

    const ids = await getBookingIdsWithCheckinReceipt({
      bookingIds: ["part-returned-quantity"],
      organizationId: ORG_ID,
    });

    expect(ids.size).toBe(0);
  });

  it("counts a log of a slice since removed from the booking: the receipt prints it in its own section", async () => {
    answerFrom([STORED[2]]);
    logFindManyMock.mockResolvedValue([
      {
        bookingId: "part-returned-quantity",
        assetId: "gone",
        removedFromBookingAt: new Date("2026-09-03T09:00:00Z"),
      },
    ]);

    const ids = await getBookingIdsWithCheckinReceipt({
      bookingIds: ["part-returned-quantity"],
      organizationId: ORG_ID,
    });

    expect([...ids]).toEqual(["part-returned-quantity"]);
  });

  it("offers the receipt when the only slice that went out was removed", async () => {
    answerFrom([
      {
        id: "only-removed-went-out",
        status: "ONGOING",
        slices: [
          {
            assetId: "q",
            type: "QUANTITY_TRACKED",
            checkedOutAt: null,
            checkedInAt: null,
          },
        ],
      },
    ]);
    logFindManyMock.mockResolvedValue([
      {
        bookingId: "only-removed-went-out",
        assetId: "gone",
        removedFromBookingAt: new Date("2026-09-03T09:00:00Z"),
      },
    ]);

    const ids = await getBookingIdsWithCheckinReceipt({
      bookingIds: ["only-removed-went-out"],
      organizationId: ORG_ID,
    });

    expect([...ids]).toEqual(["only-removed-went-out"]);
  });

  it("does not count a log on an asset the booking holds as an individual item", async () => {
    answerFrom([
      {
        id: "individual-logged",
        status: "ONGOING",
        slices: [
          {
            assetId: "f",
            type: "INDIVIDUAL",
            checkedOutAt: OUT,
            checkedInAt: null,
          },
        ],
      },
    ]);
    logFindManyMock.mockResolvedValue([
      { bookingId: "individual-logged", assetId: "f" },
    ]);

    const ids = await getBookingIdsWithCheckinReceipt({
      bookingIds: ["individual-logged"],
      organizationId: ORG_ID,
    });

    expect(ids.size).toBe(0);
  });

  it("runs no query for an empty page", async () => {
    expect(
      await getBookingIdsWithCheckinReceipt({
        bookingIds: [],
        organizationId: ORG_ID,
      })
    ).toEqual(new Set());
    expect(findManyMock).not.toHaveBeenCalled();
  });
});

describe("getBookingIdsWithOutOfServiceAssets", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    findManyMock.mockResolvedValue([]);
  });

  it("asks for open bookings with an out-of-service asset still to go out", async () => {
    findManyMock.mockResolvedValue([{ id: "b1" }]);

    const flagged = await getBookingIdsWithOutOfServiceAssets({
      bookingIds: ["b1", "b2"],
      organizationId: ORG_ID,
    });

    expect(flagged).toEqual(new Set(["b1"]));
    expect(findManyMock).toHaveBeenCalledWith({
      where: {
        id: { in: ["b1", "b2"] },
        organizationId: ORG_ID,
        // A finished, cancelled or archived booking has nothing left to start.
        status: { notIn: ["COMPLETE", "CANCELLED", "ARCHIVED"] },
        bookingAssets: {
          some: {
            // Only a slice the booking has not sent out, of an asset that is
            // out of service and not archived.
            checkedOutAt: null,
            asset: { archivedAt: null, outOfServiceAt: { not: null } },
          },
        },
      },
      select: { id: true },
    });
  });

  it("issues no query for an empty page", async () => {
    const flagged = await getBookingIdsWithOutOfServiceAssets({
      bookingIds: [],
      organizationId: ORG_ID,
    });

    expect(flagged).toEqual(new Set());
    expect(findManyMock).not.toHaveBeenCalled();
  });

  describe("a kit is judged by its current members", () => {
    const assetKitFindMany = db.assetKit.findMany as unknown as ReturnType<
      typeof vitest.fn
    >;
    const sliceFindMany = db.bookingAsset.findMany as unknown as ReturnType<
      typeof vitest.fn
    >;

    afterEach(() => {
      assetKitFindMany.mockReset().mockResolvedValue([]);
      sliceFindMany.mockReset().mockResolvedValue([]);
    });

    /**
     * Camera Kit holds Lens, out of service, which b2 already sent out.
     * b1, b2 and b3 hold the kit through a slice still to go out: b1 through
     * Body's kit-driven slice, b2 through a slice written before `sourceKitId`
     * existed, b3 through Body booked on its own.
     */
    function answerKitReads() {
      assetKitFindMany.mockImplementation(
        ({ where }: { where: { id?: unknown } }) =>
          Promise.resolve(
            where.id
              ? // The legacy slice's membership row.
                [{ id: "ak-body", kitId: "kit-camera" }]
              : [
                  {
                    kitId: "kit-camera",
                    asset: { id: "lens", bookingAssets: [{ bookingId: "b2" }] },
                  },
                ]
          )
      );
      const body = {
        type: "INDIVIDUAL",
        assetKits: [{ kitId: "kit-camera" }],
      };
      sliceFindMany.mockResolvedValue([
        {
          bookingId: "b1",
          assetKitId: "ak-body",
          sourceKitId: "kit-camera",
          asset: body,
        },
        {
          bookingId: "b2",
          assetKitId: "ak-body",
          sourceKitId: null,
          asset: body,
        },
        { bookingId: "b3", assetKitId: null, sourceKitId: null, asset: body },
      ]);
    }

    it("flags a booking whose kit gained an out-of-service member it has no slice for", async () => {
      answerKitReads();

      const flagged = await getBookingIdsWithOutOfServiceAssets({
        bookingIds: ["b1", "b2", "b3"],
        organizationId: ORG_ID,
      });

      // b2 already sent Lens out, so Lens does not hold its kit back there.
      expect(flagged).toEqual(new Set(["b1", "b3"]));
      // The guard's own member predicate: out of service, not archived.
      expect(assetKitFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: ORG_ID,
            asset: { archivedAt: null, outOfServiceAt: { not: null } },
          },
        })
      );
    });
  });
});
