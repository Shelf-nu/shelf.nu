/**
 * Mobile API route: the signed-in person's unread notification count in the
 * workspace the mobile auth validated (`?orgId=`).
 *
 * Mobile twin of `api+/notifications.unread-count.ts`, from the same service.
 * The app reads it for the count on the Home screen. Read only. Workspace
 * membership is required (`requireOrganizationAccess` answers 403 to someone
 * who is not, or is no longer, a member). Every member has an inbox, so no
 * matrix grant is asked: the count only covers the caller's own rows.
 *
 * @see {@link file://../notifications.unread-count.ts} web twin
 */
import { data, type LoaderFunctionArgs } from "react-router";
import {
  requireMobileAuth,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { getUnreadNotificationCount } from "~/modules/notification/service.server";
import { makeShelfError } from "~/utils/error";

/** What `GET /api/mobile/notifications/unread-count` answers. */
export type MobileUnreadCountPayload = { unreadCount: number };

/**
 * GET /api/mobile/notifications/unread-count?orgId=
 *
 * @returns {@link MobileUnreadCountPayload}
 */
export async function loader({ request }: LoaderFunctionArgs) {
  let userId: string | undefined;
  try {
    const { user } = await requireMobileAuth(request);
    userId = user.id;
    const organizationId = await requireOrganizationAccess(request, user.id);
    const unreadCount = await getUnreadNotificationCount({
      userId: user.id,
      organizationId,
    });
    const payload: MobileUnreadCountPayload = { unreadCount };
    return data(payload);
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
