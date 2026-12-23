/**
 * The wiring behind the printed check-in receipt.
 *
 * The reconciliation rules have their own tests next door, on a pure function
 * with no database. What is covered here is everything between the queries and
 * that function: which columns are asked for, how the marker rows, the
 * disposition logs and the completion event are joined onto the printed rows,
 * and which names come back on them.
 *
 * That seam is worth its own suite because nothing else can see it. A green
 * unit suite and a clean typecheck say nothing about whether this helper runs:
 * the pure module can be entirely correct while the server helper throws on its
 * first line.
 *
 * @see {@link file://./checkin-receipt.server.ts}
 * @see {@link file://./checkin-receipt.test.ts}
 */
// @vitest-environment node

// why: external database — don't hit the real DB.
vi.mock("~/database/db.server", () => ({
  db: {
    bookingAsset: { findMany: vi.fn() },
    consumptionLog: { findMany: vi.fn() },
    // why: the check-in events carry how each row came back; a case stages
    // them to prove the method reaches the row, and defaults to none.
    activityEvent: { findMany: vi.fn() },
    user: { findMany: vi.fn() },
  },
}));

// why: the shared PDF read is a large org-scoped query with its own tests
// (`pdf-helpers.test.ts`). This suite only cares that its rows arrive and are
// joined to the markers, so the rows are supplied directly.
vi.mock("./pdf-helpers", () => ({
  fetchAllPdfRelatedData: vi.fn(),
}));

// why: the canonical check-in moment is one `ActivityEvent` lookup with its own
// contract; stubbing it lets a case say "this booking has an event" or "it has
// none" without writing activity rows.
vi.mock("~/modules/reports/check-in-time.server", () => ({
  resolveCheckInTimes: vi.fn(),
}));

// why: importing the booking service for one pure function pulls the whole
// module. The stub is the exact-attribution half of the real primitive: it
// credits a log to the slice that log names, and drops a log that names none.
// The greedy pass that spreads an untagged log across an asset's slices lives
// in `service.server.test.ts`. So the untagged cases here print zero returned
// units where production prints the real split, and they assert on the moment
// and the receiver rather than on the counts.
vi.mock("./service.server", () => ({
  attributeCategorizedDispositionsByBookingAsset: ({
    bookingAssetRows,
    consumptionLogs,
  }: {
    bookingAssetRows: Array<{ id: string }>;
    consumptionLogs: Array<{
      bookingAssetId: string | null;
      category: "RETURN" | "CONSUME" | "LOSS" | "DAMAGE";
      quantity: number;
    }>;
  }) => {
    const field = {
      RETURN: "returned",
      CONSUME: "consumed",
      LOSS: "lost",
      DAMAGE: "damaged",
    } as const;
    const out = new Map(
      bookingAssetRows.map((row) => [
        row.id,
        { returned: 0, consumed: 0, lost: 0, damaged: 0 },
      ])
    );
    for (const log of consumptionLogs) {
      if (!log.bookingAssetId) continue;
      const row = out.get(log.bookingAssetId);
      if (row) row[field[log.category]] += log.quantity;
    }
    return out;
  },
}));

import { AssetType, BookingStatus } from "@prisma/client";

import { db } from "~/database/db.server";
import { resolveCheckInTimes } from "~/modules/reports/check-in-time.server";

import { ShelfError } from "~/utils/error";
import { fetchCheckinReceiptData } from "./checkin-receipt.server";
import type { PdfDbResult } from "./pdf-helpers";
import { fetchAllPdfRelatedData } from "./pdf-helpers";

const mockOf = (fn: unknown) => fn as ReturnType<typeof vi.fn>;

const CHECKED_OUT_AT = new Date("2026-09-01T09:00:00.000Z");
const CHECKED_IN_AT = new Date("2026-09-03T17:30:00.000Z");
const COMPLETED_AT = new Date("2026-09-03T17:31:00.000Z");
const LOGGED_AT = new Date("2026-09-02T11:00:00.000Z");
const WRITTEN_OFF_AT = new Date("2026-09-02T15:00:00.000Z");

/** One printed row as the shared PDF read hands it over. */
function pdfRow(bookingAssetId: string, assetId: string, title: string) {
  return {
    id: assetId,
    bookingAssetId,
    title,
    quantity: 1,
    kit: null,
    isRemovedFromKit: false,
  };
}

/**
 * The shared PDF read's result.
 *
 * Cast through `unknown` rather than spelled out: the real shape is a full
 * Prisma `Asset` per row plus the whole booking, and none of the ~40 columns
 * this helper never reads would make the test say more. The cast is named as
 * `PdfDbResult` so a change to the fields it DOES read still has to compile.
 */
function pdfResultWith(
  rows: ReturnType<typeof pdfRow>[],
  status: BookingStatus
): PdfDbResult {
  return {
    booking: {
      id: "booking-1",
      name: "Shoot",
      status,
      description: null,
      from: new Date("2026-09-01T08:00:00.000Z"),
      to: new Date("2026-09-04T18:00:00.000Z"),
      originalFrom: new Date("2026-09-01T08:00:00.000Z"),
      originalTo: new Date("2026-09-04T18:00:00.000Z"),
      custodianUser: null,
      custodianTeamMember: { name: "Ada" },
      tags: [],
    },
    organization: {
      id: "org-1",
      name: "Org",
      imageId: null,
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    },
    assets: rows,
    assetIdToDisplayCodeMap: {},
  } as unknown as PdfDbResult;
}

/** Runs the helper with the ordinary arguments; only the stubs vary per case. */
function run() {
  return fetchCheckinReceiptData(
    "booking-1",
    "org-1",
    "user-1",
    undefined,
    new Request("http://localhost/test")
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockOf(db.consumptionLog.findMany).mockResolvedValue([]);
  mockOf(db.activityEvent.findMany).mockResolvedValue([]);
  mockOf(resolveCheckInTimes).mockResolvedValue(new Map());
});

describe("fetchCheckinReceiptData", () => {
  it("reconciles a finished booking from its slice markers", async () => {
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [
          pdfRow("ba-1", "asset-1", "Tripod"),
          pdfRow("ba-2", "asset-2", "Monitor"),
        ],
        BookingStatus.COMPLETE
      )
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue(
      ["ba-1", "ba-2"].map((id, index) => ({
        id,
        assetId: `asset-${index + 1}`,
        quantity: 1,
        assetKitId: null,
        checkedOutAt: CHECKED_OUT_AT,
        checkedOutById: "user-1",
        checkedOutQuantity: 0,
        checkedInAt: CHECKED_IN_AT,
        checkedInById: "user-1",
        asset: { type: AssetType.INDIVIDUAL },
      }))
    );
    mockOf(resolveCheckInTimes).mockResolvedValue(
      new Map([["booking-1", COMPLETED_AT]])
    );
    mockOf(db.user.findMany).mockResolvedValue([
      {
        id: "user-1",
        displayName: "Ada Lovelace",
        firstName: null,
        lastName: null,
      },
    ]);

    const receipt = await run();

    expect(receipt.rows.map((row) => row.state)).toEqual([
      "RETURNED",
      "RETURNED",
    ]);
    expect(receipt.stamp).toBe("All items returned");
    // The recorded completion event, not the marker and never `updatedAt`.
    expect(receipt.returnedAt).toEqual(COMPLETED_AT);
    expect(receipt.checkedInByNames).toEqual(["Ada Lovelace"]);
    expect(receipt.rows[0].checkedInByName).toBe("Ada Lovelace");
    expect(receipt.rows[0].title).toBe("Tripod");
  });

  it("prints every item of a finished booking returned when its markers date no return after the departure", async () => {
    // Two loose items came back in a scan session, which dates their markers.
    // The kit member carries no check-in marker at all. Every departure carries
    // the booking's last update, later than the session, and names nobody.
    const departure = new Date("2025-10-02T14:48:20.311Z");
    const sessionAt = new Date("2025-09-26T11:45:52.688Z");
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [
          pdfRow("ba-1", "asset-1", "Tent"),
          pdfRow("ba-2", "asset-2", "Stove"),
          pdfRow("ba-3", "asset-3", "Headlamp"),
        ],
        BookingStatus.COMPLETE
      )
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue(
      ["ba-1", "ba-2", "ba-3"].map((id, index) => {
        const isKitMember = id === "ba-3";
        return {
          id,
          assetId: `asset-${index + 1}`,
          quantity: 1,
          assetKitId: isKitMember ? "ak-1" : null,
          checkedOutAt: departure,
          checkedOutById: null,
          checkedOutQuantity: 1,
          checkedInAt: isKitMember ? null : sessionAt,
          checkedInById: isKitMember ? null : "user-7",
          asset: { type: AssetType.INDIVIDUAL },
        };
      })
    );
    mockOf(db.user.findMany).mockResolvedValue([
      {
        id: "user-7",
        displayName: "Grace Hopper",
        firstName: null,
        lastName: null,
      },
    ]);

    const receipt = await run();

    expect(receipt.rows.map((row) => row.state)).toEqual([
      "RETURNED",
      "RETURNED",
      "RETURNED",
    ]);
    expect(receipt.stamp).toBe("All items returned");
    expect(receipt.totals.stillOut).toBe(0);
    expect(receipt.rows.map((row) => row.checkedInAt)).toEqual([
      sessionAt,
      sessionAt,
      null,
    ]);
    expect(receipt.rows.map((row) => row.checkedInByName)).toEqual([
      "Grace Hopper",
      "Grace Hopper",
      "",
    ]);
    // The kit member records no receiver, so the header names nobody above it.
    expect(receipt.checkedInByNames).toEqual([]);
    // The kit member came back at a moment nothing recorded, and no completion
    // event dates the booking's return, so the latest dated row is not it.
    expect(receipt.returnedAt).toBeNull();
    expect(receipt.latenessNote).toBeNull();
    // No slice names its dispatcher, so no departure is recorded.
    expect(receipt.checkedOutAt).toBeNull();
    expect(receipt.checkedOutByName).toBe("");
  });

  it("leaves out a departure no user is recorded making, even when it is dated with the return", async () => {
    // Both markers carry the booking's last update and name nobody: the
    // departure is a stand-in, so the sheet does not print it.
    const lastUpdate = new Date("2025-06-12T16:20:00.000Z");
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith([pdfRow("ba-1", "asset-1", "Tent")], BookingStatus.ARCHIVED)
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue([
      {
        id: "ba-1",
        assetId: "asset-1",
        quantity: 1,
        assetKitId: null,
        checkedOutAt: lastUpdate,
        checkedOutById: null,
        checkedOutQuantity: 0,
        checkedInAt: lastUpdate,
        checkedInById: null,
        asset: { type: AssetType.INDIVIDUAL },
      },
    ]);
    mockOf(db.user.findMany).mockResolvedValue([]);

    const receipt = await run();

    expect(receipt.rows[0].state).toBe("RETURNED");
    expect(receipt.stamp).toBe("All items returned");
    expect(receipt.checkedOutAt).toBeNull();
    expect(receipt.checkedOutByName).toBe("");
    // The row is dated, so its moment still stands in for the return.
    expect(receipt.returnedAt).toEqual(lastUpdate);
  });

  it("keeps the departure on a live booking whose quantity slice went out again", async () => {
    // Three units went out, came back, and went out again with the button,
    // which refreshes the departure. The row is dated by the first trip's
    // return log, older than the departure that is still on record.
    const firstReturnAt = new Date("2026-09-02T09:00:00.000Z");
    const secondDepartureAt = new Date("2026-09-02T15:00:00.000Z");
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [pdfRow("ba-1", "asset-1", "XLR cable")],
        BookingStatus.ONGOING
      )
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue([
      {
        id: "ba-1",
        assetId: "asset-1",
        quantity: 3,
        assetKitId: null,
        checkedOutAt: secondDepartureAt,
        checkedOutById: "user-1",
        checkedOutQuantity: 6,
        checkedInAt: null,
        checkedInById: null,
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);
    mockOf(db.consumptionLog.findMany).mockResolvedValue([
      {
        assetId: "asset-1",
        bookingAssetId: "ba-1",
        category: "RETURN",
        quantity: 3,
        createdAt: firstReturnAt,
        userId: "user-7",
      },
    ]);
    mockOf(db.user.findMany).mockResolvedValue([
      {
        id: "user-1",
        displayName: "Ada Lovelace",
        firstName: null,
        lastName: null,
      },
      {
        id: "user-7",
        displayName: "Grace Hopper",
        firstName: null,
        lastName: null,
      },
    ]);

    const receipt = await run();

    const row = receipt.rows[0];
    expect(row.state).toBe("STILL_OUT");
    expect(row.sent).toBe(6);
    expect(row.returned).toBe(3);
    expect(row.checkedInAt).toEqual(firstReturnAt);
    expect(receipt.stamp).toBe("Partial return · 3 still out");
    expect(receipt.checkedOutAt).toEqual(secondDepartureAt);
    expect(receipt.checkedOutByName).toBe("Ada Lovelace");
    // No completion event on a live booking: the dated row stands in, it names
    // its receiver, and nothing is measured against the planned end yet.
    expect(receipt.returnedAt).toEqual(firstReturnAt);
    expect(receipt.checkedInByNames).toEqual(["Grace Hopper"]);
    expect(receipt.latenessNote).toBeNull();
  });

  it("returns a finished booking at its completion event when some rows carry no date", async () => {
    // One item came back in a scan session and carries a marker. The other two
    // were reconciled by the check-in that completed the booking and carry
    // none, but their check-in events say how.
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [
          pdfRow("ba-1", "asset-1", "Tripod"),
          pdfRow("ba-2", "asset-2", "Monitor"),
          pdfRow("ba-3", "asset-3", "Cable"),
        ],
        BookingStatus.COMPLETE
      )
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue(
      ["ba-1", "ba-2", "ba-3"].map((id, index) => ({
        id,
        assetId: `asset-${index + 1}`,
        quantity: 1,
        assetKitId: null,
        checkedOutAt: CHECKED_OUT_AT,
        checkedOutById: "user-1",
        checkedOutQuantity: 1,
        checkedInAt: id === "ba-1" ? LOGGED_AT : null,
        checkedInById: id === "ba-1" ? "user-1" : null,
        asset: { type: AssetType.INDIVIDUAL },
      }))
    );
    mockOf(db.activityEvent.findMany).mockResolvedValue([
      {
        assetId: "asset-1",
        action: "BOOKING_PARTIAL_CHECKIN",
        occurredAt: LOGGED_AT,
        meta: { method: "scanned", surface: "phone" },
      },
      ...["asset-2", "asset-3"].map((assetId) => ({
        assetId,
        action: "BOOKING_CHECKED_IN",
        occurredAt: COMPLETED_AT,
        meta: { method: "quick", surface: "web" },
      })),
    ]);
    mockOf(resolveCheckInTimes).mockResolvedValue(
      new Map([["booking-1", COMPLETED_AT]])
    );
    mockOf(db.user.findMany).mockResolvedValue([
      {
        id: "user-1",
        displayName: "Ada Lovelace",
        firstName: null,
        lastName: null,
      },
    ]);

    const receipt = await run();

    expect(receipt.rows.map((row) => row.state)).toEqual([
      "RETURNED",
      "RETURNED",
      "RETURNED",
    ]);
    expect(receipt.stamp).toBe("All items returned");
    expect(receipt.returnedAt).toEqual(COMPLETED_AT);
    expect(receipt.latenessNote).toEqual({ text: "early", isLate: false });
    // The departure names who made it, so it stays on the sheet.
    expect(receipt.checkedOutAt).toEqual(CHECKED_OUT_AT);
    expect(receipt.checkedOutByName).toBe("Ada Lovelace");
    // Two returned rows record no receiver, so the header names nobody; the
    // dated row still names its own.
    expect(receipt.checkedInByNames).toEqual([]);
    expect(receipt.rows[0].checkedInByName).toBe("Ada Lovelace");
    // Every returned row says how, dated or not. They disagree, so the header
    // carries no single line.
    expect(receipt.rows.map((row) => row.checkedInHow)).toEqual([
      "Scanned on the phone",
      "In one click on the web",
      "In one click on the web",
    ]);
    expect(receipt.checkedInHow).toBeNull();
  });

  it("says how each returned row came back, from its check-in event", async () => {
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [
          pdfRow("ba-1", "asset-1", "Tripod"),
          pdfRow("ba-2", "asset-2", "Monitor"),
          pdfRow("ba-3", "asset-3", "Cable"),
        ],
        BookingStatus.COMPLETE
      )
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue(
      ["ba-1", "ba-2", "ba-3"].map((id, index) => ({
        id,
        assetId: `asset-${index + 1}`,
        quantity: 1,
        assetKitId: null,
        checkedOutAt: CHECKED_OUT_AT,
        checkedOutById: "user-1",
        checkedOutQuantity: 0,
        checkedInAt: CHECKED_IN_AT,
        checkedInById: "user-1",
        asset: { type: AssetType.INDIVIDUAL },
      }))
    );
    mockOf(db.activityEvent.findMany).mockResolvedValue([
      // An earlier trip of asset-1: returned, sent out again, returned below.
      // Only the events from the latest departure on describe the row.
      {
        assetId: "asset-1",
        action: "BOOKING_CHECKED_IN",
        occurredAt: new Date("2026-08-01T10:00:00.000Z"),
        meta: { method: "selected", surface: "web" },
      },
      {
        assetId: "asset-1",
        action: "BOOKING_CHECKED_OUT",
        occurredAt: new Date("2026-08-02T10:00:00.000Z"),
        meta: {},
      },
      {
        assetId: "asset-1",
        action: "BOOKING_CHECKED_IN",
        occurredAt: CHECKED_IN_AT,
        meta: { method: "scanned", surface: "phone" },
      },
      {
        assetId: "asset-2",
        action: "BOOKING_CHECKED_IN",
        occurredAt: CHECKED_IN_AT,
        meta: { quantity: 1, method: "selected", surface: "web" },
      },
      // Written before methods were recorded: nothing to say for asset-3.
      {
        assetId: "asset-3",
        action: "BOOKING_CHECKED_IN",
        occurredAt: CHECKED_IN_AT,
        meta: {},
      },
    ]);
    mockOf(db.user.findMany).mockResolvedValue([]);

    const receipt = await run();

    expect(receipt.rows.map((row) => row.checkedInHow)).toEqual([
      "Scanned on the phone",
      "Selected on the web",
      null,
    ]);
    // The rows disagree, so there is no single line for the header.
    expect(receipt.checkedInHow).toBeNull();
    expect(mockOf(db.activityEvent.findMany)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          bookingId: "booking-1",
          organizationId: "org-1",
          action: {
            in: [
              "BOOKING_CHECKED_IN",
              "BOOKING_PARTIAL_CHECKIN",
              "BOOKING_CHECKED_OUT",
              "BOOKING_PARTIAL_CHECKOUT",
            ],
          },
        }),
      })
    );
  });

  it("leaves a multi-slice asset's rows blank when its check-in events disagree", async () => {
    // A quantity asset booked loose and through a kit: two printed rows, one
    // asset id on every event. Returned in two sessions by different methods,
    // the events cannot be told apart by slice, so neither row claims one.
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [
          pdfRow("ba-loose", "asset-qty", "XLR cable"),
          pdfRow("ba-kit", "asset-qty", "XLR cable"),
          pdfRow("ba-2", "asset-2", "Monitor"),
        ],
        BookingStatus.COMPLETE
      )
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue([
      ...["ba-loose", "ba-kit"].map((id) => ({
        id,
        assetId: "asset-qty",
        quantity: 3,
        assetKitId: id === "ba-kit" ? "ak-1" : null,
        checkedOutAt: CHECKED_OUT_AT,
        checkedOutById: "user-1",
        checkedOutQuantity: 3,
        checkedInAt: CHECKED_IN_AT,
        checkedInById: "user-1",
        asset: { type: AssetType.QUANTITY_TRACKED },
      })),
      {
        id: "ba-2",
        assetId: "asset-2",
        quantity: 1,
        assetKitId: null,
        checkedOutAt: CHECKED_OUT_AT,
        checkedOutById: "user-1",
        checkedOutQuantity: 0,
        checkedInAt: CHECKED_IN_AT,
        checkedInById: "user-1",
        asset: { type: AssetType.INDIVIDUAL },
      },
    ]);
    // Both slices came back in full, so the sheet dates them as returned.
    mockOf(db.consumptionLog.findMany).mockResolvedValue(
      ["ba-loose", "ba-kit"].map((bookingAssetId) => ({
        assetId: "asset-qty",
        bookingAssetId,
        category: "RETURN",
        quantity: 3,
        createdAt: CHECKED_IN_AT,
        userId: "user-1",
      }))
    );
    mockOf(db.activityEvent.findMany).mockResolvedValue([
      {
        assetId: "asset-qty",
        action: "BOOKING_CHECKED_IN",
        occurredAt: new Date("2026-09-03T10:00:00.000Z"),
        meta: { method: "scanned", surface: "phone" },
      },
      {
        assetId: "asset-qty",
        action: "BOOKING_CHECKED_IN",
        occurredAt: CHECKED_IN_AT,
        meta: { method: "selected", surface: "web" },
      },
      // The single-slice asset keeps its latest event's method.
      {
        assetId: "asset-2",
        action: "BOOKING_CHECKED_IN",
        occurredAt: CHECKED_IN_AT,
        meta: { method: "scanned", surface: "web" },
      },
    ]);
    mockOf(db.user.findMany).mockResolvedValue([]);

    const receipt = await run();

    expect(receipt.rows.map((row) => row.checkedInHow)).toEqual([
      null,
      null,
      "Scanned on the web",
    ]);
    // A returned row without a phrase keeps the header line away too.
    expect(receipt.checkedInHow).toBeNull();
  });

  it("leaves a quantity slice blank when its units came back by different methods in one dispatch", async () => {
    // Five rolls of tape on one slice: three scanned back first, the last two
    // ticked back later. The row aggregates all five, so it cannot claim the
    // last return's method for the lot, and the header stays away too.
    const firstReturnAt = new Date(CHECKED_IN_AT.getTime() - 60 * 60 * 1000);
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [pdfRow("ba-1", "asset-qty", "Gaffer tape")],
        BookingStatus.COMPLETE
      )
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue([
      {
        id: "ba-1",
        assetId: "asset-qty",
        quantity: 5,
        assetKitId: null,
        checkedOutAt: CHECKED_OUT_AT,
        checkedOutById: "user-1",
        checkedOutQuantity: 5,
        checkedInAt: CHECKED_IN_AT,
        checkedInById: "user-1",
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);
    mockOf(db.consumptionLog.findMany).mockResolvedValue([
      {
        assetId: "asset-qty",
        bookingAssetId: "ba-1",
        category: "RETURN",
        quantity: 3,
        createdAt: firstReturnAt,
        userId: "user-1",
      },
      {
        assetId: "asset-qty",
        bookingAssetId: "ba-1",
        category: "RETURN",
        quantity: 2,
        createdAt: CHECKED_IN_AT,
        userId: "user-1",
      },
    ]);
    mockOf(db.activityEvent.findMany).mockResolvedValue([
      {
        assetId: "asset-qty",
        action: "BOOKING_CHECKED_OUT",
        occurredAt: CHECKED_OUT_AT,
        meta: { quantity: 5, method: "quick", surface: "web" },
      },
      {
        assetId: "asset-qty",
        action: "BOOKING_PARTIAL_CHECKIN",
        occurredAt: firstReturnAt,
        meta: { method: "scanned", surface: "web" },
      },
      {
        assetId: "asset-qty",
        action: "BOOKING_PARTIAL_CHECKIN",
        occurredAt: CHECKED_IN_AT,
        meta: { method: "selected", surface: "web" },
      },
    ]);
    mockOf(db.user.findMany).mockResolvedValue([]);

    const receipt = await run();

    expect(receipt.rows.map((row) => row.checkedInHow)).toEqual([null]);
    expect(receipt.checkedInHow).toBeNull();
  });

  it("keeps every return of a multi-slice asset in view when one slice went out again later", async () => {
    // The loose slice came back scanned, then the kit slice went out and came
    // back selected. Events name the asset, not the slice, so a boundary at
    // the kit slice's departure would discard the loose slice's return and
    // lend both rows the later method. Instead every return counts, they
    // disagree, and both rows stay blank.
    const looseReturnAt = new Date(
      CHECKED_IN_AT.getTime() - 2 * 60 * 60 * 1000
    );
    const kitDepartureAt = new Date(CHECKED_IN_AT.getTime() - 60 * 60 * 1000);
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [
          pdfRow("ba-loose", "asset-qty", "XLR cable"),
          pdfRow("ba-kit", "asset-qty", "XLR cable"),
        ],
        BookingStatus.COMPLETE
      )
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue(
      ["ba-loose", "ba-kit"].map((id) => ({
        id,
        assetId: "asset-qty",
        quantity: 3,
        assetKitId: id === "ba-kit" ? "ak-1" : null,
        checkedOutAt: id === "ba-kit" ? kitDepartureAt : CHECKED_OUT_AT,
        checkedOutById: "user-1",
        checkedOutQuantity: 3,
        checkedInAt: id === "ba-kit" ? CHECKED_IN_AT : looseReturnAt,
        checkedInById: "user-1",
        asset: { type: AssetType.QUANTITY_TRACKED },
      }))
    );
    mockOf(db.consumptionLog.findMany).mockResolvedValue(
      ["ba-loose", "ba-kit"].map((bookingAssetId) => ({
        assetId: "asset-qty",
        bookingAssetId,
        category: "RETURN",
        quantity: 3,
        createdAt: bookingAssetId === "ba-kit" ? CHECKED_IN_AT : looseReturnAt,
        userId: "user-1",
      }))
    );
    mockOf(db.activityEvent.findMany).mockResolvedValue([
      {
        assetId: "asset-qty",
        action: "BOOKING_CHECKED_OUT",
        occurredAt: CHECKED_OUT_AT,
        meta: { method: "quick", surface: "web" },
      },
      {
        assetId: "asset-qty",
        action: "BOOKING_PARTIAL_CHECKIN",
        occurredAt: looseReturnAt,
        meta: { method: "scanned", surface: "web" },
      },
      {
        assetId: "asset-qty",
        action: "BOOKING_PARTIAL_CHECKOUT",
        occurredAt: kitDepartureAt,
        meta: { method: "scanned", surface: "web" },
      },
      {
        assetId: "asset-qty",
        action: "BOOKING_PARTIAL_CHECKIN",
        occurredAt: CHECKED_IN_AT,
        meta: { method: "selected", surface: "web" },
      },
    ]);
    mockOf(db.user.findMany).mockResolvedValue([]);

    const receipt = await run();

    expect(receipt.rows.map((row) => row.checkedInHow)).toEqual([null, null]);
    expect(receipt.checkedInHow).toBeNull();
  });

  it("keeps every trip's return of a quantity slice that went out twice", async () => {
    // One slice of five rolls: three went out and came back scanned on the
    // phone, then the other two went out and came back ticked on the web. The
    // row prints all five, so a boundary at the second departure would lend
    // the three scanned rolls the later method. Both returns count, they
    // disagree, and the row stays blank.
    const firstDepartureAt = CHECKED_OUT_AT;
    const firstReturnAt = new Date(
      CHECKED_IN_AT.getTime() - 2 * 60 * 60 * 1000
    );
    const secondDepartureAt = new Date(
      CHECKED_IN_AT.getTime() - 60 * 60 * 1000
    );
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [pdfRow("ba-1", "asset-qty", "Gaffer tape")],
        BookingStatus.COMPLETE
      )
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue([
      {
        id: "ba-1",
        assetId: "asset-qty",
        quantity: 5,
        assetKitId: null,
        checkedOutAt: firstDepartureAt,
        checkedOutById: "user-1",
        checkedOutQuantity: 5,
        checkedInAt: CHECKED_IN_AT,
        checkedInById: "user-1",
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);
    mockOf(db.consumptionLog.findMany).mockResolvedValue([
      {
        assetId: "asset-qty",
        bookingAssetId: "ba-1",
        category: "RETURN",
        quantity: 3,
        createdAt: firstReturnAt,
        userId: "user-1",
      },
      {
        assetId: "asset-qty",
        bookingAssetId: "ba-1",
        category: "RETURN",
        quantity: 2,
        createdAt: CHECKED_IN_AT,
        userId: "user-1",
      },
    ]);
    mockOf(db.activityEvent.findMany).mockResolvedValue([
      {
        assetId: "asset-qty",
        action: "BOOKING_PARTIAL_CHECKOUT",
        occurredAt: firstDepartureAt,
        meta: { quantity: 3, method: "scanned", surface: "phone" },
      },
      {
        assetId: "asset-qty",
        action: "BOOKING_PARTIAL_CHECKIN",
        occurredAt: firstReturnAt,
        meta: { method: "scanned", surface: "phone" },
      },
      {
        assetId: "asset-qty",
        action: "BOOKING_PARTIAL_CHECKOUT",
        occurredAt: secondDepartureAt,
        meta: { quantity: 2, method: "scanned", surface: "web" },
      },
      {
        assetId: "asset-qty",
        action: "BOOKING_PARTIAL_CHECKIN",
        occurredAt: CHECKED_IN_AT,
        meta: { method: "selected", surface: "web" },
      },
    ]);
    mockOf(db.user.findMany).mockResolvedValue([]);

    const receipt = await run();

    expect(receipt.rows.map((row) => row.checkedInHow)).toEqual([null]);
    expect(receipt.checkedInHow).toBeNull();
  });

  it("gives the header one method line when every returned row agrees", async () => {
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [
          pdfRow("ba-1", "asset-1", "Tripod"),
          pdfRow("ba-2", "asset-2", "Monitor"),
        ],
        BookingStatus.COMPLETE
      )
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue(
      ["ba-1", "ba-2"].map((id, index) => ({
        id,
        assetId: `asset-${index + 1}`,
        quantity: 1,
        assetKitId: null,
        checkedOutAt: CHECKED_OUT_AT,
        checkedOutById: "user-1",
        checkedOutQuantity: 0,
        checkedInAt: CHECKED_IN_AT,
        checkedInById: "user-1",
        asset: { type: AssetType.INDIVIDUAL },
      }))
    );
    mockOf(db.activityEvent.findMany).mockResolvedValue(
      ["asset-1", "asset-2"].map((assetId) => ({
        assetId,
        action: "BOOKING_CHECKED_IN",
        occurredAt: CHECKED_IN_AT,
        meta: { method: "quick", surface: "web" },
      }))
    );
    mockOf(db.user.findMany).mockResolvedValue([]);

    const receipt = await run();

    expect(receipt.checkedInHow).toBe("In one click on the web");
  });

  it("dates a partly returned quantity slice from the log that recorded it", async () => {
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [pdfRow("ba-1", "asset-1", "XLR cable")],
        BookingStatus.ONGOING
      )
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue([
      {
        id: "ba-1",
        assetId: "asset-1",
        quantity: 6,
        assetKitId: null,
        checkedOutAt: CHECKED_OUT_AT,
        checkedOutById: "user-1",
        checkedOutQuantity: 6,
        // Null on purpose: the marker means fully reconciled, and three of six
        // units are still out.
        checkedInAt: null,
        checkedInById: null,
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);
    mockOf(db.consumptionLog.findMany).mockResolvedValue([
      {
        assetId: "asset-1",
        bookingAssetId: "ba-1",
        category: "RETURN",
        quantity: 3,
        createdAt: LOGGED_AT,
        userId: "user-7",
      },
      // Later, and by someone else: a write-off is not a hand-over, so it must
      // neither date the row nor name a receiver.
      {
        assetId: "asset-1",
        bookingAssetId: "ba-1",
        category: "DAMAGE",
        quantity: 1,
        createdAt: WRITTEN_OFF_AT,
        userId: "user-9",
      },
    ]);
    mockOf(db.user.findMany).mockResolvedValue([
      {
        id: "user-1",
        displayName: "Ada Lovelace",
        firstName: null,
        lastName: null,
      },
      {
        id: "user-7",
        displayName: "Grace Hopper",
        firstName: null,
        lastName: null,
      },
    ]);

    const receipt = await run();

    const row = receipt.rows[0];
    expect(row.state).toBe("STILL_OUT");
    expect(row.returned).toBe(3);
    expect(row.damaged).toBe(1);
    expect(row.stillOut).toBe(2);
    // Without the log this row prints its returned units with no date and no
    // name against them.
    expect(row.checkedInAt).toEqual(LOGGED_AT);
    // The returner, at the moment of the return — never the later write-off.
    expect(row.checkedInByName).toBe("Grace Hopper");
    expect(receipt.stamp).toBe("Partial return · 2 still out");
    // No completion event on a live booking, so the summary falls back to what
    // the rows carry.
    expect(receipt.returnedAt).toEqual(LOGGED_AT);
    expect(receipt.checkedInByNames).toEqual(["Grace Hopper"]);
  });

  it("dates a mobile partial return, whose log names no slice", async () => {
    // The phone submits quantity dispositions without a slice id, so its logs
    // are ordinary current data rather than legacy residue. This asset has one
    // slice on the booking, so the log can only describe that slice and its
    // moment is a record rather than a choice. The units it carries are not
    // asserted: the stubbed attributor credits tagged logs only.
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [pdfRow("ba-1", "asset-1", "XLR cable")],
        BookingStatus.ONGOING
      )
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue([
      {
        id: "ba-1",
        assetId: "asset-1",
        quantity: 6,
        assetKitId: null,
        checkedOutAt: CHECKED_OUT_AT,
        checkedOutById: "user-1",
        checkedOutQuantity: 6,
        checkedInAt: null,
        checkedInById: null,
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);
    mockOf(db.consumptionLog.findMany).mockResolvedValue([
      {
        assetId: "asset-1",
        bookingAssetId: null,
        category: "RETURN",
        quantity: 3,
        createdAt: LOGGED_AT,
        userId: "user-7",
      },
    ]);
    mockOf(db.user.findMany).mockResolvedValue([
      {
        id: "user-7",
        displayName: "Grace Hopper",
        firstName: null,
        lastName: null,
      },
    ]);

    const receipt = await run();

    expect(receipt.rows[0].checkedInAt).toEqual(LOGGED_AT);
    expect(receipt.rows[0].checkedInByName).toBe("Grace Hopper");
    expect(receipt.checkedInByNames).toEqual(["Grace Hopper"]);
  });

  it("leaves an untagged log undated when the asset has several slices", async () => {
    // One asset booked standalone and through a kit. An untagged log is split
    // between the two by a greedy pass that carries no times, so no row can
    // claim the moment without guessing which units it describes.
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [
          pdfRow("ba-1", "asset-1", "XLR cable"),
          pdfRow("ba-2", "asset-1", "XLR cable"),
        ],
        BookingStatus.ONGOING
      )
    );
    mockOf(db.bookingAsset.findMany).mockResolvedValue(
      ["ba-1", "ba-2"].map((id, index) => ({
        id,
        assetId: "asset-1",
        quantity: 3,
        assetKitId: index === 1 ? "ak-1" : null,
        checkedOutAt: CHECKED_OUT_AT,
        checkedOutById: "user-1",
        checkedOutQuantity: 3,
        checkedInAt: null,
        checkedInById: null,
        asset: { type: AssetType.QUANTITY_TRACKED },
      }))
    );
    mockOf(db.consumptionLog.findMany).mockResolvedValue([
      {
        assetId: "asset-1",
        bookingAssetId: null,
        category: "RETURN",
        quantity: 2,
        createdAt: LOGGED_AT,
        userId: "user-7",
      },
    ]);
    mockOf(db.user.findMany).mockResolvedValue([
      {
        id: "user-7",
        displayName: "Grace Hopper",
        firstName: null,
        lastName: null,
      },
    ]);

    const receipt = await run();

    for (const row of receipt.rows) {
      expect(row.checkedInAt).toBeNull();
      expect(row.checkedInByName).toBe("");
    }
    expect(receipt.checkedInByNames).toEqual([]);
  });
});

describe("fetchCheckinReceiptData — failures", () => {
  it("keeps a refusal's 403 instead of reporting a server error", async () => {
    // why: the shared PDF read raises the ownership refusal.
    mockOf(fetchAllPdfRelatedData).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "You are not authorized to view this booking",
        label: "Booking",
        status: 403,
        shouldBeCaptured: false,
      })
    );

    await expect(run()).rejects.toMatchObject({ status: 403 });
  });
});

describe("fetchCheckinReceiptData: slices removed from the booking", () => {
  it("prints a removed slice's returns in their own section, never on the slices still booked", async () => {
    const returnedAt = new Date("2026-09-02T16:10:00Z");
    mockOf(fetchAllPdfRelatedData).mockResolvedValue(
      pdfResultWith(
        [pdfRow("ba-kit", "asset-1", "Boards")],
        BookingStatus.ONGOING
      )
    );
    // The kit's slice is still out with all 3 units it sent.
    mockOf(db.bookingAsset.findMany).mockResolvedValue([
      {
        id: "ba-kit",
        assetId: "asset-1",
        quantity: 3,
        assetKitId: "kit-1",
        checkedOutAt: CHECKED_OUT_AT,
        checkedOutById: "user-1",
        checkedOutQuantity: 3,
        checkedInAt: null,
        checkedInById: null,
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);
    // The loose slice came back and was then removed: its log names no slice
    // and carries the removal marker.
    mockOf(db.consumptionLog.findMany).mockResolvedValue([
      {
        assetId: "asset-1",
        bookingAssetId: null,
        category: "RETURN",
        quantity: 4,
        createdAt: returnedAt,
        userId: "user-7",
        removedFromBookingAt: new Date("2026-09-03T09:00:00Z"),
        asset: { title: "Boards" },
      },
    ]);
    mockOf(db.user.findMany).mockResolvedValue([
      {
        id: "user-1",
        displayName: "Ada Lovelace",
        firstName: null,
        lastName: null,
      },
      {
        id: "user-7",
        displayName: "Grace Hopper",
        firstName: null,
        lastName: null,
      },
    ]);

    const receipt = await run();

    // The kit's row has no return: the removed slice's return neither dates
    // it nor names its receiver. (The attribution mock skips untagged logs, so
    // the counts below are pinned by the moment and receiver, not by `returned`.)
    expect(receipt.rows[0].checkedInAt).toBeNull();
    expect(receipt.rows[0].checkedInByIds).toEqual([]);
    expect(receipt.checkedInByNames).toEqual([]);
    expect(receipt.totals.returned).toBe(0);
    expect(receipt.totals.stillOut).toBe(3);
    expect(receipt.removedFromBooking).toEqual([
      {
        assetId: "asset-1",
        title: "Boards",
        returned: 4,
        consumed: 0,
        lost: 0,
        damaged: 0,
        lastReturnedAt: returnedAt,
        returnedByName: "Grace Hopper",
      },
    ]);
  });
});
