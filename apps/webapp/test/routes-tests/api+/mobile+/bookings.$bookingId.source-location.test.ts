/**
 * Response contract for the source-location fields on the mobile booking
 * detail endpoint:
 *
 * 1. Each quantity-tracked slice carries `sourceLocation { id, name }`, the
 *    location its units left from at check-out, resolved through an
 *    org-scoped lookup. Individual assets never carry one.
 * 2. `checkoutSourceQuestions` lists the pools that sit at two or more
 *    locations and have not gone out yet, with the location the server picks
 *    when nothing is sent, so the phone can ask the same question the web
 *    check-out dialogs ask. An app with the `booking-sources` capability also
 *    gets the plan behind "As planned" (`plannedSummary`); an older app never
 *    does.
 *
 * @see {@link file://../../../../app/routes/api+/mobile+/bookings.$bookingId.ts} loader under test
 */

import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLoaderArgs } from "@mocks/remix";

import { db } from "~/database/db.server";
import type * as MobileAuthServer from "~/modules/api/mobile-auth.server";
import {
  requireMobileAuth,
  requireOrganizationAccess,
  getMobileUserContext,
} from "~/modules/api/mobile-auth.server";
import type * as BookingServiceServer from "~/modules/booking/service.server";
import type * as CapacityModule from "~/modules/booking/sources/capacity.server";

import { hasPermission } from "~/utils/permissions/permission.validator.server";
import { loader } from "~/routes/api+/mobile+/bookings.$bookingId";

import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { mobileUserContext } from "@helpers/mobile-user-context";

// @vitest-environment node

// why: db is the integration boundary. The booking row and every read the
// loader makes are fixtures; the ones this suite varies are the pools'
// placements and the recorded source locations.
vi.mock("~/database/db.server", () => ({
  db: {
    booking: { findFirst: vi.fn() },
    // why: the lifecycle-progress roll-up reads the slice markers
    // (BookingAsset.checkedOutAt/checkedInAt) plus the checkout sessions to
    // judge dispatched units per asset, and the asset order counts the
    // sessions and the quantity-tracked assets' disposition logs per slice;
    // stub all three to empty - not what this suite checks
    // serialization contract under test.
    bookingAsset: { findMany: vi.fn().mockResolvedValue([]) },
    partialBookingCheckout: { findMany: vi.fn().mockResolvedValue([]) },
    consumptionLog: { findMany: vi.fn().mockResolvedValue([]) },
    // why: the fixture's kit-driven slices make the loader describe the kits
    // they belong to. What those kits look like is pinned by the sibling kits
    // test; here the payload only has to exist.
    kit: { findMany: vi.fn().mockResolvedValue([]) },
    // why: the check-out "From location" read and the source-name lookup.
    // Each case sets what its pools look like.
    asset: { findMany: vi.fn().mockResolvedValue([]) },
    assetLocation: { findMany: vi.fn().mockResolvedValue([]) },
    custody: { findMany: vi.fn().mockResolvedValue([]) },
    location: { findMany: vi.fn().mockResolvedValue([]) },
    // why: a converted slice's planned source rows, read for the plan the
    // "As planned" option names (and an older phone's default).
    bookingAssetSource: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

// why: mobile-auth is the request-auth boundary - it resolves the actor and
// org from a Supabase JWT. Stub requireMobileAuth/requireOrganizationAccess/
// assertMobileCanUseBookings/getMobileUserContext so the test drives a
// deterministic authenticated user + org without real JWT verification;
// not what this suite checks serialization contract under test.
vi.mock("~/modules/api/mobile-auth.server", async () => {
  const actual = await vi.importActual<typeof MobileAuthServer>(
    "~/modules/api/mobile-auth.server"
  );
  return {
    ...actual,
    requireMobileAuth: vi.fn(),
    requireOrganizationAccess: vi.fn(),
    assertMobileCanUseBookings: vi.fn(),
    getMobileUserContext: vi.fn(),
  };
});

// why: the QT-remaining helpers hit `tx.bookingAsset` / `tx.consumptionLog`
// directly (not through the mocked `db.booking`/`db.partialBookingCheckout`
// above) - stub them to fixed values since per-asset remaining is unrelated
// to the source-location contract under test. `bookingDraftVisibilityClause`
// is kept real (pure where-clause builder, no db access) since it feeds the
// mocked `findFirst`'s arguments only.
vi.mock("~/modules/booking/service.server", async () => {
  const actual = await vi.importActual<typeof BookingServiceServer>(
    "~/modules/booking/service.server"
  );
  const computeBookingAssetRemaining = vi.fn().mockResolvedValue(0);
  const computeBookingAssetRemainingToCheckOut = vi.fn().mockResolvedValue(0);
  /** Answers a batched read one asset at a time, from a per-asset mock. */
  const perAsset =
    (single: typeof computeBookingAssetRemaining) =>
    async (client: unknown, bookingId: string, assetIds: string[]) =>
      new Map(
        await Promise.all(
          assetIds.map(
            async (assetId): Promise<[string, number]> => [
              assetId,
              await single(client, bookingId, assetId),
            ]
          )
        )
      );
  return {
    ...actual,
    computeBookingAssetRemaining,
    computeBookingAssetRemainingToCheckOut,
    // why: the loader reads every asset's remaining units in one batched call
    // each. These answer from the per-asset mocks above, so a test sets an
    // asset's remaining the same way whichever helper the loader calls.
    computeBookingCheckinRemaining: vi.fn(
      async (client: unknown, bookingId: string, assetIds: string[]) => ({
        byAsset: await perAsset(computeBookingAssetRemaining)(
          client,
          bookingId,
          assetIds
        ),
        bySlice: new Map<string, number>(),
      })
    ),
    computeBookingAssetsRemainingToCheckOut: vi.fn(
      perAsset(computeBookingAssetRemainingToCheckOut)
    ),
    getDetailedPartialCheckinData: vi
      .fn()
      .mockResolvedValue({ checkedInAssetIds: [], partialCheckinDetails: {} }),
  };
});

// why: the free-units read behind each option's "N of T available" walks
// every overlapping booking's holds, a suite of its own (capacity.server).
// No figures leaves each option bounded by the units on hand.
vi.mock(
  "~/modules/booking/sources/capacity.server",
  async (importOriginal) => ({
    ...(await importOriginal<typeof CapacityModule>()),
    computeFreeBySourceForPools: vi.fn(() => Promise.resolve(new Map())),
  })
);

// why: booking settings + permission checks are unrelated to the
// source-location fields under test - stub them to fixed values.
vi.mock("~/modules/booking-settings/service.server", () => ({
  getBookingSettingsForOrganization: vi.fn().mockResolvedValue({
    requireExplicitCheckinForAdmin: false,
    requireExplicitCheckinForSelfService: false,
    countKitsAsSingleUnit: false,
  }),
}));
vi.mock("~/utils/permissions/permission.validator.server", () => ({
  hasPermission: vi.fn().mockResolvedValue(false),
}));

const requireMobileAuthMock = vi.mocked(requireMobileAuth);
const requireOrganizationAccessMock = vi.mocked(requireOrganizationAccess);
const getMobileUserContextMock = vi.mocked(getMobileUserContext);

beforeEach(() => {
  vi.clearAllMocks();
  // `clearAllMocks` keeps implementations, so put back the empty default a
  // case may have replaced.
  vi.mocked(db.bookingAsset.findMany).mockResolvedValue([] as never);
  vi.mocked(db.assetLocation.findMany).mockResolvedValue([] as never);
  vi.mocked(db.bookingAssetSource.findMany).mockResolvedValue([] as never);
  requireMobileAuthMock.mockResolvedValue({
    user: { id: "user-1" },
  } as Awaited<ReturnType<typeof requireMobileAuth>>);
  requireOrganizationAccessMock.mockResolvedValue("org-1");
  getMobileUserContextMock.mockResolvedValue(
    mobileUserContext({ roles: [OrganizationRoles.ADMIN] })
  );
});

const POOL = {
  id: "pool-1",
  title: "AA Batteries",
  status: "AVAILABLE",
  type: "QUANTITY_TRACKED",
  unitOfMeasure: "pcs",
  consumptionType: "ONE_WAY",
  mainImage: null,
  category: null,
  assetKits: [],
};
const CAMERA = {
  id: "cam-1",
  title: "Camera",
  status: "AVAILABLE",
  type: "INDIVIDUAL",
  unitOfMeasure: null,
  consumptionType: null,
  mainImage: null,
  category: null,
  assetKits: [],
};

/** A booking row as `booking.findFirst` returns it. */
function bookingRow(
  status: string,
  bookingAssets: Array<Record<string, unknown>>
) {
  return {
    id: "booking-1",
    name: "Shoot",
    description: null,
    status,
    from: new Date("2026-09-25T09:00:00.000Z"),
    to: new Date("2026-09-27T09:00:00.000Z"),
    createdAt: new Date("2026-09-01T00:00:00.000Z"),
    updatedAt: new Date("2026-09-01T00:00:00.000Z"),
    creator: null,
    custodianUser: null,
    custodianTeamMember: null,
    tags: [],
    bookingAssets,
    modelRequests: [],
    _count: { bookingAssets: bookingAssets.length },
  };
}

async function getBooking(headers?: Record<string, string>) {
  const response = await loader(
    createLoaderArgs({
      request: new Request(
        "http://localhost:3000/api/mobile/bookings/booking-1",
        { headers }
      ),
      params: { bookingId: "booking-1" },
    })
  );
  assertIsDataWithResponseInit(response);
  return response.data as {
    booking: {
      assets: Array<{
        id: string;
        slices: Array<{
          bookingAssetId: string;
          sourceLocation: { id: string; name: string } | null;
          returnOrigin?: { locationId: string | null; label: string };
        }>;
      }>;
    };
    canChooseReturnLocation: boolean;
    checkoutSourceQuestions: Array<{
      sliceId: string;
      defaultLocationId: string | null;
      placements: Array<{ locationId: string; placed: number }>;
      plannedSummary?: string;
    }>;
  };
}

describe("GET /api/mobile/bookings/:bookingId source locations", () => {
  it("names the location each pool slice left from, and never an individual asset's", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue(
      bookingRow("ONGOING", [
        {
          id: "ba-pool",
          quantity: 10,
          assetKitId: null,
          sourceLocationId: "loc-studio",
          asset: POOL,
        },
        {
          id: "ba-cam",
          quantity: 1,
          assetKitId: null,
          sourceLocationId: "loc-studio",
          asset: CAMERA,
        },
      ]) as never
    );
    vi.mocked(db.location.findMany).mockResolvedValue([
      { id: "loc-studio", name: "Studio" },
    ] as never);
    // The pool sits at two manual placements.
    vi.mocked(db.assetLocation.findMany).mockResolvedValue([
      { assetId: "pool-1" },
      { assetId: "pool-1" },
    ] as never);

    const body = await getBooking();

    const slice = (id: string) =>
      body.booking.assets
        .flatMap((asset) => asset.slices)
        .find((s) => s.bookingAssetId === id);
    expect(slice("ba-pool")?.sourceLocation).toEqual({
      id: "loc-studio",
      name: "Studio",
    });
    expect(slice("ba-cam")?.sourceLocation).toBeNull();
    expect(db.location.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["loc-studio"] }, organizationId: "org-1" },
      })
    );
  });

  it("sends no source for a pool at one location, the same as the web booking row", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue(
      bookingRow("ONGOING", [
        {
          id: "ba-pool",
          quantity: 10,
          assetKitId: null,
          sourceLocationId: "loc-studio",
          asset: POOL,
        },
      ]) as never
    );
    vi.mocked(db.location.findMany).mockResolvedValue([
      { id: "loc-studio", name: "Studio" },
    ] as never);
    vi.mocked(db.assetLocation.findMany).mockResolvedValue([
      { assetId: "pool-1" },
    ] as never);

    const body = await getBooking();

    expect(body.booking.assets[0].slices[0].sourceLocation).toBeNull();
  });

  it("lists a pool at two locations that has not gone out, pre-picking the one with most units", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue(
      bookingRow("RESERVED", [
        {
          id: "ba-pool",
          quantity: 10,
          assetKitId: null,
          sourceLocationId: null,
          asset: POOL,
        },
      ]) as never
    );
    // The questions read asks for slices still at 0 units out; every other
    // slice read in the loader gets nothing.
    vi.mocked(db.bookingAsset.findMany).mockImplementation(((args: {
      where?: { checkedOutQuantity?: number };
    }) =>
      Promise.resolve(
        args?.where?.checkedOutQuantity === 0
          ? [{ id: "ba-pool", assetId: "pool-1", quantity: 10 }]
          : []
      )) as never);
    vi.mocked(db.asset.findMany).mockResolvedValue([
      {
        id: "pool-1",
        title: "AA Batteries",
        quantity: 100,
        unitOfMeasure: "pcs",
      },
    ] as never);
    vi.mocked(db.assetLocation.findMany).mockResolvedValue([
      {
        assetId: "pool-1",
        locationId: "loc-studio",
        quantity: 40,
        location: { name: "Studio" },
      },
      {
        assetId: "pool-1",
        locationId: "loc-store",
        quantity: 60,
        location: { name: "Store Room" },
      },
    ] as never);

    const body = await getBooking();

    expect(body.checkoutSourceQuestions).toHaveLength(1);
    expect(body.checkoutSourceQuestions[0]).toMatchObject({
      sliceId: "ba-pool",
      defaultLocationId: "loc-store",
      placements: [
        { locationId: "loc-studio", placed: 40 },
        { locationId: "loc-store", placed: 60 },
      ],
    });
  });

  it("names the plan behind As planned for an app with the capability, and only for it", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue(
      bookingRow("RESERVED", [
        {
          id: "ba-pool",
          quantity: 10,
          assetKitId: null,
          sourceLocationId: null,
          asset: POOL,
        },
      ]) as never
    );
    // The questions read sees a converted (MANUAL) slice still at 0 out.
    vi.mocked(db.bookingAsset.findMany).mockImplementation(((args: {
      where?: { checkedOutQuantity?: number };
    }) =>
      Promise.resolve(
        args?.where?.checkedOutQuantity === 0
          ? [
              {
                id: "ba-pool",
                assetId: "pool-1",
                quantity: 10,
                sourceAllocation: "MANUAL",
              },
            ]
          : []
      )) as never);
    vi.mocked(db.asset.findMany).mockResolvedValue([
      {
        id: "pool-1",
        title: "AA Batteries",
        quantity: 100,
        unitOfMeasure: "pcs",
      },
    ] as never);
    vi.mocked(db.assetLocation.findMany).mockResolvedValue([
      {
        assetId: "pool-1",
        locationId: "loc-studio",
        quantity: 40,
        location: { name: "Studio" },
      },
      {
        assetId: "pool-1",
        locationId: "loc-store",
        quantity: 60,
        location: { name: "Store Room" },
      },
    ] as never);
    // The plan: 6 from Store Room, 4 still needing a location. The read
    // honours its `kind` filter, as the database would.
    const planRows = [
      { kind: "LOCATION", locationId: "loc-store", quantity: 6 },
      { kind: "UNASSIGNED", locationId: null, quantity: 4 },
    ].map((row) => ({
      ...row,
      bookingAssetId: "ba-pool",
      outQuantity: 0,
      releasedQuantity: 0,
    }));
    vi.mocked(db.bookingAssetSource.findMany).mockImplementation(((args: {
      where?: { kind?: { in?: string[] } };
    }) =>
      Promise.resolve(
        planRows.filter(
          (row) => args?.where?.kind?.in?.includes(row.kind) ?? true
        )
      )) as never);

    const capable = await getBooking({
      "X-Shelf-Capabilities": "booking-sources",
    });
    expect(capable.checkoutSourceQuestions[0]).toMatchObject({
      sliceId: "ba-pool",
      defaultLocationId: "__allocation__",
      plannedSummary: "Store Room 6 · Needs a location 4",
    });

    const older = await getBooking();
    expect(older.checkoutSourceQuestions[0]).toMatchObject({
      sliceId: "ba-pool",
      defaultLocationId: "loc-store",
    });
    expect(older.checkoutSourceQuestions[0]).not.toHaveProperty(
      "plannedSummary"
    );
  });

  it("asks nothing on a booking that can no longer check out", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue(
      bookingRow("COMPLETE", [
        {
          id: "ba-pool",
          quantity: 10,
          assetKitId: null,
          sourceLocationId: null,
          asset: POOL,
        },
      ]) as never
    );

    const body = await getBooking();

    expect(body.checkoutSourceQuestions).toEqual([]);
    expect(db.asset.findMany).not.toHaveBeenCalled();
  });

  describe("return origins", () => {
    /** A live booking with a standalone pool slice, a kit slice and a camera. */
    function liveBooking() {
      vi.mocked(db.booking.findFirst).mockResolvedValue(
        bookingRow("ONGOING", [
          {
            id: "ba-pool",
            quantity: 10,
            assetKitId: null,
            sourceLocationId: "loc-studio",
            sourceAllocation: "LEGACY",
            asset: POOL,
          },
          {
            id: "ba-pool-kit",
            quantity: 2,
            assetKitId: "ak-1",
            sourceLocationId: null,
            sourceAllocation: "KIT",
            asset: POOL,
          },
          {
            id: "ba-cam",
            quantity: 1,
            assetKitId: null,
            sourceLocationId: null,
            sourceAllocation: "LEGACY",
            asset: CAMERA,
          },
        ]) as never
      );
      vi.mocked(db.location.findMany).mockResolvedValue([
        { id: "loc-studio", name: "Studio" },
      ] as never);
    }

    const sliceOf = (
      body: Awaited<ReturnType<typeof getBooking>>,
      id: string
    ) =>
      body.booking.assets
        .flatMap((asset) => asset.slices)
        .find((s) => s.bookingAssetId === id);

    it("names where a standalone pool slice came from, for a caller who may update assets", async () => {
      liveBooking();
      vi.mocked(hasPermission).mockResolvedValue(true);

      const body = await getBooking();

      expect(body.canChooseReturnLocation).toBe(true);
      expect(sliceOf(body, "ba-pool")?.returnOrigin).toEqual({
        locationId: "loc-studio",
        label: "Studio",
      });
      // Kit slices and individual assets get no picker, so no origin.
      expect(sliceOf(body, "ba-pool-kit")?.returnOrigin).toBeUndefined();
      expect(sliceOf(body, "ba-cam")?.returnOrigin).toBeUndefined();
    });

    it("sends no origins and a false flag to a caller who may not update assets", async () => {
      liveBooking();
      vi.mocked(hasPermission).mockResolvedValue(false);

      const body = await getBooking();

      expect(body.canChooseReturnLocation).toBe(false);
      expect(sliceOf(body, "ba-pool")?.returnOrigin).toBeUndefined();
    });
  });
});
