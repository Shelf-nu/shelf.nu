/**
 * Route tests for `api+/bookings.$bookingId.model-availability.ts`, the
 * per-model reservation context behind the "add models to an existing booking"
 * dialog.
 *
 * Pinned here is the row the route emits, which the dialog reads through an
 * unchecked cast: what the booking already reserves, what is free, and which
 * free units are still out on a booking that should have ended. The late
 * bookings are named only for a caller who sees every booking.
 *
 * @see {@link file://./../../../app/routes/api+/bookings.$bookingId.model-availability.ts}
 */
import { permissionContext } from "@helpers/role-access";
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import {
  getAssetModelAvailability,
  readOwnNamedUnits,
} from "~/modules/booking-model-request/service.server";
import { loader } from "~/routes/api+/bookings.$bookingId.model-availability";
import { requirePermission } from "~/utils/roles.server";

// why: the real single-fetch `data()` does not return an inspectable Response,
// and every assertion below reads the JSON body the dialog would receive.
vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  return {
    ...actual,
    data: vi.fn(
      (body: unknown, init?: ResponseInit) =>
        new Response(JSON.stringify(body), {
          status: init?.status || 200,
          headers: { "Content-Type": "application/json" },
        })
    ),
  };
});

// why: each test supplies the caller's access through `permissionContext`.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: the real client needs a Postgres connection; the rows are fixtures.
vi.mock("~/database/db.server", () => ({
  db: {
    booking: { findFirst: vi.fn() },
    assetModel: { findMany: vi.fn() },
    bookingModelRequest: { findMany: vi.fn() },
  },
}));

// why: the availability maths runs several aggregates against Postgres and has
// its own tests. `unitsNotReturnedForViewer` stays real: it is the pure rule
// deciding whether a late booking is named, and the route's use of it is under
// test here.
vi.mock(
  "~/modules/booking-model-request/service.server",
  async (importOriginal) => ({
    unitsNotReturnedForViewer: (
      await importOriginal<
        typeof import("~/modules/booking-model-request/service.server")
      >()
    ).unitsNotReturnedForViewer,
    getAssetModelAvailability: vi.fn(),
    readOwnNamedUnits: vi.fn(),
  })
);

/** One late unit of the model, with the booking that still holds it. */
const LATE = {
  count: 1,
  bookings: [{ id: "late", name: "Late shoot", units: 1 }],
};

/** Runs the loader for `model-1` on `booking-1` and parses the body. */
async function load() {
  const response = (await loader({
    context: { getSession: () => ({ userId: "user-current" }) },
    request: new Request(
      "https://x.test/api/bookings/booking-1/model-availability?assetModelId=model-1"
    ),
    params: { bookingId: "booking-1" },
  } as never)) as unknown as Response;
  return response.json();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requirePermission).mockResolvedValue(
    permissionContext({ organizationId: "org-1" }) as never
  );
  // The caller's own booking, so a restricted member may open it too.
  vi.mocked(db.booking.findFirst).mockResolvedValue({
    id: "booking-1",
    from: new Date("2026-10-01T09:00:00Z"),
    to: new Date("2026-10-02T17:00:00Z"),
    creatorId: "user-current",
    custodianUserId: "user-current",
    custodianTeamMember: null,
    status: "DRAFT",
  } as never);
  vi.mocked(db.assetModel.findMany).mockResolvedValue([
    { id: "model-1" },
  ] as never);
  vi.mocked(db.bookingModelRequest.findMany).mockResolvedValue([
    // Two reserved, one of them already assigned to a unit.
    { assetModelId: "model-1", quantity: 2, fulfilledQuantity: 1 },
  ] as never);
  // Three units held by name (the assigned one and two added directly), one
  // of them in custody and so already deducted from the pool.
  vi.mocked(readOwnNamedUnits).mockResolvedValue(
    new Map([
      [
        "model-1",
        {
          unitIds: new Set(["unit-1", "unit-2", "unit-3"]),
          inCustody: 1,
          inCustodyUnitIds: new Set(["unit-3"]),
          outOfServiceUnitIds: new Set<string>(),
        },
      ],
    ])
  );
  vi.mocked(getAssetModelAvailability).mockResolvedValue({
    available: 7,
    notReturned: LATE,
  } as never);
});

describe("api/bookings/:bookingId/model-availability", () => {
  it("sends what the booking reserves, what is free and which free units are late", async () => {
    const body = await load();

    expect(body).toMatchObject({
      bookingId: "booking-1",
      models: [
        {
          assetModelId: "model-1",
          alreadyReserved: 2,
          available: 7,
          notReturned: LATE,
          // 2 named outside custody + 1 the reservation is still owed.
          poolFootprint: 3,
        },
      ],
    });
  });

  it("sends the late count alone to a member who sees only their own bookings", async () => {
    vi.mocked(requirePermission).mockResolvedValue(
      permissionContext({
        organizationId: "org-1",
        roles: [OrganizationRoles.SELF_SERVICE],
      }) as never
    );

    const body = await load();

    expect(body.models[0].notReturned).toEqual({ count: 1, bookings: [] });
  });
});
