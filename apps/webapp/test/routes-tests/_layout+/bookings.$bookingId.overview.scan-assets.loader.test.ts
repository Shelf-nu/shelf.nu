/**
 * Scan to Assign loader: `assignSession` derivation and the ownership gate.
 *
 * Pins:
 *  - `assignSession` is null when the booking reserves no models, so the
 *    screen renders a plain scan list;
 *  - each outstanding model request reports `remaining` as `quantity`
 *    minus `fulfilledQuantity`, not the raw booked count;
 *  - a request with `fulfilledAt` set is settled and does not surface as
 *    outstanding, even when `fulfilledQuantity` is still below `quantity`,
 *    but its model is still listed in `reservedModels`;
 *  - a standalone `BookingAsset` row with no reservation stamp is
 *    claimable, and one that already answered a reservation is not;
 *  - a SELF_SERVICE or BASE user who is neither the booking's creator nor its
 *    custodian is refused, even though both roles hold `booking:update`;
 *  - the creator, the custodian, and ADMIN/OWNER are all unaffected.
 *
 * @see {@link file://./../../../app/routes/_layout+/bookings.$bookingId.overview.scan-assets.tsx}
 */

import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { permissionContext } from "@helpers/role-access";
import { createLoaderArgs } from "@mocks/remix";

// why: the loader's own logic under test is deriving `assignSession` from
// the booking; the permission gate and the booking fetch have their own
// suites, so both are stubbed here.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: the route imports both `getBooking` (the loader) and
// `addScannedAssetsToBooking` (the action) from this module. A mock
// factory that supplies only one leaves the other `undefined`, and the
// route fails to load.
vi.mock("~/modules/booking/service.server", () => ({
  getBooking: vi.fn(),
  addScannedAssetsToBooking: vi.fn(),
}));

// why: the loader's supplementary `assetModelId` lookup hits this directly
// (see the route's JSDoc on `assignSession`); a database call has no place
// in a route-level test.
vi.mock("~/database/db.server", () => ({
  db: {
    asset: {
      findMany: vi.fn(),
    },
  },
}));

import { db } from "~/database/db.server";
import { getBooking } from "~/modules/booking/service.server";
import { requirePermission } from "~/utils/roles.server";
import { loader } from "~/routes/_layout+/bookings.$bookingId.overview.scan-assets";

// @vitest-environment node

/** Minimal booking shape the loader reads, with sane defaults per test. */
function bookingWith(overrides: Record<string, unknown>) {
  return {
    id: "booking-1",
    name: "Booking One",
    status: "RESERVED",
    from: new Date("2026-01-01T09:00:00Z"),
    to: new Date("2026-01-02T09:00:00Z"),
    custodianUserId: null,
    creatorId: "user-1",
    modelRequests: [],
    bookingAssets: [],
    ...overrides,
  };
}

const mockContext = {
  getSession: () => ({ userId: "user-1" }),
} as unknown as Parameters<typeof loader>[0]["context"];

const mockParams = { bookingId: "booking-1" };

async function runLoader() {
  return (await loader(
    createLoaderArgs({ context: mockContext, params: mockParams })
  )) as {
    assignSession: {
      expectedModelRequests: Array<{
        assetModelId: string;
        assetModelName: string;
        booked: number;
        remaining: number;
      }>;
      reservedModels: Array<{ assetModelId: string; assetModelName: string }>;
      alreadyIncluded: Array<{ id: string; claimable: boolean }>;
    } | null;
  };
}

/**
 * Runs the loader expecting it to THROW (the loader's own catch block
 * re-wraps every refusal as `throw data(error(reason), { status })`, so a
 * refusal rejects the promise rather than resolving with an error payload).
 * Fails the test if the loader resolves instead, so a refusal that silently
 * stops firing is caught here rather than by a false-positive status check.
 */
async function runLoaderExpectingRefusal() {
  try {
    await loader(
      createLoaderArgs({ context: mockContext, params: mockParams })
    );
  } catch (thrown) {
    return thrown as { init?: { status?: number } };
  }
  throw new Error("expected the loader to throw, but it resolved");
}

describe("scan-assets loader assignSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requirePermission).mockResolvedValue(
      permissionContext({
        roles: [OrganizationRoles.ADMIN],
      }) as unknown as Awaited<ReturnType<typeof requirePermission>>
    );
    vi.mocked(db.asset.findMany).mockResolvedValue([]);
  });

  it("is null when the booking reserves no models", async () => {
    vi.mocked(getBooking).mockResolvedValue(
      bookingWith({}) as unknown as Awaited<ReturnType<typeof getBooking>>
    );

    expect((await runLoader()).assignSession).toBeNull();
  });

  it("reports each outstanding model's remaining units", async () => {
    vi.mocked(getBooking).mockResolvedValue(
      bookingWith({
        modelRequests: [
          {
            id: "req-1",
            assetModelId: "model-1",
            quantity: 3,
            fulfilledQuantity: 1,
            fulfilledAt: null,
            assetModel: { id: "model-1", name: "Model One" },
          },
        ],
      }) as unknown as Awaited<ReturnType<typeof getBooking>>
    );

    const { assignSession } = await runLoader();
    expect(assignSession?.expectedModelRequests).toEqual([
      {
        assetModelId: "model-1",
        assetModelName: "Model One",
        booked: 3,
        remaining: 2,
      },
    ]);
  });

  it("treats a request closed early as settled, not outstanding", async () => {
    // A request can be marked fulfilled while its quantity still exceeds
    // what was assigned: the remainder was released rather than scanned in.
    // `fulfilledAt` is what settles the request, so this must NOT surface as
    // an outstanding reservation even though fulfilledQuantity < quantity.
    vi.mocked(getBooking).mockResolvedValue(
      bookingWith({
        modelRequests: [
          {
            id: "req-1",
            assetModelId: "model-1",
            quantity: 3,
            fulfilledQuantity: 1,
            fulfilledAt: new Date("2026-01-01T09:00:00Z"),
            assetModel: { id: "model-1", name: "Model One" },
          },
        ],
      }) as unknown as Awaited<ReturnType<typeof getBooking>>
    );

    // Settled, so nothing is owed. The model is still reserved, though, and
    // the session carries it so an extra scan of it reads as over the count.
    const { assignSession } = await runLoader();
    expect(assignSession?.expectedModelRequests).toEqual([]);
    expect(assignSession?.reservedModels).toEqual([
      { assetModelId: "model-1", assetModelName: "Model One" },
    ]);
  });

  it("marks an unstamped standalone row claimable and a stamped one not", async () => {
    vi.mocked(getBooking).mockResolvedValue(
      bookingWith({
        modelRequests: [
          {
            id: "req-1",
            assetModelId: "model-1",
            quantity: 2,
            fulfilledQuantity: 0,
            fulfilledAt: null,
            assetModel: { id: "model-1", name: "Model One" },
          },
        ],
        bookingAssets: [
          {
            assetKitId: null,
            bookingModelRequestId: null,
            quantity: 1,
            asset: {
              id: "asset-free",
              title: "Free",
              type: "INDIVIDUAL",
              mainImage: null,
              thumbnailImage: null,
              assetKits: [],
            },
          },
          {
            assetKitId: null,
            bookingModelRequestId: "req-1",
            quantity: 1,
            asset: {
              id: "asset-stamped",
              title: "Stamped",
              type: "INDIVIDUAL",
              mainImage: null,
              thumbnailImage: null,
              assetKits: [],
            },
          },
        ],
      }) as unknown as Awaited<ReturnType<typeof getBooking>>
    );

    const { assignSession } = await runLoader();
    expect(
      assignSession?.alreadyIncluded.map((row) => [row.id, row.claimable])
    ).toEqual([
      ["asset-free", true],
      ["asset-stamped", false],
    ]);
  });
});

/**
 * `booking:update` is a permission SELF_SERVICE and BASE both hold, so
 * `requirePermission` alone cannot stop a restricted user from opening a
 * booking that is not theirs. These cases would pass (no throw) without the
 * ownership check the loader now runs after `canUserManageBookingAssets`.
 *
 * SELF_SERVICE cases set the booking to DRAFT: `canUserManageBookingAssets`
 * already restricts SELF_SERVICE to DRAFT bookings, so a non-DRAFT status
 * would refuse the request before the ownership check ever ran, and the test
 * would pass for the wrong reason. `canUserManageBookingAssets` does not
 * apply that same restriction to BASE, so the BASE cases need no such setup.
 */
describe("scan-assets loader ownership gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.asset.findMany).mockResolvedValue([]);
  });

  function mockRole(role: string) {
    vi.mocked(requirePermission).mockResolvedValue(
      permissionContext({
        roles: [role as OrganizationRoles],
      }) as unknown as Awaited<ReturnType<typeof requirePermission>>
    );
  }

  it("refuses a SELF_SERVICE user who is neither creator nor custodian", async () => {
    mockRole("SELF_SERVICE");
    vi.mocked(getBooking).mockResolvedValue(
      bookingWith({
        status: "DRAFT",
        creatorId: "someone-else",
        custodianUserId: "someone-else-too",
      }) as unknown as Awaited<ReturnType<typeof getBooking>>
    );

    const refusal = await runLoaderExpectingRefusal();
    expect(refusal.init?.status).toBe(403);
  });

  it("refuses a BASE user who is neither creator nor custodian", async () => {
    mockRole("BASE");
    vi.mocked(getBooking).mockResolvedValue(
      bookingWith({
        creatorId: "someone-else",
        custodianUserId: "someone-else-too",
      }) as unknown as Awaited<ReturnType<typeof getBooking>>
    );

    const refusal = await runLoaderExpectingRefusal();
    expect(refusal.init?.status).toBe(403);
  });

  it("allows a SELF_SERVICE user who CREATED the booking", async () => {
    mockRole("SELF_SERVICE");
    vi.mocked(getBooking).mockResolvedValue(
      bookingWith({
        status: "DRAFT",
        creatorId: "user-1",
        custodianUserId: null,
        // The creator holds their draft through the team-member link.
        custodianTeamMember: { userId: "user-1" },
      }) as unknown as Awaited<ReturnType<typeof getBooking>>
    );

    await expect(runLoader()).resolves.toEqual(
      expect.objectContaining({ assignSession: null })
    );
  });

  it("refuses a BASE custodian of a draft someone else created", async () => {
    // A draft is visible only to its creator, so custody does not open it.
    mockRole("BASE");
    vi.mocked(getBooking).mockResolvedValue(
      bookingWith({
        status: "DRAFT",
        creatorId: "someone-else",
        custodianUserId: "user-1",
      }) as unknown as Awaited<ReturnType<typeof getBooking>>
    );

    const refusal = await runLoaderExpectingRefusal();
    expect(refusal.init?.status).toBe(403);
  });

  it.each(["ADMIN", "OWNER"])(
    "refuses %s a draft someone else created",
    async (role) => {
      mockRole(role);
      vi.mocked(getBooking).mockResolvedValue(
        bookingWith({
          status: "DRAFT",
          creatorId: "someone-else",
          custodianUserId: "someone-else-too",
        }) as unknown as Awaited<ReturnType<typeof getBooking>>
      );

      const refusal = await runLoaderExpectingRefusal();
      expect(refusal.init?.status).toBe(403);
    }
  );

  it.each(["ADMIN", "OWNER"])(
    "leaves %s able to open a booking they neither created nor hold custody of",
    async (role) => {
      mockRole(role);
      vi.mocked(getBooking).mockResolvedValue(
        bookingWith({
          creatorId: "someone-else",
          custodianUserId: "someone-else-too",
        }) as unknown as Awaited<ReturnType<typeof getBooking>>
      );

      await expect(runLoader()).resolves.toEqual(
        expect.objectContaining({ assignSession: null })
      );
    }
  );
});
