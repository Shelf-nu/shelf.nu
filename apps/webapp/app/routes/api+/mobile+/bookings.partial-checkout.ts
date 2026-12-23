import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import { CheckoutIntentEnum } from "~/components/booking/checkout-dialog";
import { db } from "~/database/db.server";
import { clientHasCapability } from "~/modules/api/capabilities.server";
import {
  getMobileUserContext,
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
  assertMobileCanUseBookings,
} from "~/modules/api/mobile-auth.server";
import { parseMobileBody } from "~/modules/api/mobile-body.server";
import {
  MOBILE_OUT_OF_SERVICE_STATUS,
  mobileOutOfServiceRefusalFrom,
} from "~/modules/api/mobile-out-of-service.server";
import { CLIENT_DECLARED_BOOKING_METHODS } from "~/modules/booking/checkout-method";
import {
  mobileDispatchSummary,
  mobileSourceLocationsSchema,
  sourceSubmissionFromRecord,
} from "~/modules/booking/checkout-source-location";
import { partialCheckoutBooking } from "~/modules/booking/service.server";
import type { DispatchedSlice } from "~/modules/booking/sources/booking-sources.server";
import { validateBookingOwnership } from "~/utils/booking-authorization.server";
import { BOOKING_WRITE_RULE_SELECT } from "~/utils/bookings";
import { getClientHint, type ClientHint } from "~/utils/client-hints";
import { makeShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { MAX_LIST_ITEMS } from "~/utils/zod";

/**
 * Mobile API — progressive (partial) check-out for a booking.
 *
 * `POST /api/mobile/bookings/partial-checkout`. Checks out the given assets from
 * a RESERVED/ONGOING/OVERDUE booking; the first checkout transitions the booking
 * to ONGOING (or OVERDUE if past its end). Authenticates the mobile session,
 * resolves the org, and requires the `booking:checkout` permission before
 * delegating to {@link partialCheckoutBooking}.
 *
 * @param args - Remix action args; `request` carries the JSON body
 *   `{ bookingId: string; assetIds: string[]; checkouts?: Array<{ assetId: string;
 *   bookingAssetId?: string | null; quantity: number }>; method?: "scanned" |
 *   "selected"; timeZone?: string }` and mobile auth headers. The optional
 *   `checkouts` field enables partial (sub-quantity) check-outs for
 *   PARTIAL-tracked assets; legacy clients omit it and get INDIVIDUAL semantics
 *   driven by `assetIds` alone. `method` says how the app collected the rows;
 *   the server cannot tell a scan from a tick on this route, so a bundle that
 *   sends nothing is recorded with `method: null`.
 *   The `X-Shelf-Capabilities: booking-sources` header says the app can answer
 *   the source question for a slice split across sources; without it, a pick
 *   for such a slice is ignored and it goes out by its allocation.
 * @returns JSON `{ success, checkedOutCount, remainingCount, isComplete, booking,
 *   slices }` on success, `slices` listing the real sources each pool slice
 *   with planned sources sent its units from; or `{ error: { message } }` with
 *   the appropriate status on failure.
 * @throws Never throws to the caller — errors are normalized via
 *   {@link makeShelfError} into the JSON error response.
 */
export async function action({ request }: ActionFunctionArgs) {
  try {
    const { user } = await requireMobileAuth(request);
    const organizationId = await requireOrganizationAccess(request, user.id);

    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.booking,
      action: PermissionAction.checkout,
    });

    await assertMobileCanUseBookings(organizationId);

    const {
      bookingId,
      assetIds,
      checkouts,
      method,
      timeZone,
      sourceLocations,
    } = await parseMobileBody(
      z.object({
        bookingId: z.string().min(1),
        // Optional: a QT-only check-out sends its quantities in `checkouts` with
        // an empty `assetIds`. INDIVIDUAL rows still flow through `assetIds`. The
        // service 400s if BOTH are empty, so we don't require a minimum here
        // (mirrors the partial-checkin route).
        // Any non-empty id: asset ids come in more than one shape (imported
        // and seeded rows carry ids that no single format check describes),
        // and the id is proven against the booking downstream anyway. The
        // check-in twin takes the same shape.
        assetIds: z.array(z.string().min(1)).max(MAX_LIST_ITEMS).optional(),
        /**
         * Optional per-asset checkout payload mirroring the webapp check-in
         * JSON shape. When present, the service uses it to perform partial
         * (sub-quantity) checkouts for PARTIAL-tracked assets. Legacy mobile
         * clients omit this field and continue to receive INDIVIDUAL
         * semantics driven solely by `assetIds`.
         */
        checkouts: z
          .array(
            z.object({
              assetId: z.string().min(1),
              bookingAssetId: z.string().nullish(),
              quantity: z.number().int().positive(),
            })
          )
          .max(MAX_LIST_ITEMS)
          .optional(),
        /**
         * How the app collected the rows: the Scan to Check Out path sends
         * `"scanned"`, Select to Check Out sends `"selected"`. Optional so
         * older bundles keep working, and an unknown value is recorded as
         * `null` too: the field only labels the batch, so it never refuses a
         * hand-over.
         */
        method: z
          .enum(CLIENT_DECLARED_BOOKING_METHODS)
          .optional()
          .catch(undefined),
        timeZone: z.string().optional(),
        /**
         * Where each pool's units leave from, keyed by `bookingAssetId` or
         * `assetId` (`null` = Unplaced). Only read for a slice going out for
         * the first time; an app that omits it gets the default.
         */
        sourceLocations: mobileSourceLocationsSchema,
      }),
      request,
      "Booking"
    );

    // Derive hints the standard way: locale from the request's Accept-Language
    // header and timeZone from the CH-time-zone cookie (UTC fallback). Native
    // clients can't set that cookie, so they pass their device timeZone in the
    // body — prefer it when present.
    const hints: ClientHint = {
      ...getClientHint(request),
      ...(timeZone ? { timeZone } : {}),
    };

    // Org-scoped, so a foreign-org id 404s before the ownership check runs.
    const existingBooking = await db.booking.findFirst({
      where: { id: bookingId, organizationId },
      select: BOOKING_WRITE_RULE_SELECT,
    });

    if (!existingBooking) {
      return data(
        { error: { message: "Booking not found in this workspace." } },
        { status: 404 }
      );
    }

    // Cross-user IDOR guard: SELF_SERVICE holds `booking:checkout` in the
    // permission map, so the role gate above passes for ANY booking id in the
    // organization. They may only check out bookings they hold, or
    // created and still see; `writeAll` skips only that check, and someone else's draft
    // is refused to every role.
    // `partialCheckoutBooking` does not check ownership itself, so without this
    // the route is more permissive than web. Mirrors the guard on
    // bookings.fulfil-and-checkout.ts.
    const { access } = await getMobileUserContext(user.id, organizationId);
    validateBookingOwnership({
      booking: existingBooking,
      userId: user.id,
      access,
      action: "check out",
    });

    /** Where converted pool slices' units left from, reported after commit. */
    const dispatched: DispatchedSlice[] = [];
    const result = await partialCheckoutBooking({
      id: bookingId,
      organizationId,
      assetIds,
      checkouts,
      userId: user.id,
      access,
      hints,
      // The phone keeps the stored dates: an expired reservation's first scan
      // goes out as overdue, since the app has no reschedule prompt (see
      // `resolveExpiredCheckoutState`).
      intentChoice: CheckoutIntentEnum["without-adjusted-date"],
      // Never guessed: a bundle that declared no method is recorded as null.
      provenance: { surface: "phone", method: method ?? null },
      sourceLocations: sourceSubmissionFromRecord(sourceLocations),
      // An older build cannot answer the source question for a split slice;
      // the server dispatches those by allocation.
      clientSupportsSources: clientHasCapability(request, "booking-sources"),
      onDispatched: (slices) => dispatched.push(...slices),
    });

    return data({
      success: true,
      checkedOutCount: result.checkedOutAssetCount,
      remainingCount: result.remainingAssetCount,
      isComplete: result.isComplete,
      booking: {
        id: result.booking.id,
        name: result.booking.name,
        status: result.booking.status,
      },
      slices: mobileDispatchSummary(dispatched),
    });
  } catch (cause) {
    // An out-of-service refusal keeps the guard's own sentence and its
    // machine-readable `reason`, whatever the service wrapped it in.
    const outOfServiceRefusal = mobileOutOfServiceRefusalFrom(cause);
    if (outOfServiceRefusal) {
      return data(
        { error: outOfServiceRefusal },
        { status: MOBILE_OUT_OF_SERVICE_STATUS }
      );
    }
    const reason = makeShelfError(cause);
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
