import { BOOKING_METHOD } from "@shelf/labels";
import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import { CheckoutIntentEnum } from "~/components/booking/checkout-dialog";
import { db } from "~/database/db.server";
import { clientHasCapability } from "~/modules/api/capabilities.server";
import { findMobileArchivedRefusal } from "~/modules/api/mobile-archived.server";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
  assertMobileCanUseBookings,
  getMobileUserContext,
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
import { fulfilAndCheckOut } from "~/modules/booking/fulfil-and-checkout.server";
import type { DispatchedSlice } from "~/modules/booking/sources/booking-sources.server";
import { getBookingSettingsForOrganization } from "~/modules/booking-settings/service.server";
import { validateBookingOwnership } from "~/utils/booking-authorization.server";
import { getClientHint, type ClientHint } from "~/utils/client-hints";
import { makeShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { isExplicitScanRequired } from "~/utils/permissions/role-access";
import { MAX_LIST_ITEMS } from "~/utils/zod";

/**
 * POST /api/mobile/bookings/fulfil-and-checkout
 *
 * Mobile equivalent of the web `fulfil-and-checkout` scanner route
 * (`_layout+/bookings.$bookingId.overview.fulfil-and-checkout.tsx`).
 *
 * A book-by-model booking reserves N units of an `AssetModel` up front as
 * intent (`BookingModelRequest`), with no concrete assets behind them yet. The
 * operator scans the actual units they're taking and this endpoint delegates
 * to `fulfilAndCheckOut`, which:
 *   1. matches each scanned asset against the outstanding model requests
 *      (materialising them into real `BookingAsset` rows), and
 *   2. checks the booking out — the whole booking, or, under the
 *      workspace's explicit check-out requirement, only the scanned units.
 *
 * This is the "scan to assign + check out" flow, done in a single motion and
 * mirroring web. Off-model scans that don't match a reservation land as direct
 * `BookingAsset`s (same as web). Reserved units no scan covered stay open on
 * the ongoing booking: a check-out needs at least one item to go out, and under
 * the explicit check-out requirement that item has to be scanned.
 * `remainingCount` says how many booked assets are still to check out, and
 * `slices` lists the real sources each pool slice with planned sources sent
 * its units from. An app without the `booking-sources` capability
 * (`X-Shelf-Capabilities`) is never asked about a slice split across sources:
 * a pick it sends for one is ignored and the slice goes out by its allocation.
 *
 * Body: {
 *   bookingId: string,
 *   assetIds: string[],   // concrete assets the operator scanned
 *   kitIds?: string[],    // scanned kits; the server resolves their members, whose INDIVIDUAL units answer reservations
 *   method?: "scanned",   // the fulfil scanner's declaration; absent or anything else = recorded as null
 *   timeZone?: string,    // device tz for scheduler/email timestamps
 * }
 *
 * Like the plain checkout endpoint, this is always a "without-adjusted-date"
 * checkout, sent explicitly: an early checkout keeps the booking's original
 * `from`, and an expired reservation goes out as overdue, since the phone has
 * no reschedule prompt (see `resolveExpiredCheckoutState`).
 *
 * @see {@link file://../../../modules/booking/fulfil-and-checkout.server.ts} — `fulfilAndCheckOut`
 * @see {@link file://./bookings.checkout.ts} — the plain (no model requests) checkout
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

    const { bookingId, assetIds, kitIds, method, timeZone, sourceLocations } =
      await parseMobileBody(
        z.object({
          bookingId: z.string().min(1),
          assetIds: z.array(z.string()).max(MAX_LIST_ITEMS).default([]),
          kitIds: z
            .array(z.string())
            .max(MAX_LIST_ITEMS)
            .optional()
            .default([]),
          // The fulfil scanner only ever declares `"scanned"`. Anything else,
          // or nothing (an older bundle), is recorded as null rather than
          // guessed, and never refuses the hand-over.
          method: z.literal(BOOKING_METHOD.scanned).optional().catch(undefined),
          timeZone: z.string().optional(),
          // Where each scanned pool's units leave from, keyed by `assetId`
          // (the slice may be created by this request) or `bookingAssetId`;
          // `null` = Unplaced. Omitted by older apps: the default applies.
          sourceLocations: mobileSourceLocationsSchema,
        }),
        request,
        "Booking"
      );

    // Load the booking's reservation window so the full check-out can run its
    // asset-conflict guard (gated on `from && to`, exactly as the plain
    // checkout endpoint does). Org-scoped, so a foreign-org id 404s.
    // `creatorId` and both custody links feed the ownership guard below.
    const existingBooking = await db.booking.findFirst({
      where: { id: bookingId, organizationId },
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

    // Cross-user IDOR guard: SELF_SERVICE/BASE hold `booking:checkout` in the
    // permission map, so the role gate above passes for ANY booking id they
    // send. They may only fulfil + check out bookings they hold, or
    // created and still see; `writeAll` skips only that check, and someone else's draft
    // is refused to every role. Web enforces the equivalent via `validateBookingOwnership` in the fulfil-and-checkout
    // loader and action, and `fulfilAndCheckOut` does NOT check ownership
    // itself (unlike the scan-add path, whose guard lives in `processBooking`),
    // so without this the mobile route would be more permissive than web.
    const { access } = await getMobileUserContext(user.id, organizationId);
    validateBookingOwnership({
      booking: existingBooking,
      userId: user.id,
      access,
      action: "check out",
    });

    // Answer an archived scan by naming the archived rows, so the app marks
    // only those (see mobile-archived.server.ts). After the booking and
    // ownership checks, so a missing or foreign booking still answers 404.
    const archivedRefusal = await findMobileArchivedRefusal({
      assetIds,
      organizationId,
    });
    if (archivedRefusal) {
      return data({ error: archivedRefusal }, { status: 400 });
    }

    // Judged by the caller's access (its effective role), like the loader's
    // `canQuickCheckout`. Under the requirement only the scanned units are
    // checked out.
    const bookingSettings =
      await getBookingSettingsForOrganization(organizationId);
    const requireExplicitCheckout = isExplicitScanRequired({
      access,
      settings: bookingSettings,
      direction: "checkout",
    });

    // Same hint derivation as the plain checkout endpoint: native clients can't
    // set the CH-time-zone cookie, so prefer the device timeZone from the body.
    const hints: ClientHint = {
      ...getClientHint(request),
      ...(timeZone ? { timeZone } : {}),
    };

    /** Where converted pool slices' units left from, reported after commit. */
    const dispatched: DispatchedSlice[] = [];
    const result = await fulfilAndCheckOut({
      bookingId,
      organizationId,
      userId: user.id,
      access,
      assetIds,
      kitIds,
      hints,
      seesAllBookings: access.bookings.seeAll,
      requireExplicitCheckout,
      // See the route doc: the phone keeps the stored dates.
      checkoutIntentChoice: CheckoutIntentEnum["without-adjusted-date"],
      // Pass the booking's own window: enables the full check-out's conflict
      // guard without adjusting any dates.
      from: existingBooking.from,
      to: existingBooking.to,
      provenance: { surface: "phone", method: method ?? null },
      sourceLocations: sourceSubmissionFromRecord(sourceLocations),
      // An older build cannot answer the source question for a split slice;
      // the server dispatches those by allocation.
      clientSupportsSources: clientHasCapability(request, "booking-sources"),
      onDispatched: (slices) => dispatched.push(...slices),
    });

    return data({
      success: true,
      booking: {
        id: result.booking.id,
        name: result.booking.name,
        status: result.booking.status,
      },
      remainingCount: result.remainingAssetCount,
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
