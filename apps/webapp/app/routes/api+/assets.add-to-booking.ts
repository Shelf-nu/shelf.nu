import type { Prisma } from "@prisma/client";
import { data, type ActionFunctionArgs } from "react-router";
import { addAssetsToExistingBookingSchema } from "~/components/assets/assets-index/add-assets-to-existing-booking-dialog";
import { resolveAssetIdsForBulkOperation } from "~/modules/asset/bulk-operations-helper.server";
import { lastAuditDateAccessFor } from "~/modules/asset/last-audit-date-access.server";
import { resolveBookableListScope } from "~/modules/asset/list-scope.server";
import { custodySearchScopeFor } from "~/modules/asset/search-union.server";
import { CurrentSearchParamsSchema } from "~/modules/asset/utils.server";
import { getAssetIndexSettings } from "~/modules/asset-index-settings/service.server";
import {
  processBooking,
  updateBookingAssets,
} from "~/modules/booking/service.server";
import { createNotes } from "~/modules/note/service.server";
import { scopeCustodianFilterIds } from "~/modules/team-member/service.server";
import { getUserByID } from "~/modules/user/service.server";
import { getClientHint } from "~/utils/client-hints";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { assertIsPost, payload, error, parseData } from "~/utils/http.server";
import { ALL_SELECTED_KEY } from "~/utils/list";
import { wrapLinkForNote, wrapUserLinkForNote } from "~/utils/markdoc-wrappers";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";
import { intersected } from "~/utils/utils";

/** Shown whenever nothing in the selection can be added to the booking. */
const ALL_ASSETS_ALREADY_IN_BOOKING =
  "The booking you have selected already contains all the selected assets. Please select a different booking or different assets.";

export async function action({ request, context }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const userId = authSession.userId;

  try {
    assertIsPost(request);

    const {
      organizationId,
      canUseBarcodes,
      role,
      access,
      currentOrganization,
    } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.booking,
      action: PermissionAction.update,
    });

    const formData = await request.formData();
    const {
      id,
      assetsIds: selectedAssetIds,
      addOnlyRestAssets,
      currentSearchParams,
    } = parseData(
      formData,
      addAssetsToExistingBookingSchema.and(CurrentSearchParamsSchema),
      {
        additionalData: { userId },
      }
    );

    let assetsIds = selectedAssetIds;
    if (assetsIds.includes(ALL_SELECTED_KEY)) {
      const savedSettings = await getAssetIndexSettings({
        userId,
        organizationId,
        canUseBarcodes,
        role,
      });
      const settings = access.policy.ui.advancedAssetIndex
        ? savedSettings
        : { ...savedSettings, mode: "SIMPLE" as const };
      const { timeZone } = await resolveUserFormatPrefsById(
        userId,
        getClientHint(request)
      );
      const searchParams = new URLSearchParams(currentSearchParams ?? "");
      assetsIds = await resolveAssetIdsForBulkOperation({
        assetIds: selectedAssetIds,
        organizationId,
        currentSearchParams,
        settings,
        timeZone,
        allowedTeamMemberIds: access.custody.seeAll
          ? "all"
          : await scopeCustodianFilterIds({
              teamMemberIds: searchParams.getAll("teamMember"),
              canSeeAllCustody: false,
              userId,
              organizationId,
            }),
        custodySearchScope: custodySearchScopeFor({
          canSeeAllCustody: access.custody.seeAll,
          userId,
        }),
        lastAuditDateAccess: lastAuditDateAccessFor(
          access,
          currentOrganization
        ),
        bookableScope: resolveBookableListScope({ access, userId }),
      });
    }

    let { finalAssetIds, bookingInfo } = await processBooking(
      id,
      assetsIds,
      organizationId,
      { userId, access }
    );

    /**
     * Remove already added assets and proceed with not added assets.
     */
    if (addOnlyRestAssets) {
      const bookingAssetIds = bookingInfo.bookingAssets.map((ba) => ba.assetId);
      finalAssetIds = finalAssetIds.filter(
        (assetId) => !bookingAssetIds.includes(assetId)
      );

      // Nothing is left to add when every selected asset is already in the
      // booking. Say that, rather than handing an empty list on to be reported
      // as assets that no longer exist.
      if (finalAssetIds.length === 0) {
        throw new ShelfError({
          cause: null,
          message: ALL_ASSETS_ALREADY_IN_BOOKING,
          additionalData: { bookingId: id },
          label: "Booking",
          status: 400,
          shouldBeCaptured: false,
        });
      }
    }

    if (
      bookingInfo.bookingAssets.length &&
      intersected(
        bookingInfo.bookingAssets.map((ba) => ba.assetId),
        finalAssetIds
      )
    ) {
      // The selected assets the booking already holds, as assets (`id`,
      // `title`): the dialog lists them by title and matches them to the
      // selection by id. One entry per asset, because a quantity-tracked
      // asset can sit on the booking as several slices.
      const alreadyAddedAssets = [
        ...new Map(
          bookingInfo.bookingAssets
            .filter((ba) => finalAssetIds.includes(ba.assetId))
            .map((ba) => [ba.asset.id, ba.asset])
        ).values(),
      ];
      const allAssetsInBooking =
        alreadyAddedAssets.length === finalAssetIds.length;

      throw new ShelfError({
        cause: null,
        message: allAssetsInBooking
          ? ALL_ASSETS_ALREADY_IN_BOOKING
          : "The booking you have selected already contains the asset you are trying to add. Please select a different booking.",
        additionalData: {
          // The booking this answer is about: the dialog keeps the answer
          // on screen while the user picks another booking.
          bookingId: id,
          alreadyAddedAssets,
          allAssetsInBooking,
        },
        label: "Booking",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    const user = await getUserByID(userId, {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    });
    const booking = await updateBookingAssets({
      id,
      organizationId,
      assetIds: finalAssetIds,
      // Re-checks the add rule against the locked booking status.
      access,
      hints: getClientHint(request),
    });

    const actor = wrapUserLinkForNote({ ...user, id: authSession.userId });
    const bookingLink = wrapLinkForNote(
      `/bookings/${booking.id}`,
      booking.name.trim()
    );
    await createNotes({
      content: `${actor} added asset to ${bookingLink}.`,
      type: "UPDATE",
      userId: authSession.userId,
      assetIds: finalAssetIds,
      organizationId,
    });

    sendNotification({
      title: "Booking Updated",
      message: "Your booking has been updated successfully",
      icon: { name: "success", variant: "success" },
      senderId: authSession.userId,
    });

    return data(payload({ success: true, bookingId: booking.id }));
  } catch (cause) {
    const reason = makeShelfError(cause);
    return data(error(reason), { status: reason.status });
  }
}
