/**
 * POST /api/assets/bulk-out-of-service
 *
 * Takes the selected assets out of service, or puts them back, from the asset
 * index bulk menu. One route, one grant (`asset: out-of-service`, held by
 * owners, admins and managers) and an `intent` for each direction. Resolves
 * the selection (including "select all" in either index mode), then delegates
 * to the bulk services, which skip quantity-tracked, archived and unchanged
 * rows and report them by why.
 *
 * Form fields:
 * - `intent`: "take-out-of-service" or "put-back-in-service"
 * - `assetIds[i]`: the selection, or the select-all marker
 * - `currentSearchParams`: the list's filters, for select-all
 * - `reason`, `until` (take-out only): one reason and one optional
 *   expected-back date (`YYYY-MM-DD`) for every asset taken out
 *
 * Answers `{ success: true, changed, skipped }` with a toast; a validation
 * failure answers 400 with `error.additionalData.validationErrors`.
 *
 * @see {@link file://./../../modules/asset/out-of-service.server.ts}
 * @see {@link file://./assets.bulk-archive.ts} the route this follows
 */

import { data, type ActionFunctionArgs } from "react-router";
import { lastAuditDateAccessFor } from "~/modules/asset/last-audit-date-access.server";
import { resolveBookableListScope } from "~/modules/asset/list-scope.server";
import { bulkOutOfServiceResultMessage } from "~/modules/asset/out-of-service-messages";
import {
  BulkOutOfServiceSchema,
  TAKE_OUT_OF_SERVICE_INTENT,
} from "~/modules/asset/out-of-service-schema";
import {
  bulkPutAssetsBackInService,
  bulkTakeAssetsOutOfService,
} from "~/modules/asset/out-of-service.server";
import { custodySearchScopeFor } from "~/modules/asset/search-union.server";
import { CurrentSearchParamsSchema } from "~/modules/asset/utils.server";
import { getAssetIndexSettings } from "~/modules/asset-index-settings/service.server";
import { scopeCustodianFilterIds } from "~/modules/team-member/service.server";
import { getClientHint } from "~/utils/client-hints";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { makeShelfError } from "~/utils/error";
import { assertIsPost, payload, error, parseData } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

/**
 * Takes the selected assets out of service, or puts them back, per `intent`.
 *
 * @param args - The route's action args; the form fields are listed in the
 *   file header
 * @returns The changed and skipped counts with a toast, in the payload envelope
 * @throws Never: every failure is answered as an error payload with its
 *   status (400 for invalid fields or select-all filters, 403 without
 *   `asset: out-of-service`)
 */
export async function action({ context, request }: ActionFunctionArgs) {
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
      request,
      userId,
      entity: PermissionEntity.asset,
      action: PermissionAction.outOfService,
    });

    const formData = await request.formData();
    const input = parseData(
      formData,
      BulkOutOfServiceSchema.and(CurrentSearchParamsSchema),
      { shouldBeCaptured: false }
    );

    // Index settings and the timezone resolve "select all" in the mode and
    // the day boundaries the user's list used.
    const settings = await getAssetIndexSettings({
      userId,
      organizationId,
      canUseBarcodes,
      role,
    });
    const { timeZone } = await resolveUserFormatPrefsById(
      userId,
      getClientHint(request)
    );

    const selection = {
      organizationId,
      userId,
      assetIds: input.assetIds,
      currentSearchParams: input.currentSearchParams,
      settings,
      lastAuditDateAccess: lastAuditDateAccessFor(access, currentOrganization),
      bookableScope: resolveBookableListScope({ access, userId }),
      custodySearchScope: custodySearchScopeFor({
        canSeeAllCustody: access.custody.seeAll,
        userId,
      }),
      // A select-all custodian filter reaches only the custody the caller may
      // see, so it cannot pick out exactly what a colleague holds.
      allowedTeamMemberIds: await scopeCustodianFilterIds({
        teamMemberIds: new URLSearchParams(
          input.currentSearchParams ?? ""
        ).getAll("teamMember"),
        canSeeAllCustody: access.custody.seeAll,
        userId,
        organizationId,
      }),
      timeZone,
    };

    const outcome =
      input.intent === TAKE_OUT_OF_SERVICE_INTENT
        ? {
            direction: "take-out" as const,
            ...(await bulkTakeAssetsOutOfService({
              ...selection,
              reason: input.reason,
              until: input.until,
            })),
          }
        : {
            direction: "put-back" as const,
            ...(await bulkPutAssetsBackInService(selection)),
          };

    const result = bulkOutOfServiceResultMessage(outcome);
    sendNotification({
      title: result.title,
      message: result.message,
      icon: result.success
        ? { name: "success", variant: "success" }
        : { name: "x", variant: "gray" },
      senderId: userId,
    });

    return data(
      payload({
        success: true,
        changed: outcome.changed,
        skipped: outcome.skipped,
      })
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}
