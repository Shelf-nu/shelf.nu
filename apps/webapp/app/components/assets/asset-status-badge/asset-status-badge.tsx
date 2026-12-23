/**
 * Asset Status Badge
 *
 * The badge shown next to an asset's title across the app. Picks the
 * right label + color from {@link ExtendedAssetStatus}, and for
 * QUANTITY_TRACKED assets renders a richer "Partially X" treatment
 * with a hover-card breakdown (standalone / via-kit slices, per
 * booking, custody, availability).
 *
 * **Performance:** the qty-aware breakdown is lazy-fetched on the
 * first cursor enter via `/api/assets/:id/quantity-breakdown` so an
 * index of 100 rows pays zero per-row cost up-front. When the asset
 * detail page passes `bookingAssets` + `assetKits` inline through
 * `asset`, the hover-card is instant. The assets index passes its server
 * figures as `quantityBreakdown` with `quantityListsDeferred`: the label
 * and totals come from those figures, and the first hover fetches only
 * the booking and kit lists.
 *
 * **Out of service** follows the shared display rule (`assetDisplayState`):
 * "Out of service" replaces "Available", and an asset someone holds keeps its
 * status with a red chip beside it. The hover card then lists the reason,
 * since when and the expected-back date. `outOfService` is required with every
 * key present, so a caller must pass what its query fetched; see
 * {@link file://./out-of-service-fields.ts} for what happens when it did not.
 * Quantity-tracked pools cannot be out of service and ignore it.
 *
 * @see {@link file://./quantity-data.ts}
 * @see {@link file://./quantity-tooltip-content.tsx}
 * @see {@link file://./out-of-service-fields.ts}
 * @see {@link file://./../../../routes/api+/assets.$assetId.quantity-breakdown.ts}
 */

import { useMemo, useState } from "react";
import { AssetStatus } from "@prisma/client";
import { ASSET_DISPLAY_STATE_LABELS } from "@shelf/labels";
import useApiQuery from "~/hooks/use-api-query";
import { useRerenderAt } from "~/hooks/use-rerender-at";
import { isQuantityTracked } from "~/modules/asset/utils";
import type { OngoingBookingPayload } from "~/routes/api+/assets.$assetId.ongoing-booking";
import { BADGE_COLORS } from "~/utils/badge-colors";
import type { ExtendedAssetStatus } from "~/utils/booking-assets";
import { tw } from "~/utils/tw";
import {
  readOutOfServiceFields,
  resolveStatusSlot,
  type OutOfServiceFields,
} from "./out-of-service-fields";
import {
  getQuantityBadgeLabelAndColor,
  getNextReservationExpiry,
  getQuantityData,
  type QuantityAwareAsset,
  type QuantityBreakdown,
} from "./quantity-data";
import { QuantityTooltipContent } from "./quantity-tooltip-content";
import { assetStatusColorMap, userFriendlyAssetStatus } from "./status-labels";
import { Badge } from "../../shared/badge";
import { Button } from "../../shared/button";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "../../shared/hover-card";
import { UnavailableBadge } from "../../shared/unavailable-badge";
import { ArchivedBadge } from "../archived-badge";
import { OutOfServiceChip } from "../out-of-service-chip";
import { OutOfServiceDetails } from "../out-of-service-details";

/** The tooltip on the "Not bookable" chip beside an asset's status. */
const NOT_BOOKABLE_TITLE = "This asset is marked as unavailable for bookings";

export function AssetStatusBadge({
  id,
  status,
  suppressQtyAware = false,
  availableToBook = true,
  asset,
  quantityBreakdown,
  quantityListsDeferred = false,
  isArchived,
  outOfService,
}: {
  id: string;
  status: ExtendedAssetStatus;
  availableToBook: boolean;
  /**
   * Whether the asset is archived. Archived wins over everything else: the
   * badge shows "Archived" alone, without the status or any chip.
   */
  isArchived: boolean;
  /**
   * The asset's out-of-service state, every key as the query fetched it
   * (`outOfServiceFieldsOf(row)` reads them off a row). A key that is
   * `undefined` is a query that did not fetch it: it throws outside
   * production and is drawn as in service in production.
   */
  outOfService: OutOfServiceFields;
  /**
   * Booking-row escape hatch for the qty-aware treatment. When `true`
   * AND the asset is `QUANTITY_TRACKED`, the badge:
   *
   *  1. Skips the lazy `/api/assets/:id/quantity-breakdown` fetch — no
   *     per-row fan-out on booking surfaces that render many rows.
   *  2. Renders the caller-supplied `status` via the plain
   *     `assetStatusColorMap` + `userFriendlyAssetStatus` shell (no
   *     "Partially X" relabeling, no hover-card breakdown).
   *
   * Booking rows have their own per-row signals (`InsufficientStockBadge`,
   * the row-local "Checked out N/M" pill, the dedicated check-IN/out
   * progress badges) that already convey the qty story for THIS booking;
   * the global qty breakdown would only add noise + spurious "Partially
   * X" relabels driven by other bookings' state. INDIVIDUAL assets are
   * unaffected — this flag is a no-op for them.
   *
   * Defaults to `false` so every existing caller keeps the rich qty-aware
   * behavior unchanged.
   */
  suppressQtyAware?: boolean;
  /**
   * When provided, the badge auto-detects quantity-tracked assets and
   * renders a quantity-aware status (e.g., "Partial custody") with a
   * tooltip showing the breakdown. The asset must include `type`,
   * `quantity`, and `custody` fields for quantity display to work.
   * Falls back to standard status if data is missing.
   */
  asset?: QuantityAwareAsset | null;
  /**
   * A breakdown the CALLER has already computed server-side. When supplied it
   * wins over deriving one from `asset` and decides the label from first
   * paint, and the badge does not fetch `/quantity-breakdown` unless
   * `quantityListsDeferred` is set.
   *
   * Deriving from `asset` needs `custody` AND `bookingAssets` on the row. A
   * list surface without booking slices (the assets index) would derive
   * reserved/checkedOut = 0 and show the raw `Asset.status`, so it passes the
   * server's numbers here instead. The badge then agrees with the `Available`
   * and `Stock status` columns beside it, because it is the same arithmetic.
   */
  quantityBreakdown?: QuantityBreakdown | null;
  /**
   * Set when `quantityBreakdown` carries the figures but not the per-booking
   * and per-kit lists (the assets index, which cannot ship every row's
   * bookings). The label and totals still come from `quantityBreakdown`; the
   * first hover lazily fetches `/api/assets/:id/quantity-breakdown` and only
   * its `bookingAssets` and `assetKits` are merged in, so the hover card can
   * list and link the bookings and kits holding units.
   *
   * Leave unset when `quantityBreakdown` already includes the lists (the
   * asset page): the badge then never fetches.
   */
  quantityListsDeferred?: boolean;
}) {
  /**
   * `getQuantityData` reads the clock: a reservation stops counting once its
   * end passes. A page left open re-derives at the next such end, and the
   * tick below is what makes the memos recompute then.
   */
  const expiryTick = useRerenderAt(getNextReservationExpiry(asset));
  const derivedQuantityData = useMemo(
    () => getQuantityData(asset),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- why: `expiryTick` marks the moment the clock-dependent result changes
    [asset, expiryTick]
  );
  const inlineQuantityData = quantityBreakdown ?? derivedQuantityData;

  // Whether the asset is actually QT (by schema type). Used to gate the
  // qty-aware render branch AND the `ongoing-booking` fetch (the latter
  // exists for INDIVIDUAL assets only).
  const isQtyTracked = asset ? isQuantityTracked(asset) : false;

  /**
   * Lazy-fetch the breakdown for qty-tracked assets that didn't get
   * `bookingAssets` from the loader (asset index, picker rows, scanner
   * drawer, etc.). The fetch is gated on `hasInteracted` so unhovered
   * rows on a 100-row index don't fan out N parallel requests. Once
   * the cursor enters the badge we kick the request off — by the time
   * the Radix hover-card opens (~150ms later) the data is usually ready.
   */
  const [hasInteracted, setHasInteracted] = useState(false);
  // `suppressQtyAware` also disables the lazy fetch: when the caller has
  // told us they don't want the qty-aware breakdown, paying the network
  // cost would be wasted bandwidth (the data isn't rendered).
  const listsDeferred = !!quantityBreakdown && quantityListsDeferred;
  const needsLazyBreakdown =
    isQtyTracked && !suppressQtyAware && (!inlineQuantityData || listsDeferred);
  const { data: lazyAsset } = useApiQuery<QuantityAwareAsset>({
    api: `/api/assets/${id}/quantity-breakdown`,
    enabled: needsLazyBreakdown && hasInteracted,
  });
  const lazyExpiryTick = useRerenderAt(getNextReservationExpiry(lazyAsset));
  const lazyQuantityData = useMemo(
    () => getQuantityData(lazyAsset ?? null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- why: `lazyExpiryTick` marks the moment the clock-dependent result changes
    [lazyAsset, lazyExpiryTick]
  );
  /**
   * With deferred lists the caller's figures stay authoritative (label,
   * totals, `freeNow`) and the fetched breakdown contributes only its lists.
   * Until the fetch lands the card shows totals alone.
   */
  const quantityData = useMemo(() => {
    if (listsDeferred && quantityBreakdown) {
      return lazyQuantityData
        ? {
            ...quantityBreakdown,
            bookingAssets: lazyQuantityData.bookingAssets,
            assetKits: lazyQuantityData.assetKits,
          }
        : quantityBreakdown;
    }
    return inlineQuantityData ?? lazyQuantityData;
  }, [listsDeferred, quantityBreakdown, inlineQuantityData, lazyQuantityData]);

  // Fetch the ongoing booking from API when asset is CHECKED_OUT.
  // Skip for quantity-tracked assets — they handle multi-booking
  // display via the breakdown endpoint above. The `!isQtyTracked` check
  // also covers the `suppressQtyAware` case: on booking surfaces the row
  // status frequently is `CHECKED_OUT` (current booking is the one
  // checking it out), and triggering an `ongoing-booking` fan-out for
  // every QT row would be wasted work — the booking row already shows
  // the relevant context inline.
  // `booking` is null when no active booking holds the asset or when the
  // viewer may not see the one that does.
  const { data } = useApiQuery<OngoingBookingPayload>({
    api: `/api/assets/${id}/ongoing-booking`,
    enabled: status === AssetStatus.CHECKED_OUT && !isQtyTracked,
  });

  /** The fetched state, or null while the asset is in service. */
  const outOfServiceState = readOutOfServiceFields(outOfService, id);

  const bookingToShow = useMemo(() => {
    if (status !== AssetStatus.CHECKED_OUT) {
      return null;
    }

    return data?.booking ?? null;
  }, [data, status]);

  /**
   * Archived dominates the status display: a single, calm "Archived" badge,
   * with no live status, no out-of-service chip and no "Not bookable" chip.
   * The asset can't be booked or used while archived, so its underlying state
   * alongside would force the reader to reconcile two signals (issue #382).
   */
  if (isArchived) {
    return <ArchivedBadge />;
  }

  /**
   * For quantity-tracked assets, render the qty-aware branch even before
   * the lazy fetch resolves. The label falls back to the asset's bare
   * status until the breakdown lands; on resolve, "Checked out" may refine
   * to "Partially checked out" etc. The hover-card stays empty until
   * either inline or lazy data is available — Radix HoverCard skips
   * rendering when the content is empty.
   */
  if (isQtyTracked) {
    /**
     * Booking-context pseudo-statuses (`PARTIALLY_CHECKED_IN`,
     * `PARTIALLY_CHECKED_IN_QTY`) are set by the caller when this row
     * is rendered inside a booking that's been (partially) checked in.
     * They describe the asset's state *for this specific booking* and
     * must win over the global qty-aware breakdown — otherwise an asset
     * that's been fully checked back inside a kit slice keeps showing
     * "Partially checked out" because its global `bookingAssets`
     * snapshot still reflects the reservation.
     */
    const isBookingContextStatus =
      status === "PARTIALLY_CHECKED_IN" ||
      status === "PARTIALLY_CHECKED_IN_QTY" ||
      status === "PARTIALLY_CHECKED_OUT_QTY" ||
      status === "PARTIALLY_CHECKED_OUT_QTY_PENDING_RETURN";

    // When the caller has opted out via `suppressQtyAware`, the
    // caller-supplied `status` is authoritative — we never relabel based
    // on the global qty breakdown. This is what keeps an AVAILABLE QT
    // booking row reading as "Available" even though the global
    // `bookingAssets` snapshot might otherwise infer "Partial custody"
    // from other-booking/custody activity.
    const useCallerStatus =
      suppressQtyAware || isBookingContextStatus || !quantityData;

    const { label, colors } = useCallerStatus
      ? {
          label: userFriendlyAssetStatus(status),
          colors: assetStatusColorMap(status),
        }
      : getQuantityBadgeLabelAndColor(quantityData);

    return (
      <span
        className="flex flex-wrap items-center gap-1.5"
        onMouseEnter={
          needsLazyBreakdown && !hasInteracted
            ? () => setHasInteracted(true)
            : undefined
        }
      >
        <HoverCard openDelay={150} closeDelay={150}>
          <HoverCardTrigger asChild>
            <span>
              <Badge color={colors.bg} textColor={colors.text}>
                {label}
              </Badge>
            </span>
          </HoverCardTrigger>
          {/* Mirror the label decision: only mount the global qty
              breakdown when the qty-aware label is the one being shown.
              When `useCallerStatus` is true (booking-context status,
              `suppressQtyAware`, or no data yet), the chip is plain and
              the breakdown popover would be misleading — hide it. */}
          {!useCallerStatus && (
            <HoverCardContent
              side="bottom"
              className="w-[26rem] max-w-[calc(100vw-2rem)]"
            >
              <QuantityTooltipContent data={quantityData} />
            </HoverCardContent>
          )}
        </HoverCard>
        {!availableToBook && <UnavailableBadge title={NOT_BOOKABLE_TITLE} />}
      </span>
    );
  }

  const slot = resolveStatusSlot({
    status,
    isArchived,
    outOfServiceAt: outOfServiceState?.at ?? null,
  });
  const showsOutOfService = outOfServiceState !== null;
  const colors =
    slot.kind === "out-of-service"
      ? BADGE_COLORS.red
      : assetStatusColorMap(status);
  const label =
    slot.kind === "out-of-service"
      ? ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE
      : userFriendlyAssetStatus(status);

  // The hover card has something to say: the out-of-service details, or the
  // booking that holds the asset.
  const hasDetails = Boolean(outOfServiceState || bookingToShow);

  // `availableToBook` is synced on the front-end rather than folded into the
  // stored status: keeping the two in step on the backend is error prone. An
  // out-of-service asset says more than "Not bookable", so that chip is left out.
  return (
    <HoverCard openDelay={0}>
      <HoverCardTrigger asChild>
        {/* Focusable only when the card adds something: Radix opens it on
            focus, which is how a keyboard user reads it. */}
        <span
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- why: the hover card opens on focus, and the badge never sits inside a link
          tabIndex={hasDetails ? 0 : undefined}
          className={tw(
            "flex flex-wrap items-center gap-1.5",
            hasDetails &&
              "rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-1"
          )}
        >
          <Badge color={colors.bg} textColor={colors.text}>
            {label}
          </Badge>
          {slot.kind === "status" && slot.outOfServiceChip ? (
            <OutOfServiceChip />
          ) : null}
          {!availableToBook && !showsOutOfService ? (
            <UnavailableBadge title={NOT_BOOKABLE_TITLE} />
          ) : null}
        </span>
      </HoverCardTrigger>

      {hasDetails ? (
        // Wide enough for a reason near its length cap to read in a few
        // lines, never wider than the screen.
        <HoverCardContent
          side="top"
          className="w-max min-w-36 max-w-[min(24rem,calc(100vw-2rem))]"
        >
          {outOfServiceState ? (
            <div className="flex flex-col gap-2">
              <p className="text-sm font-semibold text-gray-900">
                {ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE}
              </p>
              <OutOfServiceDetails fields={outOfServiceState} />
            </div>
          ) : null}
          {bookingToShow ? (
            <div className={outOfServiceState ? "mt-2 border-t pt-2" : ""}>
              {/* A viewer who may see who holds the asset but not open the
                  booking gets its name without a link that would dead-end. */}
              {bookingToShow.canOpen ? (
                <Button
                  variant="link-gray"
                  to={`/bookings/${bookingToShow.id}`}
                  target="_blank"
                >
                  {bookingToShow.name}
                </Button>
              ) : (
                <span className="text-sm text-gray-600">
                  {bookingToShow.name}
                </span>
              )}
            </div>
          ) : null}
        </HoverCardContent>
      ) : null}
    </HoverCard>
  );
}
