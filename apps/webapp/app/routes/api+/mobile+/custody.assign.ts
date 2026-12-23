import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
  getMobileUserContext,
} from "~/modules/api/mobile-auth.server";
import { mobileIdSchema } from "~/modules/api/mobile-bulk-ids.server";
import {
  MOBILE_OUT_OF_SERVICE_STATUS,
  mobileOutOfServiceRefusalFrom,
} from "~/modules/api/mobile-out-of-service.server";
import { resolveLastAuditDateAccess } from "~/modules/asset/last-audit-date-access";
import { resolveBookableListScope } from "~/modules/asset/list-scope.server";
import { custodySearchScopeFor } from "~/modules/asset/search-union.server";
import { bulkCheckOutAssets } from "~/modules/asset/service.server";
import { getAssetIndexSettings } from "~/modules/asset-index-settings/service.server";
import { getTeamMember } from "~/modules/team-member/service.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";

/**
 * POST /api/mobile/custody/assign
 *
 * Assigns custody of a single asset to a team member.
 * Uses the same `bulkCheckOutAssets` service as the webapp to ensure
 * consistent behavior (status updates, notes, validation).
 *
 * Body: { assetId: string, custodianId: string }
 *
 * An out-of-service asset answers 400 with
 * `{ error: { message, reason: "out-of-service", outOfServiceAssetIds } }`.
 */
export async function action({ request }: ActionFunctionArgs) {
  let userId: string | undefined;

  try {
    const { user } = await requireMobileAuth(request);
    userId = user.id;

    const organizationId = await requireOrganizationAccess(request, user.id);

    // RBAC: require asset:custody permission
    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.asset,
      action: PermissionAction.custody,
    });

    // safeParse, not parse: a raw ZodError reaches `makeShelfError`'s unknown
    // branch and surfaces as a captured 500. A crafted body is a client error.
    const parsed = z
      .object({
        // NOT a bare z.string(): this is wrapped as `assetIds: [assetId]` below
        // and handed to `bulkCheckOutAssets`, which treats `["all-selected"]`
        // as "every asset matching the filters" — and mobile sends no filters.
        assetId: mobileIdSchema("assetId"),
        custodianId: z.string().min(1),
      })
      .safeParse(await request.json().catch(() => null));

    if (!parsed.success) {
      throw new ShelfError({
        cause: parsed.error,
        message: "Invalid request body",
        additionalData: { validationErrors: parsed.error.flatten() },
        label: "Assets",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    const { assetId, custodianId } = parsed.data;

    // Caller's access (effective role, custody scope), barcode and audit add-ons
    const { canUseBarcodes, canUseAudits, access } = await getMobileUserContext(
      user.id,
      organizationId
    );

    const settings = await getAssetIndexSettings({
      userId: user.id,
      organizationId,
      canUseBarcodes,
      role: access.role,
    });

    // Validate custodian belongs to the organization
    const teamMember = await getTeamMember({
      id: custodianId,
      organizationId,
      select: { id: true, name: true },
    }).catch((cause) => {
      throw new ShelfError({
        cause,
        title: "Team member not found",
        message: "The selected team member could not be found.",
        additionalData: { userId: user.id, assetId, custodianId },
        label: "Assets",
        status: 404,
      });
    });

    await bulkCheckOutAssets({
      userId: user.id,
      custodyAssign: access.custody.assign,
      assetIds: [assetId],
      custodianId,
      custodianName: teamMember.name,
      organizationId,
      currentSearchParams: "",
      settings,
      lastAuditDateAccess: resolveLastAuditDateAccess({
        seeAllAudits: access.audits.seeAll,
        auditsUsable: canUseAudits,
      }),
      bookableScope: resolveBookableListScope({ access, userId: user.id }),
      custodySearchScope: custodySearchScopeFor({
        canSeeAllCustody: access.custody.seeAll,
        userId: user.id,
      }),
      /**
       * Mobile sends no list filters (`currentSearchParams` is empty above), so
       * this never narrows anything today — the where-builder returns before it
       * is read. It still tracks the caller's real visibility so the day mobile
       * starts forwarding filters, a restricted user does not silently gain a
       * custodian filter. Swap in `scopeCustodianFilterIds` at that point, so
       * they can still filter by their OWN custody.
       */
      allowedTeamMemberIds: access.custody.seeAll ? "all" : [],
    });

    return data({ success: true });
  } catch (cause) {
    // An out-of-service asset is refused with its sentence and the
    // machine-readable reason, before anything is written.
    const outOfService = mobileOutOfServiceRefusalFrom(cause);
    if (outOfService) {
      return data(
        { error: outOfService },
        { status: MOBILE_OUT_OF_SERVICE_STATUS }
      );
    }
    const reason = makeShelfError(cause, { userId });
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
