import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import { db } from "~/database/db.server";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
  getMobileUserContext,
  assertMobileCanUseBookings,
} from "~/modules/api/mobile-auth.server";
import { parseMobileBody } from "~/modules/api/mobile-body.server";
import { isOthersDraft } from "~/modules/booking/draft-visibility";
import { removeAssets } from "~/modules/booking/service.server";
import { isBookingCustodian } from "~/utils/booking-authorization.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { assertAssetsBelongToOrg } from "~/utils/org-validation.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { canRemoveBookingItems } from "~/utils/permissions/role-access";
import { enforceUserRateLimit } from "~/utils/rate-limit.server";
import { MAX_LIST_ITEMS } from "~/utils/zod";

/**
 * POST /api/mobile/bookings/remove-assets
 *
 * Removes assets and/or kits from a booking — the mobile twin of the web
 * booking manage-assets "remove" path. Wraps the shared `removeAssets` service
 * so the `BOOKING_ASSETS_REMOVED` events, removal notes and the asset-status
 * reset (back to AVAILABLE for ONGOING/OVERDUE bookings) stay identical to web.
 * Kits are expanded to their contained assets (org-scoped), mirroring the kit
 * handling in `add-scanned-assets`.
 *
 * Adding assets/kits is handled by the existing `add-scanned-assets` endpoint;
 * this endpoint is the removal counterpart for the picker-based edit flow.
 *
 * Gating is `canRemoveBookingItems` (the statuses the caller's policy lists)
 * plus an own-booking guard for callers who do not write every booking.
 * Looser than the ADD counterpart for SELF_SERVICE, which may remove from its
 * own RESERVED booking; BASE stops at DRAFT on both. Matches the web
 * booking-overview remove actions.
 *
 * Body: { bookingId: string, assetIds?: string[], kitIds?: string[],
 *   standaloneAssetIds?: string[] }
 * Query: ?orgId=...
 *
 * @see {@link file://./bookings.add-scanned-assets.ts} the add counterpart
 * @see {@link file://../../_layout+/bookings.$bookingId.overview.manage-assets.tsx} web twin
 */

const BodySchema = z
  .object({
    bookingId: z.string().min(1),
    assetIds: z
      .array(z.string().min(1))
      .max(MAX_LIST_ITEMS)
      .optional()
      .default([]),
    kitIds: z
      .array(z.string().min(1))
      .max(MAX_LIST_ITEMS)
      .optional()
      .default([]),
    /**
     * The subset of `assetIds` the caller ticked as rows of their own.
     *
     * Left undefined (not defaulted) so an omitted field stays tellable from
     * an explicitly empty one: absent means "infer the intent", empty means
     * "none of these ids names a loose row".
     */
    standaloneAssetIds: z
      .array(z.string().min(1))
      .max(MAX_LIST_ITEMS)
      .optional(),
  })
  .refine((body) => body.assetIds.length > 0 || body.kitIds.length > 0, {
    message: "Select at least one asset or kit to remove.",
  });

export async function action({ request }: ActionFunctionArgs) {
  let userId: string | undefined;

  try {
    const { user } = await requireMobileAuth(request);
    userId = user.id;
    await enforceUserRateLimit(user.id, "bulk");

    const organizationId = await requireOrganizationAccess(request, user.id);

    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.booking,
      action: PermissionAction.update,
    });

    await assertMobileCanUseBookings(organizationId);

    const {
      bookingId,
      assetIds,
      kitIds,
      standaloneAssetIds: requestedStandaloneAssetIds,
    } = await parseMobileBody(BodySchema, request, "Booking");

    // Org-scoped booking lookup — a foreign-org booking id 404s here.
    const booking = await db.booking.findFirst({
      where: { id: bookingId, organizationId },
      select: {
        id: true,
        status: true,
        creatorId: true,
        from: true,
        to: true,
        // BOTH custody links are needed. A booking assigned to a team member
        // before a user was attached to it keeps `custodianUserId = NULL` even
        // after the invite is accepted, so the user link alone fails closed for
        // the very users those bookings belong to. See `isBookingCustodian`.
        custodianUserId: true,
        custodianTeamMember: { select: { userId: true } },
      },
    });

    if (!booking) {
      return data(
        { error: { message: "Booking not found in this workspace." } },
        { status: 404 }
      );
    }

    // `access` is resolved from the membership's effective (highest-rank)
    // role, so a membership holding ADMIN beside a restricted role is an admin.
    const { access } = await getMobileUserContext(user.id, organizationId);

    // A caller who does not write every booking may only modify their own.
    // BASE holds `booking:update` too, so this applies to it as well as to
    // SELF_SERVICE. Reuses the shared custody predicate rather than comparing
    // `custodianUserId` alone: that narrower test 403s a custodian whose
    // booking is held through the team-member link, which is precisely the
    // user this endpoint's removal parity is meant to serve.
    const ownsBooking = isBookingCustodian({
      booking,
      userId: user.id,
    });
    // Someone else's draft is out of reach for every role.
    if (
      isOthersDraft({ booking, userId: user.id }) ||
      (!access.bookings.writeAll && !ownsBooking)
    ) {
      throw new ShelfError({
        cause: null,
        message: "You can only modify your own bookings.",
        label: "Booking",
        status: 403,
        shouldBeCaptured: false,
      });
    }

    // Statuses from the caller's policy (`bookings.removableItemStatuses`);
    // looser than the ADD rule for SELF_SERVICE, which may remove from its own
    // RESERVED booking, as on web. BASE stops at DRAFT: removing from a live
    // booking resets the asset to available, which is the check-in BASE cannot
    // run. Ownership is already enforced by the own-booking guard above.
    if (!canRemoveBookingItems({ access, bookingStatus: booking.status })) {
      throw new ShelfError({
        cause: null,
        title: "Action not allowed",
        message:
          "Assets cannot be removed from this booking in its current status.",
        additionalData: {
          userId,
          bookingId,
          role: access.role,
          status: booking.status,
        },
        label: "Booking",
        status: 403,
        shouldBeCaptured: false,
      });
    }

    // Org-scope the caller-supplied (standalone) asset ids before disconnecting.
    await assertAssetsBelongToOrg({ assetIds, organizationId });

    // Expand kits to their contained assets (org-scoped). The service
    // disconnects the assets and uses `kitIds` / `kits` for the status reset and
    // removal notes — mirrors the kit expansion in `add-scanned-assets`.
    let kits: { id: string; name: string }[] = [];
    let kitAssetIds: string[] = [];
    if (kitIds.length > 0) {
      const [kitRecords, kitAssets] = await Promise.all([
        db.kit.findMany({
          where: { id: { in: kitIds }, organizationId },
          select: { id: true, name: true },
        }),
        db.asset.findMany({
          // Kit membership is the AssetKit pivot now (quantities restructure).
          // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: kit members on the booking may be archived; removing them stays allowed
          where: {
            assetKits: { some: { kitId: { in: kitIds } } },
            organizationId,
          },
          select: { id: true },
        }),
      ]);
      kits = kitRecords;
      kitAssetIds = kitAssets.map((asset) => asset.id);
    }

    const candidateAssetIds = [...new Set([...assetIds, ...kitAssetIds])];

    // Only disconnect assets ACTUALLY attached to THIS booking. A caller can
    // supply any org asset id; removing one that isn't on the booking would
    // inflate removedCount and write a misleading "removed" note. The
    // `bookings: { some }` filter scopes both the disconnect set and the
    // note titles to real members.
    const assets = await db.asset.findMany({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: assets already on the booking may be archived; removing them stays allowed
      where: {
        id: { in: candidateAssetIds },
        organizationId,
        // Asset↔booking membership is the BookingAsset pivot now (quantities).
        bookingAssets: { some: { bookingId } },
      },
      select: { id: true, title: true },
    });
    const attachedAssetIds = assets.map((asset) => asset.id);

    // The assets the caller named outright, narrowed to rows actually on this
    // booking. `assertAssetsBelongToOrg` above has already org-scoped them.
    const requestedAssetIdSet = new Set(assetIds);
    const requestedAttachedAssetIds = attachedAssetIds.filter((assetId) =>
      requestedAssetIdSet.has(assetId)
    );

    // Which of those mean "delete this asset's kit-less row" rather than "every
    // row it has here". A caller that can observe the distinction states it in
    // `standaloneAssetIds`. One that cannot leaves the field off, and what that
    // silence means depends on whether it also named kits:
    //
    //   - With kits named, every id it gave is read as a standalone
    //     instruction, so an asset ticked in its own right loses its free-pool
    //     row even though a named kit also holds it. A qty-tracked asset can
    //     hold both, and a caller naming both wants both gone. Saying nothing
    //     here would instead let the service infer the bucket from kit
    //     membership, which cannot see that the asset was ticked at all.
    //   - With no kits there is nothing to disambiguate, so the field stays off
    //     and the service keeps its whole-asset scope: naming an asset and
    //     nothing else means every row it has on this booking.
    const explicitStandaloneIdSet = requestedStandaloneAssetIds
      ? new Set(requestedStandaloneAssetIds)
      : null;
    const standaloneAssetIds = explicitStandaloneIdSet
      ? requestedAttachedAssetIds.filter((assetId) =>
          explicitStandaloneIdSet.has(assetId)
        )
      : kitIds.length > 0
      ? requestedAttachedAssetIds
      : undefined;

    // `assets` drives the booking-note phrasing only ("… removed {kits} and
    // {assets} from booking"), NOT what gets detached — so it names everything
    // the caller asked for, however the delete above is scoped. Members pulled
    // in by a kit are already covered by the kit half of the note, so listing
    // them again duplicates them (and turns a kit-only removal into a note
    // naming every member). Mirrors the web bulk-remove handler.
    const requestedAssets = assets.filter((asset) =>
      requestedAssetIdSet.has(asset.id)
    );

    const updated = await removeAssets({
      booking: { id: bookingId, assetIds: attachedAssetIds },
      kitIds,
      kits,
      standaloneAssetIds,
      firstName: user.firstName ?? "",
      lastName: user.lastName ?? "",
      displayName: user.displayName ?? null,
      userId: user.id,
      access,
      assets: requestedAssets,
      organizationId,
    });

    /**
     * How many assets actually lost a row, which is not the same as how many
     * the caller named: `standaloneAssetIds` can narrow the delete to a subset
     * of them, and counting the request instead of the deletion reports
     * removals that did not happen.
     *
     * The two cases mirror `removeAssets`'s own scoping. With kits named it
     * deletes the named kits' membership rows plus the kit-less rows of the
     * standalone bucket; with no kit named every asset it was given loses a
     * row, whether that is the asset's every slice or just its free-pool one.
     * Change that scoping and this count has to move with it.
     */
    const kitAssetIdSet = new Set(kitAssetIds);
    // Mirrors the service's own fallback: with no explicit bucket, anything
    // that is not a member of a named kit is the standalone half.
    const countedStandaloneAssetIds =
      standaloneAssetIds ??
      attachedAssetIds.filter((assetId) => !kitAssetIdSet.has(assetId));
    const removedAssetIds =
      kitIds.length > 0
        ? new Set([
            ...attachedAssetIds.filter((assetId) => kitAssetIdSet.has(assetId)),
            ...countedStandaloneAssetIds,
          ])
        : new Set(attachedAssetIds);

    return data({
      booking: {
        id: updated.id,
        name: updated.name,
        status: updated.status,
      },
      removedCount: removedAssetIds.size,
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
