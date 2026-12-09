// @vitest-environment node
// why: the route imports `bookingDraftVisibilityClause` from
// `booking/service.server`, whose import graph transitively reaches
// canvas-dependent UI deps (lottie) that crash happy-dom at import time. A
// route-handler test needs no DOM — the repo's established fix for this.
/**
 * Guard tests for `api+/bookings.$bookingId.assets-sidebar.ts`.
 *
 * This route exists because the bookings-list loaders stopped shipping asset
 * payloads — which means a read that used to be gated by the list query is now
 * addressable by booking id. `booking:read` passes for SELF_SERVICE and BASE
 * too, so the org scope alone would let either role pull any booking's asset
 * list. These tests pin the three things that keep the route as narrow as the
 * list it replaced: the org scope, the draft-visibility clause, and the
 * restricted-role custody check.
 *
 * @see {@link file://./../../../app/routes/api+/bookings.$bookingId.assets-sidebar.ts}
 */
import type { LoaderFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessFor } from "@helpers/role-access";

import { loader } from "~/routes/api+/bookings.$bookingId.assets-sidebar";
import { requirePermission } from "~/utils/roles.server";

// why: data() returns a fetch Response so the route handler can be invoked
// directly inside vitest without a Remix runtime.
const createDataMock = vi.hoisted(
  () => () =>
    vi.fn(
      (payload: unknown, init?: ResponseInit) =>
        new Response(JSON.stringify(payload), {
          status: init?.status || 200,
          headers: {
            "Content-Type": "application/json",
            ...(init?.headers || {}),
          },
        })
    )
);

const dbMocks = vi.hoisted(() => ({
  bookingFindFirst: vi.fn(),
  consumptionLogGroupBy: vi.fn(),
  partialCheckoutFindMany: vi.fn(),
}));

// why: the route reads the booking and two aggregates directly via Prisma;
// injecting the responses drives the guard branches without a database.
vi.mock("~/database/db.server", () => ({
  db: {
    booking: { findFirst: dbMocks.bookingFindFirst },
    consumptionLog: { groupBy: dbMocks.consumptionLogGroupBy },
    partialBookingCheckout: { findMany: dbMocks.partialCheckoutFindMany },
  },
}));

// why: each test supplies the (organizationId, access) it needs
// rather than running the real permission machinery.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: the loader returns `data(...)`; swapping it for a plain Response factory
// lets the handler be invoked directly, with no router runtime to stand up.
vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  return { ...actual, data: createDataMock() };
});

const requirePermissionMock = vi.mocked(requirePermission);

const CURRENT_USER = "user-current";

/**
 * Builds the loader arguments for a request against `booking-1`.
 *
 * @returns Loader args with a session for {@link CURRENT_USER}
 */
function buildArgs(): LoaderFunctionArgs {
  return {
    context: { getSession: () => ({ userId: CURRENT_USER }) },
    request: new Request(
      "https://example.com/api/bookings/booking-1/assets-sidebar"
    ),
    params: { bookingId: "booking-1" },
  } as unknown as LoaderFunctionArgs;
}

/** The quantity-tracked asset the slice fixtures book. */
const QT_ASSET = { id: "asset-1", type: "QUANTITY_TRACKED" };

/** A booking row as the route selects it, with no custody links by default. */
function bookingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "booking-1",
    custodianUserId: null,
    custodianTeamMember: null,
    bookingAssets: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.consumptionLogGroupBy.mockResolvedValue([]);
  dbMocks.partialCheckoutFindMany.mockResolvedValue([]);
  requirePermissionMock.mockResolvedValue({
    organizationId: "org-1",
    access: accessFor(["ADMIN"]),
  } as never);
});

describe("api/bookings/:bookingId/assets-sidebar — read gate", () => {
  it("scopes the lookup to the caller's organization and hides other people's drafts", async () => {
    dbMocks.bookingFindFirst.mockResolvedValue(bookingRow());

    await loader(buildArgs());

    const where = dbMocks.bookingFindFirst.mock.calls[0][0].where;
    expect(where.id).toBe("booking-1");
    expect(where.organizationId).toBe("org-1");
    // `bookingDraftVisibilityClause` — a DRAFT is visible to its creator only.
    expect(where.AND).toEqual([
      {
        OR: [
          { status: { not: "DRAFT" } },
          { AND: [{ status: "DRAFT" }, { creatorId: CURRENT_USER }] },
        ],
      },
    ]);
  });

  it("404s when the booking is outside the caller's organization", async () => {
    // The org scope is in the `where`, so a cross-org id simply matches nothing.
    dbMocks.bookingFindFirst.mockResolvedValue(null);

    const response = (await loader(buildArgs())) as unknown as Response;

    expect(response.status).toBe(404);
  });

  it("403s a restricted user asking for a booking they do not hold", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: "org-1",
      access: accessFor(["BASE"]),
    } as never);
    dbMocks.bookingFindFirst.mockResolvedValue(
      bookingRow({
        custodianUserId: "someone-else",
        custodianTeamMember: { userId: "someone-else" },
      })
    );

    const response = (await loader(buildArgs())) as unknown as Response;

    expect(response.status).toBe(403);
  });

  it("serves a restricted user their own booking, matched on the team-member link", async () => {
    // Legacy rows record custody on the team member alone, with
    // `custodianUserId` never backfilled — `canSeeBooking` matches either link.
    requirePermissionMock.mockResolvedValue({
      organizationId: "org-1",
      access: accessFor(["BASE"]),
    } as never);
    dbMocks.bookingFindFirst.mockResolvedValue(
      bookingRow({
        custodianUserId: null,
        custodianTeamMember: { userId: CURRENT_USER },
      })
    );

    const response = (await loader(buildArgs())) as unknown as Response;

    expect(response.status).toBe(200);
  });
});

describe("api/bookings/:bookingId/assets-sidebar — payload", () => {
  it("returns the asset rows with the qty-progress maps the drawer renders", async () => {
    dbMocks.bookingFindFirst.mockResolvedValue(
      bookingRow({
        bookingAssets: [
          {
            id: "ba-1",
            quantity: 5,
            assetKitId: null,
            asset: QT_ASSET,
          },
        ],
      })
    );
    dbMocks.consumptionLogGroupBy.mockResolvedValue([
      {
        assetId: "asset-1",
        bookingAssetId: "ba-1",
        category: "RETURN",
        _sum: { quantity: 2 },
      },
      {
        assetId: "asset-1",
        bookingAssetId: "ba-1",
        category: "DAMAGE",
        _sum: { quantity: 1 },
      },
    ]);
    dbMocks.partialCheckoutFindMany.mockResolvedValue([
      { assetIds: ["asset-1"], quantities: [4], bookingAssetIds: ["ba-1"] },
    ]);

    const response = (await loader(buildArgs())) as unknown as Response;
    const body = await response.json();

    // The whole envelope, not just the rows: the success path runs through
    // `payload()`, which stamps `error: null` onto every response. The drawer
    // has to discriminate on `bookingAssets` because of it, so the shape is
    // part of this route's contract rather than an implementation detail.
    expect(body.error).toBeNull();
    expect(body.bookingAssets).toEqual([
      { id: "ba-1", quantity: 5, assetKitId: null, asset: QT_ASSET },
    ]);
    // Keyed by the slice (`BookingAsset.id`), the grain the drawer draws rows
    // at. Returned and damaged both leave the booking, so they sum into the
    // total…
    expect(body.dispositionedBySlice).toEqual({ "ba-1": 3 });
    // …but the tooltip has to tell them apart.
    expect(body.dispositionBreakdownBySlice).toEqual({
      "ba-1": { returned: 2, consumed: 0, lost: 0, damaged: 1 },
    });
    expect(body.checkedOutBySlice).toEqual({ "ba-1": 4 });
  });

  it("gives each slice of a pool its own units back, never the asset's total", async () => {
    // 2 units booked loose and 1 through a kit, all 3 checked in.
    dbMocks.bookingFindFirst.mockResolvedValue(
      bookingRow({
        bookingAssets: [
          {
            id: "ba-1-loose",
            quantity: 2,
            assetKitId: null,
            asset: QT_ASSET,
          },
          {
            id: "ba-2-kit",
            quantity: 1,
            assetKitId: "ak-1",
            asset: QT_ASSET,
          },
        ],
      })
    );
    dbMocks.consumptionLogGroupBy.mockResolvedValue([
      {
        assetId: "asset-1",
        bookingAssetId: "ba-1-loose",
        category: "RETURN",
        _sum: { quantity: 2 },
      },
      {
        assetId: "asset-1",
        bookingAssetId: "ba-2-kit",
        category: "RETURN",
        _sum: { quantity: 1 },
      },
    ]);

    const response = (await loader(buildArgs())) as unknown as Response;
    const body = await response.json();

    expect(body.dispositionedBySlice).toEqual({
      "ba-1-loose": 2,
      "ba-2-kit": 1,
    });
  });

  it("spreads a check-in that named no slice over the slices, loose first", async () => {
    dbMocks.bookingFindFirst.mockResolvedValue(
      bookingRow({
        bookingAssets: [
          {
            id: "ba-2-kit",
            quantity: 1,
            assetKitId: "ak-1",
            asset: QT_ASSET,
          },
          {
            id: "ba-1-loose",
            quantity: 2,
            assetKitId: null,
            asset: QT_ASSET,
          },
        ],
      })
    );
    dbMocks.consumptionLogGroupBy.mockResolvedValue([
      {
        assetId: "asset-1",
        bookingAssetId: null,
        category: "RETURN",
        _sum: { quantity: 3 },
      },
    ]);

    const response = (await loader(buildArgs())) as unknown as Response;
    const body = await response.json();

    expect(body.dispositionedBySlice).toEqual({
      "ba-1-loose": 2,
      "ba-2-kit": 1,
    });
  });

  it("leaves a slice with nothing back out of the maps", async () => {
    dbMocks.bookingFindFirst.mockResolvedValue(
      bookingRow({
        bookingAssets: [
          {
            id: "ba-1-loose",
            quantity: 2,
            assetKitId: null,
            asset: QT_ASSET,
          },
          {
            id: "ba-2-kit",
            quantity: 1,
            assetKitId: "ak-1",
            asset: QT_ASSET,
          },
        ],
      })
    );
    dbMocks.consumptionLogGroupBy.mockResolvedValue([
      {
        assetId: "asset-1",
        bookingAssetId: "ba-1-loose",
        category: "RETURN",
        _sum: { quantity: 1 },
      },
    ]);

    const response = (await loader(buildArgs())) as unknown as Response;
    const body = await response.json();

    expect(body.dispositionedBySlice).toEqual({ "ba-1-loose": 1 });
    expect(body.dispositionBreakdownBySlice).toEqual({
      "ba-1-loose": { returned: 1, consumed: 0, lost: 0, damaged: 0 },
    });
  });

  it("gives each slice its own checked-out units", async () => {
    // 2 loose units and the kit's 1 unit went out in one session.
    dbMocks.bookingFindFirst.mockResolvedValue(
      bookingRow({
        bookingAssets: [
          { id: "ba-1-loose", quantity: 5, assetKitId: null, asset: QT_ASSET },
          { id: "ba-2-kit", quantity: 1, assetKitId: "ak-1", asset: QT_ASSET },
        ],
      })
    );
    dbMocks.partialCheckoutFindMany.mockResolvedValue([
      {
        assetIds: ["asset-1", "asset-1"],
        quantities: [2, 1],
        bookingAssetIds: ["ba-1-loose", "ba-2-kit"],
      },
    ]);

    const response = (await loader(buildArgs())) as unknown as Response;
    const body = await response.json();

    expect(body.checkedOutBySlice).toEqual({ "ba-1-loose": 2, "ba-2-kit": 1 });
  });

  it("counts a slice the Check out button sent out, which writes no session, after a sibling came back", async () => {
    // Both slices went out with the button; the kit's 1 unit is back, so the
    // pool reads AVAILABLE, but the 5 loose units are still out.
    dbMocks.bookingFindFirst.mockResolvedValue(
      bookingRow({
        bookingAssets: [
          {
            id: "ba-1-loose",
            quantity: 5,
            assetKitId: null,
            checkedOutAt: new Date("2026-11-01T09:00:00Z"),
            checkedOutQuantity: 5,
            asset: { ...QT_ASSET, status: "AVAILABLE" },
          },
          {
            id: "ba-2-kit",
            quantity: 1,
            assetKitId: "ak-1",
            checkedOutAt: new Date("2026-11-01T09:00:00Z"),
            checkedOutQuantity: 1,
            asset: { ...QT_ASSET, status: "AVAILABLE" },
          },
        ],
      })
    );
    dbMocks.consumptionLogGroupBy.mockResolvedValue([
      {
        assetId: "asset-1",
        bookingAssetId: "ba-2-kit",
        category: "RETURN",
        _sum: { quantity: 1 },
      },
    ]);

    const response = (await loader(buildArgs())) as unknown as Response;
    const body = await response.json();

    expect(body.checkedOutBySlice).toEqual({ "ba-1-loose": 5, "ba-2-kit": 1 });
    expect(body.dispositionedBySlice).toEqual({ "ba-2-kit": 1 });
    // The markers come from the booking's own slice select.
    const select = dbMocks.bookingFindFirst.mock.calls[0][0].select;
    expect(select.bookingAssets.select).toEqual(
      expect.objectContaining({ checkedOutAt: true, checkedOutQuantity: true })
    );
  });

  it("leaves out a slice the booking no longer has", async () => {
    // A session can still name a slice since removed from the booking.
    dbMocks.bookingFindFirst.mockResolvedValue(
      bookingRow({
        bookingAssets: [
          { id: "ba-1", quantity: 5, assetKitId: null, asset: QT_ASSET },
        ],
      })
    );
    dbMocks.partialCheckoutFindMany.mockResolvedValue([
      {
        assetIds: ["asset-1", "asset-1"],
        quantities: [2, 1],
        bookingAssetIds: ["ba-1", "ba-removed"],
      },
    ]);

    const response = (await loader(buildArgs())) as unknown as Response;
    const body = await response.json();

    expect(body.checkedOutBySlice).toEqual({ "ba-1": 2 });
  });

  it("counts one unit per entry for legacy checkout rows with no quantities", async () => {
    // Pre-progressive-checkout rows have `quantities` shorter than `assetIds`
    // (often empty) and name no slice.
    dbMocks.bookingFindFirst.mockResolvedValue(
      bookingRow({
        bookingAssets: [
          { id: "ba-1", quantity: 5, assetKitId: null, asset: QT_ASSET },
        ],
      })
    );
    dbMocks.partialCheckoutFindMany.mockResolvedValue([
      { assetIds: ["asset-1", "asset-1"], quantities: [], bookingAssetIds: [] },
    ]);

    const response = (await loader(buildArgs())) as unknown as Response;
    const body = await response.json();

    expect(body.checkedOutBySlice).toEqual({ "ba-1": 2 });
  });

  it("reports no unit counts for an individual asset", async () => {
    dbMocks.bookingFindFirst.mockResolvedValue(
      bookingRow({
        bookingAssets: [
          {
            id: "ba-drill",
            quantity: 1,
            assetKitId: null,
            asset: { id: "asset-drill", type: "INDIVIDUAL" },
          },
        ],
      })
    );
    dbMocks.partialCheckoutFindMany.mockResolvedValue([
      { assetIds: ["asset-drill"], quantities: [1], bookingAssetIds: [""] },
    ]);

    const response = (await loader(buildArgs())) as unknown as Response;
    const body = await response.json();

    expect(body.dispositionedBySlice).toEqual({});
    expect(body.checkedOutBySlice).toEqual({});
  });

  it("scopes both aggregates to this booking", async () => {
    dbMocks.bookingFindFirst.mockResolvedValue(bookingRow());

    await loader(buildArgs());

    expect(dbMocks.consumptionLogGroupBy.mock.calls[0][0].where).toMatchObject({
      bookingId: "booking-1",
    });
    expect(dbMocks.partialCheckoutFindMany.mock.calls[0][0].where).toEqual({
      bookingId: "booking-1",
    });
  });
});
