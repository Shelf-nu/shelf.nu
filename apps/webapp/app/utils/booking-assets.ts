import { AssetStatus, KitStatus } from "@prisma/client";
import type { PartialCheckinDetailsType } from "~/modules/booking/service.server";

/**
 * Minimal asset shape these booking-context helpers need: an `id` and a raw
 * `status` string. The index signature lets callers pass richer asset objects
 * (e.g. Prisma rows) without widening every call site.
 *
 * Pivot-derived callers (post `BookingAsset` pivot introduction): when iterating
 * a booking's `bookingAssets` relation, flatten each row to a denormalized
 * object before passing it here, e.g.:
 *
 * ```ts
 * const assetsList = booking.bookingAssets.map((ba) => ({
 *   ...ba.asset,
 *   bookingAssetId: ba.id,
 *   bookedQuantity: ba.quantity,
 *   kitId: ba.kitId ?? ba.asset.kitId ?? null,
 *   kit: ba.kit ?? ba.asset.kit ?? null,
 * }));
 * ```
 *
 * The flattened entries satisfy `AssetWithStatus` via `id`/`status` and the
 * pivot-only fields (`bookingAssetId`, `bookedQuantity`, etc.) ride along
 * through the open index signature — no type widening required.
 */
export type AssetWithStatus = {
  id: string;
  status: string;
  [key: string]: any;
};

/**
 * Minimal kit shape these helpers need: an `id`, a raw `status`, and optionally
 * its member assets (used to roll a kit's status up from its assets). The index
 * signature allows passing richer kit objects without widening call sites.
 */
export type KitWithStatus = {
  id: string;
  status: string;
  assets?: AssetWithStatus[];
  [key: string]: any;
};

/**
 * Booking-context status extensions beyond the raw Prisma `AssetStatus`:
 *
 * - `PARTIALLY_CHECKED_IN` — INDIVIDUAL-asset flow OR a fully-reconciled
 *   QUANTITY_TRACKED row (`dispositioned >= booked` for THIS row). Rendered
 *   as "Already checked in" (blue). Synthetic — only meaningful relative
 *   to a specific booking and never stored on the asset itself.
 * - `PARTIALLY_CHECKED_IN_QTY` — legacy Phase 3c label. Kept for callers
 *   that need the "Partially checked in" wording. Rendered amber.
 * - `PARTIALLY_CHECKED_OUT_QTY` — QUANTITY_TRACKED, this row has SOME
 *   units dispositioned but `remaining > 0`. Rendered as "Partially
 *   checked out" (violet) to emphasise that work is still outstanding.
 *   Booking rows use this in preference to `PARTIALLY_CHECKED_IN_QTY`
 *   so the user sees "still partly out" rather than "already partly in".
 * - `PARTIALLY_CHECKED_OUT_QTY_PENDING_RETURN` — QUANTITY_TRACKED, this row
 *   has had SOME units progressively checked out (`checkedOutQuantity > 0`)
 *   but NO units returned/consumed/lost/damaged yet
 *   (`dispositionedQuantity === 0`). Rendered as "Partially checked out"
 *   (amber) to mirror the legacy `PARTIALLY_CHECKED_IN_QTY` "action
 *   required" tone — the OUT-side equivalent. Distinct from
 *   `PARTIALLY_CHECKED_OUT_QTY` (violet, "returns underway") which fires
 *   once disposition has started.
 */
export type ExtendedAssetStatus =
  | AssetStatus
  | "PARTIALLY_CHECKED_IN"
  | "PARTIALLY_CHECKED_IN_QTY"
  | "PARTIALLY_CHECKED_OUT_QTY"
  | "PARTIALLY_CHECKED_OUT_QTY_PENDING_RETURN";

/**
 * Kit status as surfaced in a booking context: the persisted {@link KitStatus}
 * plus the synthetic `"PARTIALLY_CHECKED_IN"` state (all member assets checked
 * in while the booking is still active). Not stored on the kit itself.
 */
export type ExtendedKitStatus = KitStatus | "PARTIALLY_CHECKED_IN";

/**
 * Context-aware asset status resolver for booking operations.
 *
 * Determines the effective status of an asset within a booking context:
 * - INDIVIDUAL asset, partial check-in + booking ONGOING/OVERDUE → PARTIALLY_CHECKED_IN
 * - INDIVIDUAL asset, otherwise → raw `Asset.status`
 *
 * QUANTITY_TRACKED assets read as THIS booking's state, never the shared
 * pool's. The global `Asset.status` describes the whole pool: `CHECKED_OUT`
 * can come from a different active booking, and `IN_CUSTODY` only says that
 * some units sit with a team member. A booking row must not inherit either
 * signal from units it never took:
 * - DRAFT/RESERVED: the booking has taken nothing yet, so the row is
 *   `AVAILABLE` whatever the pool is doing elsewhere.
 * - Any status: `IN_CUSTODY` reads as `AVAILABLE`. Units in custody are
 *   outside the bookable pool, so they are never the units this row booked.
 * - `CHECKED_OUT` on an active or finished booking still falls through: it
 *   is the label for an all-at-once check-out, which writes no per-slice
 *   counters. The partial cases are decided upstream by
 *   {@link resolveBookingRowQtyState} before this fallback runs.
 */
export function getBookingContextAssetStatus(
  asset: AssetWithStatus,
  partialCheckinDetails: PartialCheckinDetailsType,
  bookingStatus: string
): ExtendedAssetStatus {
  // Check if asset is partially checked in within this booking context
  const hasPartialCheckin = Boolean(partialCheckinDetails[asset.id]);

  // Only show as PARTIALLY_CHECKED_IN for active bookings
  // For COMPLETE bookings, assets should show as its Real status
  if (
    hasPartialCheckin &&
    bookingStatus &&
    ["ONGOING", "OVERDUE"].includes(bookingStatus)
  ) {
    return "PARTIALLY_CHECKED_IN";
  }

  /**
   * QUANTITY_TRACKED: the per-row badge reflects *this* booking's state, not
   * the shared pool's. Before the booking starts nothing has left, so the row
   * is AVAILABLE. Once it runs, custody held by a team member is still not
   * this booking's business: those units were never bookable, so the row
   * stays AVAILABLE until the per-slice counters (resolved upstream) or an
   * all-at-once check-out (`CHECKED_OUT`) say otherwise.
   */
  const isQtyTracked = (asset as { type?: string }).type === "QUANTITY_TRACKED";
  if (isQtyTracked) {
    if (bookingStatus === "DRAFT" || bookingStatus === "RESERVED") {
      return AssetStatus.AVAILABLE;
    }
    if (asset.status === AssetStatus.IN_CUSTODY) {
      return AssetStatus.AVAILABLE;
    }
  }

  return asset.status as AssetStatus;
}

/**
 * Helper to check if asset is effectively checked out in booking context
 * Returns true if asset needs to be checked in (not partially checked in)
 */
export function isAssetCheckedOutInBooking(
  asset: AssetWithStatus,
  partialCheckinDetails: PartialCheckinDetailsType,
  bookingStatus: string
): boolean {
  const contextStatus = getBookingContextAssetStatus(
    asset,
    partialCheckinDetails,
    bookingStatus
  );
  return contextStatus === AssetStatus.CHECKED_OUT;
}

/**
 * Minimal shape of a raw `selectedBulkItemsAtom` entry that the booking bulk
 * helpers branch on. The atom holds a mix of paginated wrappers, kit entries,
 * and asset rows; every field is optional because which ones are present
 * depends on the entry kind, so an open index signature is the honest type.
 */
export type SelectedBookingItem = {
  [key: string]: any;
};

/**
 * Whether a selected asset is eligible to be CHECKED IN within this booking.
 *
 * An asset can be checked in only when it is effectively checked out for this
 * booking — i.e. its booking-context status is CHECKED_OUT (not already
 * partially checked in, and not AVAILABLE/never-checked-out). This is exactly
 * the predicate the bulk check-in dialog uses to filter its submitted set, so
 * the dropdown's enable/disable state can never disagree with the dialog.
 *
 * Intent-named delegate of {@link isAssetCheckedOutInBooking}. Check-out
 * eligibility lives in `makeCheckoutEligibility` (`~/modules/booking/helpers`),
 * the rule the scan drawer and the booking list's bulk actions share.
 *
 * @param asset - The selected asset (needs `id` and `status`).
 * @param partialCheckinDetails - Per-booking partial check-in records by id.
 * @param bookingStatus - The parent booking's status.
 * @returns `true` if the asset can be checked in.
 */
export function isAssetCheckableIn(
  asset: AssetWithStatus,
  partialCheckinDetails: PartialCheckinDetailsType,
  bookingStatus: string
): boolean {
  return isAssetCheckedOutInBooking(
    asset,
    partialCheckinDetails,
    bookingStatus
  );
}

/**
 * The DISTINCT assets on a booking that are still out — i.e. plain-status
 * `CHECKED_OUT` and not already reconciled by an earlier partial check-in.
 *
 * Returns ids rather than rows because the caller compares this against a
 * deduped selection to decide whether a submission is the FINAL check-in (the
 * one that closes the booking, and so the one that needs the early-check-in
 * confirmation). `bookingAssets` holds one entry per `BookingAsset` slice, so a
 * QUANTITY_TRACKED asset booked both standalone and as a kit member appears
 * more than once; counting rows on one side of that comparison and assets on
 * the other makes the two never agree, and the confirmation is skipped for
 * exactly the bookings most likely to need it.
 *
 * @param bookingAssets - One entry per `BookingAsset` slice (needs `id` and
 *   `status`).
 * @param checkedInAssetIds - Asset ids already checked in on this booking,
 *   from `partialCheckinProgress`.
 * @returns The set of distinct asset ids still checked out.
 */
export function getRemainingCheckedOutAssetIds(
  bookingAssets: { id: string; status: string }[],
  checkedInAssetIds: Iterable<string>
): Set<string> {
  const alreadyCheckedIn = new Set(checkedInAssetIds);
  return new Set(
    bookingAssets
      .filter(
        (asset) =>
          asset.status === AssetStatus.CHECKED_OUT &&
          !alreadyCheckedIn.has(asset.id)
      )
      .map((asset) => asset.id)
  );
}

/**
 * Normalizes the raw `selectedBulkItemsAtom` selection into a flat list of
 * enriched asset objects (plus kit entries kept for grouping), so every
 * consumer — the bulk-actions dropdown and both partial check-in/out dialogs —
 * evaluates the SAME data.
 *
 * The selection can contain several entry shapes:
 * - a pagination wrapper (`type: "asset"` with an `assets` array),
 * - a kit entry (`type: "kit"`, carrying its `kit` sub-object),
 * - a "traditional" kit (`name` + `_count`, no `title`),
 * - a direct asset (`title`, no `_count`).
 *
 * Asset entries are merged with their booking-scoped record from
 * `bookingAssets` so genuine gaps in the selection are filled. Kit entries are
 * returned flattened (`name`/`_count`) for rendering. This logic was previously
 * duplicated verbatim in both dialogs; extracting it removes the drift that
 * caused the bulk check-in bug.
 *
 * ### Per-slice enrichment (multi-slice QT support)
 *
 * A single `asset.id` can span MULTIPLE `BookingAsset` slices — e.g. a
 * QUANTITY_TRACKED asset booked both standalone (`kitId: null`) and inside a
 * kit (`kitId` set) is two distinct rows sharing one `asset.id`. To keep the
 * two slices distinct we key the enrichment map by `bookingAssetId` (falling
 * back to `id` for legacy entries that lack one), and look each selected item
 * up by `item.bookingAssetId ?? item.id`.
 *
 * The merge lets the SELECTED item WIN (`{ ...bookingAsset, ...item }`): the
 * selection atom holds the full enriched loader row, so its
 * `bookingAssetId`/`kitId`/`kit` are authoritative — the booking record only
 * fills genuine gaps. Merging the other way round would let a different slice's
 * `kitId` clobber the selected standalone slice's `kitId: null`, so the row
 * would render in neither the kit nor the individual bucket (the multi-slice
 * checkout bug this fix addresses).
 *
 * @param selectedItems - Raw entries from `selectedBulkItemsAtom`.
 * @param bookingAssets - The booking's assets (one entry per `BookingAsset`
 *   slice, each ideally carrying `bookingAssetId`), used to enrich asset
 *   entries by slice.
 * @returns The flattened, enriched list (assets + kit entries), UNFILTERED —
 *   callers apply their own eligibility filter.
 */
export function flattenSelectedBookingItems(
  selectedItems: SelectedBookingItem[],
  bookingAssets: AssetWithStatus[]
): SelectedBookingItem[] {
  // Key by `bookingAssetId` so two slices of the same `asset.id` stay
  // distinct; fall back to `id` for legacy entries without a slice id.
  const bookingAssetsMap = new Map(
    bookingAssets.map((asset) => [asset.bookingAssetId ?? asset.id, asset])
  );

  return selectedItems.flatMap((item) => {
    // Pagination wrapper objects (type "asset" with an assets array). Guard
    // that `assets` really is an array before mapping — a malformed entry must
    // not be treated as a list.
    if (item.type === "asset" && Array.isArray(item.assets)) {
      return (item.assets as SelectedBookingItem[]).map((asset) => {
        const bookingAsset = bookingAssetsMap.get(
          asset.bookingAssetId ?? asset.id
        );
        // Selected item wins so its per-slice bookingAssetId/kitId survive.
        return bookingAsset ? { ...bookingAsset, ...asset } : asset;
      });
    }

    // Kit entries (type "kit") — flatten name/_count for rendering.
    if (item.type === "kit") {
      return {
        ...item,
        name: item.kit?.name,
        _count: item.kit?._count,
      };
    }

    // Traditional kit shape (has name and _count, not title).
    if (item.name && item._count) {
      return item;
    }

    // Direct asset object (has title, not name) — enrich from booking record.
    if (item.title) {
      const bookingAsset = bookingAssetsMap.get(item.bookingAssetId ?? item.id);
      // Selected item wins so its per-slice bookingAssetId/kitId survive.
      return bookingAsset ? { ...bookingAsset, ...item } : item;
    }

    // Fallback for any other structure.
    return item;
  });
}

/**
 * Helper to check if asset is partially checked in within booking
 * Only returns true for ONGOING/OVERDUE bookings, false for COMPLETE bookings
 */
export function isAssetPartiallyCheckedIn(
  asset: AssetWithStatus,
  partialCheckinDetails: PartialCheckinDetailsType,
  bookingStatus: string
): boolean {
  const hasPartialCheckin = Boolean(partialCheckinDetails[asset.id]);

  if (!hasPartialCheckin) {
    return false;
  }

  // Only consider as "partially checked in" for active & finished bookings
  return ["ONGOING", "OVERDUE", "COMPLETE", "ARCHIVED"].includes(bookingStatus);
}

/**
 * Human-readable check-in label for a single booking asset, for use in the
 * bookings CSV export.
 *
 * Mirrors the partial check-in semantics used across the booking UI
 * ({@link getBookingContextAssetStatus}, {@link calculatePartialCheckinProgress})
 * but flattens them to the three plain-text tokens an export consumer needs:
 *
 * - `"Checked in"`: the asset has been returned. True when the booking is in
 *   a final state (COMPLETE/ARCHIVED, where every asset is returned by
 *   definition) OR when the asset is fully checked in while the booking is
 *   still ONGOING/OVERDUE.
 * - `"Checked out"`: the booking is active (ONGOING/OVERDUE) and the asset is
 *   not fully checked in. A quantity-tracked asset reads so until every booked
 *   unit is reconciled, units never sent included, the same rule that keeps
 *   those units open to check-out.
 * - `""` (blank)    — check-in status does not apply. Covers DRAFT/RESERVED
 *   (nothing was ever checked out) and CANCELLED. CANCELLED is deliberately
 *   blank rather than labeled: `cancelBooking` returns assets to AVAILABLE only
 *   when cancelling from ONGOING/OVERDUE, but a RESERVED→CANCELLED booking never
 *   checked its assets out — and both collapse to the same `CANCELLED` status
 *   here, so we cannot tell them apart from status alone. Any affirmative label
 *   would be wrong for one path; blank is the only non-misleading value. The
 *   booking-level `Status`/rollup columns still show "Cancelled" and `0 / N`.
 *
 * The tokens are deliberately exact and status-agnostic so a downstream script
 * (e.g. a reminder workflow) can filter to "Checked out" across both
 * Checked-Out and Overdue bookings without parsing prose. A blank CANCELLED row
 * correctly yields no reminder (it won't match a "Checked out" filter).
 *
 * @param assetId - The asset whose label to resolve
 * @param checkedInAssetIds - Set of asset IDs fully checked in on the booking
 * @param bookingStatus - The parent booking's status (BookingStatus value)
 * @returns The export label: "Checked in", "Checked out", or "" when N/A
 */
export function getBookingAssetCheckinLabel(
  assetId: string,
  checkedInAssetIds: Set<string>,
  bookingStatus: string
): "Checked in" | "Checked out" | "" {
  // Final booking states: every asset is returned by definition.
  if (["COMPLETE", "ARCHIVED"].includes(bookingStatus)) {
    return "Checked in";
  }

  // Active states: distinguish returned vs still-out per asset.
  if (["ONGOING", "OVERDUE"].includes(bookingStatus)) {
    return checkedInAssetIds.has(assetId) ? "Checked in" : "Checked out";
  }

  // DRAFT / RESERVED — nothing was ever checked out.
  // CANCELLED — ambiguous (could be RESERVED→CANCELLED, never out, or
  // ONGOING/OVERDUE→CANCELLED, returned on cancel); blank is the only
  // non-misleading value since status alone can't distinguish them. See JSDoc.
  return "";
}

/**
 * Context-aware kit status resolver for booking operations
 *
 * Determines the effective status of a kit within a booking context:
 * - If ALL kit assets in booking have partial check-in details AND booking is ONGOING/OVERDUE -> PARTIALLY_CHECKED_IN
 * - If ALL kit assets in booking have partial check-in details AND booking is COMPLETE -> AVAILABLE
 * - Otherwise -> original database status
 *
 * This follows kit logic: Available = ALL assets available, Checked In = ALL assets checked in
 */
export function getBookingContextKitStatus(
  kit: KitWithStatus,
  partialCheckinDetails: PartialCheckinDetailsType,
  bookingAssetIds: Set<string>,
  bookingStatus: string
): ExtendedKitStatus {
  const kitAssetsInBooking =
    kit.assets?.filter((asset) => bookingAssetIds.has(asset.id)) || [];

  /**
   * "All checked in" needs per-row awareness for QUANTITY_TRACKED kit
   * members. `partialCheckinDetails` is keyed by `assetId` and only
   * surfaces an asset when it's fully reconciled across the whole
   * booking — but with Polish-6 multi-row slices a qty-tracked member
   * can have its kit-driven slice fully reconciled (the only slice
   * relevant to this kit) while a parallel standalone slice still has
   * outstanding units. Fall back to per-row `bookedQuantity` vs
   * `dispositionedQuantity` when those are available on the asset.
   * INDIVIDUAL members keep the original `partialCheckinDetails` check.
   */
  const allAssetsCheckedIn =
    kitAssetsInBooking.length > 0 &&
    kitAssetsInBooking.every((asset) => {
      const a = asset as AssetWithStatus & {
        type?: string;
        bookedQuantity?: number;
        dispositionedQuantity?: number;
      };
      if (a.type === "QUANTITY_TRACKED") {
        const booked = a.bookedQuantity ?? 0;
        const dispositioned = a.dispositionedQuantity ?? 0;
        return booked > 0 && dispositioned >= booked;
      }
      return Boolean(partialCheckinDetails[asset.id]);
    });

  // why: kit-level partial-checkout rollup is deferred — per-asset rows under
  // the kit already surface the new state via list-asset-content; surfacing it
  // at the kit header would require a separate `checkedOutByAsset` plumbing
  // through getBookingContextKitStatus and a new ExtendedKitStatus member,
  // neither of which is needed for the immediate UX gap.
  // Only show as PARTIALLY_CHECKED_IN for active bookings
  // For COMPLETE bookings, kits should show as AVAILABLE
  if (
    allAssetsCheckedIn &&
    bookingStatus &&
    ["ONGOING", "OVERDUE"].includes(bookingStatus)
  ) {
    return "PARTIALLY_CHECKED_IN";
  }

  return kit.status as KitStatus;
}

/**
 * Helper to check if kit is effectively checked out in booking context
 * Returns true if kit needs to be checked in (not all assets checked in)
 */
export function isKitCheckedOutInBooking(
  kit: KitWithStatus,
  partialCheckinDetails: PartialCheckinDetailsType,
  bookingAssetIds: Set<string>,
  bookingStatus: string
): boolean {
  const contextStatus = getBookingContextKitStatus(
    kit,
    partialCheckinDetails,
    bookingAssetIds,
    bookingStatus
  );
  return contextStatus === KitStatus.CHECKED_OUT;
}

/**
 * Helper to check if kit is partially checked in within booking
 * A kit is considered partially checked in only if ALL of its assets in the booking are checked in
 * AND the booking is ONGOING/OVERDUE (not COMPLETE)
 * This follows kit logic: Available = ALL assets available, Checked In = ALL assets checked in
 */
export function isKitPartiallyCheckedIn(
  kit: KitWithStatus,
  partialCheckinDetails: PartialCheckinDetailsType,
  bookingAssetIds: Set<string>,
  bookingStatus: string
): boolean {
  const contextStatus = getBookingContextKitStatus(
    kit,
    partialCheckinDetails,
    bookingAssetIds,
    bookingStatus
  );
  return contextStatus === "PARTIALLY_CHECKED_IN";
}

/**
 * Minimal per-row shape needed to decide whether a booking's row (one
 * `BookingAsset` slice) is fully checked out on its own. `bookedQuantity` /
 * `checkedOutQuantity` / `dispositionedQuantity` are the per-slice counters the
 * overview loader attaches (keyed by `bookingAssetId`), so a kit-driven slice
 * and a standalone slice of the same asset are evaluated independently.
 *
 * Fields are typed `unknown` (narrowed inside the helpers) rather than `number`
 * so the loosely-typed enriched rows the callers hold pass without casts. No
 * index signature — callers with extra fields still structurally match these
 * optional fields, and keeping it index-free avoids leaking an `any`/`unknown`
 * open index into the resolver's public signature.
 */
export type QtyCheckoutRow = {
  type?: unknown;
  bookedQuantity?: unknown;
  checkedOutQuantity?: unknown;
  dispositionedQuantity?: unknown;
};

/** Coerce an unknown per-row counter to a finite number (0 when absent/NaN). */
function toCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Whether THIS row's own units are ALL progressively checked out with nothing
 * returned yet — i.e. the slice is fully out and should read as CHECKED_OUT.
 *
 * QUANTITY_TRACKED only: a QT asset can legitimately span multiple
 * `BookingAsset` slices (a kit-driven slice + a standalone free-pool slice),
 * so its GLOBAL `Asset.status` only flips to CHECKED_OUT once EVERY slice is
 * out (`bookedTotal` sums across slices). A single fully-checked-out slice
 * therefore can't be detected from the global status — it must be read from
 * the per-slice counters. Shared by the row badge in `list-asset-content.tsx`
 * and the status-sort's `isCheckedOut` predicate in
 * {@link file://../modules/booking/shape-booking-assets.ts} so the badge and
 * the sort position always agree.
 *
 * @param row - The per-slice row (type + per-row qty counters).
 * @param bookingStatus - Parent booking status; only ONGOING/OVERDUE are active.
 * @returns `true` when the slice is fully checked out with no disposition yet.
 */
export function isBookingRowQtyFullyCheckedOut(
  row: QtyCheckoutRow,
  bookingStatus: string
): boolean {
  const qtyBooked = toCount(row.bookedQuantity);
  const qtyCheckedOut = toCount(row.checkedOutQuantity);
  const qtyDispositioned = toCount(row.dispositionedQuantity);
  const isActiveBooking =
    bookingStatus === "ONGOING" || bookingStatus === "OVERDUE";
  return (
    row.type === "QUANTITY_TRACKED" &&
    qtyBooked > 0 &&
    qtyCheckedOut >= qtyBooked &&
    qtyDispositioned === 0 &&
    isActiveBooking
  );
}

/**
 * Input row for {@link resolveBookingRowQtyState}: the identity/status fields
 * {@link getBookingContextAssetStatus} needs plus the per-slice qty counters.
 * Index-signature-free and `any`-free, so callers pass their enriched rows
 * (which structurally satisfy these fields) without an `any`-indexed cast.
 */
export type BookingRowStatusInput = {
  id: string;
  status: string;
} & QtyCheckoutRow;

/** Resolved booking-row status plus the intermediate QT flags. */
export type BookingRowQtyState = {
  /** The badge status for this row (what `AssetStatusBadge` renders). */
  contextStatus: ExtendedAssetStatus;
  /** QT row fully reconciled (disposition ≥ booked) on an active booking. */
  isQtyFullyCheckedIn: boolean;
  /** QT row partly reconciled (some disposition, units still outstanding). */
  isQtyPartiallyCheckedIn: boolean;
  /** QT row with some (not all) units out and nothing returned yet. */
  isQtyPartiallyCheckedOut: boolean;
  /** QT row with ALL of its own units out and nothing returned yet. */
  isQtyFullyCheckedOut: boolean;
};

/**
 * Resolve one booking row's (slice's) badge status and the intermediate QT
 * flags. SINGLE source of truth shared by the row badge
 * (`list-asset-content.tsx`) and the status-sort predicate
 * (`shape-booking-assets.ts`) so the status a user sees on a row and the
 * bucket that row sorts into can never disagree.
 *
 * Priority (most specific signal wins):
 *  1. QT fully reconciled for this row → `PARTIALLY_CHECKED_IN`.
 *  2. QT partly reconciled (returns underway) → `PARTIALLY_CHECKED_OUT_QTY`.
 *  3. QT some units out, none returned yet → `..._QTY_PENDING_RETURN`.
 *  4. QT all of THIS slice's units out, none returned → `CHECKED_OUT`.
 *  5. Otherwise the global booking-context status
 *     ({@link getBookingContextAssetStatus}) — covers INDIVIDUAL assets and QT
 *     rows with no per-row activity (e.g. checked out via another booking).
 *
 * The per-row (per-`bookingAssetId`) quantity arms gate BEFORE the global
 * fallback, so a QT row with a partial return underway reads as its actionable
 * partial state and is NOT mis-bucketed as fully checked out just because the
 * asset's global status is `CHECKED_OUT` in a different active booking.
 *
 * @param row - The enriched row (id/status/type + per-row qty counters).
 * @param partialCheckinDetails - Per-booking partial check-in records by id.
 * @param bookingStatus - The parent booking's status.
 * @returns The resolved badge status and the QT flags used to derive it.
 */
export function resolveBookingRowQtyState(
  row: BookingRowStatusInput,
  partialCheckinDetails: PartialCheckinDetailsType,
  bookingStatus: string
): BookingRowQtyState {
  const qtyBooked = toCount(row.bookedQuantity);
  const qtyCheckedOut = toCount(row.checkedOutQuantity);
  const qtyDispositioned = toCount(row.dispositionedQuantity);
  const qtyRemaining = Math.max(0, qtyBooked - qtyDispositioned);
  const isActiveBooking =
    bookingStatus === "ONGOING" || bookingStatus === "OVERDUE";
  const isQt = row.type === "QUANTITY_TRACKED";

  const isQtyFullyCheckedIn =
    isQt && qtyBooked > 0 && qtyDispositioned >= qtyBooked && isActiveBooking;
  const isQtyPartiallyCheckedIn =
    isQt &&
    qtyBooked > 0 &&
    qtyDispositioned > 0 &&
    qtyRemaining > 0 &&
    isActiveBooking;
  const isQtyPartiallyCheckedOut =
    isQt &&
    qtyBooked > 0 &&
    qtyCheckedOut > 0 &&
    qtyCheckedOut < qtyBooked &&
    qtyDispositioned === 0 &&
    isActiveBooking;
  const isQtyFullyCheckedOut = isBookingRowQtyFullyCheckedOut(
    row,
    bookingStatus
  );

  const contextStatus: ExtendedAssetStatus = isQtyFullyCheckedIn
    ? "PARTIALLY_CHECKED_IN"
    : isQtyPartiallyCheckedIn
    ? "PARTIALLY_CHECKED_OUT_QTY"
    : isQtyPartiallyCheckedOut
    ? "PARTIALLY_CHECKED_OUT_QTY_PENDING_RETURN"
    : isQtyFullyCheckedOut
    ? AssetStatus.CHECKED_OUT
    : getBookingContextAssetStatus(row, partialCheckinDetails, bookingStatus);

  return {
    contextStatus,
    isQtyFullyCheckedIn,
    isQtyPartiallyCheckedIn,
    isQtyPartiallyCheckedOut,
    isQtyFullyCheckedOut,
  };
}

/**
 * `contextStatus` (or the sidebar's equivalent `effectiveStatus`) values
 * that mean a QT row has ALREADY drawn from — or returned to — the pool for
 * ITS OWN units. Once true, the stock-availability badges
 * (`InsufficientStockBadge` / `PendingReturnBadge`) have nothing useful to
 * warn about: they only reason about units this row hasn't drawn from the
 * pool yet, and the row's own event (checkout, or checkin/disposition) has
 * already happened.
 */
const CHECKED_OUT_OR_FULFILLED_STATUSES: ReadonlySet<string> = new Set([
  AssetStatus.CHECKED_OUT,
  "PARTIALLY_CHECKED_IN",
  "PARTIALLY_CHECKED_OUT_QTY",
  "PARTIALLY_CHECKED_OUT_QTY_PENDING_RETURN",
]);

/**
 * Whether a QT row's resolved status (`contextStatus` from
 * {@link resolveBookingRowQtyState}, or the booking-assets-sidebar's
 * equivalent `effectiveStatus`) indicates the row has already been checked
 * out and/or (partially) fulfilled as part of THIS booking.
 *
 * @param contextStatus - The row's resolved booking-context status.
 * @returns `true` when the row is already out or already returning/returned.
 */
export function isQtyRowCheckedOutOrFulfilled(contextStatus: string): boolean {
  return CHECKED_OUT_OR_FULFILLED_STATUSES.has(contextStatus);
}

/** Units free for a QUANTITY_TRACKED asset, as shipped by `buildAvailableUnitsByAsset`. */
export type QtyStockAvailability = {
  /** Windowed figure — drives the RED "Insufficient stock" badge. */
  bookable: number;
  /** Window-independent "physical-now" figure — drives the AMBER "pending return" badge. */
  physicalNow: number;
};

/**
 * Visual variant for the QT stock-availability badge on a single booking
 * row, or `null` when neither applies. SINGLE source of truth shared by
 * `list-asset-content.tsx` and `booking-assets-sidebar.tsx` so the two
 * surfaces can never disagree (see `.claude/rules/quantity-semantics-per-surface.md`).
 *
 * - `"insufficient"` — RED `InsufficientStockBadge`. Hard blocker: this
 *   row's booked quantity exceeds `availability.bookable` (the windowed
 *   figure that already accounts for other reservations within the
 *   booking's own window).
 * - `"pending-return"` — AMBER `PendingReturnBadge`. Soft warning: the
 *   booking hasn't started yet (DRAFT/RESERVED) and the row's booked
 *   quantity FITS within `availability.bookable` (no genuine over-commit)
 *   but currently exceeds `availability.physicalNow` — some of the needed
 *   units are physically checked out on OTHER bookings right now and are
 *   expected back before this booking starts.
 *
 * Precedence: a row that's already checked-out/fulfilled (its own event
 * already happened) or a finished booking (COMPLETE/ARCHIVED, the signal is
 * historical) never gets either badge, checked BEFORE the quantity
 * comparisons. RED is checked before AMBER — a genuine over-commit is
 * always the more actionable signal.
 *
 * A kit-driven row (`BookingAsset.assetKitId` set) gets neither badge. Its
 * units come out of the kit's own allocation (`AssetKit.quantity`), which
 * `bookable` and `physicalNow` already subtract via `inKits`; measured
 * against the loose pool it would read as short whenever the kit holds the
 * asset's last units. The reserve and check-out guards skip these rows on
 * the same `assetKitId IS NULL` predicate, so the badge and the guards agree.
 *
 * @param args.rowQty - This row's booked quantity.
 * @param args.availability - The asset's workspace-availability figures, or
 *   `undefined` when the loader didn't ship the map (e.g. INDIVIDUAL assets,
 *   or older callers that don't surface it) — short-circuits to `null`.
 * @param args.contextStatus - The row's resolved booking-context status
 *   (`contextStatus` / `effectiveStatus`) — feeds
 *   {@link isQtyRowCheckedOutOrFulfilled}.
 * @param args.bookingStatus - The parent booking's status.
 * @param args.isKitDriven - Whether the row is a kit-driven slice
 *   (`BookingAsset.assetKitId` set). Required, not defaulted: a surface that
 *   renders kit members and leaves it out would badge them against the loose
 *   pool with nothing on screen to show the mistake.
 */
export function resolveQtyStockBadgeVariant({
  rowQty,
  availability,
  contextStatus,
  bookingStatus,
  isKitDriven,
}: {
  rowQty: number;
  availability: QtyStockAvailability | undefined;
  contextStatus: string;
  bookingStatus: string;
  isKitDriven: boolean;
}): "insufficient" | "pending-return" | null {
  if (!availability) return null;

  // Historical bookings: the stock signal is stale, nothing actionable
  // remains.
  if (bookingStatus === "COMPLETE" || bookingStatus === "ARCHIVED") {
    return null;
  }

  // The row's own units have already been checked out (or are already
  // returning/returned) — nothing left to warn about for THIS row.
  if (isQtyRowCheckedOutOrFulfilled(contextStatus)) {
    return null;
  }

  // Bounded by the kit's allocation, not by the loose pool the figures
  // below describe.
  if (isKitDriven) return null;

  // Strict inequality — at-capacity is NOT a problem.
  if (rowQty > availability.bookable) {
    return "insufficient";
  }

  // Amber warning only makes sense before the booking has started: once
  // it's ONGOING/OVERDUE the row's own checkout has either already
  // happened (caught above) or is imminent, not "expected back before this
  // booking starts".
  const isNotStarted =
    bookingStatus === "DRAFT" || bookingStatus === "RESERVED";
  if (isNotStarted && rowQty > availability.physicalNow) {
    return "pending-return";
  }

  return null;
}
