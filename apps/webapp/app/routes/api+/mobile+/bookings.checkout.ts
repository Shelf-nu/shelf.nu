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
import {
  mobileDispatchSummary,
  mobileSourceLocationsSchema,
  sourceSubmissionFromRecord,
} from "~/modules/booking/checkout-source-location";
import { checkoutBooking } from "~/modules/booking/service.server";
import type { DispatchedSlice } from "~/modules/booking/sources/booking-sources.server";
import { getBookingSettingsForOrganization } from "~/modules/booking-settings/service.server";
import { validateBookingOwnership } from "~/utils/booking-authorization.server";
import { getClientHint, type ClientHint } from "~/utils/client-hints";
import { makeShelfError, ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { isExplicitScanRequired } from "~/utils/permissions/role-access";

/**
 * POST /api/mobile/bookings/checkout
 *
 * Checks out a RESERVED booking, transitioning it to ONGOING.
 * All assets are set to CHECKED_OUT status.
 *
 * Body: { bookingId: string, timeZone?: string,
 *         sourceLocations?: { [bookingAssetId or assetId]: locationId | null } }
 *
 * `sourceLocations` says where each pool's units leave from (only pools at two
 * or more placements need it; `null` = Unplaced). An app that does not send it
 * gets the default: see `dispatchCheckoutSources`. An app without the
 * `booking-sources` capability (`X-Shelf-Capabilities`) is never asked about
 * a slice split across sources, so any pick it sends for one is ignored and
 * the slice goes out by its allocation. The response's `slices` lists the
 * real sources each such slice's units left from.
 *
 * For mobile, we always do "without-adjusted-date" to keep things simple.
 * The mobile user just taps "Check Out" and it happens. The choice is sent
 * explicitly because the service refuses a check-out of an expired
 * reservation that made none (see `resolveExpiredCheckoutState`); the phone
 * has no reschedule prompt, so an expired reservation goes out as overdue.
 *
 * Refused with a 403 when the workspace requires explicit check-out for the
 * caller's role: they scan or select the assets instead (partial check-out).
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

    const { bookingId, timeZone, sourceLocations } = await parseMobileBody(
      z.object({
        bookingId: z.string().min(1),
        timeZone: z.string().optional(),
        sourceLocations: mobileSourceLocationsSchema,
      }),
      request,
      "Booking"
    );

    // Load the booking's reservation window so checkoutBooking can run its
    // asset-conflict guard. That guard is gated on `from && to`; without these
    // dates it is skipped, which on mobile silently checks out (double-books)
    // an asset already reserved/checked-out for an overlapping window. The web
    // checkout passes the booking's from/to — mobile must too. Org-scoped, so a
    // foreign-org id 404s.
    const existingBooking = await db.booking.findFirst({
      where: { id: bookingId, organizationId },
      // creatorId and both custody links feed the ownership guard below.
      select: {
        from: true,
        to: true,
        creatorId: true,
        custodianUserId: true,
        custodianTeamMember: { select: { userId: true } },
        status: true,
      },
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
    // is refused to every role. `checkoutBooking` does not check ownership
    // itself, so without this the route is more permissive than web. Mirrors the guard on bookings.fulfil-and-checkout.ts.
    const { access } = await getMobileUserContext(user.id, organizationId);
    validateBookingOwnership({
      booking: existingBooking,
      userId: user.id,
      access,
      action: "check out",
    });

    // PARITY with the web booking action: when the workspace requires EXPLICIT
    // check-out for the caller's role, the one-tap check-out is forbidden and
    // they must scan or select the assets (the partial-checkout path). Judged by
    // the caller's access (its effective role), as the loader's
    // `canQuickCheckout` is, so the app never offers a button this route
    // refuses. Decided after the booking and ownership checks, so a missing or
    // foreign booking answers 404 and the settings are only read for a booking
    // the caller may act on.
    const bookingSettings =
      await getBookingSettingsForOrganization(organizationId);
    if (
      isExplicitScanRequired({
        access,
        settings: bookingSettings,
        direction: "checkout",
      })
    ) {
      throw new ShelfError({
        cause: null,
        title: "Not allowed to quick check-out",
        message:
          "This workspace requires explicit check-out. Scan or select the assets to check them out.",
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

    /** Where converted pool slices' units left from, reported after commit. */
    const dispatched: DispatchedSlice[] = [];
    const booking = await checkoutBooking({
      id: bookingId,
      organizationId,
      hints,
      userId: user.id,
      access,
      seesAllBookings: access.bookings.seeAll,
      // The phone's one tap keeps the stored dates: no early-start adjustment,
      // and an expired reservation goes out as overdue (see the route doc).
      intentChoice: CheckoutIntentEnum["without-adjusted-date"],
      // Pass the booking's own window: this enables the conflict guard without
      // adjusting any dates.
      from: existingBooking.from,
      to: existingBooking.to,
      // "Check Out All Assets": the phone's one tap.
      provenance: { surface: "phone", method: "quick" },
      sourceLocations: sourceSubmissionFromRecord(sourceLocations),
      // An older build cannot answer the source question for a split slice;
      // the server dispatches those by allocation.
      clientSupportsSources: clientHasCapability(request, "booking-sources"),
      onDispatched: (slices) => dispatched.push(...slices),
    });

    return data({
      success: true,
      booking: {
        id: booking.id,
        name: booking.name,
        status: booking.status,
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
