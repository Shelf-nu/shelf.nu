/**
 * Push notification endpoints: device registration and the person's switches.
 *
 * The push calls carry the bearer token only, never an organization: a device
 * and its switches belong to the person, and the server applies each
 * workspace's plan at send time. The inbox calls are per workspace, like the
 * web inbox, and match only the caller's own rows there.
 *
 * @see {@link file://../../../webapp/app/routes/api+/mobile+/push-token.ts}
 * @see {@link file://../../../webapp/app/routes/api+/mobile+/notification-preferences.ts}
 * @see {@link file://../../../webapp/app/routes/api+/mobile+/notifications.ts}
 * @see {@link file://../push/registration.ts} the only caller of the token calls
 */
import { apiFetch } from "./client";
import {
  readAnswer,
  readMarked,
  readNotifications,
  readOpenNotification,
  readUnreadCount,
} from "./mention-payloads";
import type {
  NotificationPreferencesResponse,
  PushTokenResponse,
  RegisterPushTokenPayload,
  UpdateNotificationPreferencesResponse,
} from "./types";
import type { NotificationPreferences } from "../push/preferences";

export const notificationsApi = {
  /**
   * Registers this device for the signed-in person. Idempotent on the server,
   * so the default retry is safe.
   *
   * @param payload - The token and what the server shows about this device
   * @param signal - Aborts the request, retry included; sign-out aborts a
   *   registration in flight so it cannot land after the session ends
   */
  registerPushToken: (
    payload: RegisterPushTokenPayload,
    signal?: AbortSignal
  ) =>
    apiFetch<PushTokenResponse>("/api/mobile/push-token", {
      method: "POST",
      body: JSON.stringify(payload),
      signal,
    }),

  /**
   * Forgets this device for the signed-in person. Answers 404 when the token
   * is not theirs, which the caller treats like success.
   *
   * @param token - The token registered earlier
   * @param signal - Aborts the request; sign-out bounds how long it waits
   */
  unregisterPushToken: (token: string, signal?: AbortSignal) =>
    apiFetch<PushTokenResponse>("/api/mobile/push-token", {
      method: "DELETE",
      body: JSON.stringify({ token }),
      signal,
      // why: sign-out waits on this call, and a retry would double the wait
      retry: false,
    }),

  /** The person's switches and whether any workspace plan includes push. */
  notificationPreferences: () =>
    apiFetch<NotificationPreferencesResponse>(
      "/api/mobile/notification-preferences"
    ),

  /**
   * Saves some of the person's switches. The others keep their values.
   *
   * @param changes - At least one switch; the server answers 400 for none
   */
  updateNotificationPreferences: (changes: Partial<NotificationPreferences>) =>
    apiFetch<UpdateNotificationPreferencesResponse>(
      "/api/mobile/notification-preferences",
      { method: "PUT", body: JSON.stringify(changes) }
    ),

  /**
   * One page of the caller's inbox in the workspace, newest first, with the
   * unread count. Without a cursor, the newest page; with the previous
   * page's `nextCursor`, the page after it.
   */
  notificationsInbox: async (orgId: string, cursor?: string | null) =>
    readAnswer(
      await apiFetch<unknown>(
        `/api/mobile/notifications?${new URLSearchParams(
          cursor ? { orgId, cursor } : { orgId }
        ).toString()}`
      ),
      readNotifications
    ),

  /** The caller's unread count in the workspace. */
  unreadNotificationCount: async (orgId: string) =>
    readAnswer(
      await apiFetch<unknown>(
        `/api/mobile/notifications/unread-count?${new URLSearchParams({
          orgId,
        }).toString()}`
      ),
      readUnreadCount
    ),

  /**
   * Opens an inbox row: marks it read and answers the booking it leads to,
   * read from the stored row.
   */
  openNotification: async (orgId: string, notificationId: string) =>
    readAnswer(
      await apiFetch<unknown>(
        `/api/mobile/notifications?${new URLSearchParams({
          orgId,
        }).toString()}`,
        {
          method: "POST",
          body: JSON.stringify({ intent: "open", notificationId }),
        }
      ),
      readOpenNotification
    ),

  /** Marks one row of the caller's inbox read, without opening anything. */
  markNotificationRead: async (orgId: string, notificationId: string) =>
    readAnswer(
      await apiFetch<unknown>(
        `/api/mobile/notifications?${new URLSearchParams({
          orgId,
        }).toString()}`,
        {
          method: "POST",
          body: JSON.stringify({ intent: "markRead", notificationId }),
        }
      ),
      readMarked
    ),

  /**
   * Marks read every row of the caller's inbox in the workspace that existed
   * when the list was read. A row that arrived later stays unread.
   *
   * @param listedAt - The `listedAt` of the newest inbox page the list shows
   */
  markAllNotificationsRead: async (orgId: string, listedAt: number) =>
    readAnswer(
      await apiFetch<unknown>(
        `/api/mobile/notifications?${new URLSearchParams({
          orgId,
        }).toString()}`,
        {
          method: "POST",
          body: JSON.stringify({ intent: "markAll", listedAt }),
        }
      ),
      readMarked
    ),

  /** Marks the caller's notifications about one booking read. */
  markBookingNotificationsRead: async (orgId: string, bookingId: string) =>
    readAnswer(
      await apiFetch<unknown>(
        `/api/mobile/notifications/mark-record-read?${new URLSearchParams({
          orgId,
        }).toString()}`,
        { method: "POST", body: JSON.stringify({ bookingId }) }
      ),
      readMarked
    ),
};
