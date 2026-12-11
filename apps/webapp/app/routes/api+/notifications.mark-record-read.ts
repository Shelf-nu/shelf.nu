/**
 * Marks read the signed-in member's notifications about the comments a
 * record's page shows.
 *
 * A record's activity page calls this once it shows, so reading the comments
 * clears the notifications about them. It is an action on purpose: a loader
 * never writes, so loading a page (or a prefetch of it) changes nothing.
 *
 * The page sends the ids its loader listed, and only those are marked. The
 * call never names the record instead: a mention that commits after the page
 * read its comments must stay unread until a page shows its comment.
 *
 * Only the caller's own rows in their current workspace can match, whatever
 * ids are sent, so the ids need no ownership check of their own.
 *
 * @see {@link file://./../../modules/notification/service.server.ts}
 * @see {@link file://./../../hooks/use-mark-record-notifications-read.ts}
 */
import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import {
  MAX_ACKNOWLEDGED_NOTIFICATIONS,
  markNotificationsRead,
} from "~/modules/notification/service.server";
import { makeShelfError, notAllowedMethod } from "~/utils/error";
import {
  error,
  getActionMethod,
  parseData,
  payload,
} from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

/**
 * The notifications to mark, posted as `notificationIds[0]`,
 * `notificationIds[1]` and so on: the ids the page's loader listed.
 */
const MarkRecordReadSchema = z.object({
  notificationIds: z
    .array(z.string().min(1).max(64))
    .min(1)
    .max(MAX_ACKNOWLEDGED_NOTIFICATIONS),
});

/**
 * Marks read the notifications the caller's page listed.
 *
 * @param args.context - Carries the auth session
 * @param args.request - A POST with `notificationIds[n]` fields
 * @returns `{ marked }`, the number of rows that became read
 */
export async function action({ context, request }: ActionFunctionArgs) {
  const { userId } = context.getSession();

  try {
    const method = getActionMethod(request);
    if (method !== "POST") {
      throw notAllowedMethod(method);
    }

    const { organizationId } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.bookingNote,
      action: PermissionAction.read,
    });

    const { notificationIds } = parseData(
      await request.formData(),
      MarkRecordReadSchema,
      { additionalData: { userId } }
    );

    const marked = await markNotificationsRead({
      userId,
      organizationId,
      notificationIds,
    });

    return data(payload({ marked }));
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}
