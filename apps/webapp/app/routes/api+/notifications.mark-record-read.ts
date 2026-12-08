/**
 * Marks the signed-in member's notifications about one record as read.
 *
 * A record's activity page calls this once it shows, so reading the comments
 * clears the notifications about them. It is an action on purpose: a loader
 * never writes, so loading a page (or a prefetch of it) changes nothing.
 *
 * Only the caller's own rows in their current workspace can match, whatever
 * id is sent, so the id needs no ownership check of its own.
 *
 * @see {@link file://./../../modules/notification/service.server.ts}
 * @see {@link file://./../../hooks/use-mark-record-notifications-read.ts}
 */
import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import { markRecordNotificationsRead } from "~/modules/notification/service.server";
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

/** The record whose notifications to mark. Bookings are the only kind so far. */
const MarkRecordReadSchema = z.object({
  bookingId: z.string().min(1).max(64),
});

/**
 * Marks read every notification the caller has about the given booking.
 *
 * @param args.context - Carries the auth session
 * @param args.request - A POST with `bookingId`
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

    const { bookingId } = parseData(
      await request.formData(),
      MarkRecordReadSchema,
      { additionalData: { userId } }
    );

    const marked = await markRecordNotificationsRead({
      userId,
      organizationId,
      record: { bookingId },
    });

    return data(payload({ marked }));
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}
