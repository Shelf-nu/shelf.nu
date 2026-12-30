/**
 * Marks the reader's notifications about a record as read once its activity
 * is on screen.
 *
 * The loader lists the unread notifications about the comments it returned;
 * this hook posts those ids to `/api/notifications/mark-record-read`. The
 * write is an action call so that loading or prefetching the page never
 * writes. After a success the page's loaders run again and the list is empty.
 *
 * A plain `fetch`, not a fetcher: a fetcher call that gets no answer (a
 * dropped connection, a gateway error) would replace the comments with the
 * error screen. Marking happens in the background, so a failure changes
 * nothing on the page: the notifications stay unread until the next visit.
 *
 * The ids are what is acknowledged, never the record or a count: only a
 * notification whose comment the page received is cleared, and a notification
 * that arrives later is a different set of ids, so it is posted even when as
 * many are unread as before.
 *
 * One call per attempt: a set of ids is posted at most once, so a list that
 * stays the same after the call does not post again. After a failure the hook
 * posts nothing more for that record while its page stays open.
 *
 * @see {@link file://./../routes/api+/notifications.mark-record-read.ts}
 */
import { useEffect, useRef } from "react";
import { useRevalidator } from "react-router";

/** The form field the ids are posted under, as `notificationIds[n]`. */
export const MARK_READ_NOTIFICATION_IDS_FIELD = "notificationIds";

/**
 * Posts one mark-read call. Never throws.
 *
 * @param ids - The notifications to mark
 * @returns Whether the server marked them
 */
async function postMarkRead(ids: string[]): Promise<boolean> {
  try {
    const response = await fetch("/api/notifications/mark-record-read", {
      method: "POST",
      body: new URLSearchParams(
        ids.map((id, index) => [
          `${MARK_READ_NOTIFICATION_IDS_FIELD}[${index}]`,
          id,
        ])
      ),
    });
    return response.ok;
  } catch {
    return false;
  }
}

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
  const { revalidate } = useRevalidator();
  // The record and ids last posted, and the record whose call failed.
  const attemptRef = useRef<{ bookingId: string; ids: string } | null>(null);
  const failedBookingRef = useRef<string | null>(null);

  // A string, so the effect below runs when the ids change, not on every
  // loader answer that carries the same ids in a new array.
  const ids = [...notificationIds].sort().join(",");

  useEffect(() => {
    if (ids === "") {
      attemptRef.current = null;
      return;
    }
    if (failedBookingRef.current === bookingId) return;
    const last = attemptRef.current;
    if (last?.bookingId === bookingId && last.ids === ids) return;
    attemptRef.current = { bookingId, ids };
    void postMarkRead(ids.split(",")).then((marked) => {
      if (marked) return revalidate();
      // A failure blocks only the record it was sent for.
      failedBookingRef.current = bookingId;
    });
  }, [bookingId, ids, revalidate]);
}
