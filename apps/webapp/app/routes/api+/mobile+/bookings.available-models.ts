import { data, type LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import { db } from "~/database/db.server";
import {
  requireMobileAuth,
  requireOrganizationAccess,
  getMobileUserContext,
  assertMobileCanUseBookings,
} from "~/modules/api/mobile-auth.server";
import {
  bookingDraftVisibilityClause,
  custodianScopeClause,
  resolveCustodianScope,
} from "~/modules/booking/service.server";
import { getBookingModelTabData } from "~/modules/booking-model-request/service.server";
import { makeShelfError } from "~/utils/error";
import { getParams } from "~/utils/http.server";

/**
 * GET /api/mobile/bookings/available-models?bookingId=…&orgId=…
 *
 * Book-by-model picker for the booking add-assets flow — the mobile twin of
 * the web "Models" tab in the manage-assets drawer
 * (`bookings.$bookingId.overview.manage-assets.tsx`). Wraps the SAME shared
 * `getBookingModelTabData` service the web loader uses, so availability math
 * (total − in-custody − reserved-concrete − reserved-via-request) stays
 * identical across web and mobile. No new query logic here.
 *
 * Returns each `AssetModel` in the workspace with how many units are free to
 * reserve in this booking's window, plus this booking's existing model-level
 * reservations so the app can show current amounts and offer edits.
 *
 * Read-only, but a MUTATION-TARGET picker: every model it lists is one the
 * caller is about to reserve against this booking. So it scopes by custody for
 * SELF_SERVICE / BASE — the set `bookings.$bookingId.model-requests.ts` will
 * actually accept a write for — rather than by the wider read rule the booking
 * list and detail use, which the workspace's booking-visibility override can
 * widen. Offering a booking here that the mutation then refuses is the
 * dead-end this narrower scope exists to avoid.
 *
 * @see {@link file://./../../_layout+/bookings.$bookingId.overview.manage-assets.tsx} web twin
 * @see {@link file://./../../../modules/booking-model-request/service.server.ts} shared service
 */
export async function loader({ request }: LoaderFunctionArgs) {
  try {
    const { user } = await requireMobileAuth(request);
    const organizationId = await requireOrganizationAccess(request, user.id);

    // Bookings are a TEAM-tier (premium) feature — gate this booking read like
    // the other booking endpoints so a PERSONAL workspace can't query it.
    await assertMobileCanUseBookings(organizationId);

    const url = new URL(request.url);
    const { bookingId } = getParams(
      { bookingId: url.searchParams.get("bookingId") ?? undefined },
      z.object({ bookingId: z.string().min(1) })
    );
    // Optional server-side model name search (`s`), so orgs with more than
    // MODEL_PICKER_LIMIT models can still reach a model that sorts past the
    // first page — the web picker searches server-side, so the app must too.
    const search = url.searchParams.get("s") ?? undefined;

    // Pagination. The app's picker scrolls infinitely, so it must be able to
    // walk the WHOLE model list, not just the seed page the web loaders use.
    const page = Math.max(
      1,
      parseInt(url.searchParams.get("page") || "1", 10) || 1
    );
    const perPage = Math.min(
      100,
      Math.max(1, parseInt(url.searchParams.get("perPage") || "50", 10) || 50)
    );

    // A caller who does not write every booking may only pick models against
    // a booking they hold, so an unowned booking 404s here instead of leaking
    // its models and reservations. Deliberately the WRITE scope, not the read
    // scope: see the module docblock.
    const { access } = await getMobileUserContext(user.id, organizationId);

    const booking = await db.booking.findFirst({
      where: {
        id: bookingId,
        organizationId,
        AND: [
          /**
           * Draft privacy, applied to EVERY role. A DRAFT booking is private
           * to its creator, which is what the detail route enforces — without
           * it here, anyone who can name a colleague's draft id reads its model
           * reservations and availability, and custody scoping does not cover
           * it because that scoping does not apply to ADMIN/OWNER at all.
           */
          bookingDraftVisibilityClause(user.id),
          /**
           * Custody sits on the user link OR a team-member link, so the clause
           * is itself an OR — it joins this AND rather than sitting beside it,
           * where the two ORs would collide.
           */
          ...(!access.bookings.writeAll
            ? [
                custodianScopeClause(
                  await resolveCustodianScope({
                    userId: user.id,
                    organizationId,
                  })
                ),
              ]
            : []),
        ],
      },
      select: {
        id: true,
        from: true,
        to: true,
        // The booking's existing model-level reservations, shaped exactly as
        // `getBookingModelTabData` expects (`BookingForModelTab`).
        modelRequests: {
          select: {
            assetModelId: true,
            quantity: true,
            fulfilledQuantity: true,
            fulfilledAt: true,
            assetModel: { select: { name: true } },
          },
        },
      },
    });

    if (!booking) {
      return data(
        { error: { message: "Booking not found in this workspace." } },
        { status: 404 }
      );
    }

    const modelTabData = await getBookingModelTabData({
      organizationId,
      booking,
      viewer: { seesAllBookings: access.bookings.seeAll },
      search,
      page,
      perPage,
    });

    // Trim to a mobile-friendly payload: the app renders its own list from
    // `assetModels` and needs only the availability fields of each model.
    return data({
      // Whether the workspace has any AssetModel at all (hides the picker).
      showModelsTab: modelTabData.showModelsTab,
      // Per-model availability for this booking's window, for THIS page.
      assetModels: modelTabData.assetModels.map((m) => ({
        id: m.id,
        name: m.name,
        total: m.total,
        available: m.available,
        // Units held by name come out of the same pool, so the app needs them
        // to cap a reservation where the server does.
        namedNotInCustody: m.namedNotInCustody,
        inCustody: m.inCustody,
        reservedConcrete: m.reservedConcrete,
        reservedViaRequest: m.reservedViaRequest,
        // The part of `available` still out on a booking whose end has
        // passed. The service has already reduced it for this caller: the
        // late bookings are named only for a member who sees every booking.
        notReturned: m.notReturned,
      })),
      // Full workspace model count, regardless of any search.
      totalAssetModels: modelTabData.totalAssetModels,
      // Pagination metadata. `matchedAssetModels` counts rows matching the
      // current search, so the client knows when it has loaded everything and
      // can stop asking for more pages.
      page,
      perPage,
      matchedAssetModels: modelTabData.matchedAssetModels,
      totalPages: Math.max(
        1,
        Math.ceil(modelTabData.matchedAssetModels / perPage)
      ),
      // This booking's existing model-level reservations (outstanding +
      // fulfilled), so the picker can pre-fill current amounts.
      modelRequests: modelTabData.modelRequests,
    });
  } catch (cause) {
    const reason = makeShelfError(cause);
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
