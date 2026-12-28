/**
 * Mobile Add-Barcode API
 *
 * Endpoint behind the companion's "Add barcode" action on an asset or a kit.
 * The route owns auth, workspace access, the permission check, the rate limit,
 * body parsing and the response shape. `addBarcodeToItem` owns everything else:
 * the barcodes add-on, value validation, refusing Shelf QR codes, scoping the
 * item to the caller's workspace, archived assets, limits and duplicates.
 *
 * The file is `barcodes.add.ts`, not `barcode.add.ts`: `barcode.$value.ts`
 * owns `/api/mobile/barcode/:value`, and a barcode whose value is `add` must
 * keep resolving there.
 *
 * Permission gate: `update` on the entity of the target (`asset` or `kit`),
 * the same gate the web forms use for editing that item.
 *
 * @see {@link file://./../../../modules/barcode/add-barcode.server.ts}
 * @see {@link file://./barcode.$value.ts}
 */

import { BarcodeType } from "@prisma/client";
import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { parseMobileBody } from "~/modules/api/mobile-body.server";
import {
  addBarcodeToItem,
  type BarcodeTarget,
} from "~/modules/barcode/add-barcode.server";
import { makeShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { enforceUserRateLimit } from "~/utils/rate-limit.server";

/** JSON body: a barcode plus exactly one of `assetId` / `kitId`. */
const AddBarcodeSchema = z
  .object({
    barcodeType: z.nativeEnum(BarcodeType),
    barcodeValue: z.string().min(1, "Barcode value is required"),
    assetId: z.string().min(1).optional(),
    kitId: z.string().min(1).optional(),
  })
  .refine((body) => Boolean(body.assetId) !== Boolean(body.kitId), {
    message: "Provide exactly one of assetId or kitId",
  });

/**
 * POST /api/mobile/barcodes/add
 *
 * Body: `{ barcodeType, barcodeValue, assetId? , kitId? }` (exactly one of
 * `assetId` / `kitId`). Org: `?orgId=` query param or `x-shelf-organization`.
 *
 * @param args - React Router action args (carrying the incoming request).
 * @returns `{ barcode: { id, type, value } }` (value as stored, normalized), or
 *   `{ error: { message } }` with the failure's status (400 invalid body or
 *   rejected barcode, 401, 403 missing permission or add-on, 429).
 */
export async function action({ request }: ActionFunctionArgs) {
  let userId: string | undefined;

  try {
    const { user } = await requireMobileAuth(request);
    userId = user.id;
    const organizationId = await requireOrganizationAccess(request, user.id);

    // Parsed before the permission check: the target decides the entity.
    const { barcodeType, barcodeValue, assetId, kitId } = await parseMobileBody(
      AddBarcodeSchema,
      request,
      "Barcode"
    );

    // Each branch spells its entity literally so the manager-edit-switch
    // registry test can see which entity this route gates.
    let target: BarcodeTarget;
    if (assetId) {
      target = { assetId };
      await requireMobilePermission({
        userId: user.id,
        organizationId,
        entity: PermissionEntity.asset,
        action: PermissionAction.update,
      });
    } else {
      target = { kitId: kitId as string };
      await requireMobilePermission({
        userId: user.id,
        organizationId,
        entity: PermissionEntity.kit,
        action: PermissionAction.update,
      });
    }

    // After the permission check, so a request that was never allowed does
    // not use up the member's write budget.
    await enforceUserRateLimit(user.id, "write");

    // The helper scopes the asset or kit to `organizationId` itself.
    const barcode = await addBarcodeToItem({
      type: barcodeType,
      value: barcodeValue,
      organizationId,
      userId: user.id,
      target,
    });

    return data({
      barcode: { id: barcode.id, type: barcode.type, value: barcode.value },
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
