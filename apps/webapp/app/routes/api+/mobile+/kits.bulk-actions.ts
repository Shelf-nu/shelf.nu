import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import { db } from "~/database/db.server";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
  getMobileUserContext,
} from "~/modules/api/mobile-auth.server";
import { mobileBulkIdsSchema } from "~/modules/api/mobile-bulk-ids.server";
import {
  MOBILE_OUT_OF_SERVICE_STATUS,
  mobileOutOfServiceRefusalFrom,
} from "~/modules/api/mobile-out-of-service.server";
import {
  bulkAssignKitCustody,
  bulkReleaseKitCustody,
  bulkUpdateKitLocation,
} from "~/modules/kit/service.server";
import { getTeamMember } from "~/modules/team-member/service.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { enforceUserRateLimit } from "~/utils/rate-limit.server";

/**
 * POST /api/mobile/kits/bulk-actions
 *
 * Bulk kit operations for the mobile scanner's batch modes. Wraps the same
 * kit services as the webapp's `api/kits/bulk-actions` route so behavior
 * (custody cascades to contained assets, notes, activity events) is
 * identical across platforms. `bulk-delete` is deliberately not exposed —
 * destructive operations are not a scanner concern.
 *
 * Body: { intent: "assign-custody" | "release-custody" | "update-location",
 *         kitIds: string[], custodianId?: string, newLocationId?: string }
 *
 * `assign-custody` refuses a kit holding an out-of-service asset with a 400
 * `{ error: { message, reason: "out-of-service", outOfServiceKitIds,
 * outOfServiceAssetIds } }`. Release and location moves never check it.
 *
 * @see {@link file://../kits.bulk-actions.ts} the web twin of this route
 */

const BodySchema = z.discriminatedUnion("intent", [
  z.object({
    intent: z.literal("assign-custody"),
    kitIds: mobileBulkIdsSchema("kitIds"),
    custodianId: z.string().min(1),
  }),
  z.object({
    intent: z.literal("release-custody"),
    kitIds: mobileBulkIdsSchema("kitIds"),
  }),
  z.object({
    intent: z.literal("update-location"),
    kitIds: mobileBulkIdsSchema("kitIds"),
    newLocationId: z.string().min(1),
  }),
]);

const intent2ActionMap = {
  "assign-custody": PermissionAction.custody,
  "release-custody": PermissionAction.custody,
  "update-location": PermissionAction.update,
} as const;

export async function action({ request }: ActionFunctionArgs) {
  let userId: string | undefined;

  try {
    const { user } = await requireMobileAuth(request);
    userId = user.id;
    await enforceUserRateLimit(user.id, "bulk");

    const organizationId = await requireOrganizationAccess(request, user.id);

    // safeParse, not parse — see the asset bulk endpoints: a raw ZodError
    // becomes a captured 500, and the select-all rejection is an expected
    // client error.
    const parsedBody = BodySchema.safeParse(
      await request.json().catch(() => null)
    );

    if (!parsedBody.success) {
      throw new ShelfError({
        cause: parsedBody.error,
        message: "Invalid request body",
        additionalData: { validationErrors: parsedBody.error.flatten() },
        label: "Kit",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    const body = parsedBody.data;

    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.kit,
      action: intent2ActionMap[body.intent],
    });

    const { access } = await getMobileUserContext(user.id, organizationId);
    const assignsSelfOnly = access.custody.assign === "self";

    switch (body.intent) {
      case "assign-custody": {
        // Org-scoped custodian lookup — a foreign-org team member 404s here,
        // so custody can never be granted across workspaces.
        // getTeamMember is org-scoped and already throws a 404 "Team member
        // not found" for a true miss while letting infra/DB failures surface
        // (and be captured) as their real error — so don't wrap it in a catch
        // that would flatten every failure into a 404.
        const teamMember = await getTeamMember({
          id: body.custodianId,
          organizationId,
          select: { id: true, name: true, userId: true },
        });

        // A caller whose custody scope is `self` may only take custody
        // themselves (web parity: `bulkAssignKitCustody` takes no custody
        // scope, so the route enforces it).
        if (assignsSelfOnly && teamMember.userId !== user.id) {
          throw new ShelfError({
            cause: null,
            title: "Action not allowed",
            message: "Self user can only assign custody to themselves only.",
            additionalData: { userId, kitIds: body.kitIds },
            label: "Kit",
            status: 403,
            shouldBeCaptured: false,
          });
        }

        await bulkAssignKitCustody({
          kitIds: body.kitIds,
          organizationId,
          custodianId: teamMember.id,
          custodianName: teamMember.name,
          userId: user.id,
          // Mobile passes no `currentSearchParams`, so `getKitsWhereInput`
          // returns before any custodian clause is built and this is inert.
          // It is stated rather than defaulted so a future mobile select-all
          // that DOES forward filters has to make the choice explicitly.
          allowedTeamMemberIds: "all",
        });
        break;
      }

      case "release-custody": {
        // `bulkReleaseKitCustody` enforces the caller's custody scope on the
        // RESOLVED kits: the raw `body.kitIds` is `["all-selected"]` on a
        // select-all, and mobile sends no `currentSearchParams`, so the
        // resolved set is every kit in the organization.
        await bulkReleaseKitCustody({
          kitIds: body.kitIds,
          organizationId,
          userId: user.id,
          custodyAssign: access.custody.assign,
          // Mobile passes no `currentSearchParams`, so `getKitsWhereInput`
          // returns before any custodian clause is built and this is inert.
          // It is stated rather than defaulted so a future mobile select-all
          // that DOES forward filters has to make the choice explicitly.
          allowedTeamMemberIds: "all",
        });
        break;
      }

      case "update-location": {
        await bulkUpdateKitLocation({
          kitIds: body.kitIds,
          organizationId,
          newLocationId: body.newLocationId,
          userId: user.id,
        });
        break;
      }
    }

    return data({ success: true });
  } catch (cause) {
    // A kit holding an out-of-service asset is refused whole, before anything
    // is written, with its sentence and the machine-readable reason.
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
