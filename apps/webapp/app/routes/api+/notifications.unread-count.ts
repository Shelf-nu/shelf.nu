/**
 * The signed-in person's unread notification count in their current
 * workspace.
 *
 * Open tabs load it with a plain `fetch` when the SSE stream says their
 * notifications changed or reconnected, so the sidebar count follows without
 * any page revalidation. Read only: it never writes.
 *
 * @see {@link file://./../../hooks/use-live-notification-count.ts}
 * @see {@link file://./../../modules/notification/live-update.ts}
 */
import { data, type LoaderFunctionArgs } from "react-router";
import type { UnreadNotificationCount } from "~/modules/notification/live-update";
import {
  getNewestUnreadNotificationAt,
  getUnreadNotificationCount,
} from "~/modules/notification/service.server";
import { getSelectedOrganization } from "~/modules/organization/context.server";
import { makeShelfError } from "~/utils/error";
import { error, payload } from "~/utils/http.server";

/**
 * Answers the unread count. Every member has an inbox of their own, so no
 * matrix grant is asked: the count only ever covers the caller's own rows.
 *
 * @param args.context - Carries the auth session
 * @param args.request - Carries the selected workspace cookie
 * @returns `{ count, organizationId, countedAt }`: an
 *   {@link UnreadNotificationCount}
 */
export async function loader({ context, request }: LoaderFunctionArgs) {
  const { userId } = context.getSession();

  try {
    const { organizationId } = await getSelectedOrganization({
      userId,
      request,
    });
    // Server time just before the count is read. Of this count and the
    // layout loader's, the tab shows the one read last.
    const countedAt = Date.now();
    const [count, newestUnreadAt] = await Promise.all([
      getUnreadNotificationCount({ userId, organizationId }),
      getNewestUnreadNotificationAt({ userId, organizationId }),
    ]);
    const answer: UnreadNotificationCount = {
      count,
      organizationId,
      countedAt,
      // Nothing is unread for someone who is no longer a member.
      newestUnreadAt: count > 0 ? newestUnreadAt : null,
    };
    return data(payload(answer));
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}
