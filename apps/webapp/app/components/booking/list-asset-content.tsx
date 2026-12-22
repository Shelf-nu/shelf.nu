import { useMemo } from "react";
import { AssetStatus } from "@prisma/client";
import { useLoaderData } from "react-router";
import { LocationBadge } from "~/components/location/location-badge";
import { useBookingBulkActions } from "~/hooks/use-booking-bulk-actions";
import { useBookingStatusHelpers } from "~/hooks/use-booking-status";
import { useCurrentOrganization } from "~/hooks/use-current-organization";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { useRoleAccess } from "~/hooks/use-role-access";
import { useUserData } from "~/hooks/use-user-data";
import { isQuantityTracked } from "~/modules/asset/utils";
import { resolveDisplayCode } from "~/modules/barcode/display";
import type {
  PartialCheckinDetailsType,
  PartialCheckoutDetailsType,
} from "~/modules/booking/service.server";
import { resolveSliceRowAttribution } from "~/modules/booking/slice-attribution";
import type { BookingSliceAttribution } from "~/modules/booking/slice-attribution";
import type { PoolSourceCell } from "~/modules/booking/sources/pool-source-cell";
import type { BookingWithCustodians } from "~/modules/booking/types";
import type { AssetWithBooking } from "~/routes/_layout+/bookings.$bookingId.overview.manage-assets";
import {
  isAssetPartiallyCheckedIn,
  resolveBookingRowQtyState,
  resolveQtyStockBadgeVariant,
} from "~/utils/booking-assets";
import { mayRemoveBookingItems } from "~/utils/bookings";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { tw } from "~/utils/tw";
import { AssetRowActionsDropdown } from "./asset-row-actions-dropdown";
import {
  AvailabilityLabel,
  InsufficientStockBadge,
  PendingReturnBadge,
} from "./availability-label";
import { BookingSourceCell } from "./booking-source-cell";
import { FulfilsModelBadge } from "./fulfils-model-badge";
import { NextReservationBadge } from "./next-reservation-badge";
import { RemovedFromKitBadge } from "./removed-from-kit-badge";
import { ArchivedBadge } from "../assets/archived-badge";
import { AssetCodeBadge } from "../assets/asset-code-badge";
import { AssetImage } from "../assets/asset-image";
import {
  AssetStatusBadge,
  outOfServiceFieldsOf,
} from "../assets/asset-status-badge";
import { ListItemTagsColumn } from "../assets/assets-index/list-item-tags-column";
import { CategoryBadge } from "../assets/category-badge";
import { ConsumptionTypeBadge } from "../assets/consumption-type-badge";
import { OutOfServiceChip } from "../assets/out-of-service-chip";
import BulkListItemCheckbox from "../list/bulk-actions/bulk-list-item-checkbox";
import { Button } from "../shared/button";
import { DateS } from "../shared/date";
import { EmptyTableValue } from "../shared/empty-table-value";
import { ReturnedBadge } from "../shared/returned-badge";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../shared/tooltip";
import { UserBadge } from "../shared/user-badge";
import { Td } from "../table";
import When from "../when/when";

type ListAssetContentProps = {
  item: AssetWithBooking;
  isKitAsset?: boolean;
  partialCheckinDetails: PartialCheckinDetailsType;
  shouldShowCheckinColumns: boolean;
  /** Per-asset partial check-OUT details (date + user) keyed by asset id. */
  partialCheckoutDetails: PartialCheckoutDetailsType;
  /**
   * Whether the booking has any progressive check-out session. Decides how an
   * empty `partialCheckoutDetails` reads: with sessions it means the item never
   * went out by scan; without, the booking checked out all at once and every
   * item went out. Never infer it from that map, which holds only assets
   * whose slice left.
   */
  hasCheckoutSessions: boolean;
  /** Whether the "Checked out on/by" columns should render. */
  shouldShowCheckoutColumns: boolean;
};

export default function ListAssetContent({
  item,
  isKitAsset,
  partialCheckinDetails,
  shouldShowCheckinColumns,
  partialCheckoutDetails,
  hasCheckoutSessions,
  shouldShowCheckoutColumns,
}: ListAssetContentProps) {
  const { category, tags } = item;
  /**
   * `availableUnitsByAsset` is the workspace-availability map shipped by
   * the booking-overview loader (`bookings.$bookingId.overview.tsx`).
   * Keyed by `assetId`, value = `{ bookable, physicalNow, reserved }` units
   * free across the workspace pool (after subtracting operator custody +
   * other-booking reservations + active checkouts elsewhere). Drives the
   * `InsufficientStockBadge` / `PendingReturnBadge` branches below via
   * `resolveQtyStockBadgeVariant`, and — via `qtyAvailability` passed to
   * `AssetRowActionsDropdown` below — the "Adjust booked quantity" dialog's
   * real windowed max (`bookable`) instead of the workspace total. Older
   * callers that don't surface the map (e.g. `bookings._index.tsx`) keep
   * working — the lookup just returns `undefined` and both the badge
   * condition and the dialog fall back to their pre-existing behavior.
   */
  const {
    booking,
    availableUnitsByAsset,
    poolSourcesBySlice,
    sourceLocationsBySlice,
    sliceAttribution,
  } = useLoaderData<{
    booking: BookingWithCustodians;
    availableUnitsByAsset?: Record<
      string,
      { bookable: number; physicalNow: number; reserved: number }
    >;
    /**
     * Location cell sources for standalone pool slices, keyed by
     * `bookingAssetId`. Only slices that show their sources are present
     * (see `selectPoolSourceCell`); every other row keeps its primary
     * location. Absent on surfaces that do not ship it.
     */
    poolSourcesBySlice?: Record<string, PoolSourceCell>;
    /**
     * Where each checked-out `LEGACY` pool slice's units left from, keyed by
     * `bookingAssetId`, for the "from <Location>" line under the title.
     * Absent on surfaces that do not ship it.
     */
    sourceLocationsBySlice?: Record<string, { id: string; name: string }>;
    /** Who moved each slice and when, and the users they name. */
    sliceAttribution?: BookingSliceAttribution;
  }>();
  const sourceCell = item.bookingAssetId
    ? poolSourcesBySlice?.[item.bookingAssetId] ?? null
    : null;
  // A row that shows its sources in the Location cell never also gets the
  // "from <Location>" line.
  const sourceLocation =
    !sourceCell && item.bookingAssetId
      ? sourceLocationsBySlice?.[item.bookingAssetId] ?? null
      : null;
  const currentOrganization = useCurrentOrganization();
  const roles = useOrganizationRoles();
  const roleAccess = useRoleAccess();
  const { hasAny: hasAnyBulkAction } = useBookingBulkActions();

  // Resolve the asset's display code (QR id, SAM id, or barcode value) per
  // the workspace preference and per-asset override. Cheap pure call; safe
  // inline. Renders nothing if the asset lacks the necessary related fields.
  const displayCode = currentOrganization
    ? resolveDisplayCode({
        entity: item,
        organization: currentOrganization,
        entityKind: "asset",
      })
    : null;
  const { isFinished, isInProgress } = useBookingStatusHelpers(booking.status);
  const user = useUserData();

  /**
   * Whether the asset is checked out in a booking different than the
   * current one. Drives the legacy amber "Checked out" badge in
   * `AvailabilityLabel`.
   *
   * Short-circuits to `false` for QT assets: a fungible-units asset can
   * be "checked out elsewhere" while still having free units available
   * across the workspace pool, so the global CHECKED_OUT-elsewhere
   * signal is meaningless for QT. The new `InsufficientStockBadge`
   * (driven by `availableUnitsByAsset`) is the actionable replacement —
   * it fires when the booked qty exceeds workspace headroom regardless
   * of where the missing units happen to be.
   */
  const isCheckedOut = useMemo(() => {
    if (isQuantityTracked(item)) return false;
    return (
      (item.status === AssetStatus.CHECKED_OUT &&
        !item.bookingAssets.some((ba) => ba.booking.id === booking.id) &&
        // Only exclude assets from current booking if current booking is ONGOING/OVERDUE
        !(
          booking.bookingAssets.some(
            (ba: { assetId: string }) => ba.assetId === item.id
          ) &&
          (booking.status === "ONGOING" || booking.status === "OVERDUE")
        )) ??
      false
    );
  }, [item, booking.id, booking.bookingAssets, booking.status]);

  // New logic for determining if actions dropdown should be shown
  const canSeeActions = useMemo(() => {
    // A kit-driven row belongs to its kit, which owns adjusting and removing
    // its slices. Keyed on THIS row rather than on the asset's memberships: a
    // quantity-tracked asset can hold a free-pool row alongside kit-driven
    // ones, and that free-pool row is the operator's to act on.
    //
    // `isKitAsset` only says the row renders under a kit, which is also true of
    // a detached row the kit no longer drives: kit removal does not reach that
    // row, so hiding its menu leaves it unactionable. `isKitDriven` is the
    // governing fact, and an explicit `false` is what releases the menu.
    // Absent means a surface that does not project the field, where a live
    // slice is indistinguishable from a detached one, so the menu stays hidden:
    // offering Remove on a live slice would take the asset out of its kit.
    if (isKitAsset && item.isKitDriven !== false) return false;

    // Members who write every booking see the menu on every row; others only
    // on a booking they hold, within their removable statuses.
    if (roleAccess.bookings.writeAll) return true;

    const isUserCustodian = booking?.custodianUser?.id === user?.id;
    if (!isUserCustodian) return false;

    /**
     * Resolved through the shared helper rather than spelled out inline, so
     * this menu, the bulk actions menu and the two server-side remove gates
     * cannot drift apart.
     */
    return mayRemoveBookingItems({
      canUpdateBooking: userHasPermission({
        roles,
        entity: PermissionEntity.booking,
        action: PermissionAction.update,
      }),
      access: roleAccess,
      bookingStatus: booking.status,
    });
  }, [isKitAsset, item.isKitDriven, booking, user?.id, roles, roleAccess]);

  /**
   * Qty-tracked partial dispositioning.
   *
   * A qty-tracked asset doesn't get added to `PartialBookingCheckin.assetIds`
   * until its `remaining` hits zero, so `partialCheckinDetails` is blind to
   * "some units checked in, others outstanding". We detect that here from
   * the `dispositionedQuantity` attached by the overview loader, and
   * upgrade the row's visible status to `PARTIALLY_CHECKED_IN` so the
   * badge and any consumers of this status reflect reality.
   *
   * Guarded on `ONGOING`/`OVERDUE` because a COMPLETE/ARCHIVED booking
   * should show the original status (consistent with the existing
   * individual-asset behavior).
   */
  const qtyBooked = item.bookedQuantity ?? 0;
  const qtyDispositioned = item.dispositionedQuantity ?? 0;
  /**
   * Per-row units that have been progressively checked OUT via
   * `PartialBookingCheckout`. Shipped by the overview loader keyed by
   * `bookingAssetId`, so multi-row slices of the same asset are
   * accounted independently. Drives the new "partially checked out, no
   * returns yet" branches (badge + Qty cell display) below.
   */
  const qtyCheckedOut = item.checkedOutQuantity ?? 0;
  /**
   * How many units of this row are booked but NOT yet checked out.
   * Surfaced in the pending-return tooltip so the operator can see
   * what's still owed on the out-side before any return activity.
   */
  const qtyOutstandingCheckout = Math.max(0, qtyBooked - qtyCheckedOut);
  const qtyRemaining = Math.max(0, qtyBooked - qtyDispositioned);
  /**
   * Per-category disposition sums shipped by the overview loader so the
   * tooltip can distinguish Returned (back to pool) from Lost / Damaged
   * (deducted from pool) and Consumed (ONE_WAY). Missing shape falls
   * back to all-zero — older routes that haven't adopted the breakdown
   * still render (degrades to the previous "Checked in: N" display).
   */
  const qtyBreakdown = item.dispositionBreakdown ?? {
    returned: 0,
    consumed: 0,
    lost: 0,
    damaged: 0,
  };
  /**
   * Per-row (per-`bookingAssetId`) status resolution. With multi-row slices an
   * asset can have its kit-driven slice fully reconciled while a parallel
   * standalone slice is still partly out, so the badge needs the state of THIS
   * row, not the asset's global rollup. Resolved via the SHARED
   * `resolveBookingRowQtyState` so this badge and the status-sort predicate
   * (`shape-booking-assets.ts`) use identical logic and can never disagree —
   * `contextStatus` is exactly the bucket the status sort reads. The
   * destructured QT flags feed `isPartiallyCheckedIn` below.
   */
  const { contextStatus, isQtyFullyCheckedIn, isQtyPartiallyCheckedIn } =
    resolveBookingRowQtyState(item, partialCheckinDetails, booking.status);

  /**
   * Workspace-availability lookup for this row's asset. `undefined` when
   * the loader doesn't ship the map (e.g. the legacy bookings index path
   * uses this component too) or for INDIVIDUAL assets (the builder only
   * populates QT entries) — in which case `resolveQtyStockBadgeVariant`
   * short-circuits to `null` and neither stock badge renders.
   */
  const availability = availableUnitsByAsset?.[item.id];

  /**
   * Three-state QT stock badge for this row, resolved by the SHARED
   * decision helper (`~/utils/booking-assets`) so this row and the
   * sidebar's equivalent row can never disagree:
   *
   *  - `"insufficient"` — RED `InsufficientStockBadge`: `qtyBooked`
   *    exceeds `availability.bookable` (a genuine in-window over-commit).
   *  - `"pending-return"` — AMBER `PendingReturnBadge`: the booking hasn't
   *    started yet and `qtyBooked` fits within `bookable` but exceeds
   *    `physicalNow` — some units are checked out elsewhere right now and
   *    are expected back before this booking starts.
   *  - `null` — no badge, including when THIS row is already checked out
   *    or (partially) fulfilled (`contextStatus`, computed above) — at
   *    that point the stock signal has nothing left to warn about for it.
   *
   * Each standalone row evaluates independently against the SAME per-asset
   * workspace headroom, so a multi-row asset can have several rows each
   * light up. A kit-driven row (`item.isKitDriven`) gets neither badge: its
   * units are bounded by the kit's allocation, which that headroom already
   * excludes.
   */
  const stockBadgeVariant = resolveQtyStockBadgeVariant({
    rowQty: qtyBooked,
    availability,
    contextStatus,
    bookingStatus: booking.status,
    isKitDriven: Boolean(item.isKitDriven),
  });

  /**
   * This row's moves from its slice's own markers, which every check-out and
   * check-in path writes; the check-out takes a later progressive session
   * that names the slice, which dates a trip the marker does not (see
   * `buildSliceAttribution`). `undefined` when the markers do not answer for the
   * slice (it never moved and is its asset's only slice on the booking, or
   * the surface does not load them); the row then reads the progressive
   * session records, which are keyed by asset.
   */
  const sliceRow = resolveSliceRowAttribution(
    sliceAttribution,
    item.bookingAssetId
  );

  // Per-asset partial check-OUT session record (if any).
  const checkoutDetails = partialCheckoutDetails[item.id];

  // An asset only "returned" if it was actually checked out. Without markers,
  // the session records identify the checked-out assets when the booking used
  // progressive checkout; when it has no session (quick/all-at-once
  // checkout), every asset was checked out.
  const wasCheckedOut = sliceRow
    ? Boolean(
        sliceRow.checkedOut || sliceRow.checkedIn || sliceRow.unrecordedCheckout
      )
    : !hasCheckoutSessions || Boolean(checkoutDetails);

  const isPartiallyCheckedIn =
    isQtyFullyCheckedIn ||
    isQtyPartiallyCheckedIn ||
    isAssetPartiallyCheckedIn(item, partialCheckinDetails, booking.status);

  /**
   * The "Checked out on/by" and "Checked in on/by" cells. When the markers
   * answer for the slice they answer both sides: a slice sent out again has
   * its check-in marker cleared, and an older session check-in must not sit
   * beside the new check-out.
   */
  const checkinDetails =
    isPartiallyCheckedIn && partialCheckinDetails[item.id]
      ? partialCheckinDetails[item.id]
      : undefined;
  const checkedOutCell = sliceRow
    ? sliceRow.checkedOut
    : checkoutDetails
    ? { at: checkoutDetails.checkoutDate, by: checkoutDetails.checkedOutBy }
    : null;
  const checkedInCell = sliceRow
    ? sliceRow.checkedIn
    : checkinDetails
    ? { at: checkinDetails.checkinDate, by: checkinDetails.checkedInBy }
    : null;

  return (
    <>
      {/* The empty cell keeps the column aligned, exactly as it already does
          for kit members. A checkbox is only offered when this user has a bulk
          action to feed: a BASE custodian past DRAFT has none, and selecting
          rows for a menu that renders nothing is dead UI. */}
      <When truthy={!isKitAsset && hasAnyBulkAction} fallback={<Td> </Td>}>
        <BulkListItemCheckbox item={item} />
      </When>

      <Td className={tw("w-full whitespace-normal p-0 md:p-0")}>
        {isKitAsset && (
          <div className="absolute inset-y-0 left-0 h-full w-2 bg-gray-100" />
        )}
        <div
          className={tw(
            "flex justify-between gap-3 py-4 md:justify-normal md:pr-6",
            isKitAsset ? "bg-gray-50/50" : "" // Light background for kit assets
          )}
        >
          <div className="flex items-center gap-3">
            <div className="relative flex size-12 shrink-0 items-center justify-center">
              <AssetImage
                asset={{
                  id: item.id,
                  mainImage: item.mainImage,
                  thumbnailImage: item.thumbnailImage,
                  mainImageExpiration: item.mainImageExpiration,
                  assetModel: item.assetModel,
                }}
                alt={`Image of ${item.title}`}
                className={tw(
                  "size-full rounded-[4px] border object-cover",
                  isKitAsset ? "border-gray-300" : ""
                )}
                withPreview
              />
            </div>
            <div className="min-w-[180px]">
              <span className="word-break mb-1 block">
                <Button
                  to={`/assets/${item.id}`}
                  variant="link"
                  className="text-left font-medium text-gray-900 hover:text-gray-700"
                  target={"_blank"}
                  onlyNewTabIconOnHover={true}
                >
                  {item.title}
                </Button>
              </span>
              {/*
                Single metadata line under the title: status (returned/active)
                first as the most glanceable cue, code chip after as the
                identification reference. `flex-wrap` keeps long codes safe on
                narrow viewports.
              */}
              <div className="flex flex-wrap items-center gap-2">
                {isFinished && wasCheckedOut ? (
                  <>
                    <ReturnedBadge />
                    {/* The asset may have been archived or taken out of
                        service after it came back; the row still says so,
                        archived first as everywhere (issue #382). */}
                    {item.archivedAt ? (
                      <ArchivedBadge />
                    ) : item.outOfServiceAt ? (
                      <OutOfServiceChip />
                    ) : null}
                  </>
                ) : (
                  <AssetStatusBadge
                    id={item.id}
                    status={contextStatus}
                    availableToBook={item.availableToBook}
                    asset={item}
                    isArchived={!!item.archivedAt}
                    outOfService={outOfServiceFieldsOf(item)}
                    // For QT rows the resolved `contextStatus` already encodes
                    // the booking-context truth (AVAILABLE via
                    // `getBookingContextAssetStatus` for DRAFT/RESERVED, or
                    // our partial pseudo-statuses for in-flight reconciliation).
                    // Suppress the global qty-aware breakdown override so the
                    // badge renders that resolved status verbatim — the new
                    // `InsufficientStockBadge` carries the workspace-pool
                    // signal that the global breakdown used to carry here.
                    suppressQtyAware={isQuantityTracked(item)}
                  />
                )}
                {displayCode ? <AssetCodeBadge {...displayCode} /> : null}
                {/* Minimal qty-tracked hint — renders nothing for
                    INDIVIDUAL assets. */}
                <ConsumptionTypeBadge
                  consumptionType={item.consumptionType ?? null}
                />
                {/* Detached kit residue: the row renders grouped under its
                    original kit (via `sourceKitId`) but the asset has since
                    left that kit. Lives on this always-visible metadata line
                    rather than the availability column, which is suppressed
                    once the booking is finished — exactly where these rows are
                    most common. Flag is resolved in the overview loader. */}
                {item.isRemovedFromKit ? <RemovedFromKitBadge /> : null}
                {/* Which reserved model this row answered, when it answered
                    one. Without it the reservations section counts down with
                    nothing on the row to connect it to — most confusing when
                    the unit arrived inside a kit the operator added. Name is
                    resolved in the overview loader. */}
                {item.fulfilsModelName ? (
                  <FulfilsModelBadge modelName={item.fulfilsModelName} />
                ) : null}
                {/* Where this pool slice's units left from. Recorded only when
                    the slice goes out, so its presence alone means it went
                    out (the row's unit counter is session-derived and reads 0
                    after a one-click check-out). Resolved in the overview
                    loader, only for LEGACY slices of pools at two or more
                    placements. It is also what check-in takes used-up units
                    off, so a location picked by default is never a silent
                    guess. */}
                {sourceLocation ? (
                  <span className="text-xs text-gray-500">
                    from {sourceLocation.name}
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </Td>

      {/* Qty column — Empty for INDIVIDUAL assets. For qty-tracked:
          shows just the booked total until there's check-OUT or
          check-IN activity. Three progress modes (mutually exclusive,
          disposition wins):
            1. `qtyDispositioned > 0` — returns are underway. Shows
               `dispositioned / booked` (gray, or emerald when full)
               with the per-category breakdown tooltip.
            2. `qtyCheckedOut > 0 && qtyDispositioned === 0` — units
               are progressively checked OUT with nothing back yet.
               Shows `checkedOut / booked` in amber-700 (matches the
               new `PARTIALLY_CHECKED_OUT_QTY_PENDING_RETURN` badge)
               with a simpler "Partially checked out" tooltip.
            3. Otherwise — plain booked count, no progress display. */}
      <Td className={tw("text-center", isKitAsset ? "bg-gray-50/50" : "")}>
        {isQuantityTracked(item) && qtyBooked > 0 ? (
          qtyDispositioned > 0 ? (
            <TooltipProvider delayDuration={150}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span
                    className={tw(
                      "inline-flex cursor-help items-center gap-1 tabular-nums",
                      qtyRemaining === 0 ? "text-emerald-700" : "text-gray-900"
                    )}
                  >
                    <span className="font-medium">{qtyDispositioned}</span>
                    <span className="text-gray-400">/ {qtyBooked}</span>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top" align="center" className="max-w-xs">
                  <div className="flex flex-col gap-1 text-xs">
                    <div className="font-semibold text-gray-900">
                      {qtyRemaining === 0
                        ? "All units checked in"
                        : "Partially checked in"}
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-gray-600">Booked</span>
                      <span className="tabular-nums text-gray-900">
                        {qtyBooked}
                      </span>
                    </div>
                    {/* Per-category disposition breakdown. Only render
                        the rows with non-zero counts so a ONE_WAY
                        asset doesn't show a Returned=0 line, and
                        vice versa. */}
                    {qtyBreakdown.returned > 0 ? (
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-gray-600">Returned</span>
                        <span className="tabular-nums text-emerald-700">
                          {qtyBreakdown.returned}
                        </span>
                      </div>
                    ) : null}
                    {qtyBreakdown.consumed > 0 ? (
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-gray-600">Consumed</span>
                        <span className="tabular-nums text-gray-900">
                          {qtyBreakdown.consumed}
                        </span>
                      </div>
                    ) : null}
                    {qtyBreakdown.lost > 0 ? (
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-gray-600">Lost</span>
                        <span className="tabular-nums text-rose-700">
                          {qtyBreakdown.lost}
                        </span>
                      </div>
                    ) : null}
                    {qtyBreakdown.damaged > 0 ? (
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-gray-600">Damaged</span>
                        <span className="tabular-nums text-amber-700">
                          {qtyBreakdown.damaged}
                        </span>
                      </div>
                    ) : null}
                    {/* Summary row kept at the bottom as a total so
                        operators can sanity-check the split adds up. */}
                    <div className="mt-1 flex items-center justify-between gap-3 border-t border-gray-100 pt-1">
                      <span className="text-gray-600">Remaining</span>
                      <span
                        className={tw(
                          "tabular-nums",
                          qtyRemaining === 0
                            ? "text-gray-400"
                            : "font-medium text-amber-700"
                        )}
                      >
                        {qtyRemaining}
                      </span>
                    </div>
                  </div>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : qtyCheckedOut > 0 && qtyCheckedOut < qtyBooked ? (
            // Progressive checkout in flight, no returns yet. Mirrors
            // the disposition tooltip's structure but counts the
            // OUT-side: `checkedOut / booked` in amber to match the
            // `PARTIALLY_CHECKED_OUT_QTY_PENDING_RETURN` badge. No
            // breakdown rows here (qtyDispositioned === 0 by branch
            // guard, so returned/consumed/lost/damaged are all 0).
            // Upper guard `qtyCheckedOut < qtyBooked` matches the badge:
            // when ALL booked units are out (25/25), the asset status is
            // already CHECKED_OUT and the row falls through to the plain
            // booked-total display below — paired with the violet
            // "Checked out" status badge above.
            <TooltipProvider delayDuration={150}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex cursor-help items-center gap-1 tabular-nums text-amber-700">
                    <span className="font-medium">{qtyCheckedOut}</span>
                    <span className="text-gray-400">/ {qtyBooked}</span>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top" align="center" className="max-w-xs">
                  <div className="flex flex-col gap-1 text-xs">
                    <div className="font-semibold text-gray-900">
                      Partially checked out
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-gray-600">Checked out</span>
                      <span className="tabular-nums text-amber-700">
                        {qtyCheckedOut} / {qtyBooked}
                      </span>
                    </div>
                    {qtyOutstandingCheckout > 0 ? (
                      <div className="flex items-center justify-between gap-3 border-t border-gray-100 pt-1">
                        <span className="text-gray-600">
                          Still to check out
                        </span>
                        <span className="font-medium tabular-nums text-gray-900">
                          {qtyOutstandingCheckout}
                        </span>
                      </div>
                    ) : null}
                  </div>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            <span className="tabular-nums">{qtyBooked}</span>
          )
        ) : null}
      </Td>

      {/* If asset status is different than available, we need to show a label.
          Also surfaces the QT-only stock badges when the row's booked qty
          exceeds workspace headroom (RED, hard blocker) or physical-now
          availability on a not-started booking (AMBER, soft warning) —
          INDIVIDUAL assets stay on the existing `AvailabilityLabel` paths
          and never reach either badge. */}
      <Td
        className={tw(
          isKitAsset ? "bg-gray-50/50" : "" // Light background for kit assets
        )}
      >
        {!isFinished ? (
          <div className="flex flex-wrap items-center gap-1">
            <AvailabilityLabel asset={item} isCheckedOut={isCheckedOut} />
            {/* While the booking runs, the booking this item is promised to
                next decides by when it has to be back. */}
            <When truthy={isInProgress}>
              <NextReservationBadge kind="asset" id={item.id} />
            </When>
            {stockBadgeVariant === "insufficient" ? (
              <InsufficientStockBadge
                bookedQuantity={qtyBooked}
                availableUnits={availability?.bookable ?? 0}
              />
            ) : stockBadgeVariant === "pending-return" ? (
              <PendingReturnBadge
                bookedQuantity={qtyBooked}
                physicalUnitsNow={availability?.physicalNow ?? 0}
              />
            ) : null}
          </div>
        ) : null}
      </Td>
      <Td
        className={tw(
          isKitAsset ? "bg-gray-50/50" : "" // Light background for kit assets
        )}
      >
        <CategoryBadge category={category} linkToAssets />
      </Td>
      <Td
        className={tw(
          isKitAsset ? "bg-gray-50/50" : "" // Light background for kit assets
        )}
      >
        <ListItemTagsColumn tags={tags} linkToAssets />
      </Td>

      <Td
        className={tw(
          isKitAsset ? "bg-gray-50/50" : "" // Light background for kit assets
        )}
      >
        {sourceCell ? (
          <BookingSourceCell cell={sourceCell} rowLocation={item.location} />
        ) : item.location ? (
          <LocationBadge
            location={{
              id: item.location.id,
              name: item.location.name,
              parentId: item.location.parentId ?? undefined,
              childCount: item.location._count?.children ?? 0,
            }}
          />
        ) : (
          <EmptyTableValue />
        )}
      </Td>

      {shouldShowCheckoutColumns && (
        <>
          {/* Checked out on */}
          <Td
            className={tw(
              isKitAsset ? "bg-gray-50/50" : "" // Light background for kit assets
            )}
          >
            {checkedOutCell ? (
              <span className="text-sm text-gray-600">
                <DateS date={checkedOutCell.at} includeTime />
              </span>
            ) : (
              <EmptyTableValue />
            )}
          </Td>

          {/* Checked out by */}
          <Td
            className={tw(
              isKitAsset ? "bg-gray-50/50" : "" // Light background for kit assets
            )}
          >
            {checkedOutCell?.by ? (
              <span className="text-sm text-gray-600">
                <UserBadge user={checkedOutCell.by} />
              </span>
            ) : (
              <EmptyTableValue />
            )}
          </Td>
        </>
      )}

      {shouldShowCheckinColumns && (
        <>
          {/* Checked in on */}
          <Td
            className={tw(
              isKitAsset ? "bg-gray-50/50" : "" // Light background for kit assets
            )}
          >
            {/* A quantity-tracked slice returned in part has no marker and
                no single check-in instant (its returns live in
                ConsumptionLog across sessions), so it stays empty. */}
            {checkedInCell ? (
              <span className="text-sm text-gray-600">
                <DateS date={checkedInCell.at} includeTime />
              </span>
            ) : (
              <EmptyTableValue />
            )}
          </Td>

          {/* Checked in by */}
          <Td
            className={tw(
              isKitAsset ? "bg-gray-50/50" : "" // Light background for kit assets
            )}
          >
            {checkedInCell?.by ? (
              <span className="text-sm text-gray-600">
                <UserBadge user={checkedInCell.by} />
              </span>
            ) : (
              <EmptyTableValue />
            )}
          </Td>
        </>
      )}

      <Td
        className={tw(
          "pr-4 text-right",
          isKitAsset ? "bg-gray-50/50" : "" // Light background for kit assets
        )}
      >
        <When truthy={canSeeActions}>
          <AssetRowActionsDropdown
            asset={item}
            qtyAvailability={
              availability
                ? {
                    bookable: availability.bookable,
                    reserved: availability.reserved,
                    total: item.quantity ?? 0,
                  }
                : undefined
            }
          />
        </When>
      </Td>
    </>
  );
}
