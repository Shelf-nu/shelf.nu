/**
 * POST /api/mobile/asset/back-in-service
 *
 * Puts an asset back in service from the companion's asset screen, with the
 * same service and grant as the web asset page's "Put back in service"
 * (`asset: out-of-service`: owners, admins and managers). The singular
 * `asset.` prefix keeps it clear of `assets.$assetId`.
 *
 * Body: { assetId: string }
 * Response: { asset: { id, outOfServiceAt: null } }
 *
 * Refusals reach the app as `{ error: { message } }`: 400 for an archived
 * asset; 409 for one already in service, or when the asset kept moving to
 * another model while the request ran (try again); 403 without the grant; 404
 * for an asset outside the workspace.
 *
 * @see {@link file://./../../_layout+/assets.$assetId.tsx} the web intent
 * @see {@link file://./asset.out-of-service.ts} taking it out
 */
import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { parseMobileBody } from "~/modules/api/mobile-body.server";
import { putAssetBackInService } from "~/modules/asset/out-of-service.server";
import { makeShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { enforceUserRateLimit } from "~/utils/rate-limit.server";
import { requiredError } from "~/utils/zod";

/**
 * Puts the asset back in service. The body and the answer are described in
 * the file header.
 *
 * @param args - The route's action args
 * @returns The asset's new state
 * @throws Never: failures are answered as `{ error: { message } }` with their
 *   status (400 for an invalid body or a refused asset, 403, 404, 409 when it
 *   is already in service or kept moving to another model)
 */
export async function action({ request }: ActionFunctionArgs) {
  let userId: string | undefined;
  try {
    const { user } = await requireMobileAuth(request);
    userId = user.id;
    await enforceUserRateLimit(user.id, "write");
    const organizationId = await requireOrganizationAccess(request, user.id);

    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.asset,
      action: PermissionAction.outOfService,
    });

    const { assetId } = await parseMobileBody(
      z.object({
        assetId: z
          .string(requiredError("Asset ID is required"))
          .min(1, "Asset ID is required"),
      }),
      request,
      "Assets"
    );

    const { asset } = await putAssetBackInService({
      assetId,
      organizationId,
      userId: user.id,
    });

    return data({ asset: { id: asset.id, outOfServiceAt: null } });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
