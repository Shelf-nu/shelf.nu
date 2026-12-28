/**
 * API Route: Booking Assets Sidebar (the drawer's payload)
 *
 * Returns the per-booking `bookingAssets` rows plus the qty-progress maps the
 * bookings-list assets drawer (`BookingAssetsSidebar`) renders when a user
 * expands a row.
 *
 * The five bookings-list loaders deliberately no longer ship this data
 * (`includeAssets: false`): it is the heaviest thing on those routes and dead
 * weight for everyone who never opens a drawer. The `bookingAssets` shape here
 * is `BOOKINGS_LIST_ASSETS_INCLUDE` — the same constant `getBookings` attaches
 * on its eager path — which is what guarantees the drawer renders identically
 * whichever query supplied the rows.
 *
 * The read gate mirrors the bookings index exactly: `requirePermission`
 * (booking/read) for the org scope, `bookingDraftVisibilityClause` so drafts
 * stay creator-only, and `canSeeBooking` for the restricted-role custody
 * scope. `booking.read` passes for BASE and SELF_SERVICE too, so the org scope
 * alone would let either role fetch any booking's asset list by id.
 *
 * @see {@link file://./../../components/booking/booking-assets-sidebar.tsx}
 * @see {@link file://./../_layout+/bookings._index.tsx}
 */
import { AssetType } from "@prisma/client";
import { data, type LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import type { DispositionBreakdown } from "~/components/booking/booking-assets-sidebar";
import { db } from "~/database/db.server";
import {
  BOOKING_DISPOSITION_CATEGORIES,
  computeBookingSliceUnitCounts,
  type QtyBookingAssetRow,
} from "~/modules/booking/booking-slice-unit-counts.server";
import { BOOKINGS_LIST_ASSETS_INCLUDE } from "~/modules/booking/constants";
import { bookingDraftVisibilityClause } from "~/modules/booking/service.server";
import { COUNTS_ON_BOOKING } from "~/modules/consumption-log/constants";
import { canSeeBooking } from "~/utils/booking-authorization.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { error, getParams, payload } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

/**
 * A closed drawer keeps its fetcher mounted for as long as its row is on the
 * page, so without this every action on the bookings list would revalidate the
 * payload of every drawer anybody had opened. Reopening a drawer always
 * refetches (see `loadSidebarAssets`), so nothing goes stale by skipping this.
 *
 * This is a CLIENT export, unlike `loader` — every `*.server` import above is
 * referenced only inside the loader so none of them reaches the browser
 * bundle. See `.claude/rules/no-server-module-in-route-client-exports.md`.
 */
export function shouldRevalidate() {
  return false;
}

export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  const { bookingId } = getParams(params, z.object({ bookingId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { organizationId, access } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.booking,
      action: PermissionAction.read,
    });

    const booking = await db.booking.findFirst({
      where: {
        id: bookingId,
        organizationId,
        // Drafts are visible to their creator only — the same clause the index
        // applies, so this route cannot serve a row the list would hide.
        AND: [bookingDraftVisibilityClause(userId)],
      },
      select: {
        id: true,
        custodianUserId: true,
        status: true,
        creatorId: true,
        // Custody can be recorded on the team-member link alone; `canSeeBooking`
        // matches on either link, so select both.
        custodianTeamMember: { select: { userId: true } },
        ...BOOKINGS_LIST_ASSETS_INCLUDE,
      },
    });

    if (!booking) {
      throw new ShelfError({
        cause: null,
        title: "Not found",
        message: "Booking not found.",
        additionalData: { userId, bookingId, organizationId },
        label: "Booking",
        status: 404,
        shouldBeCaptured: false,
      });
    }

    if (!canSeeBooking({ access, booking, userId })) {
      throw new ShelfError({
        cause: null,
        message: "You are not authorized to view this booking",
        additionalData: { userId, bookingId, organizationId },
        label: "Booking",
        status: 403,
        shouldBeCaptured: false,
      });
    }

    const [dispositionRows, checkoutSessionRows] = await Promise.all([
      /**
       * This booking's disposition logs, per asset, slice tag and category.
       * Feeds the drawer's qty progress indicator and "Partially checked in"
       * badge. Grouped by `bookingAssetId` as well, because the drawer shows
       * one row per slice: a pool booked loose and through a kit has two
       * rows, and each compares its own units back with its own booked units.
       */
      db.consumptionLog.groupBy({
        by: ["assetId", "bookingAssetId", "category"],
        where: {
          ...COUNTS_ON_BOOKING,
          bookingId,
          category: { in: [...BOOKING_DISPOSITION_CATEGORIES] },
        },
        _sum: { quantity: true },
      }),
      /**
       * Progressive-checkout sessions for this booking, with the slice each
       * entry named, to drive the amber "partially checked out, no returns
       * yet" badge per row.
       */
      db.partialBookingCheckout.findMany({
        where: { bookingId },
        select: { assetIds: true, quantities: true, bookingAssetIds: true },
      }),
    ]);

    /**
     * The slices the counts are for: every quantity-tracked asset's
     * `BookingAsset` rows on this booking. An individual asset has no unit
     * counts to show.
     */
    const bookingAssetRowsByAsset = new Map<string, QtyBookingAssetRow[]>();
    for (const slice of booking.bookingAssets) {
      if (slice.asset.type !== AssetType.QUANTITY_TRACKED) continue;
      const rows = bookingAssetRowsByAsset.get(slice.asset.id) ?? [];
      rows.push({
        id: slice.id,
        quantity: slice.quantity,
        assetKitId: slice.assetKitId,
        checkedOutAt: slice.checkedOutAt,
        checkedOutQuantity: slice.checkedOutQuantity,
        sourceAllocation: slice.sourceAllocation,
      });
      bookingAssetRowsByAsset.set(slice.asset.id, rows);
    }

    /**
     * Per-SLICE counts, from the helper the booking overview and the mobile
     * booking detail read theirs from, so the drawer never counts a slice
     * differently: units back, their Returned / Consumed / Lost / Damaged
     * split (lost and damaged units should not read the same as units back
     * in the pool), and units checked out so far.
     */
    const counts = computeBookingSliceUnitCounts({
      bookingAssetRowsByAsset,
      dispositionLogs: dispositionRows.map((row) => ({
        assetId: row.assetId,
        bookingAssetId: row.bookingAssetId,
        category: row.category,
        quantity: row._sum.quantity ?? 0,
      })),
      checkoutSessions: checkoutSessionRows,
    });

    // Keyed by `BookingAsset.id`. Only slices this booking has: a checkout
    // session can still name a slice since removed from it. A slice with
    // nothing to report is left out: the drawer reads a missing entry as 0.
    const currentSliceIds = new Set(
      booking.bookingAssets.map((slice) => slice.id)
    );
    const dispositionedBySlice: Record<string, number> = {};
    const dispositionBreakdownBySlice: Record<string, DispositionBreakdown> =
      {};
    const checkedOutBySlice: Record<string, number> = {};
    for (const [sliceId, units] of counts.dispositionedByBookingAsset) {
      if (units === 0 || !currentSliceIds.has(sliceId)) continue;
      dispositionedBySlice[sliceId] = units;
      const breakdown = counts.breakdownByBookingAsset.get(sliceId);
      if (breakdown) dispositionBreakdownBySlice[sliceId] = breakdown;
    }
    for (const [sliceId, units] of counts.checkedOutByBookingAsset) {
      if (units > 0 && currentSliceIds.has(sliceId)) {
        checkedOutBySlice[sliceId] = units;
      }
    }

    return data(
      payload({
        bookingAssets: booking.bookingAssets,
        dispositionedBySlice,
        dispositionBreakdownBySlice,
        checkedOutBySlice,
      })
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, bookingId });
    return data(error(reason), { status: reason.status });
  }
}
