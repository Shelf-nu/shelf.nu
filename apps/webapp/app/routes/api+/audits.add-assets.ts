import type { ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { z } from "zod";

import { resolveAssetIdsForBulkOperation } from "~/modules/asset/bulk-operations-helper.server";
import { lastAuditDateAccessFor } from "~/modules/asset/last-audit-date-access.server";
import { resolveBookableListScope } from "~/modules/asset/list-scope.server";
import { custodySearchScopeFor } from "~/modules/asset/search-union.server";
import { CurrentSearchParamsSchema } from "~/modules/asset/utils.server";
import { getAssetIndexSettings } from "~/modules/asset-index-settings/service.server";
import {
  addAssetsToAudit,
  requireAuditAssignee,
} from "~/modules/audit/service.server";
import { scopeCustodianFilterIds } from "~/modules/team-member/service.server";
import { getClientHint } from "~/utils/client-hints";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { badRequest, makeShelfError } from "~/utils/error";
import { assertIsPost, error, parseData, payload } from "~/utils/http.server";
import { ALL_SELECTED_KEY } from "~/utils/list";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";
import { MAX_LIST_ITEMS } from "~/utils/zod";

const AddAssetsToAuditSchema = z.object({
  auditId: z.string().min(1, "Audit ID is required"),
  assetIds: z
    .array(z.string())
    .max(MAX_LIST_ITEMS)
    .min(1, "At least one asset must be selected"),
});

export async function action({ request, context }: ActionFunctionArgs) {
  const { userId } = context.getSession();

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
      // Adding assets widens an audit's scope, which is setting the audit up,
      // not running it: it needs the same grant as creating one. Base and
      // Self-service hold `audit: update` so they can scan in their audits,
      // and must never add assets to one.
      entity: PermissionEntity.audit,
      action: PermissionAction.create,
    });

    const formData = await request.formData();

    const {
      auditId,
      assetIds: directAssetIds,
      currentSearchParams,
    } = parseData(
      formData,
      AddAssetsToAuditSchema.and(CurrentSearchParamsSchema),
      {
        additionalData: { organizationId, userId },
      }
    );

    // `audit: create` authorizes setting up audits in general, never THIS
    // audit. A caller limited to assigned audits may only add assets to an
    // audit they are assigned to; callers who see every audit are unrestricted.
    await requireAuditAssignee({
      auditSessionId: auditId,
      organizationId,
      userId,
      assignedOnly: !access.audits.seeAll,
    });

    // Determine if we're selecting all items across multiple pages
    const isSelectingAll =
      directAssetIds && directAssetIds.includes(ALL_SELECTED_KEY);

    let assetIds: string[];

    if (isSelectingAll) {
      // When "Select All" is used, resolve IDs using bulk operation helper
      const settings = await getAssetIndexSettings({
        userId,
        organizationId,
        canUseBarcodes,
        role,
      });

      // Acting user's timezone: the select-all set is resolved from the current
      // date filters, which must truncate the day in the user's tz (avoids an
      // off-by-one for non-UTC users).
      const { timeZone } = await resolveUserFormatPrefsById(
        userId,
        getClientHint(request)
      );

      assetIds = await resolveAssetIdsForBulkOperation({
        assetIds: directAssetIds,
        organizationId,
        currentSearchParams,
        settings,
        timeZone,
        custodySearchScope: custodySearchScopeFor({
          canSeeAllCustody: access.custody.seeAll,
          userId,
        }),
        // The audit lists every asset resolved here, so a custodian filter is
        // narrowed to what the caller's custody reach allows.
        allowedTeamMemberIds: await scopeCustodianFilterIds({
          teamMemberIds: new URLSearchParams(currentSearchParams ?? "").getAll(
            "teamMember"
          ),
          canSeeAllCustody: access.custody.seeAll,
          userId,
          organizationId,
        }),
        lastAuditDateAccess: lastAuditDateAccessFor(
          access,
          currentOrganization
        ),
        bookableScope: resolveBookableListScope({ access, userId }),
        // Adding a whole workspace to an audit is expected, so it skips the
        // select-all limit; the audit service writes the rows in bounded
        // chunks instead.
        unbounded: true,
      });
    } else {
      assetIds = directAssetIds;
    }

    if (assetIds.length === 0) {
      throw badRequest("No assets selected", {
        additionalData: {
          validationErrors: {
            assetIds: { message: "At least one asset must be selected" },
          },
        },
      });
    }

    const { addedCount, skippedCount } = await addAssetsToAudit({
      auditId,
      assetIds,
      organizationId,
      userId,
    });

    return data(
      payload({
        success: true,
        addedCount,
        skippedCount,
        auditId,
      })
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}
