/**
 * Unit counts in the booking scanner's check-out and check-in lists.
 *
 * A scanned quantity-tracked asset joins the list with 1 unit, and each repeat
 * scan adds 1 (see `countAfterScan` in `scan-count.ts`), capped at what this
 * booking can still move for it: units left to go out on a check-out, units
 * out and not back on a check-in. The submit then sends those units as
 * per-asset dispositions instead of a bare id, which the server reads as
 * "every remaining unit".
 *
 * A row without the booking's unit counters (an older server) has no cap to
 * count against, so it keeps the bare id and its all-remaining default.
 *
 * Pure (no React Native imports) so it runs under the Node test runner.
 *
 * @see {@link file://../components/scanner/scanner-screen.tsx}
 * @see {@link file://./booking-kit-rows.ts} `unitsStillOut`
 */
import type {
  BookingAsset,
  CheckinDisposition,
  CheckoutDisposition,
} from "./api/types";
import { unitsStillOut } from "./booking-kit-rows";
import type { ScanBlockReason } from "./booking-scan-eligibility";

/** The booking scanner's two unit-moving lists. */
export type BookingCountMode = "checkout" | "checkin";

/**
 * The units a scan of this booking row can count up to, or null when the row
 * is not counted (an INDIVIDUAL asset, or a server that sends no counters).
 *
 * @param mode - Check-out or check-in.
 * @param row - The asset's row from the booking detail.
 */
export function bookingScanCap(
  mode: BookingCountMode,
  row: BookingAsset | undefined
): number | null {
  if (!row || row.type !== "QUANTITY_TRACKED") return null;
  if (mode === "checkout") {
    return typeof row.remainingToCheckOut === "number"
      ? Math.max(0, row.remainingToCheckOut)
      : null;
  }
  const hasCounters =
    typeof row.remainingToCheckIn === "number" ||
    typeof row.dispatchedUnitsTotal === "number";
  return hasCounters ? unitsStillOut(row) : null;
}

/**
 * Why a quantity-tracked asset cannot be checked in on this booking, or null
 * when it can. A pool's status is a whole-asset fact (its units may be out
 * on another booking), so the booking's own units-still-out count decides.
 * Returns null for a row this rule does not judge (see {@link bookingScanCap});
 * the scanner's status rules apply to those.
 *
 * @param scanned - The scanned asset's identity.
 * @param row - The asset's row from the booking detail.
 */
export function quantityCheckinBlocker(
  scanned: { title: string },
  row: BookingAsset | undefined
): ScanBlockReason | null {
  const cap = bookingScanCap("checkin", row);
  if (cap === null || cap > 0) return null;
  return {
    title: "Not Checked Out",
    message: `"${scanned.title}" has no units out on this booking.`,
  };
}

/** A list row, as much of it as the submit needs. */
export type CountedBookingRow = {
  targetId: string;
  /** The units this row moves; absent for a row that is not counted. */
  scanCount?: number;
};

/**
 * Splits the list into the request's two parts: bare ids for rows that are
 * not counted, and one disposition per counted row.
 *
 * A check-in of a consumable (ONE_WAY) pool records its units as used up, and
 * any other pool's as returned: the same default the server applies to a bare
 * id, for the units scanned rather than every unit out.
 *
 * @param mode - Check-out or check-in.
 * @param items - The scan list.
 * @param bookedAssets - The booking's rows, for each pool's consumption type.
 */
export function bookingCountRequest(
  mode: BookingCountMode,
  items: readonly CountedBookingRow[],
  bookedAssets: readonly BookingAsset[]
): {
  assetIds: string[];
  checkouts: CheckoutDisposition[];
  checkins: CheckinDisposition[];
} {
  const assetIds: string[] = [];
  const checkouts: CheckoutDisposition[] = [];
  const checkins: CheckinDisposition[] = [];
  for (const item of items) {
    if (item.scanCount === undefined || item.scanCount <= 0) {
      assetIds.push(item.targetId);
      continue;
    }
    if (mode === "checkout") {
      checkouts.push({ assetId: item.targetId, quantity: item.scanCount });
      continue;
    }
    const row = bookedAssets.find((a) => a.id === item.targetId);
    checkins.push(
      row?.consumptionType === "ONE_WAY"
        ? { assetId: item.targetId, consumed: item.scanCount }
        : { assetId: item.targetId, returned: item.scanCount }
    );
  }
  return { assetIds, checkouts, checkins };
}

/**
 * The booking's rows after a check-out or check-in the server accepted, so
 * the next scan is judged against what is left without a refetch.
 *
 * A counted row loses the units it moved. A bare id moved every unit it had
 * left. An INDIVIDUAL row on a check-out goes out; the check-in list tracks
 * returned individual assets in its own set.
 *
 * @param mode - Check-out or check-in.
 * @param rows - The booking's rows before the submit.
 * @param sent - The list that was sent.
 */
export function rowsAfterCountedSubmit(
  mode: BookingCountMode,
  rows: readonly BookingAsset[],
  sent: readonly CountedBookingRow[]
): BookingAsset[] {
  const moved = new Map(sent.map((item) => [item.targetId, item.scanCount]));
  return rows.map((row) => {
    if (!moved.has(row.id)) return row;
    const units = moved.get(row.id);
    if (mode === "checkout") {
      if (row.type !== "QUANTITY_TRACKED") {
        return { ...row, status: "CHECKED_OUT" };
      }
      const left =
        units === undefined
          ? 0
          : Math.max(0, (row.remainingToCheckOut ?? 0) - units);
      return { ...row, status: "CHECKED_OUT", remainingToCheckOut: left };
    }
    if (row.type !== "QUANTITY_TRACKED") return row;
    const back = units ?? unitsStillOut(row);
    return {
      ...row,
      remainingToCheckIn: Math.max(0, (row.remainingToCheckIn ?? 0) - back),
      ...(typeof row.dispositionedUnitsTotal === "number"
        ? { dispositionedUnitsTotal: row.dispositionedUnitsTotal + back }
        : {}),
    };
  });
}
