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
import { data, type LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import type { DispositionBreakdown } from "~/components/booking/booking-assets-sidebar";
import { db } from "~/database/db.server";
import {
  attributeDispositionSplitByBookingAsset,
  BOOKING_DISPOSITION_CATEGORIES,
} from "~/modules/booking/checkout-attribution";
import { BOOKINGS_LIST_ASSETS_INCLUDE } from "~/modules/booking/constants";
import { bookingDraftVisibilityClause } from "~/modules/booking/service.server";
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
          bookingId,
          category: { in: [...BOOKING_DISPOSITION_CATEGORIES] },
        },
        _sum: { quantity: true },
      }),
      /**
       * Progressive-checkout sessions for this booking, summed per asset to
       * drive the amber "partially checked out, no returns yet" badge.
       */
      db.partialBookingCheckout.findMany({
        where: { bookingId },
        select: { assetIds: true, quantities: true },
      }),
    ]);

    /**
     * Per-SLICE disposition totals and their per-category breakdown, keyed by
     * `BookingAsset.id`. The tooltip shows Returned / Consumed / Lost /
     * Damaged separately: lost and damaged units should not read the same as
     * units back in the pool.
     *
     * Each asset's logs are attributed to its slices with the rule every
     * other booking surface uses (`attributeDispositionSplitByBookingAsset`):
     * a tagged log counts on its slice, untagged ones fill the loose slice
     * first, then the kit slices.
     */
    type DispositionCategory = (typeof BOOKING_DISPOSITION_CATEGORIES)[number];
    const logsByAsset = new Map<
      string,
      {
        bookingAssetId: string | null;
        quantity: number;
        category: DispositionCategory;
      }[]
    >();
    for (const row of dispositionRows) {
      const logs = logsByAsset.get(row.assetId) ?? [];
      logs.push({
        bookingAssetId: row.bookingAssetId,
        quantity: row._sum.quantity ?? 0,
        category: row.category as DispositionCategory,
      });
      logsByAsset.set(row.assetId, logs);
    }
    const slicesByAsset = new Map<
      string,
      { id: string; quantity: number; assetKitId: string | null }[]
    >();
    for (const slice of booking.bookingAssets) {
      const slices = slicesByAsset.get(slice.asset.id) ?? [];
      slices.push({
        id: slice.id,
        quantity: slice.quantity,
        assetKitId: slice.assetKitId,
      });
      slicesByAsset.set(slice.asset.id, slices);
    }

    const dispositionedBySlice: Record<string, number> = {};
    const dispositionBreakdownBySlice: Record<string, DispositionBreakdown> =
      {};
    for (const [assetId, logs] of logsByAsset) {
      const slices = slicesByAsset.get(assetId) ?? [];
      const splitBySlice = attributeDispositionSplitByBookingAsset({
        bookingAssetRows: slices,
        consumptionLogs: logs,
      });
      // Only this booking's current slices: a log still tagged with a slice
      // the booking no longer has is not a row the drawer draws.
      for (const slice of slices) {
        const split = splitBySlice.get(slice.id);
        if (!split) continue;
        const total =
          split.returned + split.consumed + split.lost + split.damaged;
        if (total === 0) continue;
        dispositionedBySlice[slice.id] = total;
        dispositionBreakdownBySlice[slice.id] = split;
      }
    }

    /**
     * Per-asset progressively-checked-out total.
     *
     * Legacy fallback: pre-progressive-checkout rows have
     * `quantities[].length !== assetIds[].length` (often empty). Count one
     * unit per occurrence in that case, matching the service-layer read
     * convention (`countCheckedOutUnitsForAsset` in
     * `~/modules/booking/service.server`).
     */
    const checkedOutByAsset: Record<string, number> = {};
    for (const session of checkoutSessionRows) {
      const ids = session.assetIds ?? [];
      const qtys = session.quantities ?? [];
      const aligned = qtys.length === ids.length;
      for (let i = 0; i < ids.length; i += 1) {
        const assetId = ids[i];
        const quantity = aligned ? qtys[i] ?? 1 : 1;
        checkedOutByAsset[assetId] =
          (checkedOutByAsset[assetId] ?? 0) + quantity;
      }
    }

    return data(
      payload({
        bookingAssets: booking.bookingAssets,
        dispositionedBySlice,
        dispositionBreakdownBySlice,
        checkedOutByAsset,
      })
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, bookingId });
    return data(error(reason), { status: reason.status });
  }
}
