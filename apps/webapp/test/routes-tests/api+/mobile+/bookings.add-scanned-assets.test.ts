/**
 * Contract tests for the mobile add-to-booking endpoint: how a scanned kit is
 * routed, what a scan is allowed to write twice, how a `quantities` map books
 * or changes units of a quantity-tracked asset, and what the response says
 * actually happened.
 *
 * A kit's members have to reach the booking as kit-driven slices, each naming
 * the `AssetKit` membership it came from. That membership is what
 * `BookingAsset.assetKitId` records and what every kit-grouped surface reads;
 * an asset added as a loose id has none, so the kit it was scanned as is lost
 * on the phone and on the website alike.
 *
 * The suite runs without a database, so the assertions are on the specs the
 * route hands the service — which is the seam where the provenance is either
 * carried or dropped — and on the reads it makes to decide them. Turning a
 * spec into a row with `assetKitId` and `sourceKitId` set is
 * `addScannedAssetsToBooking`'s own contract.
 *
 * @see {@link file://../../../../app/routes/api+/mobile+/bookings.add-scanned-assets.ts} route under test
 */

import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { mobileUserContext } from "@helpers/mobile-user-context";
import { createActionArgs } from "@mocks/remix";

import { db } from "~/database/db.server";
import { findMobileArchivedRefusal } from "~/modules/api/mobile-archived.server";
import type * as MobileAuthServer from "~/modules/api/mobile-auth.server";
import {
  requireMobileAuth,
  requireOrganizationAccess,
  getMobileUserContext,
} from "~/modules/api/mobile-auth.server";
import {
  noteBookedQuantityChanges,
  setStandaloneBookedQuantitiesWithinTx,
} from "~/modules/booking/booked-quantity.server";
import type * as BookingServiceServer from "~/modules/booking/service.server";
import { addScannedAssetsToBooking } from "~/modules/booking/service.server";

import { action } from "~/routes/api+/mobile+/bookings.add-scanned-assets";
import { ShelfError } from "~/utils/error";

// @vitest-environment node

// why: db is the integration boundary. `booking.findFirst` is the org-scoped
// booking read, `bookingAsset.findMany` is the scoped read of the standalone
// rows a scan could duplicate, `assetKit.findMany` is what resolves a kit into
// its memberships, and `asset.findMany` backs the org guard on the scanned ids.

vi.mock("~/database/db.server", () => ({
  db: {
    booking: { findFirst: vi.fn() },
    bookingAsset: { findMany: vi.fn().mockResolvedValue([]) },
    // why: `count` backs the archived-members count a kit add reports; no
    // scanned kit has an archived member unless a test says so.
    assetKit: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    asset: { findMany: vi.fn().mockResolvedValue([]) },
    // why: resolving kits refuses one with no active member first; every kit
    // here has one.
    kit: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

// why: JWT validation, org-membership resolution and the permission gate are
// why: the archived pre-check is a database read. These cases are about
// other rules, so no requested asset is archived unless a test says so.
vi.mock("~/modules/api/mobile-archived.server", () => ({
  findMobileArchivedRefusal: vi.fn().mockResolvedValue(null),
}));

// out of scope; the rest of the module stays real.
vi.mock("~/modules/api/mobile-auth.server", async () => {
  const actual = await vi.importActual<typeof MobileAuthServer>(
    "~/modules/api/mobile-auth.server"
  );
  return {
    ...actual,
    requireMobileAuth: vi.fn(),
    requireOrganizationAccess: vi.fn(),
    requireMobilePermission: vi.fn(),
    assertMobileCanUseBookings: vi.fn(),
    getMobileUserContext: vi.fn(),
  };
});

// why: `addScannedAssetsToBooking` is the seam under test — spying on it is
// how the specs the route builds become observable. `buildKitSlicesForBooking`
// stays REAL: it is the piece that turns kit ids into memberships, and mocking
// it would test nothing.
vi.mock("~/modules/booking/service.server", async () => {
  const actual = await vi.importActual<typeof BookingServiceServer>(
    "~/modules/booking/service.server"
  );
  return {
    ...actual,
    addScannedAssetsToBooking: vi.fn().mockResolvedValue(undefined),
  };
});

// why: the booked-amount change for an asset already on the booking is the
// shared service's job (booked-quantity.server.test.ts); here we assert only
// WHAT the route hands it and that it runs inside the add's transaction.
vi.mock("~/modules/booking/booked-quantity.server", () => ({
  setStandaloneBookedQuantitiesWithinTx: vi.fn().mockResolvedValue([]),
  noteBookedQuantityChanges: vi.fn().mockResolvedValue(undefined),
}));

// why: rate limiting is infra, not the behaviour under test — no-op it.
vi.mock("~/utils/rate-limit.server", () => ({
  enforceUserRateLimit: vi.fn().mockResolvedValue(undefined),
}));

const findFirstMock = vi.mocked(db.booking.findFirst);
const bookingAssetFindManyMock = vi.mocked(db.bookingAsset.findMany);
const assetKitFindManyMock = vi.mocked(db.assetKit.findMany);
const assetFindManyMock = vi.mocked(db.asset.findMany);
const addScannedAssetsToBookingMock = vi.mocked(addScannedAssetsToBooking);

const BOOKING_ID = "booking-1";

/** Stands in for the transaction the add service opens. */
const ADD_TX = { tx: "add" };

/**
 * A DRAFT booking already holding the given kit memberships. Only the
 * `AssetKit` ids are modelled: the booking read is scoped to kit-driven rows,
 * because the standalone half is read separately once the scan's asset set is
 * known.
 */
function bookingHoldsKitMemberships(assetKitIds: string[]) {
  findFirstMock.mockResolvedValue({
    id: BOOKING_ID,
    status: "DRAFT",
    creatorId: "user-1",
    from: new Date("2026-01-01T00:00:00.000Z"),
    to: new Date("2026-01-02T00:00:00.000Z"),
    custodianUserId: "user-1",
    bookingAssets: assetKitIds.map((assetKitId) => ({ assetKitId })),
  } as never);
}

/** Standalone rows the booking already holds for the assets being scanned. */
function bookingHoldsLoose(rows: { assetId: string; type?: string }[]) {
  bookingAssetFindManyMock.mockResolvedValue(
    rows.map(({ assetId, type }) => ({
      assetId,
      asset: { type: type ?? "INDIVIDUAL" },
    })) as never
  );
}

/** The scanned assets exist in this org, so the org guard passes. */
function assetsExist(ids: string[]) {
  assetFindManyMock.mockResolvedValue(ids.map((id) => ({ id })) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMobileAuth).mockResolvedValue({
    user: { id: "user-1" },
  } as Awaited<ReturnType<typeof requireMobileAuth>>);
  vi.mocked(requireOrganizationAccess).mockResolvedValue("org-1");
  vi.mocked(getMobileUserContext).mockResolvedValue(
    mobileUserContext({ roles: [OrganizationRoles.ADMIN] })
  );
  // The service runs the caller's in-transaction hook with its transaction,
  // and with what it learned of the sources probe (here: never asked).
  addScannedAssetsToBookingMock.mockImplementation(async (args) => {
    await args.inSameTransaction?.(ADD_TX as never, {
      sourcesInPlay: undefined,
    });
    return undefined as never;
  });
  // An empty booking that nothing has been scanned onto — each test states
  // only what it needs the booking to already hold.
  bookingHoldsKitMemberships([]);
  bookingHoldsLoose([]);
  assetsExist([]);
  assetKitFindManyMock.mockResolvedValue([] as never);
});

async function post(body: Record<string, unknown>) {
  return action(
    createActionArgs({
      request: new Request(
        "http://localhost:3000/api/mobile/bookings/add-scanned-assets",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ bookingId: BOOKING_ID, ...body }),
        }
      ),
      params: {},
    })
  );
}

/** The one call the route made into the service. */
function serviceCall() {
  expect(addScannedAssetsToBookingMock).toHaveBeenCalledTimes(1);
  return addScannedAssetsToBookingMock.mock.calls[0][0];
}

/** The 200 body, typed as the route documents it. */
function successBody(response: unknown) {
  assertIsDataWithResponseInit(response);
  expect(response.init?.status ?? 200).toBe(200);
  return response.data as {
    success: boolean;
    added: { assets: number; kitSlices: number; kits: number };
    skipped: { assets: number; kits: number };
    updated: number;
    archivedKitMembersLeftOut: number;
  };
}

describe("POST /api/mobile/bookings/add-scanned-assets — kit provenance", () => {
  it("adds a scanned kit's members as kit-driven slices, not loose assets", async () => {
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
      { id: "ak2", assetId: "asset-2", quantity: 3, kitId: "kit-1" },
    ] as never);

    const response = await post({ kitIds: ["kit-1"] });

    assertIsDataWithResponseInit(response);
    expect(response.init?.status ?? 200).toBe(200);

    const call = serviceCall();
    // Each slice names the membership it came from — the value that becomes
    // `BookingAsset.assetKitId` — plus the kit behind it for `sourceKitId`.
    expect(call.kitSlices).toEqual([
      { assetId: "asset-1", assetKitId: "ak1", kitId: "kit-1", quantity: 1 },
      { assetId: "asset-2", assetKitId: "ak2", kitId: "kit-1", quantity: 3 },
    ]);
    // Nothing goes through the loose bucket, which is what would have stripped
    // the membership.
    expect(call.assetIds).toEqual([]);
    // The kit id still travels for the status flags and the kit-level note.
    expect(call.kitIds).toEqual(["kit-1"]);
  });

  it("hands the service the client hints a model-pool refusal is written in", async () => {
    await post({ kitIds: ["kit-1"] });

    expect(serviceCall().hints).toEqual(
      expect.objectContaining({ timeZone: expect.any(String) })
    );
  });

  it("scopes the membership lookup to the caller's organization", async () => {
    await post({ kitIds: ["kit-from-another-org"] });

    expect(assetKitFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          kitId: { in: ["kit-from-another-org"] },
          organizationId: "org-1",
          // Archived members are left out of the booking (issue #382).
          asset: { archivedAt: null },
        },
      })
    );
    expect(serviceCall().kitSlices).toEqual([]);
  });

  it("leaves a standalone scan standalone", async () => {
    assetsExist(["asset-9"]);

    await post({ assetIds: ["asset-9"] });

    const call = serviceCall();
    expect(call.assetIds).toEqual(["asset-9"]);
    expect(call.kitSlices).toEqual([]);
    // No kit was scanned, so no membership lookup is worth a round trip.
    expect(assetKitFindManyMock).not.toHaveBeenCalled();
  });

  it("lets the kit claim an asset scanned both on its own and via its kit", async () => {
    // Scanning the asset and then its kit must not book it twice. The kit
    // slice is the more specific of the two, so the loose scan drops.
    assetsExist(["asset-1"]);
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
    ] as never);

    await post({ assetIds: ["asset-1"], kitIds: ["kit-1"] });

    const call = serviceCall();
    expect(call.assetIds).toEqual([]);
    expect(call.kitSlices).toEqual([
      { assetId: "asset-1", assetKitId: "ak1", kitId: "kit-1", quantity: 1 },
    ]);
  });

  it("sends one standalone id even when the caller repeats it", async () => {
    // One standalone row is written per id, and a second row for the same
    // asset breaks the partial unique on `(bookingId, assetId)`.
    assetsExist(["asset-9"]);
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
    ] as never);

    await post({ assetIds: ["asset-9", "asset-9"], kitIds: ["kit-1"] });

    const call = serviceCall();
    expect(call.assetIds).toEqual(["asset-9"]);
    expect(call.kitSlices).toHaveLength(1);
  });

  it("will not book an individual asset a second time through its kit", async () => {
    // The asset is already on the booking loose. The two partial uniques would
    // happily accept a kit-driven row beside it, leaving the booking holding
    // one physical asset twice.
    bookingHoldsLoose([{ assetId: "asset-1", type: "INDIVIDUAL" }]);
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
      { id: "ak2", assetId: "asset-2", quantity: 1, kitId: "kit-1" },
    ] as never);

    await post({ kitIds: ["kit-1"] });

    const call = serviceCall();
    expect(call.kitSlices).toEqual([
      { assetId: "asset-2", assetKitId: "ak2", kitId: "kit-1", quantity: 1 },
    ]);
  });

  it("still books a quantity-tracked asset through its kit alongside a loose row", async () => {
    // Units of a quantity-tracked asset can legitimately sit in the free pool
    // and in a kit at once, so the guard above must not catch it.
    bookingHoldsLoose([{ assetId: "asset-1", type: "QUANTITY_TRACKED" }]);
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 4, kitId: "kit-1" },
    ] as never);

    await post({ kitIds: ["kit-1"] });

    expect(serviceCall().kitSlices).toEqual([
      { assetId: "asset-1", assetKitId: "ak1", kitId: "kit-1", quantity: 4 },
    ]);
  });

  it("does not claim a kit was added when every member was already there", async () => {
    // `kitIds` is what the note is written from, so naming a kit that put
    // nothing on the booking records an addition that never happened.
    bookingHoldsKitMemberships(["ak1"]);
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
    ] as never);

    await post({ kitIds: ["kit-1"] });

    const call = serviceCall();
    expect(call.kitSlices).toEqual([]);
    expect(call.kitIds).toEqual([]);
  });

  it("adds only the members a partly-present kit is still missing", async () => {
    // Re-adding a kit the booking already holds part of must top it up, not
    // collide with the rows already there.
    bookingHoldsKitMemberships(["ak1"]);
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
      { id: "ak2", assetId: "asset-2", quantity: 1, kitId: "kit-1" },
    ] as never);

    await post({ kitIds: ["kit-1"] });

    expect(serviceCall().kitSlices).toEqual([
      { assetId: "asset-2", assetKitId: "ak2", kitId: "kit-1", quantity: 1 },
    ]);
  });
});

describe("POST /api/mobile/bookings/add-scanned-assets — re-scanning what is already there", () => {
  it("does not write a second standalone row for an asset the booking already holds", async () => {
    // The picker lists assets this booking has already reserved and flags none
    // of them, so ticking one is ordinary. Handing the id to the service would
    // write a duplicate standalone row and fail the partial unique.
    assetsExist(["asset-9"]);
    bookingHoldsLoose([{ assetId: "asset-9" }]);

    const response = await post({ assetIds: ["asset-9"] });

    expect(serviceCall().assetIds).toEqual([]);
    expect(successBody(response).added.assets).toBe(0);
  });

  it("drops a quantity-tracked re-scan that names no quantity", async () => {
    // A second row would duplicate the slice; without a quantity the re-scan
    // asks for nothing the booking does not already hold.
    assetsExist(["asset-9"]);
    bookingHoldsLoose([{ assetId: "asset-9", type: "QUANTITY_TRACKED" }]);

    await post({ assetIds: ["asset-9"] });

    expect(serviceCall().assetIds).toEqual([]);
  });

  it("still adds the assets of the same scan that are not on the booking yet", async () => {
    assetsExist(["asset-8", "asset-9"]);
    bookingHoldsLoose([{ assetId: "asset-9" }]);

    const response = await post({ assetIds: ["asset-8", "asset-9"] });

    expect(serviceCall().assetIds).toEqual(["asset-8"]);
    const body = successBody(response);
    expect(body.added.assets).toBe(1);
    expect(body.skipped.assets).toBe(1);
  });
});

describe("POST /api/mobile/bookings/add-scanned-assets — what the response reports", () => {
  it("reports what a scan put on the booking", async () => {
    assetsExist(["asset-9"]);
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
      { id: "ak2", assetId: "asset-2", quantity: 1, kitId: "kit-1" },
    ] as never);

    const response = await post({ assetIds: ["asset-9"], kitIds: ["kit-1"] });

    expect(successBody(response)).toEqual({
      success: true,
      added: { assets: 1, kitSlices: 2, kits: 1 },
      skipped: { assets: 0, kits: 0 },
      updated: 0,
      archivedKitMembersLeftOut: 0,
    });
  });

  it("reports zero added when every scanned item was already on the booking", async () => {
    // The request succeeded and nothing failed, so this is a 200 — but the
    // booking did not change, and a client that only reads `success` would
    // tell the user it did.
    assetsExist(["asset-9"]);
    bookingHoldsLoose([{ assetId: "asset-9" }]);
    bookingHoldsKitMemberships(["ak1"]);
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
    ] as never);

    const response = await post({ assetIds: ["asset-9"], kitIds: ["kit-1"] });

    expect(successBody(response)).toEqual({
      success: true,
      added: { assets: 0, kitSlices: 0, kits: 0 },
      skipped: { assets: 1, kits: 1 },
      updated: 0,
      archivedKitMembersLeftOut: 0,
    });
  });

  it("does not count an asset a kit claimed as skipped", async () => {
    // It reached the booking as a kit-driven slice, which is what the scan
    // asked for — reporting it as skipped would read as a failure.
    assetsExist(["asset-1"]);
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
    ] as never);

    const response = await post({ assetIds: ["asset-1"], kitIds: ["kit-1"] });

    const body = successBody(response);
    expect(body.added).toEqual({ assets: 0, kitSlices: 1, kits: 1 });
    expect(body.skipped).toEqual({ assets: 0, kits: 0 });
  });
  it("says how many archived members of the scanned kits it left out", async () => {
    // The kit is booked with its active members; the phone tells the user
    // the rest stayed out rather than let the booked count look short.
    bookingHoldsKitMemberships(["ak-on-booking"]);
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
    ] as never);
    vi.mocked(db.assetKit.count).mockResolvedValueOnce(2);

    const response = await post({ kitIds: ["kit-1"] });

    expect(successBody(response).archivedKitMembersLeftOut).toBe(2);
    // Org-scoped, limited to the scanned kits, and not counting memberships
    // the booking already holds: this add did not leave those out.
    expect(db.assetKit.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: { notIn: ["ak-on-booking"] },
        kitId: { in: ["kit-1"] },
        organizationId: "org-1",
      }),
    });
  });

  it("reports no archived members for a kit the scan skipped", async () => {
    // Re-scanning a kit the booking already holds adds nothing, so nothing
    // was left out by this scan, whatever archived members the kit has.
    bookingHoldsKitMemberships(["ak1"]);
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
    ] as never);

    const response = await post({ kitIds: ["kit-1"] });

    const body = successBody(response);
    expect(body.skipped.kits).toBe(1);
    // The count is never asked, so no archived member of the kit is reported.
    expect(body.archivedKitMembersLeftOut).toBe(0);
    expect(db.assetKit.count).not.toHaveBeenCalled();
  });

  it("writes nothing when the archived count fails", async () => {
    // The count is read before the write, so an error response always means
    // the booking is unchanged.
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
    ] as never);
    vi.mocked(db.assetKit.count).mockRejectedValueOnce(new Error("db down"));

    const response = await post({ kitIds: ["kit-1"] });

    expect(response).toHaveProperty("init.status", 500);
    expect(addScannedAssetsToBookingMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/mobile/bookings/add-scanned-assets — reads are scoped to the scan", () => {
  it("reads only the booking's kit-driven rows, never its whole contents", async () => {
    await post({ kitIds: ["kit-1"] });

    const select = findFirstMock.mock.calls[0][0]?.select as {
      bookingAssets: { where: unknown; select: unknown };
    };
    expect(select.bookingAssets.where).toEqual({ assetKitId: { not: null } });
    expect(select.bookingAssets.select).toEqual({ assetKitId: true });
  });

  it("reads standalone rows only for the assets the scan touches", async () => {
    // Every member a scanned kit resolved to belongs to the scan's asset set,
    // alongside the ids scanned directly.
    assetsExist(["asset-9"]);
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
    ] as never);

    await post({ assetIds: ["asset-9"], kitIds: ["kit-1"] });

    expect(bookingAssetFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          bookingId: BOOKING_ID,
          assetKitId: null,
          assetId: { in: ["asset-9", "asset-1"] },
        },
      })
    );
  });

  it("skips the standalone read when the scan resolves to no assets at all", async () => {
    bookingHoldsKitMemberships(["ak1"]);
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
    ] as never);

    await post({ kitIds: ["kit-1"] });

    expect(bookingAssetFindManyMock).not.toHaveBeenCalled();
  });
});

/**
 * Who may add to which booking. The caller's `access` decides both halves: a
 * caller who does not write every booking may only add to one they are the
 * custodian of, and the manage-items rule holds roles without
 * `manageItemsAfterDraft` to DRAFT. A membership holding ADMIN beside a
 * restricted role is judged as ADMIN, whatever order the roles are stored in.
 */
describe("POST /api/mobile/bookings/add-scanned-assets: who may add", () => {
  /**
   * The booking under test, held by `custodianUserId`, in `status`, created by
   * `creatorId` (the caller unless a case says otherwise).
   */
  function bookingIs(
    status: string,
    custodianUserId: string,
    creatorId = "user-1"
  ) {
    findFirstMock.mockResolvedValue({
      id: BOOKING_ID,
      status,
      creatorId,
      from: new Date("2026-01-01T00:00:00.000Z"),
      to: new Date("2026-01-02T00:00:00.000Z"),
      custodianUserId,
      // The custodian holds it through both links.
      custodianTeamMember: { userId: custodianUserId },
      bookingAssets: [],
    } as never);
  }

  /** Posts one scanned asset as a caller holding `roles`. */
  function postAs(
    roles: OrganizationRoles[],
    workspace?: NonNullable<
      Parameters<typeof mobileUserContext>[0]
    >["workspace"]
  ) {
    vi.mocked(getMobileUserContext).mockResolvedValue(
      mobileUserContext({ roles, workspace })
    );
    assetsExist(["asset-9"]);
    return post({ assetIds: ["asset-9"] });
  }

  it("lets a SELF_SERVICE-then-ADMIN membership add to someone else's live booking", async () => {
    bookingIs("ONGOING", "someone-else");

    await postAs([OrganizationRoles.SELF_SERVICE, OrganizationRoles.ADMIN]);

    expect(serviceCall().assetIds).toEqual(["asset-9"]);
  });

  it("refuses SELF_SERVICE on a booking someone else created and holds with a 403", async () => {
    bookingIs("DRAFT", "someone-else", "someone-else");

    const response = await postAs([OrganizationRoles.SELF_SERVICE]);

    assertIsDataWithResponseInit(response);
    expect(response.init?.status).toBe(403);
    expect(addScannedAssetsToBookingMock).not.toHaveBeenCalled();
  });

  it("lets SELF_SERVICE add to a draft it created for someone else while it sees it, as on web", async () => {
    bookingIs("DRAFT", "someone-else");

    // The creator writes the booking while they still see it: here through
    // the workspace see-toggle, since the custody is someone else's.
    await postAs([OrganizationRoles.SELF_SERVICE], {
      selfServiceCanSeeBookings: true,
    });

    expect(addScannedAssetsToBookingMock).toHaveBeenCalled();
  });

  it("refuses SELF_SERVICE a draft it created for someone else once it no longer sees it", async () => {
    bookingIs("DRAFT", "someone-else");

    const response = await postAs([OrganizationRoles.SELF_SERVICE]);

    assertIsDataWithResponseInit(response);
    expect(response.init?.status).toBe(403);
    expect(addScannedAssetsToBookingMock).not.toHaveBeenCalled();
  });

  it("refuses SELF_SERVICE on its own booking once it is reserved", async () => {
    bookingIs("RESERVED", "user-1");

    const response = await postAs([OrganizationRoles.SELF_SERVICE]);

    assertIsDataWithResponseInit(response);
    expect(response.init?.status).toBe(403);
    expect(addScannedAssetsToBookingMock).not.toHaveBeenCalled();
  });

  it.each([
    ["ADMIN", [OrganizationRoles.ADMIN]],
    ["its custodian", [OrganizationRoles.SELF_SERVICE]],
  ])("refuses %s a draft someone else created", async (_label, roles) => {
    bookingIs("DRAFT", "user-1", "someone-else");

    const response = await postAs(roles);

    assertIsDataWithResponseInit(response);
    expect(response.init?.status).toBe(403);
    expect(addScannedAssetsToBookingMock).not.toHaveBeenCalled();
  });

  it("lets SELF_SERVICE add to its own DRAFT booking", async () => {
    bookingIs("DRAFT", "user-1");

    await postAs([OrganizationRoles.SELF_SERVICE]);

    expect(serviceCall().assetIds).toEqual(["asset-9"]);
  });
});

describe("POST /api/mobile/bookings/add-scanned-assets: archived assets", () => {
  it("names the archived assets and adds nothing when the scan holds one", async () => {
    // The phone marks only the rows the server names, so the ids must reach it.
    assetsExist(["asset-1", "asset-2"]);
    const refusal = {
      message:
        "Some scanned assets are archived and can't be added to a booking. Reinstate them first.",
      reason: "archived" as const,
      archivedAssetIds: ["asset-2"],
    };
    vi.mocked(findMobileArchivedRefusal).mockResolvedValueOnce(refusal);

    const response = await post({ assetIds: ["asset-1", "asset-2"] });

    assertIsDataWithResponseInit(response);
    expect(response.init?.status).toBe(400);
    expect(response.data).toEqual({ error: refusal });
    expect(findMobileArchivedRefusal).toHaveBeenCalledWith({
      assetIds: ["asset-1", "asset-2"],
      organizationId: "org-1",
    });
    expect(addScannedAssetsToBookingMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/mobile/bookings/add-scanned-assets: quantities", () => {
  const setQuantitiesMock = vi.mocked(setStandaloneBookedQuantitiesWithinTx);
  const noteQuantitiesMock = vi.mocked(noteBookedQuantityChanges);

  /** The standalone slice the booking already holds of an asset. */
  function bookingHoldsSlice(
    assetId: string,
    type: "QUANTITY_TRACKED" | "INDIVIDUAL" = "QUANTITY_TRACKED"
  ) {
    bookingAssetFindManyMock.mockResolvedValue([
      {
        id: `slice-${assetId}`,
        assetId,
        quantity: 2,
        asset: { title: "Cords", type, unitOfMeasure: "pcs" },
      },
    ] as never);
  }

  beforeEach(() => {
    // Echo each requested change back as applied, from the held amount of 2.
    setQuantitiesMock.mockImplementation(async (_tx, { changes }) =>
      changes.map((change) => ({
        assetId: change.assetId,
        assetTitle: change.assetTitle,
        previousQuantity: 2,
        quantity: change.quantity,
      }))
    );
    noteQuantitiesMock.mockResolvedValue(undefined);
  });

  /** The changes the route asked the service to apply. */
  function requestedResizes() {
    expect(setQuantitiesMock).toHaveBeenCalledTimes(1);
    return setQuantitiesMock.mock.calls[0][1].changes;
  }

  it("forwards the caller's quantities map to the service", async () => {
    assetsExist(["asset-9"]);

    await post({ assetIds: ["asset-9"], quantities: { "asset-9": 3 } });

    expect(serviceCall()).toMatchObject({
      assetIds: ["asset-9"],
      quantities: { "asset-9": 3 },
    });
  });

  it("defaults quantities to an empty map when the body omits it", async () => {
    // Older companion builds never send `quantities`; the service books one
    // unit per asset for any id missing from the map.
    assetsExist(["asset-9"]);

    await post({ assetIds: ["asset-9"] });

    expect(serviceCall().quantities).toEqual({});
  });

  it.each([
    ["zero", 0],
    ["a fraction", 1.5],
  ])(
    "rejects %s units with a 400 without reaching the service",
    async (_label, units) => {
      const response = await post({
        assetIds: ["asset-9"],
        quantities: { "asset-9": units },
      });

      assertIsDataWithResponseInit(response);
      expect(response.init?.status).toBe(400);
      expect(addScannedAssetsToBookingMock).not.toHaveBeenCalled();
    }
  );

  it("changes the booked amount of a quantity-tracked asset already on the booking", async () => {
    assetsExist(["asset-9"]);
    bookingHoldsSlice("asset-9");

    const response = await post({
      assetIds: ["asset-9"],
      quantities: { "asset-9": 5 },
    });

    expect(setQuantitiesMock).toHaveBeenCalledWith(ADD_TX, {
      bookingId: BOOKING_ID,
      organizationId: "org-1",
      // Who makes the change, for the approval rule on a raised amount.
      actorUserId: "user-1",
      // Their access, for the write rule asked under the booking lock.
      actorAccess: expect.objectContaining({
        bookings: expect.objectContaining({ writeAll: true }),
      }),
      changes: [
        {
          bookingAssetId: "slice-asset-9",
          assetId: "asset-9",
          quantity: 5,
          assetTitle: "Cords",
          unitOfMeasure: "pcs",
        },
      ],
    });
    expect(noteQuantitiesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "mobile",
        changes: [
          expect.objectContaining({ previousQuantity: 2, quantity: 5 }),
        ],
      })
    );
    // Never re-inserted: the service gets no standalone id for it.
    expect(serviceCall().assetIds).toEqual([]);
    // Locked in the add's first sorted asset lock, not in a second batch.
    expect(serviceCall().alsoLockAssetIds).toEqual(["asset-9"]);
    const body = successBody(response);
    expect(body.updated).toBe(1);
    expect(body.added.assets).toBe(0);
    expect(body.skipped.assets).toBe(0);
  });

  it("hands the resize the add's sources probe answer, so it is not asked twice", async () => {
    assetsExist(["asset-9"]);
    bookingHoldsSlice("asset-9");
    addScannedAssetsToBookingMock.mockImplementation(async (args) => {
      await args.inSameTransaction?.(ADD_TX as never, { sourcesInPlay: false });
      return undefined as never;
    });

    await post({ assetIds: ["asset-9"], quantities: { "asset-9": 5 } });

    expect(setQuantitiesMock).toHaveBeenCalledWith(
      ADD_TX,
      expect.objectContaining({ sourcesInPlay: false })
    );
  });

  it("leaves the booked amount alone when the named quantity is unchanged", async () => {
    assetsExist(["asset-9"]);
    bookingHoldsSlice("asset-9");

    const response = await post({
      assetIds: ["asset-9"],
      quantities: { "asset-9": 2 },
    });

    expect(requestedResizes()).toEqual([]);
    const body = successBody(response);
    expect(body.updated).toBe(0);
    expect(body.skipped.assets).toBe(1);
  });

  it("adds the new ids and changes the existing one in the same call", async () => {
    assetsExist(["asset-8", "asset-9"]);
    bookingHoldsSlice("asset-9");

    const response = await post({
      assetIds: ["asset-9", "asset-8"],
      quantities: { "asset-9": 4, "asset-8": 3 },
    });

    expect(requestedResizes()).toEqual([
      expect.objectContaining({ assetId: "asset-9", quantity: 4 }),
    ]);
    expect(serviceCall()).toMatchObject({
      assetIds: ["asset-8"],
      quantities: { "asset-9": 4, "asset-8": 3 },
    });
    const body = successBody(response);
    expect(body.added.assets).toBe(1);
    expect(body.updated).toBe(1);
  });

  it("resizes inside the add's transaction, so a refusal undoes the add too", async () => {
    assetsExist(["asset-8", "asset-9"]);
    bookingHoldsSlice("asset-9");

    await post({
      assetIds: ["asset-9", "asset-8"],
      quantities: { "asset-9": 4 },
    });

    // The resize ran with the transaction the add opened, not one of its own.
    expect(setQuantitiesMock).toHaveBeenCalledWith(
      ADD_TX,
      expect.objectContaining({
        changes: [expect.objectContaining({ assetId: "asset-9", quantity: 4 })],
      })
    );
  });

  it("reports a refused resize and writes no notes for it", async () => {
    assetsExist(["asset-8", "asset-9"]);
    bookingHoldsSlice("asset-9");
    setQuantitiesMock.mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Only 3 units are available.",
        label: "Booking",
        status: 400,
        shouldBeCaptured: false,
      })
    );

    const response = await post({
      assetIds: ["asset-9", "asset-8"],
      quantities: { "asset-9": 50 },
    });

    assertIsDataWithResponseInit(response);
    expect(response.init?.status).toBe(400);
    expect(noteQuantitiesMock).not.toHaveBeenCalled();
  });

  it("never resizes an individual asset already on the booking", async () => {
    assetsExist(["asset-9"]);
    bookingHoldsSlice("asset-9", "INDIVIDUAL");

    const response = await post({
      assetIds: ["asset-9"],
      quantities: { "asset-9": 4 },
    });

    expect(requestedResizes()).toEqual([]);
    expect(successBody(response).skipped.assets).toBe(1);
  });

  it("ignores a quantity for a held asset the scan did not name", async () => {
    // asset-9 is held, but only asset-8 was scanned.
    assetsExist(["asset-8"]);
    bookingHoldsSlice("asset-9");

    await post({ assetIds: ["asset-8"], quantities: { "asset-9": 4 } });

    expect(requestedResizes()).toEqual([]);
  });

  it("never resizes a held asset that a scanned kit claims", async () => {
    // asset-9 is held loose and is also a member of the scanned kit, so the
    // kit's slice takes it and its loose units are the kit's to leave alone.
    assetsExist(["asset-9"]);
    bookingHoldsSlice("asset-9");
    assetKitFindManyMock.mockResolvedValue([
      { id: "ak1", assetId: "asset-9", quantity: 1, kitId: "kit-1" },
    ] as never);

    await post({
      assetIds: ["asset-9"],
      kitIds: ["kit-1"],
      quantities: { "asset-9": 4 },
    });

    expect(requestedResizes()).toEqual([]);
  });
});
