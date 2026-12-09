/**
 * Mobile API route: marks the signed-in person's notifications about one
 * booking as read.
 *
 * Mobile twin of `api+/notifications.mark-record-read.ts`. The phone's
 * booking activity screen calls it once it shows, and a tapped mention push
 * lands on that screen, so reading the comments clears the notifications
 * about them. It is its own call, so loading the activity never writes.
 *
 * Gated like the web twin on `bookingNote:read`. Only the caller's own rows
 * in their validated workspace can match, whatever id is sent, so the id
 * needs no ownership check of its own.
 *
 * @see {@link file://../notifications.mark-record-read.ts} web twin
 * @see {@link file://../../../modules/notification/service.server.ts}
 */
import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { parseMobileBody } from "~/modules/api/mobile-body.server";
import { markRecordNotificationsRead } from "~/modules/notification/service.server";
import { makeShelfError, notAllowedMethod } from "~/utils/error";
import { getActionMethod } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";

/** The record whose notifications to mark. Bookings are the only kind so far. */
const MarkRecordReadSchema = z.object({
  bookingId: z.string().min(1).max(64),
});

/** What `POST /api/mobile/notifications/mark-record-read` answers. */
export type MobileMarkRecordReadPayload = { marked: number };

/**
 * POST /api/mobile/notifications/mark-record-read?orgId=
 *
 * Body: `{ bookingId }`.
 *
 * @returns {@link MobileMarkRecordReadPayload}
 */
export async function action({ request }: ActionFunctionArgs) {
  let userId: string | undefined;
  try {
    const method = getActionMethod(request);
    if (method !== "POST") throw notAllowedMethod(method);

    const { user } = await requireMobileAuth(request);
    userId = user.id;
    const organizationId = await requireOrganizationAccess(request, user.id);
    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.bookingNote,
      action: PermissionAction.read,
    });

    const { bookingId } = await parseMobileBody(
      MarkRecordReadSchema,
      request,
      "Notification"
    );

    const marked = await markRecordNotificationsRead({
      userId: user.id,
      organizationId,
      record: { bookingId },
    });

    const payload: MobileMarkRecordReadPayload = { marked };
    return data(payload);
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
