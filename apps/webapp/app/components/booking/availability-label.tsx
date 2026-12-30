import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Booking } from "@prisma/client";
import { BookingStatus, KitStatus } from "@prisma/client";
import {
  Popover,
  PopoverContent,
  PopoverPortal,
  PopoverTrigger,
} from "@radix-ui/react-popover";
import { useLoaderData } from "react-router";
import { isQuantityTracked } from "~/modules/asset/utils";
import {
  hasAssetBookingConflicts,
  hasKitBookingConflicts,
} from "~/modules/booking/helpers";
import type { KitBookingSlice } from "~/modules/booking/helpers";
import { isOutOfServiceAndStillToGoOut } from "~/modules/booking/unavailable-assets";
import { hasCustody } from "~/modules/custody/utils";
import { outOfServiceKitMembers } from "~/modules/kit/out-of-service-members";
import type { KitOutOfServiceMember } from "~/modules/kit/out-of-service-members";
import type { AssetWithBooking } from "~/routes/_layout+/bookings.$bookingId.overview.manage-assets";
import type { KitForBooking } from "~/routes/_layout+/bookings.$bookingId.overview.manage-kits";
import { tw } from "~/utils/tw";
import { Button } from "../shared/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../shared/tooltip";

/**
 * There are 6 reasons an asset can be unavailable:
 * 1. It is out of service and this booking has not sent it out yet
 * 2. Its marked as not allowed for booking
 * 3. It is already in custody
 * 4. It is already booked for that period (within another booking)
 * 5. It is part of a kit and user is trying to add it individually
 * 6. Every free unit of its model is reserved by model on other bookings
 *    for that period (`asset.modelReservedElsewhere`, set by the picker
 *    loader)
 * Each reason has its own tooltip and label
 */
export function AvailabilityLabel({
  asset,
  isCheckedOut,
  showKitStatus,
  isAddedThroughKit,
  isAlreadyAdded,
}: {
  asset: AssetWithBooking;
  isCheckedOut: boolean;
  showKitStatus?: boolean;
  isAddedThroughKit?: boolean;
  isAlreadyAdded?: boolean;
}) {
  const { booking } = useLoaderData<{ booking: Booking }>();
  const isPartOfKit = (asset.assetKits ?? []).length > 0;

  /** User scanned the asset and it is already in booking */
  if (isAlreadyAdded) {
    return (
      <AvailabilityBadge
        badgeText="Already added to this booking"
        tooltipTitle="Asset is part of booking"
        tooltipContent="This asset is already added to the current booking."
      />
    );
  }

  /**
   * Out of service, and not yet sent out on this booking: it cannot be added,
   * reserved or checked out. The status badge beside this label already says
   * "Out of service", so the label says what that means here, "Unavailable",
   * and its tooltip gives the reason. Before the not-bookable rule, so an
   * asset that is both is explained as out of service. One this booking
   * already sent out may come back, and an archived one is left to the
   * archived rule.
   */
  if (
    isOutOfServiceAndStillToGoOut({
      checkedOutAt: asset.bookingAssets?.find(
        (slice) => slice.booking.id === booking.id
      )?.checkedOutAt,
      archivedAt: asset.archivedAt,
      outOfServiceAt: asset.outOfServiceAt,
    })
  ) {
    return (
      <AvailabilityBadge
        variant="error"
        badgeText="Unavailable"
        tooltipTitle="Asset is out of service"
        tooltipContent="An out-of-service asset can't be added to a booking, reserved or checked out until it is put back in service."
      />
    );
  }

  /**
   * Marked as not allowed for booking
   */

  if (!asset.availableToBook) {
    return (
      <AvailabilityBadge
        badgeText={"Unavailable"}
        tooltipTitle={"Asset is unavailable for bookings"}
        tooltipContent={
          "This asset is marked as unavailable for bookings by an administrator."
        }
      />
    );
  }

  /**
   * Asset is part of a kit
   */
  if (isPartOfKit && showKitStatus) {
    return (
      <AvailabilityBadge
        badgeText="Part of kit"
        tooltipTitle="Asset is part of a kit"
        tooltipContent="Remove the asset from the kit to add it individually."
      />
    );
  }

  /**
   * Has custody — skip for QUANTITY_TRACKED assets since they can have
   * partial custody while still having available units for booking.
   * The status badge and quantity picker already communicate availability.
   */
  if (
    hasCustody(asset.custody as Record<string, unknown>[] | null | undefined) &&
    !isQuantityTracked(asset)
  ) {
    return (
      <AvailabilityBadge
        badgeText={"In custody"}
        tooltipTitle={"Asset is in custody"}
        tooltipContent={
          "This asset is in custody of a team member making it currently unavailable for bookings."
        }
      />
    );
  }

  /**
   * Is booked for period - using client-side helper function
   */
  if (
    hasAssetBookingConflicts(asset, booking.id) &&
    !["ONGOING", "OVERDUE"].includes(booking.status)
  ) {
    const conflictingBooking = asset?.bookingAssets
      ?.map((ba) => ba.booking)
      .filter(
        (b) =>
          b.id !== booking.id &&
          (b.status === BookingStatus.ONGOING ||
            b.status === BookingStatus.OVERDUE ||
            b.status === BookingStatus.RESERVED)
      )
      .sort((a, b) => {
        // Sort by 'from' date descending to get the newest booking first
        const aDate = a.from ? new Date(a.from).getTime() : 0;
        const bDate = b.from ? new Date(b.from).getTime() : 0;
        return bDate - aDate;
      })[0];
    return (
      <AvailabilityBadge
        badgeText={"Already booked"}
        tooltipTitle={"Asset is already part of a booking"}
        hasLinks={Boolean(conflictingBooking)}
        tooltipContent={
          conflictingBooking ? (
            <span>
              This asset is added to a booking (
              <Button
                to={`/bookings/${conflictingBooking.id}`}
                target="_blank"
                variant={"inherit"}
                className={"!underline"}
              >
                {conflictingBooking?.name}
              </Button>
              ) that is overlapping the selected time period.
            </span>
          ) : (
            "This asset is added to a booking that is overlapping the selected time period."
          )
        }
      />
    );
  }

  /**
   * Is currently checked out.
   *
   * QUANTITY_TRACKED assets are exempted here as defense-in-depth:
   * `list-asset-content.tsx` already passes `isCheckedOut={false}` for QT
   * rows (because a QT asset can be "checked out" on this booking while
   * still having free units elsewhere). But `AvailabilityLabel` is also
   * mounted from other surfaces (asset pickers, drawers) where the
   * upstream `isCheckedOut` value may still leak in for a QT asset.
   * Belt-and-suspenders: skip the "Checked out" badge for QT regardless
   * of caller — the dedicated `InsufficientStockBadge` + status badge
   * already communicate the relevant state.
   */
  if (isCheckedOut && !isQuantityTracked(asset)) {
    /** We get the current active booking that the asset is checked out to so we can use its name in the tooltip contnet
     * NOTE: This will currently not work as we are returning only overlapping bookings with the query. I leave to code and we can solve it by modifying the DB queries: https://github.com/Shelf-nu/shelf.nu/pull/555#issuecomment-1877050925
     */
    const conflictingBooking = asset?.bookingAssets
      ?.map((ba) => ba.booking)
      .filter(
        (b) =>
          b.id !== booking.id &&
          (b.status === BookingStatus.ONGOING ||
            b.status === BookingStatus.OVERDUE)
      )
      .sort((a, b) => {
        // Sort by 'from' date descending to get the newest booking first
        const aDate = a.from ? new Date(a.from).getTime() : 0;
        const bDate = b.from ? new Date(b.from).getTime() : 0;
        return bDate - aDate;
      })[0];

    return (
      <AvailabilityBadge
        badgeText={"Checked out"}
        tooltipTitle={"Asset is currently checked out"}
        hasLinks={Boolean(conflictingBooking)}
        tooltipContent={
          conflictingBooking ? (
            <span>
              This asset is currently checked out as part of another booking (
              <Button
                to={`/bookings/${conflictingBooking.id}`}
                target="_blank"
                variant={"inherit"}
                className={"!underline"}
              >
                {conflictingBooking?.name}
              </Button>
              ) and should be available for your selected date range period
            </span>
          ) : (
            "This asset is currently checked out as part of another booking and should be available for your selected date range period"
          )
        }
      />
    );
  }

  /**
   * Every free unit of this asset's model is promised to other bookings by a
   * model reservation for the selected period, so this unit cannot be booked
   * by name. Same tone as "Already booked": the pool, not this unit, is taken.
   * Sits after the unit-level reasons, which describe this unit itself.
   */
  if (asset.modelReservedElsewhere) {
    return (
      <AvailabilityBadge
        badgeText="Reserved by model"
        tooltipTitle="Model is reserved for this period"
        tooltipContent="Other bookings reserved every free unit of this asset's model for the selected dates. Change the dates, or pick an asset of another model."
      />
    );
  }

  /**
   * User is viewing all assets and the assets is added in a booking through kit
   */
  if (isAddedThroughKit) {
    return (
      <AvailabilityBadge
        badgeText="Added through kit"
        tooltipTitle="Asset was added through a kit"
        tooltipContent="Remove the asset from the kit to add it individually."
      />
    );
  }

  return null;
}

/**
 * Visual variant for the shared `AvailabilityBadge` shell.
 *
 *  - `"warning"` (default) — the legacy amber treatment used by every
 *    pre-existing badge (Unavailable, In custody, Already booked, …).
 *  - `"error"` — red-tinted (BADGE_COLORS.red palette) for hard
 *    blockers like the new `InsufficientStockBadge`, where the booking
 *    cannot proceed at the booked quantity. Same shell + tooltip
 *    layout, only the color stops differ.
 */
export type AvailabilityBadgeVariant = "warning" | "error";

/**
 * A chip naming why an item is, or may not be, available, with the
 * explanation one step away.
 *
 * The chip takes keyboard focus, and the explanation opens on focus as well
 * as on hover. A tooltip closes the moment focus leaves its trigger, so an
 * explanation that holds links must pass `hasLinks`: it then opens in a
 * popover the reader can tab into.
 *
 * @param props.badgeText - The chip's words
 * @param props.tooltipTitle - Heading of the explanation
 * @param props.tooltipContent - Body of the explanation
 * @param props.hasLinks - The body holds links or other controls
 * @param props.focusable - `false` inside a control that already takes focus
 * @param props.variant - Colour treatment; amber by default
 */
export function AvailabilityBadge({
  badgeText,
  tooltipTitle,
  tooltipContent,
  className,
  variant = "warning",
  hasLinks = false,
  focusable = true,
  open,
  onOpenChange,
}: {
  badgeText: string;
  tooltipTitle: string;
  tooltipContent: string | ReactNode;
  className?: string;
  /**
   * Color treatment for the badge shell. Defaults to `"warning"` (amber)
   * for backwards compatibility with the existing call sites.
   */
  variant?: AvailabilityBadgeVariant;
  /**
   * Set when `tooltipContent` holds links or other controls. The explanation
   * then opens in a popover that keyboard focus can enter, instead of a
   * tooltip whose content it cannot reach.
   */
  hasLinks?: boolean;
  /**
   * Pass `false` when the chip sits inside a control that already takes
   * focus and names what the chip says (a link wrapping it), so the pair is
   * one tab stop and not two. Defaults to `true`.
   */
  focusable?: boolean;
  /**
   * Whether the tooltip shows, for a caller that opens it itself: the
   * control wrapping a chip that is not `focusable` takes the focus, so it
   * is the one that knows when a keyboard reader has arrived. Pass it with
   * `onOpenChange`; leave both out and the chip opens on its own hover and
   * focus. Ignored with `hasLinks`.
   */
  open?: boolean;
  /** Called when hover or Escape opens or closes the tooltip. */
  onOpenChange?: (open: boolean) => void;
}) {
  // Variant → palette classes. Kept inline (rather than via `BADGE_COLORS`
  // style props) so it composes with the rest of the shell's Tailwind
  // utilities and so existing call sites that pass a custom `className`
  // keep working. The hex values in `BADGE_COLORS.red` (#FFEBEE / #C62828)
  // are sourced via the Tailwind `red-50` / `red-700` tokens, which match
  // closely enough for this surface and keep us off hardcoded hex.
  const variantClasses =
    variant === "error"
      ? "bg-red-50 border-red-200 text-red-700"
      : "bg-warning-50 border-warning-200 text-warning-700";

  const shellClasses = tw(
    "inline-block px-[6px] py-[2px]",
    "rounded-md border",
    "text-xs",
    "availability-badge",
    // The chip is a tab stop, so it shows where focus is.
    "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-500",
    variantClasses,
    className
  );

  // Names the popover: Radix renders it as a dialog, which needs a name.
  const headingId = useId();

  const explanation = (
    <div className="max-w-[260px] text-left sm:max-w-[320px]">
      <h6 id={headingId} className="mb-1 text-xs font-semibold text-gray-700">
        {tooltipTitle}
      </h6>
      <div className="whitespace-normal text-xs font-medium text-gray-500">
        {tooltipContent}
      </div>
    </div>
  );

  if (hasLinks) {
    return (
      <AvailabilityBadgePopover
        badgeText={badgeText}
        shellClasses={shellClasses}
        labelledBy={headingId}
      >
        {explanation}
      </AvailabilityBadgePopover>
    );
  }

  return (
    <TooltipProvider delayDuration={100}>
      <Tooltip open={open} onOpenChange={onOpenChange}>
        <TooltipTrigger asChild>
          {/* why: a tooltip trigger has to take focus for a keyboard user to
              read the explanation, and Radix opens the tooltip on focus. It
              stays a span because the chip sits inside rows and links that
              are themselves clickable, where a nested button is invalid.
              The note role tells a screen reader this is more than loose
              text, so the explanation Radix attaches is announced with it. */}
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
          <span
            role={focusable ? "note" : undefined}
            tabIndex={focusable ? 0 : undefined}
            className={shellClasses}
          >
            {badgeText}
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="end">
          {explanation}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/** How long the pointer may be off the chip and its popover before it closes. */
const POPOVER_CLOSE_DELAY_MS = 150;

/**
 * The chip with its explanation in a popover, for explanations that hold
 * links.
 *
 * It opens on hover like the tooltip it stands in for, and on Enter, Space or
 * a click. Opened from the keyboard, focus moves into the popover so the
 * links are the next tab stops; Escape closes it and returns focus to the
 * chip. Opened by the pointer, focus stays where it was, on open and on
 * close, and the pointer leaving does not close a popover that holds focus.
 *
 * Clicks on the chip and inside the popover do not reach the row around
 * them: the rows that carry these chips select themselves on click.
 */
function AvailabilityBadgePopover({
  badgeText,
  shellClasses,
  labelledBy,
  children,
}: {
  badgeText: string;
  shellClasses: string;
  /** Id of the explanation's heading, which names the popover. */
  labelledBy: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  /**
   * Whether the keyboard put focus into the popover. Focus goes back to the
   * chip on close only then: a popover the pointer opened never held focus,
   * so closing it must leave focus where the reader has it.
   */
  const focusWentInside = useRef(false);

  const cancelClose = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);

  const openFromPointer = useCallback(() => {
    cancelClose();
    setOpen(true);
  }, [cancelClose]);

  const closeSoon = useCallback(() => {
    cancelClose();
    closeTimer.current = setTimeout(() => {
      // The pointer leaving does not close a popover the keyboard is in.
      if (contentRef.current?.contains(document.activeElement)) return;
      setOpen(false);
    }, POPOVER_CLOSE_DELAY_MS);
  }, [cancelClose]);

  // A pending close must not fire after the chip is gone.
  useEffect(() => cancelClose, [cancelClose]);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next) cancelClose();
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className={shellClasses}
          onMouseEnter={openFromPointer}
          onMouseLeave={closeSoon}
          onClick={(event) => {
            // Keep the click from selecting the row, and from toggling shut
            // a popover the hover has just opened.
            event.stopPropagation();
            event.preventDefault();
            cancelClose();
            // A click with no pointer detail comes from Enter or Space.
            const fromKeyboard = event.detail === 0;
            if (fromKeyboard) {
              focusWentInside.current = true;
              // Already open (the pointer is resting on the chip): Radix
              // moves focus only as a popover opens, so move it here.
              if (open) contentRef.current?.focus();
            }
            setOpen(true);
          }}
        >
          {badgeText}
        </button>
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent
          ref={contentRef}
          side="bottom"
          align="end"
          sideOffset={6}
          aria-labelledby={labelledBy}
          // z-[999999]: the layer the shared hover card uses, above the
          // dialogs and drawers these chips can sit in.
          className="z-[999999] rounded-md border bg-white p-3 text-sm font-medium shadow-lg"
          onMouseEnter={cancelClose}
          onMouseLeave={closeSoon}
          onClick={(event) => event.stopPropagation()}
          // Focus can also arrive after a pointer open, by clicking a link.
          onFocusCapture={() => {
            focusWentInside.current = true;
          }}
          onOpenAutoFocus={(event) => {
            // Only a keyboard open moves focus into the popover.
            if (!focusWentInside.current) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            // Radix returns focus to the chip on every close. That is right
            // after the keyboard was inside, and wrong after a hover, where
            // it would take focus from whatever the reader is typing in.
            if (!focusWentInside.current) event.preventDefault();
            focusWentInside.current = false;
          }}
        >
          {children}
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  );
}

/**
 * "Insufficient stock" badge for QT booking rows where the booked
 * quantity on this booking exceeds the units available across the
 * workspace pool (after subtracting operator custody, other-booking
 * reservations, and active checkouts elsewhere).
 *
 * Red-tinted (`variant="error"`) because — unlike the amber availability
 * warnings — this is a hard blocker: the booking cannot be checked out
 * at the booked quantity until the operator either reduces it or frees
 * units elsewhere in the workspace.
 *
 * NEVER renders for INDIVIDUAL assets — they have their own
 * "Already booked" / "Checked out" paths via `AvailabilityLabel`. Callers
 * must gate on `isQuantityTracked` before mounting this component.
 *
 * @param bookedQuantity - units this booking reserves of the asset
 * @param availableUnits - units free across the workspace right now
 */
export function InsufficientStockBadge({
  bookedQuantity,
  availableUnits,
}: {
  bookedQuantity: number;
  availableUnits: number;
}) {
  return (
    <AvailabilityBadge
      variant="error"
      badgeText="Insufficient stock"
      tooltipTitle="Not enough units available"
      tooltipContent={`This booking reserves ${bookedQuantity} units, but only ${availableUnits} are available across the workspace (after subtracting custody, other reservations, and active checkouts). Reduce the booked quantity or free up units before checking out.`}
    />
  );
}

/**
 * "Pending return" badge for QT booking rows on a not-yet-started booking
 * (DRAFT/RESERVED) whose booked quantity FITS within the booking's own
 * window (no genuine over-commit — see `InsufficientStockBadge`) but
 * currently exceeds what's physically on the shelf RIGHT NOW: some of the
 * needed units are checked out on OTHER bookings at this moment.
 *
 * Amber (`variant="warning"`, the default) because this is a SOFT signal,
 * not a blocker — those units are expected back before this booking starts.
 * Mirrors the tone of the existing INDIVIDUAL-asset "Checked out" badge
 * above (`AvailabilityLabel`, ~line 199: "...and should be available for
 * your selected date range period") for QUANTITY_TRACKED rows, which are
 * exempted from that badge (a QT asset can be checked out elsewhere while
 * still having free units — see the QT short-circuit at ~line 165).
 *
 * Callers decide WHEN to render this via `resolveQtyStockBadgeVariant`
 * (`~/utils/booking-assets`) — it returns `"pending-return"` only when the
 * booking hasn't started, the row isn't already checked out/fulfilled, and
 * `bookedQuantity <= bookable` but `bookedQuantity > physicalNow`.
 *
 * @param bookedQuantity - units this booking reserves of the asset
 * @param physicalUnitsNow - units physically on the shelf right now
 *   (window-independent "physical-now" headline; the rest are checked out
 *   elsewhere)
 */
export function PendingReturnBadge({
  bookedQuantity,
  physicalUnitsNow,
}: {
  bookedQuantity: number;
  physicalUnitsNow: number;
}) {
  return (
    <AvailabilityBadge
      variant="warning"
      badgeText="Checked out elsewhere"
      tooltipTitle="Some units are checked out right now"
      tooltipContent={`This booking reserves ${bookedQuantity} units, but only ${physicalUnitsNow} are physically on the shelf right now — the rest are checked out on other bookings. They're expected back before this booking starts, so no action is needed yet.`}
    />
  );
}

/**
 * A kit is not available for the following reasons
 * 1. Kit has unavailable status
 * 2. Kit or some asset is in custody
 * 3. Some of the assets are in custody
 * 4. Some of the assets are already booked for that period (for that booking)
 * 5. If kit has no assets
 * 6. An active member is out of service and this booking has not sent it out
 *    (`outOfServiceMembers`): the kit is booked whole, so it is refused whole.
 *    That refuses adding the kit, so it does not make a kit the booking
 *    already holds unavailable: the picker must still let it be taken off.
 *
 * @param kit - The kit as the picker reads it
 * @param currentBookingId - The booking being edited
 * @param options.alreadyOnBooking - The booking holds this kit already
 */
export function getKitAvailabilityStatus(
  kit: KitForBooking,
  currentBookingId: string,
  { alreadyOnBooking = false }: { alreadyOnBooking?: boolean } = {}
): {
  isCheckedOut: boolean;
  isCheckedOutInANonConflictingBooking: boolean;
  isInCustody: boolean;
  isKitWithoutAssets: boolean;
  someAssetMarkedUnavailable: boolean;
  someAssetHasUnavailableBooking: boolean;
  /** Active members out of service and still to go out on this booking. */
  outOfServiceMembers: KitOutOfServiceMember[];
  isKitUnavailable: boolean;
} {
  // Phase 3a renamed the implicit M2M `Asset.bookings` to the explicit
  // `BookingAsset` pivot, so we walk `bookingAssets` and pluck the
  // related booking from each pivot row. Main's `asset.bookings`
  // shape no longer exists in this branch's schema.
  const kitAssets = kit.assetKits.map((ak) => ak.asset);
  const bookings = kitAssets.flatMap(
    (asset) => asset?.bookingAssets.map((ba) => ba.booking) ?? []
  );

  /** Checks whether this is checked out in another not overlapping booking */
  const isCheckedOutInANonConflictingBooking =
    kit.status === KitStatus.CHECKED_OUT && bookings.length === 0;
  const isCheckedOut = kit.status === KitStatus.CHECKED_OUT;
  // For QUANTITY_TRACKED assets, `Custody` rows reflect partial
  // operator allocations on a single pooled asset — they should not
  // flag the whole kit as in-custody just because Pleb is holding 4
  // of 80 Pens. Only INDIVIDUAL custody rows escalate to the kit
  // level. Mirrors the qty-aware exemptions in the kit
  // ActionsDropdown + manage-assets picker fixed in 4a-Polish.
  const isInCustody =
    kit.status === "IN_CUSTODY" ||
    kitAssets.some((a) => !isQuantityTracked(a) && hasCustody(a.custody));

  const isKitWithoutAssets = kitAssets.length === 0;

  const someAssetMarkedUnavailable = kitAssets.some((a) => !a.availableToBook);

  // A member this booking has already sent out started before it went out of
  // service and may come back, so it does not hold the rest of the kit back.
  const outOfServiceMembers = outOfServiceKitMembers(
    kitAssets.filter(
      (asset) =>
        !asset.bookingAssets.some(
          (slice) =>
            slice.booking.id === currentBookingId && !!slice.checkedOutAt
        )
    )
  );

  // Apply same booking conflict logic as isCheckedOut
  const someAssetHasUnavailableBooking = kitAssets.some((asset) =>
    hasAssetBookingConflicts(asset, currentBookingId)
  );

  /**
   * `hasAssetBookingConflicts` exempts QUANTITY_TRACKED assets — several
   * bookings may legitimately share one asset's free pool — so a kit made
   * only of those never trips the check above. A kit is exclusive the way
   * an INDIVIDUAL asset is: collect each membership's OWN kit-driven slices
   * (a row whose `assetKitId` matches THIS membership's id, never a
   * standalone row of the same asset or a slice booked under a different
   * membership) and let `hasKitBookingConflicts` decide.
   */
  const kitHasUnavailableBooking = kit.assetKits.some((ak) => {
    const slices: KitBookingSlice[] = (ak.asset?.bookingAssets ?? []).filter(
      (ba) => ba.assetKitId === ak.id
    );
    return hasKitBookingConflicts(slices, currentBookingId);
  });

  return {
    isCheckedOut,
    isCheckedOutInANonConflictingBooking,
    isInCustody,
    isKitWithoutAssets,
    someAssetMarkedUnavailable,
    someAssetHasUnavailableBooking:
      someAssetHasUnavailableBooking || kitHasUnavailableBooking,
    outOfServiceMembers,
    isKitUnavailable: [
      isInCustody,
      isKitWithoutAssets,
      !alreadyOnBooking && outOfServiceMembers.length > 0,
    ].some(Boolean),
  };
}

export function KitAvailabilityLabel({ kit }: { kit: KitForBooking }) {
  const { booking } = useLoaderData<{ booking: Booking }>();

  const {
    isCheckedOut,
    isCheckedOutInANonConflictingBooking,
    someAssetMarkedUnavailable,
    isInCustody,
    isKitWithoutAssets,
    someAssetHasUnavailableBooking,
    outOfServiceMembers,
  } = getKitAvailabilityStatus(kit, booking.id);

  // Check if kit is checked out in current booking - don't show availability label
  const isCheckedOutInCurrentBooking =
    isCheckedOut &&
    kit.assetKits.some((ak) =>
      ak.asset.bookingAssets.some(
        (ba) =>
          ba.booking.id === booking.id &&
          ["ONGOING", "OVERDUE"].includes(ba.booking.status)
      )
    );

  // Case 1: Kit is checked out in current booking - don't show availability label
  // `KitPickerStatus` shows the CHECKED_OUT chip instead
  if (isCheckedOutInCurrentBooking) {
    return null;
  }

  // First of the reasons: the kit is refused whole until the member is put
  // back in service or taken out of the kit, so the label names it.
  if (outOfServiceMembers.length > 0) {
    return (
      <AvailabilityBadge
        variant="error"
        badgeText="Contains out-of-service assets"
        tooltipTitle="Kit holds an out-of-service asset"
        tooltipContent={`${outOfServiceMembers
          .map((member) => `"${member.title}"`)
          .join(", ")} ${
          outOfServiceMembers.length === 1 ? "is" : "are"
        } out of service. The kit can't be added to a booking, reserved or checked out until ${
          outOfServiceMembers.length === 1 ? "it is" : "they are"
        } put back in service or removed from the kit.`}
      />
    );
  }

  if (isInCustody) {
    return (
      <AvailabilityBadge
        badgeText="In custody"
        tooltipTitle="Kit is in custody"
        tooltipContent="This kit is in custody or it contains some assets that are in custody."
      />
    );
  }

  if (isCheckedOut) {
    return (
      <AvailabilityBadge
        badgeText="Checked out"
        tooltipTitle="Kit is checked out"
        tooltipContent={
          isCheckedOutInANonConflictingBooking
            ? "This kit is currently checked out as part of another booking and should be available for your selected date range period"
            : "This kit is currently checked out and is not available for your selected date range period"
        }
      />
    );
  }

  if (isKitWithoutAssets) {
    return (
      <AvailabilityBadge
        badgeText="No assets"
        tooltipTitle="No assets in kit"
        tooltipContent="There are no assets added to this kit yet."
      />
    );
  }

  if (someAssetMarkedUnavailable) {
    return (
      <AvailabilityBadge
        badgeText="Contains non-bookable assets"
        tooltipTitle="Kit is unavailable for check-out"
        tooltipContent="Some assets in this kit are marked as non-bookable. You can still add the kit to your booking, but you must remove the non-bookable assets to proceed with check-out."
      />
    );
  }

  if (someAssetHasUnavailableBooking) {
    return (
      <AvailabilityBadge
        badgeText="Already booked"
        tooltipTitle="Kit is already part of a booking"
        tooltipContent="This kit is already added to another booking."
      />
    );
  }

  return null;
}
