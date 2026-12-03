/**
 * /api/mobile/asset/out-of-service
 *
 * Takes an asset out of service from the companion's asset screen, with the
 * same service, rules and grant as the web asset page's "Take out of service"
 * (`asset: out-of-service`: owners, admins and managers). The singular
 * `asset.` prefix keeps it clear of `assets.$assetId`, which would capture a
 * plural path.
 *
 * GET ?orgId&assetId: what the take-out would leave waiting, for the dialog.
 *   Response: { activeBookingCount: number }
 *
 * POST ?orgId, body { assetId: string, reason: string, until?: "YYYY-MM-DD" | null }
 *   Response: { asset: { id, outOfServiceAt: ISO string, outOfServiceReason,
 *     outOfServiceUntil: "YYYY-MM-DD" | null },
 *     modelReservationsShort: number | null }
 *   `modelReservationsShort` is null when the count failed after the
 *   take-out committed; the take-out stands.
 *
 * Refusals reach the app as `{ error: { message } }`: 400 for an invalid
 * reason or date, a quantity-tracked asset or an archived asset; 409 for one
 * already out of service; 403 without the grant; 404 for an asset outside the
 * workspace (both methods).
 *
 * @see {@link file://./../../_layout+/assets.$assetId.tsx} the web intent
 * @see {@link file://./../../../modules/asset/out-of-service.server.ts}
 */
import {
  data,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import { z } from "zod";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { parseMobileBody } from "~/modules/api/mobile-body.server";
import { TakeOutOfServiceSchema } from "~/modules/asset/out-of-service-schema";
import {
  countActiveBookingsHoldingAsset,
  findAssetForChange,
  takeAssetOutOfService,
} from "~/modules/asset/out-of-service.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { enforceUserRateLimit } from "~/utils/rate-limit.server";
import { requiredError } from "~/utils/zod";

/** Said when a request names no asset. */
const ASSET_ID_REQUIRED = "Asset ID is required";

/** The POST body: the asset, plus the reason and date the web form sends. */
const TakeOutOfServiceBodySchema = TakeOutOfServiceSchema.extend({
  assetId: z.string(requiredError(ASSET_ID_REQUIRED)).min(1, ASSET_ID_REQUIRED),
});

/**
 * Authenticates the caller and checks the grant both methods need.
 *
 * @returns The caller's id and validated workspace
 */
async function requireOutOfServiceCaller(
  request: Request,
  bucket: "read" | "write"
): Promise<{ userId: string; organizationId: string }> {
  const { user } = await requireMobileAuth(request);
  await enforceUserRateLimit(user.id, bucket);
  const organizationId = await requireOrganizationAccess(request, user.id);
  await requireMobilePermission({
    userId: user.id,
    organizationId,
    entity: PermissionEntity.asset,
    action: PermissionAction.outOfService,
  });
  return { userId: user.id, organizationId };
}

/** How many bookings still hold the asset, for the take-out dialog. */
export async function loader({ request }: LoaderFunctionArgs) {
  let userId: string | undefined;
  try {
    const caller = await requireOutOfServiceCaller(request, "read");
    userId = caller.userId;

    const assetId = new URL(request.url).searchParams.get("assetId")?.trim();
    if (!assetId) {
      throw new ShelfError({
        cause: null,
        message: ASSET_ID_REQUIRED,
        label: "Assets",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    // The same 404 the POST answers for an asset outside the workspace.
    await findAssetForChange({
      assetId,
      organizationId: caller.organizationId,
    });
    const activeBookingCount = await countActiveBookingsHoldingAsset({
      assetId,
      organizationId: caller.organizationId,
    });
    return data({ activeBookingCount });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}

/** Takes the asset out of service. See the file header for body and answer. */
export async function action({ request }: ActionFunctionArgs) {
  let userId: string | undefined;
  try {
    const caller = await requireOutOfServiceCaller(request, "write");
    userId = caller.userId;

    const { assetId, reason, until } = await parseMobileBody(
      TakeOutOfServiceBodySchema,
      request,
      "Assets"
    );

    const { asset, modelReservationsShort } = await takeAssetOutOfService({
      assetId,
      organizationId: caller.organizationId,
      userId: caller.userId,
      reason,
      until,
    });

    return data({
      asset: {
        id: asset.id,
        outOfServiceAt: asset.outOfServiceAt.toISOString(),
        outOfServiceReason: asset.outOfServiceReason,
        outOfServiceUntil: asset.outOfServiceUntil,
      },
      modelReservationsShort,
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
