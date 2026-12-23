/**
 * Booking Compliance Report — Hero Tests
 *
 * Covers the `complianceData` block of the public `bookingComplianceReport`
 * function: that the hero counts measurable bookings (COMPLETE, OVERDUE,
 * ARCHIVED) using the canonical check-in time from `ActivityEvent` rather
 * than `Booking.updatedAt`.
 *
 * @see {@link file://./helpers.server.ts}
 */

import { BookingStatus } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// why: We mock the Prisma client to avoid hitting the real database during
// unit tests. This matches the pattern established in
// `apps/webapp/app/modules/reports/check-in-time.server.test.ts`.
vi.mock("~/database/db.server", () => ({
  db: {
    booking: {
      findMany: vi.fn(),
      count: vi.fn(),
    },
    activityEvent: {
      findMany: vi.fn(),
    },
    // why: the overdue and distribution suites below drive reports that read
    // assets, categories and locations; declaring the members here keeps one
    // shared client mock.
    asset: {
      findMany: vi.fn(),
      count: vi.fn(),
      // why: the inventory KPIs count assets per status with groupBy.
      groupBy: vi.fn(),
    },
    category: {
      findMany: vi.fn(),
      count: vi.fn(),
    },
    location: {
      count: vi.fn(),
    },
    // why: the distribution report names its asset-model buckets from the
    // AssetModel table.
    assetModel: {
      findMany: vi.fn(),
    },
    // why: `bookingStatusTransitionCounts` issues `db.$queryRaw` for the
    // chart series. We stub it to a resolved empty array so the hero-data
    // path is not coupled to chart math.
    $queryRaw: vi.fn(),
    // why: the overdue report reads the units already back on each booking
    // from the consumption logs, grouped per asset and slice.
    consumptionLog: {
      groupBy: vi.fn(),
    },
  },
}));

import { db } from "~/database/db.server";

import { buildReportAssetFilter } from "./asset-filter";
import {
  assetDistributionReport,
  assetInventoryReport,
  bookingComplianceReport,
  overdueItemsReport,
} from "./helpers.server";
import type { DistributionAsset } from "./helpers.server";
import type { ResolvedTimeframe } from "./types";
import { BOOKING_DISPOSITION_CATEGORIES } from "../booking/checkout-attribution";

const TIMEFRAME: ResolvedTimeframe = {
  preset: "last_30d",
  label: "Last 30 days",
  from: new Date("2026-04-01T00:00:00Z"),
  to: new Date("2026-04-30T23:59:59Z"),
};

/** A booking row shaped like `fetchBookingComplianceRows`' `select`. */
type ComplianceBookingFixture = {
  id: string;
  name: string;
  status: BookingStatus;
  from: Date;
  to: Date;
  originalFrom: Date | null;
  originalTo: Date | null;
  updatedAt: Date;
  custodianUser: null;
  custodianTeamMember: null;
  custodianUserId: string | null;
  custodianTeamMemberId: string | null;
  _count: { bookingAssets: number };
};

/**
 * Builds a booking row in exactly the shape the compliance queries select —
 * both date pairs, and `_count.bookingAssets` (the explicit pivot, not the
 * pre-pivot `assets`). Fixtures are the only thing standing between these
 * tests and a payload change, so they must not be hand-assembled per test:
 * a key the loader does not read still produces a green, meaningless run.
 *
 * `updatedAt` defaults to `to` (returned exactly on time) so tests that don't
 * care about the check-in fallback don't have to state it.
 *
 * @param overrides - The fields the test is actually about.
 * @returns A row for a `db.booking.findMany` mock.
 */
function makeComplianceBooking(
  overrides: Partial<ComplianceBookingFixture> = {}
): ComplianceBookingFixture {
  const to = overrides.to ?? new Date("2026-04-15T12:00:00Z");
  return {
    id: "booking-1",
    name: "Test Booking",
    status: BookingStatus.COMPLETE,
    from: new Date("2026-04-14T12:00:00Z"),
    to,
    originalFrom: null,
    originalTo: null,
    updatedAt: to,
    custodianUser: null,
    custodianTeamMember: null,
    custodianUserId: null,
    custodianTeamMemberId: null,
    _count: { bookingAssets: 1 },
    ...overrides,
  };
}

describe("bookingComplianceReport — complianceData hero", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: no rows from booking queries (overridden per-test below).
    vi.mocked(db.booking.findMany).mockResolvedValue([] as any);
    // Default: zero counts for KPI math (test asserts only on complianceData).
    vi.mocked(db.booking.count).mockResolvedValue(0 as any);
    // Default: no activity events.
    vi.mocked(db.activityEvent.findMany).mockResolvedValue([] as any);
    // Default: no chart rows from the raw query.
    vi.mocked(db.$queryRaw).mockResolvedValue([] as any);
  });

  it("counts OVERDUE bookings as late", async () => {
    const dueDate = new Date("2026-04-15T12:00:00Z");

    const completeBooking = makeComplianceBooking({
      id: "booking-complete",
      name: "Complete Booking",
      status: BookingStatus.COMPLETE,
      to: dueDate,
    });
    const overdueBooking = makeComplianceBooking({
      id: "booking-overdue",
      name: "Overdue Booking",
      status: BookingStatus.OVERDUE,
      from: new Date("2026-04-10T12:00:00Z"),
      to: dueDate,
    });

    // why: Multiple internal helpers call `db.booking.findMany` with different
    // where clauses (rows fetch, compliance rate, trend, custodian
    // performance, prior-period rate). Returning the same dataset for every
    // call keeps the test focused on the hero `complianceData` shape; the
    // prior-period query also resolves with the same dataset, but it doesn't
    // affect the assertions on `onTime`/`late`/`rate`.
    vi.mocked(db.booking.findMany).mockResolvedValue([
      completeBooking,
      overdueBooking,
    ] as any);

    // why: `resolveCheckInTimes` queries `activityEvent.findMany`. Returning
    // a `BOOKING_STATUS_CHANGED → COMPLETE` event for the COMPLETE booking
    // exactly at its due date marks it on-time via `getLatenessMs`.
    vi.mocked(db.activityEvent.findMany).mockResolvedValue([
      { bookingId: "booking-complete", occurredAt: dueDate },
    ] as any);

    const result = await bookingComplianceReport({
      organizationId: "org-1",
      timeframe: TIMEFRAME,
    });

    expect(result.complianceData).toBeDefined();
    expect(result.complianceData!.onTime).toBe(1);
    expect(result.complianceData!.late).toBe(1);
    expect(result.complianceData!.rate).toBe(50);
  });

  it("excludes never-returned archives (archivedWithoutCheckin) from every booking query", async () => {
    // why: A booking archived straight from RESERVED was never checked in, so
    // it must not be measured for on-time-return compliance. The exclusion is
    // enforced at the query layer — every booking read in the compliance flow
    // filters on `archivedWithoutCheckin: false`, so archived-from-reserved
    // rows never reach the count, rows, rate, trend, or custodian breakdown.
    await bookingComplianceReport({
      organizationId: "org-1",
      timeframe: TIMEFRAME,
    });

    const findManyCalls = vi.mocked(db.booking.findMany).mock.calls;
    expect(findManyCalls.length).toBeGreaterThan(0);
    for (const [args] of findManyCalls) {
      expect((args as any).where.archivedWithoutCheckin).toBe(false);
    }

    const countCalls = vi.mocked(db.booking.count).mock.calls;
    expect(countCalls.length).toBeGreaterThan(0);
    for (const [args] of countCalls) {
      expect((args as any).where.archivedWithoutCheckin).toBe(false);
    }
  });

  it("falls back to updatedAt for COMPLETE bookings missing a check-in event", async () => {
    // why: The partial-check-in completion path historically wrote a custom
    // system note instead of calling `createStatusTransitionNote`, so no
    // `BOOKING_STATUS_CHANGED → COMPLETE` event was recorded for those
    // bookings. Without a fallback, every such booking would be counted as
    // on-time regardless of when it was actually returned. With the fallback,
    // a COMPLETE booking returned 1h late (well past the 15m grace window) is
    // correctly counted as late via `Booking.updatedAt`.
    const dueDate = new Date("2026-04-15T12:00:00Z");
    const updatedAt = new Date(dueDate.getTime() + 60 * 60 * 1000); // 1h late

    vi.mocked(db.booking.findMany).mockResolvedValue([
      makeComplianceBooking({
        id: "booking-no-event",
        name: "Partial Check-in",
        to: dueDate,
        updatedAt,
      }),
    ] as any);
    // No activity event for this booking — the resolver returns an empty map
    // and `resolveCheckInAt` must fall back to `updatedAt`.
    vi.mocked(db.activityEvent.findMany).mockResolvedValue([] as any);

    const result = await bookingComplianceReport({
      organizationId: "org-1",
      timeframe: TIMEFRAME,
    });

    expect(result.complianceData!.onTime).toBe(0);
    expect(result.complianceData!.late).toBe(1);
    expect(result.complianceData!.rate).toBe(0);
  });

  it("does NOT fall back to updatedAt for ARCHIVED without an event", async () => {
    // why: For ARCHIVED bookings `Booking.updatedAt` is unreliable — the
    // auto-archive job shifts it long after the actual check-in. Falling back
    // to `updatedAt` here would systematically misreport archived bookings as
    // very late. With no event, the booking carries no measurable signal and
    // is treated as on-time per `isOnTime`'s null-data semantics.
    const dueDate = new Date("2026-04-15T12:00:00Z");

    vi.mocked(db.booking.findMany).mockResolvedValue([
      makeComplianceBooking({
        id: "booking-archived-no-event",
        name: "Legacy Archived",
        status: BookingStatus.ARCHIVED,
        to: dueDate,
        // 10 days after due date — would mark as very late if fallback applied.
        updatedAt: new Date(dueDate.getTime() + 10 * 24 * 60 * 60 * 1000),
      }),
    ] as any);
    vi.mocked(db.activityEvent.findMany).mockResolvedValue([] as any);

    const result = await bookingComplianceReport({
      organizationId: "org-1",
      timeframe: TIMEFRAME,
    });

    expect(result.complianceData!.onTime).toBe(1);
    expect(result.complianceData!.late).toBe(0);
  });

  it("counts ARCHIVED bookings using their check-in event timestamp", async () => {
    const dueDate = new Date("2026-04-15T12:00:00Z");
    // Check-in occurred 5 minutes after `to` — well within the 15-minute
    // grace window, so the booking is on-time.
    const checkInAt = new Date(dueDate.getTime() + 5 * 60 * 1000);

    const archivedBooking = makeComplianceBooking({
      id: "booking-archived",
      name: "Archived Booking",
      status: BookingStatus.ARCHIVED,
      to: dueDate,
      updatedAt: new Date("2026-04-25T00:00:00Z"), // far after check-in (e.g. archive job)
    });

    vi.mocked(db.booking.findMany).mockResolvedValue([archivedBooking] as any);

    // why: The canonical check-in moment for an ARCHIVED booking is the
    // `BOOKING_STATUS_CHANGED → COMPLETE` event, NOT `Booking.updatedAt`
    // (which moves on the auto-archive job). Returning the on-time event
    // here proves the helper consumes the resolver's map, not `updatedAt`.
    vi.mocked(db.activityEvent.findMany).mockResolvedValue([
      { bookingId: "booking-archived", occurredAt: checkInAt },
    ] as any);

    const result = await bookingComplianceReport({
      organizationId: "org-1",
      timeframe: TIMEFRAME,
    });

    expect(result.complianceData).toBeDefined();
    expect(result.complianceData!.onTime).toBe(1);
    expect(result.complianceData!.late).toBe(0);
    expect(result.complianceData!.rate).toBe(100);
  });
});

describe("bookingComplianceReport — row builder", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.booking.findMany).mockResolvedValue([] as any);
    vi.mocked(db.booking.count).mockResolvedValue(0 as any);
    vi.mocked(db.activityEvent.findMany).mockResolvedValue([] as any);
    vi.mocked(db.$queryRaw).mockResolvedValue([] as any);
  });

  afterEach(() => {
    // why: A test below installs fake timers; restoring after each test keeps
    // later tests deterministic regardless of which test ran last.
    vi.useRealTimers();
  });

  it("computes lateness as now − to for OVERDUE rows", async () => {
    // why: Pinning `now` to a fixed instant lets us assert an exact
    // `latenessMs` for the OVERDUE branch (`now − to`) without flakiness.
    const fixedNow = new Date("2026-04-30T12:00:00Z");
    vi.useFakeTimers().setSystemTime(fixedNow);

    const dueDate = new Date("2026-04-04T12:00:00Z"); // 26 days before now
    const overdueBooking = makeComplianceBooking({
      id: "booking-overdue",
      name: "Overdue Booking",
      status: BookingStatus.OVERDUE,
      from: new Date("2026-04-03T12:00:00Z"),
      to: dueDate,
      // Buggy "lateness via updatedAt" would return ~2d 4h here. The canonical
      // helper must ignore this and use `now − planned end` instead (26 days).
      updatedAt: new Date("2026-04-06T16:00:00Z"),
    });

    vi.mocked(db.booking.findMany).mockResolvedValue([overdueBooking] as any);

    const result = await bookingComplianceReport({
      organizationId: "org-1",
      timeframe: TIMEFRAME,
    });

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].latenessMs).toBe(26 * 24 * 60 * 60 * 1000);
    expect(result.rows[0].isOverdue).toBe(true);
  });

  it("includes ARCHIVED rows in the table", async () => {
    const archivedBooking = makeComplianceBooking({
      id: "booking-archived",
      name: "Archived Booking",
      status: BookingStatus.ARCHIVED,
      updatedAt: new Date("2026-04-25T00:00:00Z"),
    });

    vi.mocked(db.booking.findMany).mockResolvedValue([archivedBooking] as any);

    const result = await bookingComplianceReport({
      organizationId: "org-1",
      timeframe: TIMEFRAME,
    });

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].status).toBe(BookingStatus.ARCHIVED);
  });
});

describe("bookingComplianceReport — trend axis labels (timezone)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.booking.findMany).mockResolvedValue([] as any);
    vi.mocked(db.booking.count).mockResolvedValue(0 as any);
    vi.mocked(db.activityEvent.findMany).mockResolvedValue([] as any);
    vi.mocked(db.$queryRaw).mockResolvedValue([] as any);
  });

  it("labels daily trend buckets in the acting user's timezone, not UTC", async () => {
    // why: The trend buckets are anchored to `timeframe.from`, which is
    // midnight in the user's pref timezone. For a Tokyo (UTC+9) user, the
    // first bucket starts at 2026-07-17T00:00 Tokyo = 2026-07-16T15:00Z.
    // Reading the bucket day in UTC yields "Thu 16" (off-by-one); reading it
    // in Asia/Tokyo yields the correct "Fri 17". A <=14-day span forces daily
    // granularity so `formatDayLabel` is exercised. Fixed UTC instants +
    // explicit timeZone keep the assertion machine-timezone independent.
    const timeframe: ResolvedTimeframe = {
      preset: "last_7d",
      label: "Last 7 days",
      // Tokyo midnight on 2026-07-17 and 2026-07-19 respectively.
      from: new Date("2026-07-16T15:00:00Z"),
      to: new Date("2026-07-18T14:59:59Z"),
    };

    const result = await bookingComplianceReport({
      organizationId: "org-1",
      timeframe,
      timeZone: "Asia/Tokyo",
    });

    const labels = result.complianceTrend!.map((point) => point.label);
    expect(labels).toEqual(["Fri 17", "Sat 18"]);
    // Guard against the UTC off-by-one regression explicitly.
    expect(labels).not.toContain("Thu 16");
  });

  it("falls back to UTC labels when no timezone is provided", async () => {
    // why: With no resolved prefs the helper defaults to UTC, preserving the
    // historical behavior — the same Tokyo-anchored instants read one day
    // earlier in UTC.
    const timeframe: ResolvedTimeframe = {
      preset: "last_7d",
      label: "Last 7 days",
      from: new Date("2026-07-16T15:00:00Z"),
      to: new Date("2026-07-18T14:59:59Z"),
    };

    const result = await bookingComplianceReport({
      organizationId: "org-1",
      timeframe,
    });

    const labels = result.complianceTrend!.map((point) => point.label);
    expect(labels).toEqual(["Thu 16", "Fri 17"]);
  });
});

describe("overdueItemsReport — booked-unit value math", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // why: the KPI helper and row fetch both read booking.findMany; count
    // feeds totalRows only.
    vi.mocked(db.booking.count).mockResolvedValue(1 as any);
    // why: nothing has come back on these bookings unless a case says so.
    vi.mocked(db.consumptionLog.groupBy).mockResolvedValue([] as any);
  });

  it("multiplies row value-at-risk by BookingAsset.quantity", async () => {
    // One overdue booking holding 5 units of a $100 asset: the exposure is
    // $500 on the row and the CSV, exactly as the hero KPI computes it.
    const overdueBooking = {
      id: "booking-qt",
      name: "QT Overdue",
      to: new Date("2026-04-10T12:00:00Z"),
      custodianUserId: null,
      custodianUser: null,
      custodianTeamMember: null,
      bookingAssets: [
        {
          id: "ba-1",
          quantity: 5,
          assetKitId: null,
          checkedOutAt: new Date("2026-04-01T09:00:00Z"),
          checkedInAt: null,
          checkedOutQuantity: 5,
          asset: { id: "asset-1", type: "QUANTITY_TRACKED", valuation: 100 },
        },
      ],
      partialCheckins: [],
      partialCheckouts: [],
      _count: { bookingAssets: 1 },
    };
    vi.mocked(db.booking.findMany).mockResolvedValue([overdueBooking] as any);

    const result = await overdueItemsReport({
      organizationId: "org-1",
      currency: "USD",
    });

    expect(result.rows[0].valueAtRisk).toBe(500);
    const vaRKpi = result.kpis.find((k) => k.id === "total_value_at_risk");
    expect(vaRKpi?.rawValue).toBe(500);
  });

  it("leaves out the units of a pool already returned", async () => {
    // 5 units of a $100 pool booked, 3 returned: the 2 still out are $200 at
    // risk, not $500 and not $0, and the pool is still outstanding.
    const overdueBooking = {
      id: "booking-partly-back",
      name: "Partly back",
      to: new Date("2026-04-10T12:00:00Z"),
      custodianUserId: null,
      custodianUser: null,
      custodianTeamMember: null,
      bookingAssets: [
        {
          id: "ba-1",
          quantity: 5,
          assetKitId: null,
          checkedOutAt: new Date("2026-04-01T09:00:00Z"),
          checkedInAt: null,
          checkedOutQuantity: 5,
          asset: { id: "asset-1", type: "QUANTITY_TRACKED", valuation: 100 },
        },
      ],
      partialCheckins: [],
      partialCheckouts: [],
      _count: { bookingAssets: 1 },
    };
    vi.mocked(db.booking.findMany).mockResolvedValue([overdueBooking] as any);
    vi.mocked(db.consumptionLog.groupBy).mockResolvedValue([
      {
        bookingId: "booking-partly-back",
        assetId: "asset-1",
        bookingAssetId: "ba-1",
        _sum: { quantity: 3 },
      },
    ] as any);

    const result = await overdueItemsReport({
      organizationId: "org-1",
      currency: "USD",
    });

    expect(result.rows[0].valueAtRisk).toBe(200);
    const vaRKpi = result.kpis.find((k) => k.id === "total_value_at_risk");
    expect(vaRKpi?.rawValue).toBe(200);
    expect(result.rows[0]).toMatchObject({
      assetCount: 1,
      uncheckedCount: 1,
      checkedInCount: 0,
    });
    const outstanding = result.kpis.find(
      (k) => k.id === "total_assets_at_risk"
    );
    expect(outstanding?.rawValue).toBe(1);
  });

  it("counts a pool back once its last unit is returned", async () => {
    const overdueBooking = {
      id: "booking-all-back",
      name: "All back",
      to: new Date("2026-04-10T12:00:00Z"),
      custodianUserId: null,
      custodianUser: null,
      custodianTeamMember: null,
      bookingAssets: [
        {
          id: "ba-1",
          quantity: 5,
          assetKitId: null,
          checkedOutAt: new Date("2026-04-01T09:00:00Z"),
          checkedInAt: null,
          checkedOutQuantity: 5,
          asset: { id: "asset-1", type: "QUANTITY_TRACKED", valuation: 100 },
        },
        {
          id: "ba-drill",
          quantity: 1,
          assetKitId: null,
          checkedOutAt: new Date("2026-04-01T09:00:00Z"),
          checkedInAt: null,
          checkedOutQuantity: 1,
          asset: { id: "asset-drill", type: "INDIVIDUAL", valuation: 150 },
        },
      ],
      partialCheckins: [],
      partialCheckouts: [],
      _count: { bookingAssets: 2 },
    };
    vi.mocked(db.booking.findMany).mockResolvedValue([overdueBooking] as any);
    vi.mocked(db.consumptionLog.groupBy).mockResolvedValue([
      {
        bookingId: "booking-all-back",
        assetId: "asset-1",
        bookingAssetId: "ba-1",
        _sum: { quantity: 5 },
      },
    ] as any);

    const result = await overdueItemsReport({
      organizationId: "org-1",
      currency: "USD",
    });

    // The pool is back; the drill is still out.
    expect(result.rows[0]).toMatchObject({
      assetCount: 2,
      uncheckedCount: 1,
      checkedInCount: 1,
      valueAtRisk: 150,
    });
    const outstanding = result.kpis.find(
      (k) => k.id === "total_assets_at_risk"
    );
    expect(outstanding?.rawValue).toBe(1);
  });

  it("counts an asset that never left as outstanding, at no value", async () => {
    // Two drills booked; one went out, the other was never scanned out.
    const drill = (id: string, checkedOutAt: Date | null) => ({
      id,
      quantity: 1,
      assetKitId: null,
      checkedOutAt,
      checkedInAt: null,
      checkedOutQuantity: checkedOutAt ? 1 : 0,
      asset: { id: `asset-${id}`, type: "INDIVIDUAL", valuation: 150 },
    });
    vi.mocked(db.booking.findMany).mockResolvedValue([
      {
        id: "booking-half-out",
        name: "Half out",
        to: new Date("2026-04-10T12:00:00Z"),
        custodianUserId: null,
        custodianUser: null,
        custodianTeamMember: null,
        bookingAssets: [
          drill("ba-out", new Date("2026-04-01T09:00:00Z")),
          drill("ba-never", null),
        ],
        partialCheckins: [],
        partialCheckouts: [],
        _count: { bookingAssets: 2 },
      },
    ] as any);

    const result = await overdueItemsReport({
      organizationId: "org-1",
      currency: "USD",
    });

    expect(result.rows[0]).toMatchObject({
      assetCount: 2,
      uncheckedCount: 2,
      checkedInCount: 0,
      valueAtRisk: 150,
    });
    const outstanding = result.kpis.find(
      (k) => k.id === "total_assets_at_risk"
    );
    expect(outstanding?.rawValue).toBe(2);
  });

  it("lowers only the value of the booking a return was logged on", async () => {
    // Two overdue bookings of the same $100 pool, 5 units each, all sent out.
    // 3 came back on booking A only.
    const outSlice = (id: string) => ({
      id,
      quantity: 5,
      assetKitId: null,
      checkedOutAt: new Date("2026-04-01T09:00:00Z"),
      checkedInAt: null,
      checkedOutQuantity: 5,
      asset: { id: "asset-1", type: "QUANTITY_TRACKED", valuation: 100 },
    });
    const booking = (id: string, sliceId: string) => ({
      id,
      name: id,
      to: new Date("2026-04-10T12:00:00Z"),
      custodianUserId: null,
      custodianUser: null,
      custodianTeamMember: null,
      bookingAssets: [outSlice(sliceId)],
      partialCheckins: [],
      partialCheckouts: [],
      _count: { bookingAssets: 1 },
    });
    vi.mocked(db.booking.findMany).mockResolvedValue([
      booking("booking-a", "ba-a"),
      booking("booking-b", "ba-b"),
    ] as any);
    vi.mocked(db.consumptionLog.groupBy).mockResolvedValue([
      {
        bookingId: "booking-a",
        assetId: "asset-1",
        bookingAssetId: "ba-a",
        _sum: { quantity: 3 },
      },
    ] as any);

    const result = await overdueItemsReport({
      organizationId: "org-1",
      currency: "USD",
    });

    const valueOf = (id: string) =>
      result.rows.find((row) => row.bookingId === id)?.valueAtRisk;
    expect(valueOf("booking-a")).toBe(200);
    expect(valueOf("booking-b")).toBe(500);
    const vaRKpi = result.kpis.find((k) => k.id === "total_value_at_risk");
    expect(vaRKpi?.rawValue).toBe(700);
    // Both pools still have units out.
    expect(result.rows.map((row) => row.uncheckedCount)).toEqual([1, 1]);
    const outstanding = result.kpis.find(
      (k) => k.id === "total_assets_at_risk"
    );
    expect(outstanding?.rawValue).toBe(2);
  });

  it("asks for no return logs when the bookings hold only individual assets", async () => {
    vi.mocked(db.booking.findMany).mockResolvedValue([
      {
        id: "booking-drill",
        name: "Drill",
        to: new Date("2026-04-10T12:00:00Z"),
        custodianUserId: null,
        custodianUser: null,
        custodianTeamMember: null,
        bookingAssets: [
          {
            id: "ba-drill",
            quantity: 1,
            assetKitId: null,
            checkedOutAt: new Date("2026-04-01T09:00:00Z"),
            checkedInAt: null,
            checkedOutQuantity: 1,
            asset: { id: "asset-drill", type: "INDIVIDUAL", valuation: 150 },
          },
        ],
        partialCheckins: [],
        partialCheckouts: [],
        _count: { bookingAssets: 1 },
      },
    ] as any);

    const result = await overdueItemsReport({
      organizationId: "org-1",
      currency: "USD",
    });

    expect(result.rows[0].valueAtRisk).toBe(150);
    expect(db.consumptionLog.groupBy).not.toHaveBeenCalled();
  });

  it("reads the returned units of these bookings only", async () => {
    const overdueBooking = {
      id: "booking-qt",
      name: "QT Overdue",
      to: new Date("2026-04-10T12:00:00Z"),
      custodianUserId: null,
      custodianUser: null,
      custodianTeamMember: null,
      bookingAssets: [
        {
          id: "ba-1",
          quantity: 5,
          assetKitId: null,
          checkedOutAt: new Date("2026-04-01T09:00:00Z"),
          checkedInAt: null,
          checkedOutQuantity: 5,
          asset: { id: "asset-1", type: "QUANTITY_TRACKED", valuation: 100 },
        },
      ],
      partialCheckins: [],
      partialCheckouts: [],
      _count: { bookingAssets: 1 },
    };
    vi.mocked(db.booking.findMany).mockResolvedValue([overdueBooking] as any);

    await overdueItemsReport({ organizationId: "org-1", currency: "USD" });

    for (const [args] of vi.mocked(db.consumptionLog.groupBy).mock.calls) {
      expect((args as { where: unknown }).where).toMatchObject({
        bookingId: { in: ["booking-qt"] },
        category: { in: [...BOOKING_DISPOSITION_CATEGORIES] },
      });
    }
    expect(db.consumptionLog.groupBy).toHaveBeenCalled();
  });

  it("formats the Value at Risk KPI in the workspace currency", async () => {
    // The KPI value string is assembled server-side, so the workspace
    // currency must be threaded in — a EUR workspace must never see "$".
    const overdueBooking = {
      id: "booking-eur",
      name: "EUR Overdue",
      to: new Date("2026-04-10T12:00:00Z"),
      custodianUserId: null,
      custodianUser: null,
      custodianTeamMember: null,
      bookingAssets: [
        {
          id: "ba-1",
          quantity: 5,
          assetKitId: null,
          checkedOutAt: new Date("2026-04-01T09:00:00Z"),
          checkedInAt: null,
          checkedOutQuantity: 5,
          asset: { id: "asset-1", type: "QUANTITY_TRACKED", valuation: 100 },
        },
      ],
      partialCheckins: [],
      partialCheckouts: [],
      _count: { bookingAssets: 1 },
    };
    vi.mocked(db.booking.findMany).mockResolvedValue([overdueBooking] as any);

    const result = await overdueItemsReport({
      organizationId: "org-1",
      currency: "EUR",
    });

    const vaRKpi = result.kpis.find((k) => k.id === "total_value_at_risk");
    // Server-built KPI strings use the fixed en-US locale (the CSV export
    // convention); the workspace currency drives the symbol and decimals.
    expect(vaRKpi?.value).toBe("€500.00");
    expect(vaRKpi?.value).not.toContain("$");
  });
});

describe("assetDistributionReport — quantity-aware bucket values", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // why: the headline Total Value KPI runs a raw SQL sum plus asset,
    // category and location counts; fixed results keep the KPIs stable while
    // the buckets under test read asset.findMany.
    vi.mocked(db.$queryRaw).mockResolvedValue([{ total: 57 }] as any);
    vi.mocked(db.asset.count).mockResolvedValue(2 as any);
    vi.mocked(db.category.count).mockResolvedValue(1 as any);
    vi.mocked(db.location.count).mockResolvedValue(1 as any);
    vi.mocked(db.category.findMany).mockResolvedValue([
      { id: "cat-1", name: "Cameras" },
    ] as any);
    vi.mocked(db.assetModel.findMany).mockResolvedValue([
      { id: "model-1", name: "Sony A7 IV" },
    ] as any);
  });

  it("sums category buckets as valuation × stock, matching the headline", async () => {
    // 10 units at $5 plus one individual $7 asset: the bucket must say $57,
    // the same arithmetic as the quantity-aware headline above it.
    vi.mocked(db.asset.findMany).mockResolvedValue([
      {
        id: "a-qt",
        categoryId: "cat-1",
        status: "AVAILABLE",
        valuation: 5,
        quantity: 10,
        assetLocations: [],
      },
      {
        id: "a-ind",
        categoryId: "cat-1",
        status: "AVAILABLE",
        valuation: 7,
        quantity: null,
        assetLocations: [],
      },
    ] as any);

    const result = await assetDistributionReport({
      organizationId: "org-1",
      currency: "USD",
    });

    const catBucket = result.distributionBreakdown!.byCategory.find(
      (b) => b.id === "cat-1"
    );
    expect(catBucket?.totalValue).toBe(57);
    expect(catBucket?.assetCount).toBe(2);
    const statusBucket = result.distributionBreakdown!.byStatus.find(
      (b) => b.id === "AVAILABLE"
    );
    expect(statusBucket?.totalValue).toBe(57);
  });

  it("weights location buckets by units placed there; No Location means no placements at all", async () => {
    // 10 units at $5 with 6 placed at Warehouse: the bucket carries $30
    // (units there × unit value). The asset has placement rows, so it must
    // NOT appear under No Location — that slice drills down to the
    // `assetLocations: none` filter and has to describe exactly that
    // population. A second, fully unplaced asset lands there with its full
    // stock value.
    vi.mocked(db.asset.findMany).mockResolvedValue([
      {
        id: "a-qt",
        categoryId: null,
        status: "AVAILABLE",
        valuation: 5,
        type: "QUANTITY_TRACKED",
        quantity: 10,
        assetLocations: [
          {
            quantity: 6,
            assetKitId: null,
            location: { id: "loc-1", name: "Warehouse" },
          },
        ],
      },
      {
        id: "a-unplaced",
        categoryId: null,
        status: "AVAILABLE",
        valuation: 4,
        quantity: 3,
        assetLocations: [],
      },
    ] as any);

    const result = await assetDistributionReport({
      organizationId: "org-1",
      currency: "USD",
    });

    const byLocation = result.distributionBreakdown!.byLocation;
    expect(byLocation.find((b) => b.id === "loc-1")?.totalValue).toBe(30);
    const noLocation = byLocation.find((b) => b.id === "without-location");
    expect(noLocation?.totalValue).toBe(12);
    expect(noLocation?.assetCount).toBe(1);
  });

  it("counts a manual row and a kit slice at one location once, capped at the stock", async () => {
    // 100 pens at $1.50: all 100 placed by hand at Warehouse, and a 50-unit
    // kit slice that also sits at Warehouse. Both rows describe the same
    // physical units, so Warehouse holds 100 pens (one asset), not 150.
    const assets: DistributionAsset[] = [
      {
        id: "a-pens",
        categoryId: null,
        assetModelId: null,
        status: "AVAILABLE",
        outOfServiceAt: null,
        valuation: 1.5,
        type: "QUANTITY_TRACKED",
        quantity: 100,
        assetLocations: [
          {
            quantity: 100,
            assetKitId: null,
            location: { id: "loc-1", name: "Warehouse" },
          },
          {
            quantity: 50,
            assetKitId: "ak-1",
            location: { id: "loc-1", name: "Warehouse" },
          },
        ],
      },
    ];
    // The fixture is the narrow select the report reads; findMany's declared
    // type is the full Asset row, so it is widened only at the mock boundary.
    vi.mocked(db.asset.findMany).mockResolvedValue(
      assets as unknown as Awaited<ReturnType<typeof db.asset.findMany>>
    );

    const result = await assetDistributionReport({
      organizationId: "org-1",
      currency: "USD",
    });

    const warehouse = result.distributionBreakdown!.byLocation.find(
      (b) => b.id === "loc-1"
    );
    expect(warehouse?.totalValue).toBe(150);
    expect(warehouse?.assetCount).toBe(1);
  });

  it("counts a kit's units once at its location when hand placements elsewhere claim the rest", async () => {
    // 10 filters at $3: Warehouse 8 and Van 2 by hand, a 2-unit kit at Van.
    // All 10 are placed by hand, so the kit's 2 are the 2 at Van: Van is
    // worth 2 units, not 4, and the two locations add up to the stock.
    const assets: DistributionAsset[] = [
      {
        id: "a-filters",
        categoryId: null,
        assetModelId: null,
        status: "AVAILABLE",
        outOfServiceAt: null,
        valuation: 3,
        type: "QUANTITY_TRACKED",
        quantity: 10,
        assetLocations: [
          {
            quantity: 8,
            assetKitId: null,
            location: { id: "loc-wh", name: "Warehouse" },
          },
          {
            quantity: 2,
            assetKitId: null,
            location: { id: "loc-van", name: "Van" },
          },
          {
            quantity: 2,
            assetKitId: "ak-1",
            location: { id: "loc-van", name: "Van" },
          },
        ],
      },
    ];
    vi.mocked(db.asset.findMany).mockResolvedValue(
      assets as unknown as Awaited<ReturnType<typeof db.asset.findMany>>
    );

    const result = await assetDistributionReport({
      organizationId: "org-1",
      currency: "USD",
    });

    const byLocation = result.distributionBreakdown!.byLocation;
    expect(byLocation.find((b) => b.id === "loc-van")?.totalValue).toBe(6);
    expect(byLocation.find((b) => b.id === "loc-wh")?.totalValue).toBe(24);
  });

  it("values a pool with no quantity recorded at the units placed, as the location page does", async () => {
    // 20 units at $5 placed at Van on a pool whose quantity is empty: there
    // is no stock to cap against, and it is not a single item either.
    const assets: DistributionAsset[] = [
      {
        id: "a-no-quantity",
        categoryId: null,
        assetModelId: null,
        status: "AVAILABLE",
        outOfServiceAt: null,
        valuation: 5,
        type: "QUANTITY_TRACKED",
        quantity: null,
        assetLocations: [
          {
            quantity: 20,
            assetKitId: null,
            location: { id: "loc-van", name: "Van" },
          },
        ],
      },
    ];
    vi.mocked(db.asset.findMany).mockResolvedValue(
      assets as unknown as Awaited<ReturnType<typeof db.asset.findMany>>
    );

    const result = await assetDistributionReport({
      organizationId: "org-1",
      currency: "USD",
    });

    expect(
      result.distributionBreakdown!.byLocation.find((b) => b.id === "loc-van")
        ?.totalValue
    ).toBe(100);
  });

  it("reads the asset table once for all four breakdowns", async () => {
    vi.mocked(db.asset.findMany).mockResolvedValue([] as any);

    await assetDistributionReport({
      organizationId: "org-1",
      currency: "USD",
    });

    expect(vi.mocked(db.asset.findMany)).toHaveBeenCalledTimes(1);
  });

  it("buckets assets by model, with modelless assets under 'No model'", async () => {
    vi.mocked(db.asset.findMany).mockResolvedValue([
      {
        id: "a-1",
        categoryId: null,
        assetModelId: "model-1",
        status: "AVAILABLE",
        valuation: 100,
        quantity: null,
        assetLocations: [],
      },
      {
        id: "a-2",
        categoryId: null,
        assetModelId: "model-1",
        status: "AVAILABLE",
        valuation: 50,
        quantity: 2,
        assetLocations: [],
      },
      {
        id: "a-3",
        categoryId: null,
        assetModelId: null,
        status: "AVAILABLE",
        valuation: null,
        quantity: null,
        assetLocations: [],
      },
    ] as any);

    const result = await assetDistributionReport({
      organizationId: "org-1",
      currency: "USD",
    });

    const byAssetModel = result.distributionBreakdown!.byAssetModel;
    expect(byAssetModel[0]).toMatchObject({
      id: "model-1",
      groupName: "Sony A7 IV",
      assetCount: 2,
      // 100 × 1 + 50 × 2: per-unit valuation × stock, like the other buckets.
      totalValue: 200,
      percentage: 67,
    });
    expect(byAssetModel[1]).toMatchObject({
      id: "no-model",
      groupName: "No model",
      assetCount: 1,
      totalValue: null,
    });
    // Model names are looked up org-scoped, and only for models that appear.
    expect(vi.mocked(db.assetModel.findMany)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["model-1"] }, organizationId: "org-1" },
      })
    );
  });

  it("narrows the asset read, the count and the money sum to the same filter", async () => {
    vi.mocked(db.asset.findMany).mockResolvedValue([] as any);
    const assetFilter = buildReportAssetFilter({ categoryIds: ["cat-1"] });

    await assetDistributionReport({
      organizationId: "org-1",
      currency: "USD",
      assetFilter,
    });

    const expectedWhere = {
      AND: [
        { organizationId: "org-1", archivedAt: null },
        { categoryId: { in: ["cat-1"] } },
      ],
    };
    expect(vi.mocked(db.asset.findMany)).toHaveBeenCalledWith(
      expect.objectContaining({ where: expectedWhere })
    );
    expect(vi.mocked(db.asset.count)).toHaveBeenCalledWith({
      where: expectedWhere,
    });
    // The raw money sum carries the same filter as a SQL fragment.
    const rawCall = vi.mocked(db.$queryRaw).mock.calls[0]?.[0] as {
      sql: string;
    };
    expect(rawCall.sql).toContain('"categoryId" IN');
    expect(rawCall.sql).toContain('"archivedAt" IS NULL');
    // Category/location counts come from the filtered rows, not org totals.
    expect(vi.mocked(db.category.count)).not.toHaveBeenCalled();
    expect(vi.mocked(db.location.count)).not.toHaveBeenCalled();
  });
});

describe("assetDistributionReport: status buckets under the display rule", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // why: the headline KPIs are not the subject; fixed results keep them
    // stable while the status buckets read asset.findMany.
    vi.mocked(db.$queryRaw).mockResolvedValue([{ total: 0 }] as never);
    vi.mocked(db.asset.count).mockResolvedValue(4 as never);
    vi.mocked(db.category.count).mockResolvedValue(0 as never);
    vi.mocked(db.location.count).mockResolvedValue(0 as never);
    vi.mocked(db.category.findMany).mockResolvedValue([] as never);
    vi.mocked(db.assetModel.findMany).mockResolvedValue([] as never);
  });

  it("counts an unheld out-of-service asset as Out of service and a held one in its status", async () => {
    const asset = (
      id: string,
      status: string,
      outOfServiceAt: Date | null,
      valuation: number
    ) => ({
      id,
      categoryId: null,
      assetModelId: null,
      status,
      outOfServiceAt,
      valuation,
      quantity: null,
      assetLocations: [],
    });
    const since = new Date("2026-11-20T09:00:00.000Z");
    vi.mocked(db.asset.findMany).mockResolvedValue([
      asset("a1", "AVAILABLE", null, 10),
      asset("a2", "AVAILABLE", since, 20),
      asset("a3", "IN_CUSTODY", since, 30),
      asset("a4", "IN_CUSTODY", null, 40),
    ] as never);

    const result = await assetDistributionReport({
      organizationId: "org-1",
      currency: "USD",
    });

    const byStatus = result.distributionBreakdown!.byStatus;
    expect(
      byStatus.map(({ id, groupName, assetCount, totalValue }) => ({
        id,
        groupName,
        assetCount,
        totalValue,
      }))
    ).toEqual([
      {
        id: "IN_CUSTODY",
        groupName: "In Custody",
        assetCount: 2,
        totalValue: 70,
      },
      {
        id: "AVAILABLE",
        groupName: "Available",
        assetCount: 1,
        totalValue: 10,
      },
      {
        id: "OUT_OF_SERVICE",
        groupName: "Out of service",
        assetCount: 1,
        totalValue: 20,
      },
    ]);
    // A partition: the buckets add up to every asset in the report.
    expect(byStatus.reduce((sum, b) => sum + b.assetCount, 0)).toBe(4);
    // The "Out of service" link opens every out-of-service asset, the held
    // one too, so only that bucket's link says the list can be longer.
    expect(byStatus.map(({ id, linkTitle }) => ({ id, linkTitle }))).toEqual([
      { id: "IN_CUSTODY", linkTitle: undefined },
      { id: "AVAILABLE", linkTitle: undefined },
      {
        id: "OUT_OF_SERVICE",
        linkTitle:
          "View every out-of-service asset, including those in custody or checked out",
      },
    ]);
  });
});

describe("assetInventoryReport: status KPIs under the display rule", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.$queryRaw).mockResolvedValue([{ total: 0 }] as never);
    vi.mocked(db.asset.count).mockResolvedValue(10 as never);
    vi.mocked(db.asset.findMany).mockResolvedValue([] as never);
    // why: the groupBy result is the database's answer; the partition of the
    // two answers into KPIs is the subject. The in-service query is the one
    // whose `outOfServiceAt` is null.
    vi.mocked(db.asset.groupBy).mockImplementation(((args: {
      where: { AND: { outOfServiceAt?: unknown }[] };
    }) => {
      const inService = args.where.AND[1]?.outOfServiceAt === null;
      return Promise.resolve(
        inService
          ? [
              { status: "AVAILABLE", _count: { id: 4 } },
              { status: "IN_CUSTODY", _count: { id: 2 } },
            ]
          : [
              { status: "AVAILABLE", _count: { id: 3 } },
              { status: "IN_CUSTODY", _count: { id: 1 } },
            ]
      );
    }) as never);
  });

  it("adds an Out of service count taken out of Available; In custody keeps its out-of-service member", async () => {
    const result = await assetInventoryReport({
      organizationId: "org-1",
      currency: "USD",
    });

    const kpi = (id: string) => result.kpis.find((k) => k.id === id)?.rawValue;
    expect(kpi("available_count")).toBe(4);
    expect(kpi("in_custody_count")).toBe(3);
    expect(kpi("out_of_service_count")).toBe(3);
    expect(
      result.kpis.find((k) => k.id === "out_of_service_count")?.label
    ).toBe("Out of service");

    // Both status counts read active assets only, one per side of the state.
    const wheres = vi
      .mocked(db.asset.groupBy)
      .mock.calls.map((call) => (call[0] as { where: unknown }).where);
    expect(wheres).toEqual([
      {
        AND: [expect.anything(), { outOfServiceAt: null }],
        archivedAt: null,
      },
      {
        AND: [expect.anything(), { outOfServiceAt: { not: null } }],
        archivedAt: null,
      },
    ]);
  });
});

describe("bookingComplianceReport — rewritten `to` (overdue check-in)", () => {
  beforeEach(() => {
    // why: `clearAllMocks` resets call history but LEAVES implementations
    // installed, so without these defaults a test that forgets one mock
    // silently inherits the previous describe's dataset and can pass for the
    // wrong reason. Every block in this file seeds all four.
    vi.clearAllMocks();
    vi.mocked(db.booking.findMany).mockResolvedValue([] as any);
    // why: the KPI block runs two `booking.count` calls that are irrelevant
    // to these scenarios; zero keeps the hero math driven by findMany alone.
    vi.mocked(db.booking.count).mockResolvedValue(0 as any);
    vi.mocked(db.activityEvent.findMany).mockResolvedValue([] as any);
    // why: `bookingStatusTransitionCounts` issues `db.$queryRaw` for the
    // chart series; an empty array decouples these tests from chart math.
    vi.mocked(db.$queryRaw).mockResolvedValue([] as any);
  });

  it("counts a late return checked in from OVERDUE as late (check-in rewrote `to`)", async () => {
    // Checking in an OVERDUE booking rewrites `to` to the check-in moment and
    // preserves the planned end in `originalTo`. The hero must measure such
    // bookings against `originalTo`, or every resolved late return reads
    // on-time and the rate inflates toward 100%.
    const plannedEnd = new Date("2026-04-15T12:00:00Z");
    const returnMoment = new Date("2026-04-18T12:00:00Z"); // 3 days late

    const rewrittenBooking = makeComplianceBooking({
      id: "booking-rewritten",
      name: "Late Return",
      to: returnMoment,
      originalTo: plannedEnd,
    });

    vi.mocked(db.booking.findMany).mockResolvedValue([rewrittenBooking] as any);

    // Canonical check-in event at the rewritten `to` — exactly what the
    // overdue check-in flow produces.
    vi.mocked(db.activityEvent.findMany).mockResolvedValue([
      { bookingId: "booking-rewritten", occurredAt: returnMoment },
    ] as any);

    const result = await bookingComplianceReport({
      organizationId: "org-1",
      timeframe: TIMEFRAME,
    });

    expect(result.complianceData!.onTime).toBe(0);
    expect(result.complianceData!.late).toBe(1);
    expect(result.complianceData!.rate).toBe(0);
  });

  it("keeps a booking in its own period and shows the planned end after the rewrite", async () => {
    // Due April 28, returned May 2: the rewrite moves `to` outside April.
    // The window filter must read the planned end (originalTo ?? to) or the
    // booking escapes the April report, and the row must display the planned
    // end, not the return moment.
    const plannedEnd = new Date("2026-04-28T12:00:00Z");
    const returnMoment = new Date("2026-05-02T09:00:00Z");

    const escapedBooking = makeComplianceBooking({
      id: "booking-escaped",
      name: "Returned After Window",
      from: new Date("2026-04-20T12:00:00Z"),
      to: returnMoment,
      originalTo: plannedEnd,
    });

    vi.mocked(db.booking.findMany).mockResolvedValue([escapedBooking] as any);
    vi.mocked(db.activityEvent.findMany).mockResolvedValue([
      { bookingId: "booking-escaped", occurredAt: returnMoment },
    ] as any);

    const result = await bookingComplianceReport({
      organizationId: "org-1",
      timeframe: TIMEFRAME,
    });

    // Every booking query in the flow filters on the planned end: the
    // OR-fragment replaces a bare `to` range so rewritten bookings stay in
    // their own period (legacy rows with null originalTo fall back to `to`).
    // The prior-period query uses its own shifted window, so the shape is
    // asserted for every call and the exact dates for the main window only.
    const findManyCalls = vi.mocked(db.booking.findMany).mock.calls;
    expect(findManyCalls.length).toBeGreaterThan(0);
    for (const [args] of findManyCalls) {
      const where = (args as any).where;
      expect(where.to).toBeUndefined();
      expect(where.OR).toEqual([
        { originalTo: { gte: expect.any(Date), lte: expect.any(Date) } },
        {
          originalTo: null,
          to: { gte: expect.any(Date), lte: expect.any(Date) },
        },
      ]);
    }
    expect((findManyCalls[0][0] as any).where.OR).toEqual([
      { originalTo: { gte: TIMEFRAME.from, lte: TIMEFRAME.to } },
      { originalTo: null, to: { gte: TIMEFRAME.from, lte: TIMEFRAME.to } },
    ]);

    // 4 days late against the planned end; the row shows the planned end.
    expect(result.complianceData!.late).toBe(1);
    expect(result.rows[0].scheduledEnd).toEqual(plannedEnd);
  });

  it("still counts a late return that was extended before it came back", async () => {
    // Extending a booking moves `to` and leaves `originalTo` on the deadline
    // that was agreed, so the return is measured against the plan. Without
    // this, extending a late booking clears it from the report — the metric
    // would be resettable by the person it measures.
    const plannedEnd = new Date("2026-04-10T12:00:00Z");
    const extendedTo = new Date("2026-04-20T12:00:00Z");

    vi.mocked(db.booking.findMany).mockResolvedValue([
      makeComplianceBooking({
        id: "booking-extended",
        name: "Extended Then Returned",
        to: extendedTo,
        originalTo: plannedEnd,
      }),
    ] as any);
    vi.mocked(db.activityEvent.findMany).mockResolvedValue([
      { bookingId: "booking-extended", occurredAt: extendedTo },
    ] as any);

    const result = await bookingComplianceReport({
      organizationId: "org-1",
      timeframe: TIMEFRAME,
    });

    expect(result.complianceData!.late).toBe(1);
    expect(result.complianceData!.onTime).toBe(0);
    expect(result.rows[0].latenessMs).toBe(10 * 24 * 60 * 60 * 1000);
    expect(result.rows[0].scheduledEnd).toEqual(plannedEnd);
  });

  it("shows the planned start after an early check-out rewrote `from`", async () => {
    // The mirror of the end-date rewrite: checking out early with the
    // adjust-date intent moves `from` to the actual check-out moment and
    // leaves the planned start in `originalFrom`. A column labelled
    // "scheduled" must show what was scheduled.
    const plannedStart = new Date("2026-04-10T09:00:00Z");
    const checkoutMoment = new Date("2026-04-12T09:00:00Z");

    vi.mocked(db.booking.findMany).mockResolvedValue([
      makeComplianceBooking({
        id: "booking-early-checkout",
        name: "Early Checkout",
        from: checkoutMoment,
        originalFrom: plannedStart,
      }),
    ] as any);

    const result = await bookingComplianceReport({
      organizationId: "org-1",
      timeframe: TIMEFRAME,
    });

    expect(result.rows[0].scheduledStart).toEqual(plannedStart);
  });
});
