import { toOutOfServiceDateString } from "@shelf/labels";
import { data, type LoaderFunctionArgs } from "react-router";
import { db } from "~/database/db.server";
import {
  requireMobileAuth,
  requireOrganizationAccess,
  assertMobileCanUseBookings,
  getMobileUserContext,
} from "~/modules/api/mobile-auth.server";
import { ASSET_OUT_OF_SERVICE_SELECT } from "~/modules/booking/constants";
import { OUT_OF_SERVICE_ASSET } from "~/modules/booking/out-of-service-guard.server";
import { getPaginatedAndFilterableKits } from "~/modules/kit/service.server";
import { canSeeBooking } from "~/utils/booking-authorization.server";
import { makeShelfError } from "~/utils/error";

/**
 * GET /api/mobile/bookings/available-kits
 *
 * Availability-aware kit picker for the booking create/edit flow — the kit twin
 * of `bookings.available-assets`. Passes through to the shared
 * `getPaginatedAndFilterableKits`, which marks a kit unavailable when any of its
 * contained assets conflicts (in custody / maintenance / reserved / checked-out)
 * for the requested window.
 *
 * Kits are first-class in equipment reservation (people book bundles like a
 * "wireless mic kit"), and the rest of the mobile booking flow already treats
 * kits as first-class: `add-scanned-assets` expands `kitIds`, and `remove-assets`
 * accepts `kitIds`. This endpoint feeds the picker that drives those.
 *
 * Like the asset picker, the availability filter requires `bookingFrom`,
 * `bookingTo` and `hideUnavailable=true` (the service 400s without both dates).
 *
 * Query: ?orgId & bookingFrom & bookingTo & hideUnavailable=true
 *        & currentBookingId? & s? (search) & page? & per_page?
 *
 * `currentBookingId` keeps that booking's own kits selectable, which reveals
 * what it holds, so it must name a booking in this workspace that the caller
 * may see; any other id answers 404.
 *
 * Each kit carries `outOfServiceAssets`: its members that are out of service
 * (empty for most kits). A kit holding one cannot be added to a booking, so
 * the app shows it disabled and names the member; the kit stays in the list.
 *
 * @see {@link file://./bookings.available-assets.ts} the asset twin
 */
export async function loader({ request }: LoaderFunctionArgs) {
  try {
    const { user } = await requireMobileAuth(request);
    const organizationId = await requireOrganizationAccess(request, user.id);

    // Bookings are a TEAM-tier (premium) feature — gate this booking-kit read
    // like the mutation routes so PERSONAL workspaces can't query it.
    await assertMobileCanUseBookings(organizationId);

    // The kit conflict filter only runs when `currentBookingId` is passed — the
    // service gates it on `if (currentBookingId && hideUnavailable)`. Without it,
    // kits already booked in an overlapping window appear available (silent
    // double-book). Passing the booking being edited both enables the filter AND
    // keeps that booking's own kits selectable (re-add on edit).
    const currentBookingId =
      new URL(request.url).searchParams.get("currentBookingId")?.trim() ||
      undefined;

    if (currentBookingId) {
      const [booking, { access }] = await Promise.all([
        db.booking.findFirst({
          where: { id: currentBookingId, organizationId },
          select: {
            id: true,
            custodianUserId: true,
            custodianTeamMember: { select: { userId: true } },
          },
        }),
        getMobileUserContext(user.id, organizationId),
      ]);
      if (!booking || !canSeeBooking({ access, booking, userId: user.id })) {
        return data(
          { error: { message: "Booking not found in this workspace." } },
          { status: 404 }
        );
      }
    }

    const { kits, page, perPage, totalKits, totalPages } =
      await getPaginatedAndFilterableKits({
        // why: the service only drops empty kits (no assets) from `kits` when
        // `extraInclude.assetKits` is set — without it an empty kit passes the
        // availability check and a user could "add" a kit that attaches zero
        // assets (while totalKits already excludes it). Post-quantities the
        // kit→asset link is the AssetKit pivot, so include `assetKits`.
        extraInclude: { assetKits: { select: { id: true } } },
        request,
        organizationId,
        currentBookingId,
        // Booking kit picker: the companion never sends `?teamMember=` (see
        // `apps/companion/lib/api/bookings.ts`), and the response carries no
        // custodian, so the strict answer costs nothing here. A client that
        // adds a custodian filter must switch this to the resolved flag from
        // `getMobileUserContext` — otherwise an admin's filter matches nothing.
        canSeeAllCustody: false,
        userId: user.id,
      });

    // The out-of-service members of this page's kits, in one narrow read that
    // does not depend on the shared service's include. Archived members are
    // left out: a kit is booked without them, so they block nothing.
    const kitIds = kits.map((kit) => kit.id);
    const outOfServiceMembers =
      kitIds.length > 0
        ? await db.assetKit.findMany({
            where: {
              kitId: { in: kitIds },
              organizationId,
              asset: OUT_OF_SERVICE_ASSET,
            },
            select: {
              kitId: true,
              asset: {
                select: {
                  id: true,
                  title: true,
                  ...ASSET_OUT_OF_SERVICE_SELECT,
                },
              },
            },
            orderBy: { asset: { title: "asc" } },
          })
        : [];
    const outOfServiceAssetsByKitId = new Map<
      string,
      Array<{
        id: string;
        title: string;
        outOfServiceAt: Date | null;
        outOfServiceReason: string | null;
        /** A calendar date, `YYYY-MM-DD`, so no time zone moves it. */
        outOfServiceUntil: string | null;
      }>
    >();
    for (const { kitId, asset } of outOfServiceMembers) {
      const members = outOfServiceAssetsByKitId.get(kitId) ?? [];
      members.push({
        id: asset.id,
        title: asset.title,
        outOfServiceAt: asset.outOfServiceAt,
        outOfServiceReason: asset.outOfServiceReason,
        outOfServiceUntil: toOutOfServiceDateString(asset.outOfServiceUntil),
      });
      outOfServiceAssetsByKitId.set(kitId, members);
    }

    return data({
      kits: kits.map((kit) => ({
        id: kit.id,
        name: kit.name,
        status: kit.status,
        // Additive: older app builds ignore it and get the server's refusal.
        outOfServiceAssets: outOfServiceAssetsByKitId.get(kit.id) ?? [],
      })),
      page,
      perPage,
      totalCount: totalKits,
      totalPages,
    });
  } catch (cause) {
    const reason = makeShelfError(cause);
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
