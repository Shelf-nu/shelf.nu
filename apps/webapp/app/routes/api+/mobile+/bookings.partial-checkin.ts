import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import { db } from "~/database/db.server";
import {
  assertMobileCanUseBookings,
  getMobileUserContext,
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { parseMobileBody } from "~/modules/api/mobile-body.server";
import { CLIENT_DECLARED_BOOKING_METHODS } from "~/modules/booking/checkout-method";
import { isOthersDraft } from "~/modules/booking/draft-visibility";
import {
  mobileReturnLocationsSchema,
  returnLocationChoicesFromRecord,
} from "~/modules/booking/return-location";
import { canChooseReturnLocation } from "~/modules/booking/return-location.server";
import { partialCheckinBooking } from "~/modules/booking/service.server";
import { getClientHint, type ClientHint } from "~/utils/client-hints";
import { makeShelfError, ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { canPartialCheckInOut } from "~/utils/permissions/role-access";
import { enforceUserRateLimit } from "~/utils/rate-limit.server";
import { MAX_LIST_ITEMS } from "~/utils/zod";

/**
 * POST /api/mobile/bookings/partial-checkin
 *
 * Partial check-in: checks in specific assets from an ONGOING/OVERDUE booking.
 * If all remaining assets are checked in, the booking transitions to COMPLETE.
 *
 * Eligibility mirrors the web checkin-assets loader through
 * `canPartialCheckInOut`: the manage-items rule (rejects COMPLETE / ARCHIVED /
 * CANCELLED), or, for roles whose policy has `bookings.partialScanAsCustodian`,
 * an ONGOING/OVERDUE booking the caller is the custodian of.
 *
 * Body: { bookingId: string, assetIds: string[], checkins?: [...],
 *   returnLocations?: Record<string, string>,
 *   method?: "scanned" | "selected", timeZone?: string }
 *
 * Response: { success, checkedInCount, remainingCount, isComplete,
 *   returnMoveShortfalls: [{ assetId, assetTitle, toLocationName, requested,
 *   moved, message }], booking }. `returnMoveShortfalls` lists the chosen
 *   return locations that received fewer units than were returned to them
 *   (the check-in still succeeds); empty when every unit moved.
 *
 * `method` says how the app collected the rows. The server cannot tell a scan
 * from a tick on this route, so a bundle that sends nothing is recorded with
 * `method: null` rather than a guess.
 *
 * @see {@link file://../../_layout+/bookings.$bookingId.overview.checkin-assets.tsx} web twin
 */
export async function action({ request }: ActionFunctionArgs) {
  try {
    const { user } = await requireMobileAuth(request);
    await enforceUserRateLimit(user.id, "bulk");

    const organizationId = await requireOrganizationAccess(request, user.id);

    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.booking,
      action: PermissionAction.checkin,
    });

    await assertMobileCanUseBookings(organizationId);

    const { bookingId, assetIds, checkins, returnLocations, method, timeZone } =
      await parseMobileBody(
        z.object({
          bookingId: z.string().min(1),
          // Legacy / INDIVIDUAL: bare asset ids. For a QUANTITY_TRACKED asset a
          // bare id still means "check in all remaining" (simple case); explicit
          // per-unit dispositions go in `checkins`. Optional so the picker can
          // send a QT-only, checkins-only payload.
          assetIds: z.array(z.string().min(1)).max(MAX_LIST_ITEMS).optional(),
          // Per-asset dispositions for QUANTITY_TRACKED assets: how many units
          // were returned / consumed / lost / damaged. Powers the mobile
          // check-in picker; mirrors the web drawer payload the service already
          // accepts.
          checkins: z
            .array(
              z.object({
                assetId: z.string().min(1),
                bookingAssetId: z.string().nullish(),
                returned: z.number().int().min(0).optional(),
                consumed: z.number().int().min(0).optional(),
                lost: z.number().int().min(0).optional(),
                damaged: z.number().int().min(0).optional(),
              })
            )
            .max(MAX_LIST_ITEMS)
            .optional(),
          /**
           * Where each standalone pool row's returned units go:
           * `{ [bookingAssetId or assetId]: locationId }`. Optional: without
           * it every unit returns to its origin. Moving placements takes
           * `asset: update` on top of the check-in right.
           */
          returnLocations: mobileReturnLocationsSchema,
          /**
           * How the app collected the rows: Scan to Check In sends `"scanned"`,
           * Select to Check In sends `"selected"`. Optional so older bundles
           * keep working, and an unknown value is recorded as `null` too: the
           * field only labels the batch, so it never refuses a hand-over.
           */
          method: z
            .enum(CLIENT_DECLARED_BOOKING_METHODS)
            .optional()
            .catch(undefined),
          timeZone: z.string().optional(),
        }),
        request,
        "Booking"
      );

    // Org-scoped booking lookup — a foreign-org booking id 404s here.
    const booking = await db.booking.findFirst({
      where: { id: bookingId, organizationId },
      select: {
        id: true,
        status: true,
        creatorId: true,
        from: true,
        to: true,
        custodianUserId: true,
      },
    });

    if (!booking) {
      return data(
        { error: { message: "Booking not found in this workspace." } },
        { status: 404 }
      );
    }

    const { access, roles } = await getMobileUserContext(
      user.id,
      organizationId
    );

    // Someone else's draft is out of reach for every role.
    const canCheckin =
      !isOthersDraft({ booking, userId: user.id }) &&
      canPartialCheckInOut({
        access,
        booking: {
          status: booking.status,
          custodianUserId: booking.custodianUserId,
        },
        userId: user.id,
        direction: "checkin",
      });

    if (!canCheckin) {
      throw new ShelfError({
        cause: null,
        title: "Action not allowed",
        message:
          "You cannot check in assets for this booking at the moment. The booking may not be ongoing or you may not have permission to manage its assets.",
        additionalData: { userId: user.id, bookingId, status: booking.status },
        label: "Booking",
        status: 403,
        shouldBeCaptured: false,
      });
    }

    // Derive hints the standard way: locale from the request's Accept-Language
    // header and timeZone from the CH-time-zone cookie (UTC fallback). Native
    // clients can't set that cookie, so they pass their device timeZone in the
    // body — prefer it when present.
    const hints: ClientHint = {
      ...getClientHint(request),
      ...(timeZone ? { timeZone } : {}),
    };

    // Choosing a destination moves placements: it takes the right to update
    // assets, which the service re-checks (fail closed) before it honours any
    // choice.
    const canMovePlacements = await canChooseReturnLocation({
      userId: user.id,
      organizationId,
      access,
      roles,
    });

    const result = await partialCheckinBooking({
      id: bookingId,
      organizationId,
      assetIds,
      checkins,
      returnLocations: returnLocationChoicesFromRecord(returnLocations),
      canMovePlacements,
      userId: user.id,
      hints,
      // Never guessed: a bundle that declared no method is recorded as null.
      provenance: { surface: "phone", method: method ?? null },
    });

    return data({
      success: true,
      checkedInCount: result.checkedInAssetCount,
      remainingCount: result.remainingAssetCount,
      isComplete: result.isComplete,
      // Chosen return locations that received fewer units than were returned
      // to them; the app shows each `message` with its success feedback.
      returnMoveShortfalls: result.returnMoveShortfalls,
      booking: {
        id: result.booking.id,
        name: result.booking.name,
        status: result.booking.status,
      },
    });
  } catch (cause) {
    const reason = makeShelfError(cause);
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
