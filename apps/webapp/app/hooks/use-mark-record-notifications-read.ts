/**
 * Marks the reader's notifications about a record as read once its activity
 * is on screen.
 *
 * The loader only counts the unread rows; this hook posts to
 * `/api/notifications/mark-record-read` when that count is above zero. The
 * write is an action call so that loading or prefetching the page never
 * writes. After the call the page's loaders run again and the count is zero,
 * which is what stops a second call.
 *
 * @see {@link file://./../routes/api+/notifications.mark-record-read.ts}
 */
import { useEffect } from "react";
import { useFetcher } from "react-router";

/** The fetcher key, listed in `use-nprogress.ts` so the bar stays still. */
export const MARK_RECORD_NOTIFICATIONS_READ_FETCHER_KEY =
  "mark-record-notifications-read";

/**
 * Posts the mark-read call while the record has unread notifications.
 *
 * @param args.bookingId - The booking whose activity is shown
 * @param args.unread - How many unread notifications the loader counted
 */
export function useMarkRecordNotificationsRead({
  bookingId,
  unread,
}: {
  bookingId: string;
  unread: number;
}) {
  const fetcher = useFetcher({
    key: MARK_RECORD_NOTIFICATIONS_READ_FETCHER_KEY,
  });
  const { state, submit } = fetcher;

  useEffect(() => {
    if (unread <= 0 || state !== "idle") return;
    void submit(
      { bookingId },
      { method: "post", action: "/api/notifications/mark-record-read" }
    );
  }, [bookingId, unread, state, submit]);
}
