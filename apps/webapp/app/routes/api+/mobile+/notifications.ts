/**
 * Mobile API route: the signed-in person's Notifications inbox.
 *
 * Mobile twin of the web page `_layout+/notifications.tsx`, answering from the
 * same services (`getNotificationInbox`, `openNotification`,
 * `markNotificationsRead`, `markAllNotificationsRead`). The workspace is the
 * one the mobile auth validated (`?orgId=`). Every member has an inbox, so,
 * as on the web, no matrix grant is asked: every read and write matches only
 * the caller's own rows in that workspace, so an id from someone else's inbox
 * changes nothing.
 *
 * @see {@link file://../../_layout+/notifications.tsx} web twin
 * @see {@link file://../../../modules/notification/inbox.server.ts}
 */
import {
  data,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import { z } from "zod";
import {
  requireMobileAuth,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { parseMobileBody } from "~/modules/api/mobile-body.server";
import {
  getNotificationInbox,
  markAllNotificationsRead,
  NOTIFICATION_INBOX_PER_PAGE,
  openNotification,
} from "~/modules/notification/inbox.server";
import {
  getUnreadNotificationCount,
  markNotificationsRead,
} from "~/modules/notification/service.server";
import { makeShelfError, notAllowedMethod } from "~/utils/error";
import { getActionMethod } from "~/utils/http.server";

/** One inbox row, as the phone reads it. */
export type MobileNotificationItem = {
  id: string;
  unread: boolean;
  createdAt: string;
  /** Who mentioned the reader: a member's name or the former member text. */
  actorName: string;
  /** The group the comment reached them through ("Admins"), else `null`. */
  groupName: string | null;
  /** The booking the comment is on; `null` when the booking is gone. */
  booking: { id: string; name: string } | null;
  /** Short plain text, or `null` when the reader may no longer read it. */
  excerpt: string | null;
};

/** What `GET /api/mobile/notifications` answers. */
export type MobileNotificationsPayload = {
  items: MobileNotificationItem[];
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
  /** The caller's unread notifications in the workspace. */
  unreadCount: number;
};

/**
 * What `POST /api/mobile/notifications` answers: for `open`, the booking whose
 * activity the row leads to, read from the stored row (`null` when the row is
 * not the caller's or its booking is gone); for the other intents, how many
 * rows became read.
 */
export type MobileNotificationsActionPayload =
  | { bookingId: string | null }
  | { marked: number };

/** The writes the inbox makes, as on the web page. */
const NotificationsActionSchema = z.discriminatedUnion("intent", [
  z.object({
    intent: z.literal("open"),
    notificationId: z.string().min(1).max(64),
  }),
  z.object({
    intent: z.literal("markRead"),
    notificationId: z.string().min(1).max(64),
  }),
  z.object({ intent: z.literal("markAll") }),
]);

/** Reads `page` and `perPage` from the query; bad values fall back. */
const PagingSchema = z.object({
  page: z.coerce.number().int().min(1).catch(1),
  perPage: z.coerce.number().int().catch(NOTIFICATION_INBOX_PER_PAGE),
});

/** The mobile error body every route answers with. */
function errorResponse(cause: unknown, userId: string | undefined) {
  const reason = makeShelfError(cause, { userId });
  return data(
    { error: { message: reason.message } },
    { status: reason.status }
  );
}

/**
 * GET /api/mobile/notifications?orgId=&page=&perPage=
 *
 * @returns {@link MobileNotificationsPayload}
 */
export async function loader({ request }: LoaderFunctionArgs) {
  let userId: string | undefined;
  try {
    const { user } = await requireMobileAuth(request);
    userId = user.id;
    const organizationId = await requireOrganizationAccess(request, user.id);

    const searchParams = new URL(request.url).searchParams;
    const { page, perPage } = PagingSchema.parse({
      page: searchParams.get("page") ?? undefined,
      perPage: searchParams.get("perPage") ?? undefined,
    });

    const [inbox, unreadCount] = await Promise.all([
      getNotificationInbox({ userId: user.id, organizationId, page, perPage }),
      getUnreadNotificationCount({ userId: user.id, organizationId }),
    ]);

    const payload: MobileNotificationsPayload = {
      items: inbox.items.map((item) => ({
        id: item.id,
        unread: item.unread,
        createdAt: item.createdAt.toISOString(),
        actorName: item.actorName,
        groupName: item.groupName,
        booking: item.booking,
        excerpt: item.excerpt,
      })),
      page: inbox.page,
      perPage: inbox.perPage,
      totalItems: inbox.totalItems,
      totalPages: inbox.totalPages,
      unreadCount,
    };
    return data(payload);
  } catch (cause) {
    return errorResponse(cause, userId);
  }
}

/**
 * POST /api/mobile/notifications?orgId=
 *
 * Body: `{ intent: "open" | "markRead", notificationId }` or
 * `{ intent: "markAll" }`.
 *
 * @returns {@link MobileNotificationsActionPayload}
 */
export async function action({ request }: ActionFunctionArgs) {
  let userId: string | undefined;
  try {
    const method = getActionMethod(request);
    if (method !== "POST") throw notAllowedMethod(method);

    const { user } = await requireMobileAuth(request);
    userId = user.id;
    const organizationId = await requireOrganizationAccess(request, user.id);
    const parsed = await parseMobileBody(
      NotificationsActionSchema,
      request,
      "Notification"
    );

    let payload: MobileNotificationsActionPayload;
    if (parsed.intent === "open") {
      // The booking comes from the stored row, never from the request.
      const { bookingId } = await openNotification({
        userId: user.id,
        organizationId,
        notificationId: parsed.notificationId,
      });
      payload = { bookingId };
    } else if (parsed.intent === "markAll") {
      payload = {
        marked: await markAllNotificationsRead({
          userId: user.id,
          organizationId,
        }),
      };
    } else {
      payload = {
        marked: await markNotificationsRead({
          userId: user.id,
          organizationId,
          notificationIds: [parsed.notificationId],
        }),
      };
    }
    return data(payload);
  } catch (cause) {
    return errorResponse(cause, userId);
  }
}
