/**
 * Marks the reader's notifications about a record as read once its activity
 * is on screen.
 *
 * The loader lists the unread notifications about the comments it returned;
 * this hook posts those ids to `/api/notifications/mark-record-read`. The
 * write is an action call so that loading or prefetching the page never
 * writes. After the call the page's loaders run again and the list is empty.
 *
 * The ids are what is acknowledged, never the record or a count: only a
 * notification whose comment the page received is cleared, and a notification
 * that arrives later is a different set of ids, so it is posted even when as
 * many are unread as before.
 *
 * One call per attempt: a set of ids is posted at most once, so a list that
 * stays the same after the call does not post again. An error answer skips
 * revalidation and leaves the list as it was, so after one the hook posts
 * nothing more for that record while its page stays open.
 *
 * @see {@link file://./../routes/api+/notifications.mark-record-read.ts}
 */
import { useEffect, useRef } from "react";
import { useFetcher } from "react-router";

/** The fetcher key, listed in `use-nprogress.ts` so the bar stays still. */
export const MARK_RECORD_NOTIFICATIONS_READ_FETCHER_KEY =
  "mark-record-notifications-read";

/** The form field the ids are posted under, as `notificationIds[n]`. */
export const MARK_READ_NOTIFICATION_IDS_FIELD = "notificationIds";

/**
 * Posts the mark-read call while the record's page shows comments with unread
 * notifications.
 *
 * @param args.bookingId - The booking whose activity is shown
 * @param args.notificationIds - The reader's unread notifications about the
 *   comments shown, from the loader
 */
export function useMarkRecordNotificationsRead({
  bookingId,
  notificationIds,
}: {
  bookingId: string;
  notificationIds: readonly string[];
}) {
  const fetcher = useFetcher<{ error?: unknown }>({
    key: MARK_RECORD_NOTIFICATIONS_READ_FETCHER_KEY,
  });
  const { state, data, submit } = fetcher;
  // The record and ids last posted, and the record whose call was refused.
  const attemptRef = useRef<{ bookingId: string; ids: string } | null>(null);
  const failedBookingRef = useRef<string | null>(null);

  // A string, so the effect below runs when the ids change, not on every
  // loader answer that carries the same ids in a new array.
  const ids = [...notificationIds].sort().join(",");

  useEffect(() => {
    // `payload()` stamps `error: null` onto a success, so test the value.
    if (state === "idle" && attemptRef.current && data?.error != null) {
      // A refusal blocks only the record it was sent for.
      failedBookingRef.current = attemptRef.current.bookingId;
    }
  }, [state, data]);

  useEffect(() => {
    if (ids === "") {
      attemptRef.current = null;
      return;
    }
    if (state !== "idle" || failedBookingRef.current === bookingId) return;
    const last = attemptRef.current;
    if (last?.bookingId === bookingId && last.ids === ids) return;
    attemptRef.current = { bookingId, ids };
    void submit(
      Object.fromEntries(
        ids
          .split(",")
          .map((id, index) => [
            `${MARK_READ_NOTIFICATION_IDS_FIELD}[${index}]`,
            id,
          ])
      ),
      { method: "post", action: "/api/notifications/mark-record-read" }
    );
  }, [bookingId, ids, state, submit]);
}
