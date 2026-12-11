import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import { findMobileArchivedRefusal } from "~/modules/api/mobile-archived.server";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
  getMobileUserContext,
} from "~/modules/api/mobile-auth.server";
import {
  mobileBulkIdsSchema,
  mobileQuantitiesSchema,
} from "~/modules/api/mobile-bulk-ids.server";
import {
  MOBILE_OUT_OF_SERVICE_STATUS,
  mobileOutOfServiceRefusalFrom,
} from "~/modules/api/mobile-out-of-service.server";
import { resolveLastAuditDateAccess } from "~/modules/asset/last-audit-date-access";
import { resolveBookableListScope } from "~/modules/asset/list-scope.server";
import { custodySearchScopeFor } from "~/modules/asset/search-union.server";
import { bulkCheckOutAssets } from "~/modules/asset/service.server";
import { getAssetIndexSettings } from "~/modules/asset-index-settings/service.server";
import {
  assertAssignableQuantities,
  assertMayAssignCustodyTo,
  assignQuantities,
  QUANTITY_CUSTODIAN_SELECT,
  splitQuantityAssetIds,
} from "~/modules/custody/quantity-custody.server";
import { getTeamMember } from "~/modules/team-member/service.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { enforceUserRateLimit } from "~/utils/rate-limit.server";

/**
 * POST /api/mobile/bulk-assign-custody
 *
 * Assigns custody of multiple assets to a team member.
 * Uses the same `bulkCheckOutAssets` service as the webapp to ensure
 * consistent behavior (status updates, notes, validation).
 *
 * Body: { assetIds: string[], custodianId: string, quantities?: Record<assetId, units> }
 * Response: { success: true, skippedQuantityTracked, movedQuantityAssetIds, refusedQuantities? }
 *
 * `quantities` comes from the companion's Scan tab, which gives each
 * quantity-tracked row a unit count. An asset named there is assigned unit by
 * unit through the shared quantity-custody functions, exactly as the web
 * scanner's route does, after every named asset has been checked. All other
 * ids take the bulk path. Without `quantities` the route behaves as it always
 * has: quantity-tracked ids are skipped in a mixed list, and a list of only
 * quantity-tracked ids is refused.
 *
 * Archived or out-of-service rows refuse the whole list before anything is
 * written, with a 400 naming them: `reason: "archived"` with
 * `archivedAssetIds` (checked here first), or `reason: "out-of-service"` with
 * `outOfServiceAssetIds` (from the whole-asset call, the first write).
 *
 * @see {@link file://./../assets.bulk-assign-custody.ts} the web twin
 * @see {@link file://./../../../modules/custody/quantity-custody.server.ts}
 */
export async function action({ request }: ActionFunctionArgs) {
  let userId: string | undefined;

  try {
    const { user } = await requireMobileAuth(request);
    userId = user.id;
    await enforceUserRateLimit(user.id, "bulk");

    const organizationId = await requireOrganizationAccess(request, user.id);

    // RBAC: require asset:custody permission
    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.asset,
      action: PermissionAction.custody,
    });

    // safeParse, not parse: a raw ZodError reaches `makeShelfError`'s
    // unknown branch and surfaces as a captured 500 "Sorry, something went
    // wrong". A malformed body is a client error, and the select-all
    // rejection below is an EXPECTED one — reporting it as a server outage
    // would bury it in Sentry.
    const parsed = z
      .object({
        assetIds: mobileBulkIdsSchema("assetIds"),
        custodianId: z.string().min(1),
        quantities: mobileQuantitiesSchema,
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

    const { assetIds, custodianId, quantities } = parsed.data;
    const { quantityAssetIds, bulkAssetIds } = splitQuantityAssetIds(
      assetIds,
      quantities
    );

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
    // The name fields are what the per-unit audit notes render.
    const teamMember = await getTeamMember({
      id: custodianId,
      organizationId,
      select: QUANTITY_CUSTODIAN_SELECT,
    }).catch((cause) => {
      throw new ShelfError({
        cause,
        title: "Team member not found",
        message: "The selected team member could not be found.",
        additionalData: { userId: user.id, assetIds, custodianId },
        label: "Assets",
        status: 404,
      });
    });

    // The "assign only to yourself" rule (`access.custody.assign`) comes
    // first: it applies to the whole request, whatever is in the list.
    assertMayAssignCustodyTo({
      custodian: teamMember,
      custodyAssign: access.custody.assign,
      userId: user.id,
    });

    // Every per-unit assignment is checked before anything is written.
    await assertAssignableQuantities({
      quantityAssetIds,
      quantities,
      organizationId,
      custodian: teamMember,
      custodyAssign: access.custody.assign,
      userId: user.id,
    });

    // Answer an archived scan by naming the archived rows, so the app marks
    // only those (see mobile-archived.server.ts). It runs after every other
    // check: an archived row is the last reason to refuse, so removing it
    // leaves a request that goes through.
    const archivedRefusal = await findMobileArchivedRefusal({
      assetIds,
      organizationId,
    });
    if (archivedRefusal) {
      return data({ error: archivedRefusal }, { status: 400 });
    }

    /**
     * The whole-asset call runs before the per-unit writes: it validates and
     * writes in one transaction, so if it refuses, nothing has been written.
     * Every out-of-service asset in the list is refused there: only
     * individually tracked assets can be out of service, and every one of
     * them takes this call. The catch below answers that refusal with the
     * out-of-service ids, which the service's wrapper keeps as the cause.
     */
    const { skippedQuantityTracked } = bulkAssetIds.length
      ? await bulkCheckOutAssets({
          userId: user.id,
          custodyAssign: access.custody.assign,
          assetIds: bulkAssetIds,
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
        })
      : { skippedQuantityTracked: 0 };

    /**
     * The per-unit writes were checked above, so a refusal here can only come
     * from a concurrent change to that asset. By then other writes have
     * committed, so it is reported by asset (`refusedQuantities`) rather than
     * as an error for the whole request, which the app would keep and retry.
     */
    const refusedQuantities = await assignQuantities({
      quantityAssetIds,
      quantities,
      custodian: teamMember,
      userId: user.id,
      organizationId,
      custodyAssign: access.custody.assign,
    });

    // The service skips QUANTITY_TRACKED ids that came without a quantity in a
    // mixed list, and refuses a list of only such ids. Forward the skipped
    // count so the app can say so, as the web's assets.bulk-assign-custody.ts
    // does. `refusedQuantities` is present only when a per-unit write was
    // refused; nothing was written for those assets.
    // `movedQuantityAssetIds` tells the app which unit rows went, so it never
    // reads a skipped count as "this server ignored the units".
    const refusedIds = new Set(refusedQuantities.map((r) => r.assetId));
    return data({
      success: true,
      skippedQuantityTracked,
      movedQuantityAssetIds: quantityAssetIds.filter(
        (id) => !refusedIds.has(id)
      ),
      ...(refusedQuantities.length ? { refusedQuantities } : {}),
    });
  } catch (cause) {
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
