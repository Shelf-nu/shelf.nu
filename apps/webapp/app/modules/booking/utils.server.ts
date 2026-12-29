import { AssetStatus, AssetType, BookingStatus, Prisma } from "@prisma/client";
import type { Asset, Booking, User } from "@prisma/client";
import { DateTime } from "luxon";
import { redirect } from "react-router";
import { isOthersDraft } from "~/modules/booking/draft-visibility";
import {
  canWriteBooking,
  isBookingPendingApproval,
  restrictedWritableBookingsWhere,
} from "~/utils/bookings";
import type { ErrorLabel } from "~/utils/error";
import { ShelfError } from "~/utils/error";
import { ALL_SELECTED_KEY } from "~/utils/list";
import type { RoleAccess } from "~/utils/permissions/role-access";

const label: ErrorLabel = "Booking";

/**
 * Restricts a bulk booking query to the rows the caller may act on.
 *
 * Mirrors `validateBookingOwnership`, the gate the singular write paths
 * use: a caller whose access does not write every booking may only act on
 * bookings they hold through the user custody link, or created and still see.
 * Read from `access.bookings.writeAll`, not from booking visibility alone: the
 * workspace see-toggles show a restricted user every booking but never grant
 * writing one they did not create, so scoping a destructive bulk action by
 * what the user can SEE would hand them org-wide deletion.
 *
 * @param access - The caller's access
 * @param userId - The caller
 * @returns An ownership predicate, or `null` when the caller writes every booking
 * @throws {ShelfError} when a restricted caller has no user to scope to
 */
export function getBookingOwnershipScope({
  access,
  userId,
}: {
  access: RoleAccess;
  /** Absent for system-initiated calls, which have no acting user */
  userId?: User["id"];
}): Prisma.BookingWhereInput | null {
  if (access.bookings.writeAll) {
    return null;
  }

  if (!userId) {
    // A restricted caller with nobody to scope to. Returning `null` would hand
    // the caller every booking in the workspace, so fail closed.
    throw new ShelfError({
      cause: null,
      message:
        "Cannot resolve which bookings this user may act on. Please contact support.",
      additionalData: { role: access.role },
      label,
    });
  }

  return restrictedWritableBookingsWhere({ userId, access });
}

/**
 * Refuses a bulk action whose explicit selection reaches outside the caller's
 * own bookings.
 *
 * `getBulkBookingsWhereInput` already narrows the query to what the
 * caller may act on, so a foreign id is simply not found. Without this check
 * the action then succeeds on the rest and reports success for a selection it
 * partly ignored. Select-all is scoped by its filters and is not checked here.
 *
 * @param bookingIds - The submitted ids, or `[ALL_SELECTED_KEY]`
 * @param foundIds - The ids the scoped query returned
 * @param access - The caller's access
 * @param action - Verb for the refusal message ("delete", "archive", ...)
 * @throws {ShelfError} 403 when an explicitly selected booking was filtered out by ownership
 */
export function assertBulkSelectionWithinOwnership({
  bookingIds,
  foundIds,
  access,
  action,
}: {
  bookingIds: Booking["id"][];
  foundIds: Booking["id"][];
  access: RoleAccess;
  action: string;
}): void {
  if (access.bookings.writeAll || bookingIds.includes(ALL_SELECTED_KEY)) {
    return;
  }
  const found = new Set(foundIds);
  if (bookingIds.every((id) => found.has(id))) {
    return;
  }
  throw new ShelfError({
    cause: null,
    message: `You can only ${action} bookings you hold, or created and can still see.`,
    label,
    status: 403,
    shouldBeCaptured: false,
  });
}

/** This function checks if the booking is expired or not */
export function isBookingExpired({ to }: { to: NonNullable<Booking["to"]> }) {
  try {
    const end = DateTime.fromJSDate(to);
    const now = DateTime.now();

    return end < now;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while checking if the booking is expired.",
      label,
    });
  }
}

/**
 * Calculate partial check-in progress data for a booking
 *
 * Counts progress at the ASSET granularity: every asset (whether standalone or
 * inside a kit) contributes one unit toward the total and one unit toward the
 * checked-in count once it is checked in.
 *
 * The returned object carries `countMode: "assets"` so consumers (e.g. the
 * booking statistics UI) can distinguish it from the unit-based counterpart
 * {@link calculateUnitCheckinProgress}.
 *
 * @param totalAssets - Total number of assets in the booking
 * @param checkedInAssetIds - IDs of assets that have been checked in
 * @param bookingStatus - Optional booking status; COMPLETE/ARCHIVED force 100%
 * @returns Progress data including counts, percentage and `countMode: "assets"`
 */
export function calculatePartialCheckinProgress(
  totalAssets: number,
  checkedInAssetIds: string[],
  bookingStatus?: BookingStatus
) {
  // For final booking statuses, always show 100% progress
  if (
    bookingStatus === BookingStatus.COMPLETE ||
    bookingStatus === BookingStatus.ARCHIVED
  ) {
    return {
      totalAssets,
      checkedInCount: totalAssets,
      uncheckedCount: 0,
      progressPercentage: 100,
      hasPartialCheckins: totalAssets > 0,
      checkedInAssetIds,
      countMode: "assets" as const,
    };
  }

  const checkedInCount = checkedInAssetIds.length;
  const uncheckedCount = totalAssets - checkedInCount;
  const progressPercentage =
    totalAssets > 0 ? Math.round((checkedInCount / totalAssets) * 100) : 0;
  const hasPartialCheckins = checkedInCount > 0;

  return {
    totalAssets,
    checkedInCount,
    uncheckedCount,
    progressPercentage,
    hasPartialCheckins,
    checkedInAssetIds,
    countMode: "assets" as const,
  };
}

/**
 * Calculate unit-based check-in progress for a booking.
 *
 * Unlike {@link calculatePartialCheckinProgress}, this treats each KIT as a
 * single unit instead of counting the individual assets inside it. This backs
 * the workspace `countKitsAsSingleUnit` setting on the booking details
 * "Check-in progress" bar.
 *
 * Counting rules:
 * - Each standalone asset (`kitId === null`) is one unit. It counts as checked
 *   in when its id is in `checkedInAssetIds`.
 * - Each distinct kit is one unit. A kit counts as checked in ONLY when EVERY
 *   asset belonging to it has been checked in. A partially checked-in kit
 *   contributes 0 toward the checked-in count.
 *
 * The total/checked-in numbers therefore represent UNITS, not assets. To keep a
 * shape compatible with the asset-based function, the unit total is still
 * exposed under the `totalAssets` field. The `countMode: "units"` discriminator
 * lets consumers render unit-aware UI.
 *
 * @param bookingAssets - All assets in the booking with their `id` and `kitId`
 * @param checkedInAssetIds - IDs of assets that have been checked in
 * @param bookingStatus - Optional booking status; COMPLETE/ARCHIVED force 100%
 * @returns Progress data including counts, percentage and `countMode: "units"`
 */
export function calculateUnitCheckinProgress(
  bookingAssets: { id: string; kitId: string | null }[],
  checkedInAssetIds: string[],
  bookingStatus?: BookingStatus
) {
  const checkedInSet = new Set(checkedInAssetIds);

  // Standalone assets: each one is a unit.
  const standaloneAssets = bookingAssets.filter(
    (asset) => asset.kitId === null
  );
  const standaloneTotal = standaloneAssets.length;
  const standaloneCheckedIn = standaloneAssets.filter((asset) =>
    checkedInSet.has(asset.id)
  ).length;

  // Group kitted assets by their kitId; each distinct kit is a unit.
  const kitGroups = new Map<string, string[]>();
  for (const asset of bookingAssets) {
    if (asset.kitId === null) {
      continue;
    }
    const existing = kitGroups.get(asset.kitId);
    if (existing) {
      existing.push(asset.id);
    } else {
      kitGroups.set(asset.kitId, [asset.id]);
    }
  }

  const distinctKits = kitGroups.size;
  // A kit is "checked in" only when every one of its assets is checked in.
  let fullyCheckedInKits = 0;
  for (const assetIds of kitGroups.values()) {
    if (assetIds.every((assetId) => checkedInSet.has(assetId))) {
      fullyCheckedInKits += 1;
    }
  }

  // `totalAssets` here represents total UNITS (standalone assets + distinct kits).
  const totalAssets = standaloneTotal + distinctKits;

  // For final booking statuses, always show 100% progress (mirrors the
  // asset-based function's early-return behavior exactly).
  if (
    bookingStatus === BookingStatus.COMPLETE ||
    bookingStatus === BookingStatus.ARCHIVED
  ) {
    return {
      totalAssets,
      checkedInCount: totalAssets,
      uncheckedCount: 0,
      progressPercentage: 100,
      hasPartialCheckins: totalAssets > 0,
      checkedInAssetIds,
      countMode: "units" as const,
    };
  }

  const checkedInCount = standaloneCheckedIn + fullyCheckedInKits;
  const uncheckedCount = totalAssets - checkedInCount;
  const progressPercentage =
    totalAssets > 0 ? Math.round((checkedInCount / totalAssets) * 100) : 0;
  // `hasPartialCheckins` is deliberately ASSET-level, not unit-level: it drives
  // whether the booking page shows the check-in progress section and the
  // per-asset "checked in on/by" columns. A kit with some (but not all) of its
  // assets checked in produces a unit `checkedInCount` of 0, yet there ARE
  // asset-level check-ins to surface — basing this on the kit-unit count would
  // hide that detail. See BookingAssetsColumn / BookingStatistics.
  const hasPartialCheckins = checkedInAssetIds.length > 0;

  return {
    totalAssets,
    checkedInCount,
    uncheckedCount,
    progressPercentage,
    hasPartialCheckins,
    checkedInAssetIds,
    countMode: "units" as const,
  };
}

/**
 * One asset/row's minimal shape for lifecycle bucketing.
 *
 * For INDIVIDUAL assets (the legacy shape) only `id`, `kitId`, and `status` are
 * needed — the row contributes exactly one unit, bucketed by asset status +
 * partial-checkin records. Callers that don't supply `assetType` (or that
 * supply `INDIVIDUAL`) keep the original behavior, preserving backwards
 * compatibility with the existing test fixtures.
 *
 * For QUANTITY_TRACKED rows, the caller MUST provide `bookedQuantity` (B),
 * `checkedOutQuantity` (C), and `dispositionedQuantity` (D) so the bucket math
 * can split that single row's `B` units across the three buckets per the
 * canonical formula:
 *
 *   D' = min(D, C)        // defensive clamp — D should never exceed C
 *   returned   = D'
 *   checkedOut = max(0, C - D')
 *   booked     = max(0, B - C)
 *
 * For COMPLETE/ARCHIVED bookings, an INDIVIDUAL asset that was dispatched reads
 * Returned whether or not a return marker exists: the check-in that closed the
 * booking reconciled it. A QUANTITY_TRACKED row reads Returned when
 * dispositions cover its dispatched units, and otherwise stays Checked out (or
 * Partial when only some units came back), because a booking can close with
 * units pending. With no slice marker supplied, an empty `checkedOutAssetIds`
 * counts every asset as dispatched.
 */
type LifecycleAsset = {
  id: string;
  kitId: string | null;
  status: AssetStatus;
  /** Type of the underlying asset; defaults to INDIVIDUAL when omitted. */
  assetType?: AssetType;
  /** Units booked on this row (BookingAsset.quantity); QT rows only. */
  bookedQuantity?: number;
  /**
   * Units already checked out via PartialBookingCheckout; QT rows only.
   *
   * NOT `BookingAsset.checkedOutQuantity`, despite the matching name. This one
   * is session-derived and counts only what scans recorded, so it reads 0 for a
   * button checkout; the column is the stored cumulative counter every
   * dispatch writer maintains. Passing the column here would silently change
   * what the buckets below mean — feed `dispatchedQuantity` instead, which is
   * the field that answers "how many units left" without qualification.
   */
  checkedOutQuantity?: number;
  /** Units dispositioned (returned + consumed + lost + damaged); QT rows only. */
  dispositionedQuantity?: number;
  /**
   * Slice dispatch markers (`BookingAsset.checkedOutAt` / `checkedInAt`),
   * when the caller has the slice rows. These are the per-booking dispatch
   * truth: the all-at-once checkout stamps them but writes NO
   * `PartialBookingCheckout` rows, so session-derived inputs alone cannot
   * tell a button-checked-out row from a never-checked-out one on a booking
   * that also has scan records. Callers without slice rows omit them
   * (`undefined`) and the session-based fallbacks apply — pass `undefined`,
   * not `false`, when marker data is absent, or the legacy collapse for
   * record-less bookings is disabled.
   */
  sliceCheckedOut?: boolean;
  sliceCheckedIn?: boolean;
  /**
   * Units actually dispatched for this row/asset, judged slice by slice
   * (session-attributed units per slice, else the stamped slice's booked
   * quantity — `computeDispatchedUnitsByAsset`). QT rows only. When provided
   * it outranks the `checkedOutQuantity`/`sliceCheckedOut` approximations,
   * which cannot express an asset mixing button-checked-out and
   * progressively-scanned slices.
   *
   * Those two exist only for callers that cannot supply this one. Once every
   * caller does, they are redundant and this becomes the single dispatch input
   * — keep that collapse in mind rather than adding a fourth signal beside
   * them.
   */
  dispatchedQuantity?: number;
};

/**
 * Result of {@link calculateBookingLifecycleProgress}.
 *
 * The four bucket counts (`bookedCount`, `partialCount`, `checkedOutCount`,
 * `returnedCount`) are MUTUALLY EXCLUSIVE asset-level (or kit-unit-level)
 * counts — each asset contributes exactly one count to exactly one bucket.
 */
export type BookingLifecycleProgress = {
  /**
   * Total ITEMS counted (assets in asset mode; standalone assets + distinct
   * kits in unit mode). Equals `bookedCount + partialCount + checkedOutCount
   * + returnedCount`.
   */
  totalUnits: number;
  bookedCount: number;
  /**
   * Items mid-flight — only QUANTITY_TRACKED rows can land here (some units
   * out or some units returned, but not all). At COMPLETE/ARCHIVED this is
   * non-zero only for bookings closed while holding partially-returned rows.
   */
  partialCount: number;
  checkedOutCount: number;
  returnedCount: number;
  /** partial + checkedOut + returned — items that have left the Booked bucket. */
  checkoutProgressCount: number;
  checkoutProgressPercentage: number;
  /** returned only. */
  checkinProgressCount: number;
  checkinProgressPercentage: number;
  hasPartialCheckouts: boolean;
  hasPartialCheckins: boolean;
  /**
   * True while any asset, kit members included, still has to go out. Read
   * this, not `bookedCount`, to decide whether check-out is still on offer: in
   * unit mode a kit counts once, so a kit that reads Partial can still hold a
   * member that never left.
   */
  hasItemsToCheckOut: boolean;
  countMode: "assets" | "units";
};

/**
 * Says how much a check-in brought back, for its success message.
 *
 * Counts each asset once (each individual asset and each pool, however many
 * slices it returned on) and adds the units when they differ, so a camera and
 * two battery units read "2 assets (3 units)".
 *
 * @param args.assetCount - Distinct assets checked in, each pool once
 * @param args.unitCount - One per individual asset plus every pool unit
 * @returns The count phrase, e.g. "1 asset" or "2 assets (3 units)"
 */
export function describeCheckedInCount({
  assetCount,
  unitCount,
}: {
  assetCount: number;
  unitCount: number;
}): string {
  const assets = `${assetCount} asset${assetCount === 1 ? "" : "s"}`;
  if (unitCount === assetCount) return assets;
  return `${assets} (${unitCount} unit${unitCount === 1 ? "" : "s"})`;
}

/**
 * Compute the four lifecycle buckets (Booked / Partial / Checked out /
 * Returned) for a booking, backing the segmented progress bar on the booking
 * detail page. Every asset (or kit-unit) contributes exactly ONE count to
 * exactly ONE bucket — there is no per-row unit splitting.
 *
 * Bucket priority chain (top wins) for a single asset:
 * 1. **Returned**:
 *    - INDIVIDUAL: present in `checkedInAssetIds`.
 *    - QUANTITY_TRACKED: `dispositionedQuantity >= bookedQuantity` (every
 *      booked unit has been returned/consumed/lost/damaged).
 * 2. **Checked out** (fully out):
 *    - INDIVIDUAL: `status === CHECKED_OUT`.
 *    - QUANTITY_TRACKED: `checkedOutQuantity >= bookedQuantity` AND
 *      `dispositionedQuantity === 0` (every unit out, none back).
 * 3. **Partial** (QT only, INDIVIDUAL can never land here):
 *    - QUANTITY_TRACKED with `0 < checkedOutQuantity < bookedQuantity` OR
 *      `0 < dispositionedQuantity < bookedQuantity` (mid-flight: some units
 *      out but not all, or some back but not all). A pool with every unit out
 *      and some back is Partial, as its row badge says.
 * 4. **Booked**: anything else (reserved, nothing out yet).
 *
 * In unit mode (`countKitsAsSingleUnit`), each standalone asset is one item
 * and each distinct kit is one item bucketed by its member labels:
 * - If ANY member is Partial → the kit is Partial.
 * - Else if all members share a single label → that label.
 * - Else (members disagree across Booked/CheckedOut/Returned) → Booked.
 *
 * For COMPLETE/ARCHIVED bookings the two asset types part ways:
 * - INDIVIDUAL: every dispatched asset is Returned, whatever its return
 *   marker says. The status is the record: a booking reaches COMPLETE only
 *   through a check-in that reconciles every dispatched INDIVIDUAL slice, and
 *   ARCHIVED only from COMPLETE or from a reservation nothing left on (see
 *   `archivedWithoutCheckin` below). The asset rows and the check-in receipt
 *   (`buildCheckinReceipt`) apply the same rule.
 * - QUANTITY_TRACKED: Returned only when recorded dispositions cover the
 *   dispatched units. A booking can close with units pending, so a row still
 *   holding some reads Partial (some back) or Checked out (none back).
 *
 * Either way a row the records show never left stays Booked: the status
 * settles returns, not departures. With no slice markers and no check-out
 * session at all (`hasCheckoutSessions` false), nothing says which rows left,
 * so every row counts as dispatched and reads Returned (legacy data from
 * before the markers). A booking with sessions and no departed slice checked
 * out by scan, so its rows stay Booked.
 *
 * For pre-checkout bookings (DRAFT/RESERVED/CANCELLED, and an ARCHIVED booking
 * flagged `archivedWithoutCheckin`) no checkout has happened
 * in THIS booking — only ONGOING/OVERDUE own a live checkout — so every unit is
 * forced into the Booked bucket. This prevents the global asset `status` (which
 * may be CHECKED_OUT because the asset is out in a DIFFERENT booking — e.g.
 * after duplicating an ongoing booking, or reserving an asset that's checked out
 * elsewhere for a future window) from leaking into this booking's progress bar.
 *
 * @returns bucket counts (Booked / Partial / CheckedOut / Returned),
 *   checkout/check-in progress counts + percentages, and convenience flags.
 */
export function calculateBookingLifecycleProgress({
  bookingAssets,
  checkedInAssetIds,
  checkedOutAssetIds = [],
  hasCheckoutSessions = false,
  bookingStatus,
  archivedWithoutCheckin = false,
  countKitsAsSingleUnit = false,
}: {
  bookingAssets: LifecycleAsset[];
  checkedInAssetIds: string[];
  /**
   * Asset ids that were ACTUALLY checked out in this booking: those with a
   * slice that left. Used in the COMPLETE/ARCHIVED branch to avoid marking
   * never-checked-out assets as "Returned". An EMPTY array on a booking with
   * no check-out sessions means the booking went out all at once and every
   * asset was checked out; see `hasCheckoutSessions`.
   */
  checkedOutAssetIds?: string[];
  /**
   * Whether the booking has any progressive check-out session
   * (`PartialBookingCheckout` row), counted before any filtering. Sessions
   * outlive the slices they sent out, so `checkedOutAssetIds` can be empty on
   * a booking that did check out by scan (the scanned item was removed
   * since). An empty list reads as "all at once" only when this is false.
   */
  hasCheckoutSessions?: boolean;
  bookingStatus?: BookingStatus;
  /**
   * `Booking.archivedWithoutCheckin`: the booking was archived straight from
   * RESERVED, so nothing on it ever left. It carries no slice markers, which
   * would otherwise read as legacy data and collapse every row to Returned.
   */
  archivedWithoutCheckin?: boolean;
  countKitsAsSingleUnit?: boolean;
}): BookingLifecycleProgress {
  const countMode = countKitsAsSingleUnit ? "units" : "assets";
  const checkedInSet = new Set(checkedInAssetIds);
  const isFinal =
    bookingStatus === BookingStatus.COMPLETE ||
    bookingStatus === BookingStatus.ARCHIVED;
  // Only ONGOING/OVERDUE bookings own a live checkout, so only there is an
  // asset's global `status === CHECKED_OUT` attributable to THIS booking
  // (conflict detection guarantees an asset can't be live-checked-out in two
  // overlapping bookings). Every pre-checkout state — DRAFT, RESERVED, CANCELLED
  // — has never had any of its own assets checked out: progressive checkout's
  // first scan already flips RESERVED → ONGOING, and a cancelled booking has
  // released its assets. Their assets may still read CHECKED_OUT because they're
  // physically out in a DIFFERENT booking (e.g. after duplicating an ongoing
  // booking into a fresh DRAFT, or reserving an asset for a future window while
  // it's checked out elsewhere now). Force every unit to Booked so cross-booking
  // status never leaks into this booking's progress bar. A reservation archived
  // without ever going out belongs here too. (Other COMPLETE/ARCHIVED bookings
  // are handled below via the slice markers and `checkedOutAssetIds`, not live
  // status.)
  const isPreCheckout =
    bookingStatus === BookingStatus.DRAFT ||
    bookingStatus === BookingStatus.RESERVED ||
    bookingStatus === BookingStatus.CANCELLED ||
    (bookingStatus === BookingStatus.ARCHIVED && archivedWithoutCheckin);

  // The booking went out all at once when nothing records a departure: no
  // asset with a departed slice and no check-out session. An empty asset list
  // alone does not say so, because a booking checked out by scan can have
  // lost every slice that left.
  const wasAllAtOnceCheckout =
    checkedOutAssetIds.length === 0 && !hasCheckoutSessions;
  // An asset "was actually checked out" iff it is listed, or the booking went
  // out all at once.
  const checkedOutSet = new Set(checkedOutAssetIds);
  const wasCheckedOut = (id: string) =>
    wasAllAtOnceCheckout || checkedOutSet.has(id);

  /** Mutually-exclusive bucket label for a single asset (or kit-unit). */
  type Bucket = "booked" | "partial" | "checkedOut" | "returned";

  /**
   * INDIVIDUAL-asset bucket label. Only three buckets are reachable — an
   * individual asset is never `partial` (it is one indivisible unit).
   */
  const individualBucketOf = (
    a: LifecycleAsset
  ): Exclude<Bucket, "partial"> => {
    if (isFinal) {
      // The status is the record. A booking reaches COMPLETE only through a
      // check-in that reconciles every dispatched INDIVIDUAL slice, and
      // ARCHIVED only from COMPLETE or from a reservation nothing left on. So
      // every item that left came back, whatever its return marker says,
      // which is how the asset rows and the check-in receipt read it too.
      // The status settles returns, never departures: an asset the records
      // show did not leave stays Booked.
      const reconciled = (a.sliceCheckedIn ?? false) || checkedInSet.has(a.id);
      // Dispatch truth: the slice marker when the caller supplied it,
      // otherwise session records with the empty-set-means-all-at-once
      // convention.
      const dispatched = a.sliceCheckedOut ?? wasCheckedOut(a.id);
      return reconciled || dispatched ? "returned" : "booked";
    }
    if (a.status === AssetStatus.CHECKED_OUT) return "checkedOut";
    if (checkedInSet.has(a.id)) return "returned";
    return "booked";
  };

  /**
   * QUANTITY_TRACKED-asset bucket label. The priority chain on (B, C, D)
   * collapses one row to one of the four labels — no per-unit splitting.
   *
   * - B = bookedQuantity, C = checkedOutQuantity, D = dispositionedQuantity
   * - Returned:    D >= B (every booked unit accounted for as returned/etc.)
   * - CheckedOut:  C >= B AND D === 0  (every unit out, none back yet)
   * - Partial:     0 < C < B  OR  0 < D < B  (mid-flight: some units out, or
   *                some back, including every unit out with some back)
   * - Booked:      everything else (nothing out, nothing returned)
   *
   * At COMPLETE/ARCHIVED the row is judged against its dispatched units, not
   * its booked ones: Returned once dispositions cover them, otherwise Partial
   * or CheckedOut; rows that never went out stay Booked.
   *
   * QUICK-CHECKOUT CAVEAT: `checkedOutQuantity` (C) is sourced ONLY from
   * `PartialBookingCheckout` rows (progressive checkout). A quick / all-at-once
   * checkout writes NO such rows, so C stays 0 even though every booked unit is
   * physically out. Relying on C alone would mis-bucket such a row as Booked.
   * The reliable "all-at-once happened" signal is `wasAllAtOnceCheckout` (no
   * departed asset and no check-out session), a PER-BOOKING signal. We do
   * NOT use the asset's global `status`: a QUANTITY_TRACKED asset shared across
   * overlapping bookings can read CHECKED_OUT because of a DIFFERENT booking
   * (conflict detection only bars INDIVIDUAL assets from overlapping). We also
   * do NOT use asset-level `wasCheckedOut` for the per-row math — it would
   * over-mark a never-scanned slice of a multi-slice QT asset once ANY sibling
   * slice was checked out.
   */
  const qtyBucketOf = (a: LifecycleAsset): Bucket => {
    const B = Math.max(0, a.bookedQuantity ?? 0);
    let C = Math.max(0, a.checkedOutQuantity ?? 0);
    const D = Math.max(0, a.dispositionedQuantity ?? 0);
    // Quick checkout: a checkout that recorded no per-unit sessions still put
    // this row's booked units out — signalled by the caller-computed
    // `dispatchedQuantity` when provided, per row by the slice marker (the
    // button checkout stamps `checkedOutAt` but writes no session rows), or
    // booking-wide by the empty-records convention when no slice info was
    // supplied. Only ever raises C toward the dispatched count, so
    // progressive partial counts are untouched.
    if (!isFinal && D === 0 && C < B) {
      const dispatchedNow =
        a.dispatchedQuantity !== undefined
          ? Math.min(a.dispatchedQuantity, B)
          : a.sliceCheckedOut === true || wasAllAtOnceCheckout
          ? B
          : C;
      if (dispatchedNow > C) C = dispatchedNow;
    }
    if (isFinal) {
      // Dispatched units for this row: the caller-computed per-slice count
      // when provided; otherwise the session counter when units were
      // recorded, otherwise the whole row if its slice was stamped (an
      // all-at-once stamp dispatches the full slice). Never-dispatched rows
      // stay Booked.
      const dispatchedUnits =
        a.dispatchedQuantity !== undefined
          ? Math.min(a.dispatchedQuantity, B)
          : C > 0
          ? Math.min(C, B)
          : a.sliceCheckedOut === true
          ? B
          : 0;
      if (dispatchedUnits === 0) {
        // No per-row dispatch evidence. Pure legacy data (no records
        // anywhere) keeps the old collapse to Returned.
        return wasAllAtOnceCheckout && a.sliceCheckedOut === undefined
          ? "returned"
          : "booked";
      }
      // Recorded dispositions covering the dispatch → Returned. Otherwise
      // the row still holds unreturned dispatched units, and a closed
      // booking must show them: Partial when some units came back on
      // record, Checked out when none did.
      if (D >= dispatchedUnits) return "returned";
      return D > 0 ? "partial" : "checkedOut";
    }
    if (B > 0 && D >= B) return "returned";
    if (B > 0 && C >= B && D === 0) return "checkedOut";
    if ((C > 0 && C < B) || (D > 0 && D < B)) return "partial";
    return "booked";
  };

  /** Dispatch by asset type to the correct single-label resolver. */
  const bucketOf = (a: LifecycleAsset): Bucket => {
    if (a.assetType === AssetType.QUANTITY_TRACKED) return qtyBucketOf(a);
    return individualBucketOf(a);
  };

  // Pre-checkout bookings (DRAFT/RESERVED/CANCELLED, or archived without
  // check-in): force every unit to Booked, ignoring the global asset status that may belong to another
  // booking. Every other status goes through `bucketOf`, whose two resolvers
  // each handle COMPLETE/ARCHIVED themselves.
  const resolveBucket = isPreCheckout ? (): "booked" => "booked" : bucketOf;

  let booked = 0;
  let partial = 0;
  let checkedOut = 0;
  let returned = 0;

  /** Increment the running totals from a single bucket label. */
  const tally = (bucket: Bucket) => {
    if (bucket === "booked") booked += 1;
    else if (bucket === "partial") partial += 1;
    else if (bucket === "checkedOut") checkedOut += 1;
    else returned += 1;
  };

  if (!countKitsAsSingleUnit) {
    for (const a of bookingAssets) tally(resolveBucket(a));
  } else {
    // Standalone rows always bucket per-asset (no kit collapse to consider).
    for (const a of bookingAssets.filter((x) => x.kitId === null)) {
      tally(resolveBucket(a));
    }
    const kitGroups = new Map<string, LifecycleAsset[]>();
    for (const a of bookingAssets) {
      if (a.kitId === null) continue;
      const g = kitGroups.get(a.kitId);
      if (g) g.push(a);
      else kitGroups.set(a.kitId, [a]);
    }
    for (const group of kitGroups.values()) {
      const buckets = new Set(group.map(resolveBucket));
      // Any partial member promotes the whole kit to Partial — a kit with a
      // mid-flight QT member is itself mid-flight regardless of its peers.
      if (buckets.has("partial")) {
        tally("partial");
        continue;
      }
      // All members agree → that label collapses for the kit-unit.
      if (buckets.size === 1) {
        tally([...buckets][0]);
        continue;
      }
      // Members disagree across the remaining (non-partial) labels → Booked.
      tally("booked");
    }
  }

  const hasItemsToCheckOut = bookingAssets.some(
    (a) => resolveBucket(a) === "booked"
  );

  // `totalUnits` is the number of ITEMS counted (assets in asset mode,
  // standalone assets + distinct kits in unit mode) — NOT a sum of physical
  // unit quantities. Each item contributes exactly one count to one bucket.
  const totalUnits = booked + partial + checkedOut + returned;

  if (isFinal) {
    // At COMPLETE/ARCHIVED most bookings emit only Booked/Returned, but a
    // quantity-tracked row closed with units still out keeps them in the
    // Checked-out/Partial buckets deliberately. Progress is derived from the
    // actual split, never hard-coded to 100%.
    const checkoutProgressCount = partial + checkedOut + returned;
    const pctFinal = (n: number) =>
      totalUnits > 0 ? Math.round((n / totalUnits) * 100) : 0;

    return {
      totalUnits,
      bookedCount: booked,
      partialCount: partial,
      checkedOutCount: checkedOut,
      returnedCount: returned,
      checkoutProgressCount,
      checkoutProgressPercentage: pctFinal(checkoutProgressCount),
      checkinProgressCount: returned,
      checkinProgressPercentage: pctFinal(returned),
      hasPartialCheckouts: checkoutProgressCount > 0,
      hasItemsToCheckOut,
      hasPartialCheckins: returned > 0,
      countMode,
    };
  }

  const checkoutProgressCount = partial + checkedOut + returned;
  const pct = (n: number) =>
    totalUnits > 0 ? Math.round((n / totalUnits) * 100) : 0;

  return {
    totalUnits,
    bookedCount: booked,
    partialCount: partial,
    checkedOutCount: checkedOut,
    returnedCount: returned,
    checkoutProgressCount,
    checkoutProgressPercentage: pct(checkoutProgressCount),
    checkinProgressCount: returned,
    checkinProgressPercentage: pct(returned),
    hasPartialCheckouts: checkoutProgressCount > 0,
    hasItemsToCheckOut,
    hasPartialCheckins: returned > 0,
    countMode,
  };
}

/**
 * Determines if a booking page should redirect to apply appropriate status filters
 * Handles smart status param management for better UX
 */
export function getBookingStatusRedirect({
  bookingId,
  booking,
  currentStatusParam,
  isMainBookingPage,
}: {
  bookingId: string;
  booking: Pick<Booking, "id" | "status"> & {
    bookingAssets: { asset: Pick<Asset, "status"> }[];
  };
  currentStatusParam: string | null;
  isMainBookingPage: boolean;
}) {
  if (!isMainBookingPage) {
    return null;
  }

  // Case 1: ONGOING/OVERDUE booking with no status param
  // -> Redirect to CHECKED_OUT if there are assets to show
  if (!currentStatusParam && ["ONGOING", "OVERDUE"].includes(booking.status)) {
    const hasCheckedOutAssets = booking.bookingAssets.some(
      (ba) => ba.asset.status === AssetStatus.CHECKED_OUT
    );

    if (hasCheckedOutAssets) {
      return redirect(
        `/bookings/${bookingId}?status=${AssetStatus.CHECKED_OUT}`
      );
    }
    // If no CHECKED_OUT assets, let it show all assets (no redirect needed)
  }

  // Case 2: COMPLETE booking with CHECKED_OUT status param
  // -> Redirect to clean URL since CHECKED_OUT filter doesn't make sense anymore
  if (
    currentStatusParam === AssetStatus.CHECKED_OUT &&
    booking.status === BookingStatus.COMPLETE
  ) {
    return redirect(`/bookings/${bookingId}`);
  }

  // Case 3: All other cases - no redirect needed
  return null;
}

/**
 * Creates standardized booking conflict query conditions for the
 * `asset.bookingAssets` pivot relation. The conditions filter through
 * `BookingAsset` to the related `Booking`, matching the explicit M2M
 * schema (`BookingAsset { booking, asset, quantity }`).
 *
 * Previously this returned `Prisma.Asset$bookingsArgs` for the implicit
 * M2M. Now it returns `Prisma.Asset$bookingAssetsArgs` with the booking
 * conditions nested under `booking: { ... }`.
 */
export function createBookingConflictConditions({
  currentBookingId,
  fromDate,
  toDate,
  includeCurrentBooking = false,
}: {
  currentBookingId: string;
  fromDate?: Date | string | null;
  toDate?: Date | string | null;
  includeCurrentBooking?: boolean;
}): Prisma.Asset$bookingAssetsArgs {
  /** Booking-level where clause for date-overlap & status filtering */
  const bookingWhere: Prisma.BookingWhereInput =
    fromDate && toDate
      ? {
          OR: [
            // Rule 1: RESERVED bookings always conflict
            {
              status: BookingStatus.RESERVED,
              ...(includeCurrentBooking
                ? {}
                : { id: { not: currentBookingId } }),
              OR: [
                {
                  from: { lte: toDate },
                  to: { gte: fromDate },
                },
                {
                  from: { gte: fromDate },
                  to: { lte: toDate },
                },
              ],
            },
            // Rule 2: ONGOING/OVERDUE bookings (filtered by asset status in helpers)
            {
              status: { in: [BookingStatus.ONGOING, BookingStatus.OVERDUE] },
              ...(includeCurrentBooking
                ? {}
                : { id: { not: currentBookingId } }),
              OR: [
                {
                  from: { lte: toDate },
                  to: { gte: fromDate },
                },
                {
                  from: { gte: fromDate },
                  to: { lte: toDate },
                },
              ],
            },
          ],
        }
      : {};

  return {
    where: {
      booking: bookingWhere,
    },
    select: {
      id: true,
      quantity: true,
      booking: {
        select: { id: true, status: true, name: true },
      },
    },
  };
}

/**
 * Matches a kit-driven slice that is still out on another OVERDUE booking,
 * whatever that booking's dates.
 *
 * An overdue kit has no known return date, so it holds the kit for every
 * window, not only the one its stale `to` happens to overlap. Date overlap
 * (`createBookingConflictConditions`) cannot see it once the due date has
 * passed. Pair this with that window, ORed at the `BookingAsset` level, wherever
 * a kit's own slices decide whether another booking holds it. Quantity
 * availability applies the same rule to OVERDUE reservations
 * (`buildActiveBookingWhere`).
 *
 * Scoped to kit-driven slices on purpose: whether an overdue INDIVIDUAL or
 * standalone asset blocks other bookings is decided by the asset rules.
 *
 * @param args.currentBookingId - The booking being judged; its own slices never hold
 * @param args.organizationId - Scopes the booking; omit where the caller is
 *   already scoped through an org-scoped parent
 * @returns A `BookingAssetWhereInput` for still-out overdue kit slices
 */
export function stillOutOnOverdueKitSlice({
  currentBookingId,
  organizationId,
}: {
  currentBookingId: string;
  organizationId?: string;
}): Prisma.BookingAssetWhereInput {
  return {
    // Kit-driven only. Callers place this directly under an asset's
    // `bookingAssets`, so without it a member's overdue standalone slice would
    // reach the asset rules, which stay date-windowed.
    assetKitId: { not: null },
    checkedOutAt: { not: null },
    checkedInAt: null,
    booking: {
      ...(organizationId ? { organizationId } : {}),
      status: BookingStatus.OVERDUE,
      id: { not: currentBookingId },
    },
  };
}

/**
 * Normalizes BookingAsset pivot records into a flat asset array
 * with bonus booking quantity info. Used at the boundary between
 * the service layer and UI components for backward compatibility.
 */
export function normalizeBookingAssets<
  T extends { asset: Record<string, unknown>; quantity: number; id: string },
>(bookingAssets: T[]) {
  return bookingAssets.map((ba) => ({
    ...ba.asset,
    bookingQuantity: ba.quantity,
    bookingAssetId: ba.id,
  }));
}

/**
 * Booking statuses in which the booking is a CLOSED record.
 *
 * A closed booking is history: its assets have been returned (COMPLETE), the
 * reservation was called off (CANCELLED), or it has been filed away
 * (ARCHIVED). Nothing about it may change afterwards, or the audit trail stops
 * describing what actually happened.
 *
 * This is the same set `canUserRemoveBookingAssets` treats as closed and the
 * inverse of `ADDABLE_BOOKING_STATUSES` — kept in one place so the server-side
 * assertions below cannot drift from the client-side affordances.
 *
 * @see {@link file://./../../utils/bookings.ts} `canUserRemoveBookingAssets`
 * @see {@link file://./constants.ts} `ADDABLE_BOOKING_STATUSES`
 */
export const CLOSED_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.COMPLETE,
  BookingStatus.ARCHIVED,
  BookingStatus.CANCELLED,
];

/**
 * Statuses in which a booking is physically in flight — its assets are out
 * with a custodian right now. Only these can be checked back in.
 */
export const IN_FLIGHT_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.ONGOING,
  BookingStatus.OVERDUE,
];

/**
 * Refuses a mutation against a booking that is already closed.
 *
 * Call this from the SERVICE layer, inside the same transaction as the write,
 * reading the status from a row loaded in that transaction. Routes checking
 * the status themselves is not equivalent, for two reasons:
 *
 * 1. A route that forgets is simply unguarded, and a loader's rule only
 *    decides what to render: a direct POST skips it.
 * 2. A route that checks before calling the service leaves a window open. The
 *    four `updateBookingAssets` callers all validated the status, but each did
 *    so in a read of its own — so a booking completed in between was still
 *    written to. Reading inside the write's transaction closes that window by
 *    construction rather than by narrowing it.
 *
 * @param status - The booking's current status, read inside the transaction
 * @param operation - Verb phrase for the message, e.g. "add items to"
 * @param bookingId - Included in `additionalData` for debugging
 * @throws {ShelfError} 400 when the booking is COMPLETE, ARCHIVED or CANCELLED
 */
export function assertBookingIsOpen({
  status,
  operation,
  bookingId,
}: {
  status: BookingStatus;
  operation: string;
  bookingId: Booking["id"];
}): void {
  if (CLOSED_BOOKING_STATUSES.includes(status)) {
    throw new ShelfError({
      cause: null,
      message: `You cannot ${operation} a booking that is ${status.toLowerCase()}. Completed, archived and cancelled bookings are closed records and can no longer be changed.`,
      additionalData: { bookingId, status },
      label,
      status: 400,
      // User-input class, not a server fault: a stale tab whose booking was
      // completed elsewhere lands here legitimately.
      shouldBeCaptured: false,
    });
  }
}

/**
 * Refuses a checkout of a reservation request that has not been approved.
 *
 * Same doctrine as {@link assertBookingIsOpen}: the guard lives in the
 * SERVICE layer so every entry point (web dialog, the three mobile checkout
 * routes, a stale tab, a direct POST) hits it, instead of relying on which
 * buttons a UI chose to render.
 *
 * @throws {ShelfError} 400 when the booking is pending approval
 */
export function assertBookingIsApproved({
  status,
  approvedAt,
  requireBookingApproval,
  bookingId,
}: {
  status: BookingStatus;
  approvedAt: Date | null;
  requireBookingApproval: boolean;
  bookingId: Booking["id"];
}): void {
  if (
    isBookingPendingApproval({ status, approvedAt, requireBookingApproval })
  ) {
    throw new ShelfError({
      cause: null,
      title: "Approval required",
      message:
        "This booking request has not been approved yet. Approve the request first, then check it out. Only an owner, administrator or manager can approve it.",
      additionalData: { bookingId, status },
      label,
      status: 400,
      // Business-rule refusal, not a server fault: approving and checking out
      // are two steps for everyone, and the UI offers Approve instead of
      // check-out, so this fires on stale tabs and direct calls.
      shouldBeCaptured: false,
    });
  }
}

/**
 * Refuses a check-in against a booking that was never checked out.
 *
 * `checkinBooking` writes `status: COMPLETE` unconditionally, so without this
 * a direct POST against a DRAFT or RESERVED booking marked it COMPLETE while
 * checking in nothing — the asset filter drops every asset that is not
 * CHECKED_OUT, which for those statuses is all of them. The result is a
 * booking that reads as finished but never happened.
 *
 * @param status - The booking's current status, read inside the transaction
 * @param bookingId - Included in `additionalData` for debugging
 * @throws {ShelfError} 400 unless the booking is ONGOING or OVERDUE
 */
export function assertBookingIsCheckinable({
  status,
  bookingId,
}: {
  status: BookingStatus;
  bookingId: Booking["id"];
}): void {
  if (!IN_FLIGHT_BOOKING_STATUSES.includes(status)) {
    throw new ShelfError({
      cause: null,
      message: `You cannot check in a booking that is ${status.toLowerCase()}. Only ongoing or overdue bookings — the ones whose assets are actually out — can be checked in.`,
      additionalData: { bookingId, status },
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }
}

/**
 * The only capability {@link lockBookingForStatusCheck} needs from a client.
 *
 * Structural rather than `any`: the extended Prisma client has no exported
 * interactive-transaction type, but the helper does not need one — it issues a
 * single tagged-template raw query. Naming just that keeps the compiler able to
 * reject anything that is not a query-capable client, which `any` cannot do.
 *
 * `unknown[]` for the interpolated values: they are bound as parameters, so
 * their static types are irrelevant here, and `unknown` does not silently
 * accept a value the caller meant to narrow.
 */
type RawQueryClient = {
  $queryRaw<T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T>;
};

/**
 * Takes a row-level lock on a booking, then returns its status.
 *
 * **Must be called inside a `db.$transaction()` interactive transaction**, and
 * before any write that depends on the booking still being in a given status.
 *
 * A plain `SELECT` inside a transaction is NOT enough. Under PostgreSQL's
 * default READ COMMITTED isolation it takes no lock, so a concurrent check-in,
 * archive or cancellation can commit between the read and the write and this
 * transaction still succeeds — mutating a booking that is closed by the time
 * it commits. Reading inside the transaction narrows that window; only the
 * lock closes it.
 *
 * The predicate is **org-scoped**, matching `lockAssetForQuantityUpdate`: a
 * caller passing a foreign-org booking id matches zero rows, so it takes no
 * lock and learns nothing about whether the id exists. Locking on `id` alone
 * would hand an attacker a cross-tenant lock oracle and a contention vector.
 *
 * @param tx - Prisma interactive transaction client
 * @param bookingId - Booking to lock
 * @param organizationId - Caller's validated organization; scopes the lock
 * @returns The locked booking's current status
 * @throws {ShelfError} 404 when the booking is missing or cross-org
 * @see {@link file://./../consumption-log/quantity-lock.server.ts} the asset equivalent
 */
export async function lockBookingForStatusCheck(
  tx: RawQueryClient,
  bookingId: Booking["id"],
  organizationId: Booking["organizationId"]
): Promise<BookingStatus> {
  // `Booking.status` carries no `@map`, so the Prisma field name IS the column
  // name here — checked against the schema, per the raw-SQL rule.
  const rows = await tx.$queryRaw<{ status: BookingStatus }[]>`
    SELECT status FROM "Booking" WHERE id = ${bookingId} AND "organizationId" = ${organizationId} FOR UPDATE
  `;

  if (!rows || rows.length === 0) {
    throw new ShelfError({
      cause: null,
      message: "Booking not found",
      additionalData: { bookingId, organizationId },
      label,
      status: 404,
    });
  }

  return rows[0].status;
}

/** A booking row as the locked write-rule reads return it. */
type LockedBookingWriteRow = {
  status: BookingStatus;
  creatorId: Booking["creatorId"];
  custodianUserId: Booking["custodianUserId"];
  /** The user linked to the custodian team member, `null` when none is. */
  custodianTeamMemberUserId?: string | null;
};

/**
 * Shapes a locked row for `canWriteBooking`, which takes the team-member
 * custody link as a relation.
 */
function toWriteRuleBooking(row: LockedBookingWriteRow) {
  return {
    status: row.status,
    creatorId: row.creatorId,
    custodianUserId: row.custodianUserId,
    custodianTeamMember: row.custodianTeamMemberUserId
      ? { userId: row.custodianTeamMemberUserId }
      : null,
  };
}

/**
 * Takes the same row-level lock as {@link lockBookingForStatusCheck}, then
 * returns the booking's status together with its live window.
 *
 * Use it when a write depends on the window as well as the status (a
 * check-out that admits or dispatches pool sources over the booking's
 * dates): read in the same locked statement, the window cannot be moved by a
 * concurrent extension or check-out between the read and the write. Same
 * transaction requirement and org scoping as the status-only lock.
 *
 * @param tx - Prisma interactive transaction client
 * @param bookingId - Booking to lock
 * @param organizationId - Caller's validated organization; scopes the lock
 * @returns The locked booking's current status, `from` and `to`
 * @throws {ShelfError} 404 when the booking is missing or cross-org
 */
export async function lockBookingWithWindow(
  tx: RawQueryClient,
  bookingId: Booking["id"],
  organizationId: Booking["organizationId"]
): Promise<{ status: BookingStatus; from: Date; to: Date }> {
  // `status`, `from` and `to` carry no `@map`, so the Prisma field names ARE
  // the column names; `from` and `to` are quoted because both are SQL keywords.
  const rows = await tx.$queryRaw<
    { status: BookingStatus; from: Date; to: Date }[]
  >`
    SELECT status, "from", "to" FROM "Booking" WHERE id = ${bookingId} AND "organizationId" = ${organizationId} FOR UPDATE
  `;

  if (!rows || rows.length === 0) {
    throw new ShelfError({
      cause: null,
      message: "Booking not found",
      additionalData: { bookingId, organizationId },
      label,
      status: 404,
    });
  }

  const [row] = rows;
  return { status: row.status, from: row.from, to: row.to };
}

/**
 * Refuses a write the caller may not make, decided under the booking row lock.
 *
 * Routes check the write rule (`canWriteBooking`: someone else's draft is out
 * of reach for every role, and a member without `bookings.writeAll` must hold
 * the booking through the user custody link, or have created it and still see
 * it) on a read taken before their write transaction opens. Both halves can
 * change before the write: `revertBookingToDraft` moves RESERVED back to
 * DRAFT, and an edit can hand the booking to another custodian. So a service
 * that writes to a booking a member chose by id re-reads status, creator and
 * both custody links here, under `FOR UPDATE`, inside its own transaction, and
 * asks the same rule again. The booking row stays locked until commit, so its
 * status, creator and custodians cannot change before the write lands. The
 * team member row is read through the join but not locked: unlinking that
 * member's user in the same instant is not seen, which only matters for a
 * creator who holds the booking through the team-member link.
 *
 * A missing or cross-org booking is left to the caller's own not-found
 * handling: this only refuses a booking the caller may not write.
 *
 * **Must be called inside a `db.$transaction()` interactive transaction**,
 * before the writes it protects.
 *
 * @param tx - Prisma interactive transaction client
 * @param args.bookingId - The booking about to be written
 * @param args.organizationId - Caller's validated organization; scopes the lock
 * @param args.userId - The member making the change
 * @param args.access - The member's access (`bookings.writeAll` decides
 *   whether ownership is required)
 * @throws {ShelfError} 403 when the locked booking is a draft someone else
 *   created, or one the caller neither created nor holds
 */
export async function assertCanWriteBookingUnderLock(
  tx: RawQueryClient,
  {
    bookingId,
    organizationId,
    userId,
    access,
  }: {
    bookingId: Booking["id"];
    organizationId: Booking["organizationId"];
    userId: User["id"];
    access: Pick<RoleAccess, "bookings">;
  }
): Promise<void> {
  // None of these columns carries a `@map`, so the Prisma field names ARE the
  // column names here, checked against the schema per the raw-SQL rule. The
  // lock covers the booking row only (`FOR UPDATE OF b`): Postgres refuses a
  // lock on the nullable side of an outer join.
  const rows = await tx.$queryRaw<LockedBookingWriteRow[]>`
    SELECT b.status, b."creatorId", b."custodianUserId", tm."userId" AS "custodianTeamMemberUserId"
    FROM "Booking" b
    LEFT JOIN "TeamMember" tm ON tm.id = b."custodianTeamMemberId"
    WHERE b.id = ${bookingId} AND b."organizationId" = ${organizationId}
    FOR UPDATE OF b
  `;

  const row = rows?.[0];
  if (!row) return;
  const booking = toWriteRuleBooking(row);
  if (canWriteBooking({ booking, userId, access })) {
    return;
  }

  throw new ShelfError({
    cause: null,
    title: "Not allowed",
    message: isOthersDraft({ booking, userId })
      ? "This booking is a draft someone else created."
      : "You can only change bookings you hold, or created and can still see.",
    additionalData: { bookingId, userId },
    label,
    status: 403,
    shouldBeCaptured: false,
  });
}

/**
 * Refuses a bulk write when any of its bookings is one the caller may not
 * write, decided under the bookings' row locks.
 *
 * The many-booking twin of {@link assertCanWriteBookingUnderLock}: a bulk
 * action scopes its selection by ownership on a read taken before its
 * transaction, and a booking can change hands (or go back to DRAFT) in
 * between. This re-reads status, creator and both custody links of every booking under
 * `FOR UPDATE`, in the same byte order as `lockBookingsForUpdate`, and asks
 * `canWriteBooking` for each. The whole action is refused when one fails, so
 * a partial bulk write never lands on a booking the caller no longer owns.
 *
 * Bookings that are missing or in another workspace are left to the caller.
 *
 * **Must be called inside a `db.$transaction()` interactive transaction**,
 * before the writes it protects.
 *
 * @param tx - Prisma interactive transaction client
 * @param args.bookingIds - The bookings about to be written
 * @param args.organizationId - Caller's validated organization; scopes the lock
 * @param args.userId - The member making the change
 * @param args.access - The member's access (`bookings.writeAll` decides
 *   whether ownership is required)
 * @throws {ShelfError} 403 when a locked booking is a draft someone else
 *   created, or one the caller neither created nor holds
 */
export async function assertCanWriteBookingsUnderLock(
  tx: RawQueryClient,
  {
    bookingIds,
    organizationId,
    userId,
    access,
  }: {
    bookingIds: Booking["id"][];
    organizationId: Booking["organizationId"];
    userId: User["id"];
    access: Pick<RoleAccess, "bookings">;
  }
): Promise<void> {
  const ids = [...new Set(bookingIds)].sort();
  if (ids.length === 0) return;

  // No `@map` on these columns: the Prisma field names are the column names.
  // Only the booking rows are locked (`FOR UPDATE OF b`), as in the
  // single-booking read.
  const rows = await tx.$queryRaw<
    (LockedBookingWriteRow & { id: Booking["id"] })[]
  >`
    SELECT b.id, b.status, b."creatorId", b."custodianUserId", tm."userId" AS "custodianTeamMemberUserId"
    FROM "Booking" b
    LEFT JOIN "TeamMember" tm ON tm.id = b."custodianTeamMemberId"
    WHERE b.id IN (${Prisma.join(
      ids
    )}) AND b."organizationId" = ${organizationId}
    ORDER BY b.id COLLATE "C"
    FOR UPDATE OF b
  `;

  const refused = (rows ?? []).filter(
    (row) =>
      !canWriteBooking({ booking: toWriteRuleBooking(row), userId, access })
  );
  if (refused.length === 0) return;

  throw new ShelfError({
    cause: null,
    title: "Not allowed",
    message: refused.every((booking) => isOthersDraft({ booking, userId }))
      ? "One of these bookings is a draft someone else created."
      : "You can only change bookings you hold, or created and can still see. Refresh the list and try again.",
    additionalData: { bookingIds: refused.map((b) => b.id), userId },
    label,
    status: 403,
    shouldBeCaptured: false,
  });
}

/**
 * Moves a booking's version (`updatedAt`) inside a transaction that changes
 * what the booking holds: its slices, booked amounts or model reservations.
 * An approver approves the version they saw (`readBookingRequestVersion`), so
 * a request that changed since must not match it.
 *
 * The write also takes the booking row lock, so call it first in the
 * transaction: the booking row is then locked before any asset, model or
 * reservation row, the order a check-out takes them in.
 *
 * Org-scoped like {@link lockBookingForStatusCheck}: a foreign booking id
 * matches no row and moves nothing.
 *
 * @param tx - The transaction changing the booking's contents
 * @param args.bookingId - The booking
 * @param args.organizationId - Its workspace
 */
export async function touchBookingVersion(
  tx: {
    booking: {
      updateMany: (args: {
        where: { id: string; organizationId: string };
        data: { updatedAt: Date };
      }) => Promise<unknown>;
    };
  },
  { bookingId, organizationId }: { bookingId: string; organizationId: string }
): Promise<void> {
  await tx.booking.updateMany({
    where: { id: bookingId, organizationId },
    data: { updatedAt: new Date() },
  });
}
