/**
 * GET /api/assets/:assetId/out-of-service-impact
 *
 * What taking one asset out of service would leave waiting, for the take-out
 * dialog: how many bookings (not rows) still have to send it out, RESERVED,
 * ONGOING or OVERDUE, holding the asset or one of its kits (see
 * `countActiveBookingsHoldingAsset`). Taking it out changes none
 * of them; they cannot be reserved or checked out until the asset is removed
 * or put back, and the dialog says so before the member confirms.
 *
 * Gated on the grant the take-out itself needs (`asset: out-of-service`), so
 * the count is never shown to a member who could not act on it.
 *
 * Answers `{ activeBookingCount: number }`, or 404 for an asset outside the
 * workspace, the same refusal the take-out answers.
 *
 * @see {@link file://./../../modules/asset/out-of-service.server.ts} countActiveBookingsHoldingAsset
 */
import type { LoaderFunctionArgs } from "react-router";
import { data } from "react-router";
import { z } from "zod";
import {
  countActiveBookingsHoldingAsset,
  findAssetForChange,
} from "~/modules/asset/out-of-service.server";
import { makeShelfError } from "~/utils/error";
import { error, getParams, payload } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

/** What the loader answers. */
export type OutOfServiceImpactPayload = { activeBookingCount: number };

/**
 * Counts the bookings that would wait on the asset if it were taken out of
 * service, for the take-out dialog.
 *
 * @param args - The route's loader args; `params.assetId` names the asset
 * @returns `{ activeBookingCount }` in the payload envelope
 * @throws Never: every failure is answered as an error payload with its
 *   status (403 without `asset: out-of-service`, 404 for an asset outside the
 *   workspace)
 */
export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const { userId } = context.getSession();
  const { assetId } = getParams(params, z.object({ assetId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { organizationId } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.asset,
      action: PermissionAction.outOfService,
    });

    await findAssetForChange({ assetId, organizationId });
    const impact: OutOfServiceImpactPayload = {
      activeBookingCount: await countActiveBookingsHoldingAsset({
        assetId,
        organizationId,
      }),
    };
    return data(payload(impact));
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, assetId });
    return data(error(reason), { status: reason.status });
  }
}
