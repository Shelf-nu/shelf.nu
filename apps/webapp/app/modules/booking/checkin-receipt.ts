/**
 * Check-in Receipt Reconciliation
 *
 * Turns a booking's `BookingAsset` slices — plus the disposition units already
 * attributed to each of them — into the per-row states, the totals block and
 * the status stamp that the printed check-in receipt shows.
 *
 * Pure: no database, no date formatting, no React. The server helper does the
 * reading and the attribution and hands the result here, so every rule below is
 * unit-testable on its own.
 *
 * **The reference is the check-in that closes a booking** (`checkinBooking`, and
 * `isBookingFullyCheckedIn` behind the progressive one). It judges a slice by
 * its own markers and by the stored `checkedOutQuantity` counter, never by scan
 * sessions alone, and the receipt is the paper form of what it judged. Once it
 * has closed the booking, the status is itself the record that every
 * dispatched INDIVIDUAL item came back. Quantity units stay counted from the
 * logs that accounted for them, because a booking can close with units pending.
 *
 * @see {@link file://./checkin-receipt.server.ts}
 * @see {@link file://./service.server.ts} — `checkinBooking`'s completion gate
 * @see {@link file://./../../components/booking/booking-checkin-receipt-pdf.tsx}
 */

import { AssetType } from "@prisma/client";

import type { ResolvedDisplayCode } from "~/modules/barcode/display";
import { COMPLIANCE_GRACE_PERIOD_MS, formatOverdueDuration } from "./lateness";
import { isSliceOutByMarker } from "./slice-return";

/**
 * Units attributed to one slice, split by what happened to them.
 *
 * Structurally the `DispositionCategoryBreakdown` produced by
 * `attributeCategorizedDispositionsByBookingAsset`. Restated here so this
 * module stays free of the `.server` import that would drag the whole booking
 * service into a pure file.
 */
export type CheckinReceiptDispositionBreakdown = {
  returned: number;
  consumed: number;
  lost: number;
  damaged: number;
};

/**
 * One booked slice, as the receipt judges it.
 *
 * `quantity` is THIS slice's booked units (an INDIVIDUAL slice is 1), and
 * `checkedOutQuantity` is the cumulative counter of units ever dispatched on
 * it — never decremented, so a slice sent out twice carries more than it
 * booked.
 */
export type CheckinReceiptSlice = {
  /** `BookingAsset.id` — the receipt row's identity. */
  bookingAssetId: string;
  assetId: string;
  /** Decides which of the two reconciliation rules below applies. */
  assetType: AssetType;
  /** THIS slice's booked units. */
  quantity: number;
  /** When this slice was last dispatched; `null` means it never went out. */
  checkedOutAt: Date | null;
  /** Cumulative units dispatched on this slice. */
  checkedOutQuantity: number | null;
  /** When this slice was last fully reconciled. */
  checkedInAt: Date | null;
  /**
   * Who received it. NULL beside a set `checkedInAt` on rows whose markers were
   * backfilled, so a renderer prints a blank here — never the custodian, the
   * printing user, or any other substitute name.
   */
  checkedInById: string | null;
  /**
   * Tagged RETURN entries naming THIS slice, in the order they were written.
   *
   * A quantity slice returned in part keeps `checkedInAt` null, because that
   * marker means fully reconciled, so its units come back with no marker to
   * date them. The log that recorded those units carries the moment and the
   * person, and that is a record rather than a substitution.
   *
   * Returns only. A consumed, lost or damaged unit was written off rather than
   * handed over, so the person who logged it received nothing and must not
   * appear as a receiver — and a later write-off must not date the row after
   * the units actually came back.
   *
   * A log qualifies when it names the slice, or when it names an asset that has
   * only one slice on the booking and so can mean nothing else. Where an asset
   * has several slices an untagged log is split between them by a greedy pass
   * that carries no times, and choosing one would be a guess.
   */
  returnRecords?: Array<{ at: Date; byId: string }>;
};

/**
 * What the row's "Returned" cell states.
 *
 * - `NEVER_CHECKED_OUT` — nothing left on this slice, so there is nothing to
 *   reconcile. It is not missing.
 * - `RETURNED` — every dispatched unit is accounted for, whether it came back,
 *   was consumed, or was written off as lost or damaged.
 * - `STILL_OUT` — units remain unaccounted for.
 */
export type CheckinReceiptRowState =
  | "NEVER_CHECKED_OUT"
  | "RETURNED"
  | "STILL_OUT";

/**
 * One printed line of the items table.
 *
 * The counts are UNITS, not rows: a QUANTITY_TRACKED slice reports every unit it
 * moved, and an INDIVIDUAL slice reports 1 or 0. `sent` is what left on the
 * departure the slice is on now, and the four disposition counts plus
 * `stillOut` always add back up to it.
 *
 * `checkedInAt` and `checkedInByIds` carry what dated this row's return, from
 * the slice marker or the disposition logs naming the slice. A slice that never
 * left, or one on a live booking dispatched again since its return, carries
 * nothing rather than a moment that would contradict the row it sits on. A
 * returned row that nothing dated carries nothing too, and prints a blank
 * rather than a substitute.
 */
export type CheckinReceiptRow = {
  bookingAssetId: string;
  assetId: string;
  /** `true` when the counts below are units rather than a single item. */
  isQuantityTracked: boolean;
  state: CheckinReceiptRowState;
  /** Units this slice sent out. An INDIVIDUAL slice sends 1 or 0. */
  sent: number;
  returned: number;
  consumed: number;
  lost: number;
  damaged: number;
  /** `sent` minus everything accounted for, floored at 0. */
  stillOut: number;
  /** The recorded check-in moment, or `null` when nothing dates this row. */
  checkedInAt: Date | null;
  /**
   * The receiving users, in the order they first received something. Usually
   * one; a slice returned across several sessions by different people names
   * each of them. Empty when nothing recorded a receiver.
   */
  checkedInByIds: string[];
};

/** The ledger printed under the items table. Every line prints, zeros included. */
export type CheckinReceiptTotals = {
  /** Rows on the sheet, not units. */
  itemsBooked: number;
  unitsSentOut: number;
  returned: number;
  consumed: number;
  lost: number;
  damaged: number;
  stillOut: number;
};

/** Everything the printed sheet derives from the slice markers. */
export type CheckinReceipt = {
  rows: CheckinReceiptRow[];
  totals: CheckinReceiptTotals;
  /**
   * The line printed in the header's stamp box. The only place on the sheet
   * where completeness is stated — there is no status row.
   */
  stamp: string;
};

/** Plural-aware "3 days" / "1 hour" for the lateness note's duration. */
function durationUnit(value: number, unit: string): string {
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}

/** How a return compares to the planned end, as the Returned row states it. */
export type CheckinLatenessNote = {
  text: string;
  /** `true` only past the grace period; the sheet marks a late return. */
  isLate: boolean;
};

/**
 * States how a return compares to the planned end, for the Returned row.
 *
 * The same 15-minute grace the Booking Compliance report applies, so the sheet
 * and the report can never disagree about whether a booking was on time. A
 * close earlier than the grace allows is stated as early rather than as a
 * negative lateness.
 *
 * The wording carries no verb, because the row it sits on is labelled
 * "Returned" only when units actually came back and "Accounted for" otherwise.
 *
 * The duration prints its two most significant non-zero units. A receipt states
 * how late a return was, not a stopwatch reading, and a lateness past the grace
 * period is at least fifteen minutes — so there is always a unit to print.
 *
 * @param latenessMs - Lateness as `getLatenessMs` measures it, or `null` when
 *   the booking has not finished or nothing recorded a return.
 * @returns The note to append to the Returned row, or `null` when there is
 *   nothing measurable to say.
 */
export function formatLatenessNote(
  latenessMs: number | null
): CheckinLatenessNote | null {
  if (latenessMs === null) {
    return null;
  }

  if (Math.abs(latenessMs) <= COMPLIANCE_GRACE_PERIOD_MS) {
    return { text: "on time", isLate: false };
  }

  if (latenessMs < 0) {
    return { text: "early", isLate: false };
  }

  const { days, hours, minutes } = formatOverdueDuration(latenessMs);
  const parts = [
    days > 0 ? durationUnit(days, "day") : null,
    hours > 0 ? durationUnit(hours, "hour") : null,
    minutes > 0 ? durationUnit(minutes, "minute") : null,
  ].filter((part): part is string => part !== null);

  return {
    text: `${parts.slice(0, 2).join(" ")} after the planned end`,
    isLate: true,
  };
}

/**
 * The asset facts each printed row carries beside its reconciliation.
 *
 * All of them come from the booking checklist's row list, so the two sheets
 * name, group and identify a slice the same way.
 */
export type CheckinReceiptRowAsset = {
  title: string;
  /** THIS slice's booked units. */
  quantity: number;
  /** The kit this slice was booked under, when it came from one. */
  kitName: string | null;
  /** `true` when the slice's kit no longer contains it. */
  isRemovedFromKit: boolean;
  /** The code the workspace shows for this asset on screen. */
  displayCode: ResolvedDisplayCode | undefined;
  /**
   * The receiving user's display name, or `""` when the marker records none.
   * Never substituted with the custodian or the printing user.
   */
  checkedInByName: string;
  /**
   * How this row was checked in, as the activity event recorded it:
   * "Scanned on the phone", "Selected on the web", "In one click on the web".
   * `null` when nothing recorded a method, which is every return made before
   * the method was recorded. Never guessed from the surface alone.
   */
  checkedInHow: string | null;
};

/** The row fields that say whether, and when, a printed row was checked in. */
type CheckedInRowFields = {
  state: CheckinReceiptRowState;
  checkedInAt: Date | null;
};

/**
 * Whether a printed row has been checked in, in whole or in part: every unit
 * is accounted for, or a log dates the units already back.
 *
 * The rows that may say how they came back, and so the rows the header's
 * method line has to agree across. A returned row that nothing dated counts:
 * its check-in can record how even when no marker recorded when.
 *
 * @param row - The printed row's state and check-in moment
 * @returns `true` when the row has a check-in to describe
 */
export function isRowCheckedIn(row: CheckedInRowFields): boolean {
  return row.state === "RETURNED" || row.checkedInAt !== null;
}

/**
 * The one method line the sheet's header prints when every checked-in row
 * ({@link isRowCheckedIn}) recorded the same method. Rows then do not repeat
 * it.
 *
 * `null` otherwise: when the checked-in rows disagree, when none recorded a
 * method, and also when one of them recorded nothing (a return made before
 * methods were recorded, or by a phone bundle that declared none). In every one
 * of those cases the rows carry their own phrase instead, so the header never
 * claims a way of returning for an item whose way was not recorded. Rows that
 * never came back have no method to agree on and are ignored.
 *
 * @param rows - The printed rows, with their recorded method phrase, state and
 *   check-in moment
 * @returns The shared phrase, or `null`
 */
export function summariseCheckinMethods(
  rows: ReadonlyArray<CheckedInRowFields & { checkedInHow: string | null }>
): string | null {
  const returned = rows.filter(isRowCheckedIn);
  if (returned.length === 0) return null;
  if (returned.some((row) => row.checkedInHow === null)) return null;
  const phrases = new Set(returned.map((row) => row.checkedInHow));
  return phrases.size === 1 ? [...phrases][0] : null;
}

/**
 * A printed row on the wire: the check-in moment is already a formatted date,
 * and the receiving user is a name. The user's id stays on the server — the
 * sheet prints the name and nothing links back to the account.
 */
export type CheckinReceiptViewRow = Omit<
  CheckinReceiptRow,
  "checkedInAt" | "checkedInByIds"
> &
  CheckinReceiptRowAsset & {
    /** The recorded check-in moment in the printing user's format. */
    checkedInOn: string | null;
  };

/**
 * The booking facts the sheet's header and key-value block print.
 *
 * Deliberately narrower than the booking row the server reads: only what the
 * sheet shows crosses the wire. Both custodian shapes are carried because the
 * sheet resolves the custodian name with the same expression the booking
 * checklist uses, so the two documents can never name a different person.
 */
export type CheckinReceiptViewBooking = {
  id: string;
  name: string;
  description: string | null;
  custodianUser: {
    displayName: string | null;
    firstName: string | null;
    lastName: string | null;
    email: string;
  } | null;
  custodianTeamMember: { name: string } | null;
  tags: Array<{ id: string; name: string }>;
};

/**
 * The whole sheet as the API loader sends it.
 *
 * Every moment on it is already a string, formatted once on the server in the
 * printing user's date format — the sheet itself does no date work beyond the
 * "Printed" line, which is the moment the paper leaves the printer.
 */
export type CheckinReceiptView = {
  booking: CheckinReceiptViewBooking;
  organization: {
    name: string;
    imageId: string | null;
    /** Cache key for the workspace logo. */
    updatedAt: string;
  };
  rows: CheckinReceiptViewRow[];
  totals: CheckinReceiptTotals;
  /** The completeness line printed in the header's stamp box. */
  stamp: string;
  /** The agreed period, never the live one. `null` when neither end is set. */
  plannedFrom: string | null;
  plannedTo: string | null;
  /**
   * The earliest departure a user is recorded making; `null` when no slice
   * names its dispatcher ({@link resolveReceiptMoments}).
   */
  checkedOutAt: string | null;
  /** Who made that departure. */
  checkedOutByName: string;
  /**
   * The booking's recorded return: its completion event, else the latest row
   * moment while no row with returned units is undated; `null` otherwise.
   */
  returnedAt: string | null;
  /** How that return compares to the planned end. */
  latenessNote: CheckinLatenessNote | null;
  /**
   * Distinct receiving users, ordered by their first check-in. Empty when a
   * row with returned units records no receiver; the rows carry their own.
   */
  checkedInByNames: string[];
  /**
   * How the items were checked in, when every checked-in row, dated or not,
   * recorded the same method ({@link summariseCheckinMethods}); otherwise
   * `null` and each row prints its own.
   */
  checkedInHow: string | null;
  /**
   * What came back on slices since removed from the booking, one line per
   * asset, outside the rows and totals. Empty when there is nothing to print.
   */
  removedFromBooking: Array<
    Omit<RemovedFromBookingLine, "returnedByIds" | "lastReturnedAt"> & {
      /** The latest return in the printing user's format, if any came back. */
      lastReturnedOn: string | null;
      /** The receivers of those returns, comma-separated. */
      returnedByName: string;
    }
  >;
};

/** Arguments for {@link buildCheckinReceipt}. */
export type BuildCheckinReceiptArgs = {
  /** The booking's slices, in the order the sheet prints them. */
  slices: CheckinReceiptSlice[];
  /**
   * Whether the booking has finished (COMPLETE or ARCHIVED).
   *
   * A booking reaches COMPLETE only through a check-in that reconciles every
   * dispatched INDIVIDUAL slice, and ARCHIVED only from COMPLETE or from a
   * reservation nothing left on. So on a finished booking such a slice is
   * returned whatever its markers say, its marker dates the return without
   * being held to the departure, and with no marker the row prints a blank
   * date and receiver (see {@link resolveCheckIn}).
   *
   * A QUANTITY_TRACKED slice is not settled by the status. A booking can close
   * with units left pending and the status does not say how many, so its units
   * and its marker are read exactly as on a live booking.
   */
  isBookingFinished: boolean;
  /**
   * Disposition units per `BookingAsset.id`, already attributed across each
   * asset's slices with capacity shared between the four categories. A slice
   * with no entry has had nothing attributed to it and counts as all zeros.
   */
  breakdownByBookingAsset: Map<string, CheckinReceiptDispositionBreakdown>;
  /**
   * Whether slices since removed from the booking logged a return or
   * write-off. Those units sit in their own section, outside the rows and
   * totals; when none of the booked rows went out, the stamp names them
   * instead of saying nothing was checked out.
   */
  hasRemovedItemsCheckedIn?: boolean;
  /**
   * Whether any of those removed units were consumed, lost or damaged rather
   * than returned. The stamp then never says every item came back.
   */
  hasRemovedItemsWrittenOff?: boolean;
};

const NO_DISPOSITIONS: CheckinReceiptDispositionBreakdown = {
  returned: 0,
  consumed: 0,
  lost: 0,
  damaged: 0,
};

/** What dated a row's return, and who it names. */
type ResolvedCheckIn = {
  at: Date;
  /** Receivers in the order they first received something. */
  byIds: string[];
  /**
   * `true` when the moment came from disposition logs, which date only the
   * units they record. A marker dates the whole slice, so it prints only once
   * every unit is accounted for; a log prints as soon as it exists, because it
   * is the record of the units already back.
   */
  datesRecordedUnits: boolean;
};

/** Distinct ids in first-seen order, dropping empties. */
function distinctInOrder(ids: Array<string | null | undefined>): string[] {
  return [...new Set(ids.filter((id): id is string => Boolean(id)))];
}

/**
 * What dated this row's return, or `null` when nothing did.
 *
 * Two records can answer, in order of how directly they speak for the slice.
 *
 * 1. The slice marker, which means fully reconciled.
 * 2. For a QUANTITY_TRACKED slice, the RETURN logs that name it. Units
 *    returned in part never set the marker, so without this a partial return
 *    prints with no date and no name against it. Write-offs are excluded: a
 *    consumed, lost or damaged unit was not handed to anybody.
 *
 * Nothing dates a slice that never left: a moment beside a row this receipt
 * calls never checked out claims a return for units that never moved.
 *
 * The marker is held to the departure it claims to answer: a slice sent out
 * again after a return is out now, and a moment from the earlier trip beside a
 * row this receipt calls still out contradicts the row it sits on.
 *
 * The one exception is an INDIVIDUAL slice on a finished booking. Every
 * check-out clears the return marker of a slice it sends out again, and the
 * check-in that finished the booking reconciled every item still out, so there
 * a departure marker dated after the recorded return is not a later trip. A
 * quantity slice gets no such exception: its units are not settled by the
 * status, so a marker older than its departure must not outrank the logs.
 *
 * Tier 2 is never held to the departure. The attributed unit counts beside it
 * span every log on the slice regardless of trip, so filtering the moment by
 * departure would date a different set of units from the one the row reports.
 */
function resolveCheckIn(
  slice: CheckinReceiptSlice,
  isBookingFinished: boolean
): ResolvedCheckIn | null {
  if (!slice.checkedOutAt) {
    return null;
  }

  if (
    slice.checkedInAt &&
    ((isBookingFinished && slice.assetType === AssetType.INDIVIDUAL) ||
      !isSliceOutByMarker(slice))
  ) {
    return {
      at: slice.checkedInAt,
      byIds: distinctInOrder([slice.checkedInById]),
      datesRecordedUnits: false,
    };
  }

  if (slice.assetType === AssetType.QUANTITY_TRACKED) {
    // The return logs carry both the moment and the person for the units they
    // record.
    const records = slice.returnRecords ?? [];
    if (records.length === 0) {
      return null;
    }
    const latest = records.reduce((newest, record) =>
      record.at > newest.at ? record : newest
    );
    return {
      at: latest.at,
      byIds: distinctInOrder(
        [...records]
          .sort((a, b) => a.at.getTime() - b.at.getTime())
          .map((record) => record.byId)
      ),
      datesRecordedUnits: true,
    };
  }

  return null;
}

/** The columns {@link resolveSentUnits} reads. */
export type SentUnitsFields = {
  /** THIS slice's booked units. */
  quantity: number;
  /** When the slice was last dispatched; `null` means it never went out. */
  checkedOutAt: Date | null;
  /** Cumulative units dispatched on the slice. */
  checkedOutQuantity: number | null;
};

/**
 * Units a slice has sent out, over every trip it made on the booking.
 *
 * The cumulative counter when it holds anything — it is only ever incremented
 * on dispatch, so a positive counter is itself proof units left; otherwise the
 * whole booked quantity for a slice whose marker is stamped, which is what a
 * stamped row with a zero counter means; otherwise nothing, because neither
 * record says anything left.
 *
 * This is also the capacity a slice may absorb when untagged disposition logs
 * are attributed. Sizing that from the booked quantity instead lets a return
 * land on a slice that never went out, which puts returned units on a row the
 * sheet calls never checked out. One definition, so the two cannot drift.
 */
export function resolveSentUnits(slice: SentUnitsFields): number {
  const counted = slice.checkedOutQuantity ?? 0;
  if (counted > 0) {
    return counted;
  }
  return slice.checkedOutAt ? slice.quantity : 0;
}

/**
 * Units of a slice that went out and were settled on an earlier trip: what it
 * sent past its booked quantity.
 *
 * A slice sends more than it booked only by going out again after units came
 * back. Counting check-ins against the booked quantity, those earlier trips'
 * logs come off first, so the current trip is measured on its own: a slice out
 * again reads as still to check in, never as already back.
 *
 * Exact when the current trip sent the whole slice. While a later trip is only
 * partly out, some of that trip's units read as earlier ones, and the units
 * still out (sent minus logged) stay exact either way.
 *
 * @param slice - The slice's booked quantity and check-out markers
 * @returns Units sent past the booked quantity, 0 for a slice on its first trip
 */
export function unitsSentOnEarlierTrips(slice: SentUnitsFields): number {
  return Math.max(0, resolveSentUnits(slice) - slice.quantity);
}

/** Reconciles one slice into the row the sheet prints for it. */
function buildRow(
  slice: CheckinReceiptSlice,
  breakdownByBookingAsset: Map<string, CheckinReceiptDispositionBreakdown>,
  isBookingFinished: boolean
): CheckinReceiptRow {
  const isQuantityTracked = slice.assetType === AssetType.QUANTITY_TRACKED;
  const dispositions =
    breakdownByBookingAsset.get(slice.bookingAssetId) ?? NO_DISPOSITIONS;

  const sent = isQuantityTracked
    ? resolveSentUnits(slice)
    : slice.checkedOutAt
    ? 1
    : 0;

  const reconciledBy = resolveCheckIn(slice, isBookingFinished);
  const isReconciledHere = reconciledBy !== null;

  // An INDIVIDUAL slice carries no disposition units: its whole obligation is
  // the one item. On a finished booking every item that went out came back,
  // whether or not anything dated the return; on a live one the markers alone
  // say whether it did.
  const returned = isQuantityTracked
    ? dispositions.returned
    : isBookingFinished
    ? sent
    : isReconciledHere
    ? 1
    : 0;
  const consumed = isQuantityTracked ? dispositions.consumed : 0;
  const lost = isQuantityTracked ? dispositions.lost : 0;
  const damaged = isQuantityTracked ? dispositions.damaged : 0;

  const stillOut = Math.max(0, sent - (returned + consumed + lost + damaged));

  const state: CheckinReceiptRowState =
    sent === 0 ? "NEVER_CHECKED_OUT" : stillOut > 0 ? "STILL_OUT" : "RETURNED";

  // A marker dates the whole slice, so it prints only once every unit it sent
  // is accounted for: otherwise the row states a return time beside an
  // outstanding count and says two things at once. A disposition log
  // dates only the units it records, so it prints as soon as it exists: on a
  // partly-returned row it is the moment the units already back came back.
  const printsCheckIn =
    reconciledBy !== null &&
    (reconciledBy.datesRecordedUnits || state === "RETURNED");

  return {
    bookingAssetId: slice.bookingAssetId,
    assetId: slice.assetId,
    isQuantityTracked,
    state,
    sent,
    returned,
    consumed,
    lost,
    damaged,
    stillOut,
    checkedInAt: printsCheckIn ? reconciledBy.at : null,
    checkedInByIds: printsCheckIn ? reconciledBy.byIds : [],
  };
}

/**
 * Reconciles a booking's slices into the printed check-in receipt.
 *
 * @param args - The booking's slices and the disposition units attributed to
 *   each of them.
 * @returns One row per slice in the order given, the totals ledger, and the
 *   status stamp.
 */
export function buildCheckinReceipt(
  args: BuildCheckinReceiptArgs
): CheckinReceipt {
  const {
    slices,
    breakdownByBookingAsset,
    isBookingFinished,
    hasRemovedItemsCheckedIn = false,
    hasRemovedItemsWrittenOff = false,
  } = args;

  const rows = slices.map((slice) =>
    buildRow(slice, breakdownByBookingAsset, isBookingFinished)
  );

  const totals = rows.reduce<CheckinReceiptTotals>(
    (sum, row) => ({
      itemsBooked: sum.itemsBooked + 1,
      unitsSentOut: sum.unitsSentOut + row.sent,
      returned: sum.returned + row.returned,
      consumed: sum.consumed + row.consumed,
      lost: sum.lost + row.lost,
      damaged: sum.damaged + row.damaged,
      stillOut: sum.stillOut + row.stillOut,
    }),
    {
      itemsBooked: 0,
      unitsSentOut: 0,
      returned: 0,
      consumed: 0,
      lost: 0,
      damaged: 0,
      stillOut: 0,
    }
  );

  // The word "return" appears on this sheet only where units actually came
  // back. Four things this line must never say.
  //
  // A booking nothing ever left on has no return to state either way: saying
  // everything came back would put a return on paper that never happened, and
  // archiving a reserved booking reaches this sheet exactly that way.
  //
  // A unit written off as consumed, lost or damaged is accounted for but was
  // not returned. Nothing is outstanding, yet "all items returned" printed over
  // a ledger reading "Lost 6" is a false claim on a document that gets signed
  // and attached to a claim.
  //
  // Units outstanding with nothing returned is not a partial return either. The
  // outstanding count is the fact worth leading with, and the sentence in front
  // of it has to match the ledger below.
  //
  // The outstanding count is units rather than rows: an INDIVIDUAL item counts
  // 1, a quantity slice counts every unit it still owes.
  const anyReturned = totals.returned > 0;
  const stamp =
    totals.unitsSentOut === 0
      ? hasRemovedItemsCheckedIn
        ? "Only items since removed were checked out"
        : "Nothing was checked out"
      : totals.stillOut > 0
      ? anyReturned
        ? `Partial return · ${totals.stillOut} still out`
        : `Nothing returned · ${totals.stillOut} still out`
      : totals.returned === totals.unitsSentOut && !hasRemovedItemsWrittenOff
      ? "All items returned"
      : "All items accounted for";

  return { rows, totals, stamp };
}

/** One slice's departure marker, as {@link resolveReceiptMoments} reads it. */
export type CheckinReceiptDeparture = {
  checkedOutAt: Date | null;
  /** Who sent the slice out; `null` when no user is recorded making it. */
  checkedOutById: string | null;
};

/** The booking-level moments and people the sheet's header prints. */
export type CheckinReceiptMoments = {
  /** The earliest departure a user is recorded making; `null` when none is. */
  checkedOutAt: Date | null;
  /** Who made that departure. */
  checkedOutById: string | null;
  /** The booking's recorded return; `null` when nothing records it. */
  returnedAt: Date | null;
  /**
   * The receiving users in the order they first received something; empty
   * when a row with returned units records no receiver.
   */
  checkedInByIds: string[];
};

/** Arguments for {@link resolveReceiptMoments}. */
export type ResolveReceiptMomentsArgs = {
  /** The reconciled rows, as {@link buildCheckinReceipt} returns them. */
  rows: CheckinReceiptRow[];
  /** Every slice on the booking, printed or not. */
  departures: CheckinReceiptDeparture[];
  /** The booking's transition into COMPLETE, when an event recorded it. */
  completedAt: Date | null;
};

/**
 * The header's booking-level moments and people, derived from the reconciled
 * rows so the header never states more than the rows below it.
 *
 * - **Checked out** is the earliest departure a user is recorded making. Every
 *   check-out records who made it, so a departure marker naming no dispatcher
 *   is a stand-in for a moment nobody recorded, and it can sit at or after the
 *   return it precedes. It never supplies the line.
 * - **Returned** is the completion event. Without one, the latest moment the
 *   rows carry stands in, but only while no row with returned units is
 *   undated: such a row came back at a moment nothing recorded, possibly after
 *   every dated row, so the latest dated row would understate the return and
 *   the lateness measured from it. A row whose units were all written off has
 *   nothing returned to date and does not hold the line back.
 * - **Checked in by** names the receivers only while every row with returned
 *   units records one. Otherwise the header would name people above rows they
 *   are not recorded receiving, so it stays empty and each row prints its own.
 *
 * `Booking.updatedAt` is never a fallback for any of them: any later edit moves
 * it.
 *
 * @param args - The reconciled rows, every slice's departure marker, and the
 *   completion event's moment
 * @returns The header's departure, return and receivers
 */
export function resolveReceiptMoments({
  rows,
  departures,
  completedAt,
}: ResolveReceiptMomentsArgs): CheckinReceiptMoments {
  // The moment and the dispatcher come from the same slice: a booking checked
  // out in several passes has several dispatchers, and naming one against
  // another's moment would be a claim nothing recorded.
  let recordedDeparture: { at: Date; byId: string } | null = null;
  for (const { checkedOutAt, checkedOutById } of departures) {
    if (!checkedOutAt || !checkedOutById) continue;
    if (!recordedDeparture || checkedOutAt < recordedDeparture.at) {
      recordedDeparture = { at: checkedOutAt, byId: checkedOutById };
    }
  }

  // Ordered by the moment each row came back, so receivers read in the order
  // they first received something.
  const datedRows = rows
    .filter((row): row is CheckinReceiptRow & { checkedInAt: Date } =>
      Boolean(row.checkedInAt)
    )
    .sort((a, b) => a.checkedInAt.getTime() - b.checkedInAt.getTime());
  const rowsWithReturns = rows.filter((row) => row.returned > 0);

  const latestRowCheckIn = datedRows[datedRows.length - 1]?.checkedInAt ?? null;
  const returnedAt =
    completedAt ??
    (rowsWithReturns.every((row) => row.checkedInAt !== null)
      ? latestRowCheckIn
      : null);

  const checkedInByIds = rowsWithReturns.every(
    (row) => row.checkedInByIds.length > 0
  )
    ? distinctInOrder(datedRows.flatMap((row) => row.checkedInByIds))
    : [];

  return {
    checkedOutAt: recordedDeparture?.at ?? null,
    checkedOutById: recordedDeparture?.byId ?? null,
    returnedAt,
    checkedInByIds,
  };
}

/** The four ways units of a booked slice are accounted for on check-in. */
export type CheckinDispositionCategory =
  | "RETURN"
  | "CONSUME"
  | "LOSS"
  | "DAMAGE";

/**
 * One disposition log of a slice that was removed from the booking after
 * units were checked in on it.
 */
export type RemovedSliceDispositionLog = {
  assetId: string;
  /** The asset's title, printed on the section's line. */
  title: string;
  category: CheckinDispositionCategory;
  quantity: number;
  createdAt: Date;
  /** The user who logged it: the receiver, for a return. */
  userId: string;
};

/**
 * One line of the receipt's "Removed from booking" section: what came back,
 * or was written off, on an asset's slices that are no longer on the booking.
 *
 * These units sit outside the rows and the totals, which reconcile only the
 * slices still booked, so the section keeps the record of the hand-over
 * without changing what the rows say is still out.
 */
export type RemovedFromBookingLine = {
  assetId: string;
  title: string;
  returned: number;
  consumed: number;
  lost: number;
  damaged: number;
  /** The latest return, or `null` when nothing came back. */
  lastReturnedAt: Date | null;
  /**
   * Who received the returns, in the order each first received something.
   * Write-offs name no receiver: whoever logged a loss took nothing back.
   */
  returnedByIds: string[];
};

/** Which breakdown field each disposition category adds to. */
const REMOVED_LINE_FIELD: Record<
  CheckinDispositionCategory,
  "returned" | "consumed" | "lost" | "damaged"
> = {
  RETURN: "returned",
  CONSUME: "consumed",
  LOSS: "lost",
  DAMAGE: "damaged",
};

/**
 * Sums the logs of removed slices into one line per asset, ordered by title.
 *
 * @param logs - Disposition logs marked `removedFromBookingAt`, any order.
 * @returns The section's lines; empty when no removed slice logged anything.
 */
export function summariseRemovedSliceDispositions(
  logs: readonly RemovedSliceDispositionLog[]
): RemovedFromBookingLine[] {
  const byAsset = new Map<string, RemovedFromBookingLine>();
  const chronological = [...logs].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime()
  );
  for (const log of chronological) {
    const line = byAsset.get(log.assetId) ?? {
      assetId: log.assetId,
      title: log.title,
      returned: 0,
      consumed: 0,
      lost: 0,
      damaged: 0,
      lastReturnedAt: null,
      returnedByIds: [],
    };
    line[REMOVED_LINE_FIELD[log.category]] += log.quantity;
    if (log.category === "RETURN") {
      line.lastReturnedAt = log.createdAt;
      if (!line.returnedByIds.includes(log.userId)) {
        line.returnedByIds.push(log.userId);
      }
    }
    byAsset.set(log.assetId, line);
  }
  return [...byAsset.values()].sort((a, b) => a.title.localeCompare(b.title));
}
