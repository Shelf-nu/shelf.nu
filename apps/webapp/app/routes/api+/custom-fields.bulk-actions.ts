/**
 * Bulk actions of the custom fields list: activate and deactivate.
 *
 * @see {@link file://../_layout+/settings.custom-fields.index.tsx}
 */
import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import { BulkActivateCustomFieldSchema } from "~/components/custom-fields/bulk-activate-dialog";
import { BulkDeactivateCustomFieldSchema } from "~/components/custom-fields/bulk-deactivate-dialog";
import { db } from "~/database/db.server";
import { CurrentSearchParamsSchema } from "~/modules/asset/utils.server";
import {
  bulkActivateOrDeactivateCustomFields,
  getCustomFieldsWhereInput,
} from "~/modules/custom-field/service.server";
import { checkExhaustiveSwitch } from "~/utils/check-exhaustive-switch";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { makeShelfError } from "~/utils/error";
import { assertIsPost, payload, error, parseData } from "~/utils/http.server";
import { ALL_SELECTED_KEY } from "~/utils/list";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";
import {
  assertUserCanCreateMoreCustomFields,
  assertWillExceedCustomFieldLimit,
} from "~/utils/subscription.server";

/**
 * Builds the where clause of the fields an action was asked for.
 *
 * @param args.customFieldIds - The selected ids, or `ALL_SELECTED_KEY` for
 *   every field matching the list's search
 * @param args.currentSearchParams - The list's URL params at submit time
 */
function getSelectedCustomFieldsWhere({
  organizationId,
  customFieldIds,
  currentSearchParams,
}: {
  organizationId: string;
  customFieldIds: string[];
  currentSearchParams?: string | null;
}) {
  return customFieldIds.includes(ALL_SELECTED_KEY)
    ? getCustomFieldsWhereInput({
        organizationId,
        search: new URLSearchParams(currentSearchParams ?? "").get("s"),
      })
    : { id: { in: customFieldIds }, organizationId, deletedAt: null };
}

/** Activates or deactivates the selected custom fields. */
export async function action({ request, context }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    assertIsPost(request);

    const formData = await request.formData();

    const { intent } = parseData(
      formData,
      z.object({ intent: z.enum(["bulk-activate", "bulk-deactivate"]) })
    );

    const intentToActionMap: Record<typeof intent, PermissionAction> = {
      "bulk-activate": PermissionAction.update,
      "bulk-deactivate": PermissionAction.update,
    };

    const { organizationId, organizations } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.customField,
      action: intentToActionMap[intent],
    });

    switch (intent) {
      case "bulk-activate": {
        await assertUserCanCreateMoreCustomFields({
          organizationId,
          organizations,
        });

        const { customFieldIds, currentSearchParams } = parseData(
          formData,
          BulkActivateCustomFieldSchema.and(CurrentSearchParamsSchema)
        );

        // Only fields whose state will actually change. The limit below is
        // "currently active + these", so anything already active must stay out
        // of this set: it is counted by the first term and consumes no further
        // capacity.
        const newActivatingFields = await db.customField.findMany({
          where: {
            ...getSelectedCustomFieldsWhere({
              organizationId,
              customFieldIds,
              currentSearchParams,
            }),
            active: false,
          },
        });

        await assertWillExceedCustomFieldLimit({
          organizationId,
          organizations,
          newActivatingFields: newActivatingFields.length,
        });

        await bulkActivateOrDeactivateCustomFields({
          customFields: newActivatingFields,
          organizationId,
          userId,
          active: true,
        });

        sendNotification({
          title: "Custom fields activated",
          message: "Your custom fields have been activated successfully",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return data(payload({ success: true }));
      }

      case "bulk-deactivate": {
        const { customFieldIds, currentSearchParams } = parseData(
          formData,
          BulkDeactivateCustomFieldSchema.and(CurrentSearchParamsSchema)
        );
        const newActivatingFields = await db.customField.findMany({
          where: getSelectedCustomFieldsWhere({
            organizationId,
            customFieldIds,
            currentSearchParams,
          }),
        });

        await bulkActivateOrDeactivateCustomFields({
          customFields: newActivatingFields,
          organizationId,
          userId,
          active: false,
        });

        sendNotification({
          title: "Custom fields deactivated",
          message: "Your custom fields have been deactivated successfully",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return data(payload({ success: true }));
      }

      default: {
        checkExhaustiveSwitch(intent);
        return data(payload(null));
      }
    }
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}
