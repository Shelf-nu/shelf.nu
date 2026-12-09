/**
 * Marks the reader's notifications about a record as read once its activity
 * is on screen.
 *
 * The loader only counts the unread rows; this hook posts to
 * `/api/notifications/mark-record-read` when that count is above zero. The
 * write is an action call so that loading or prefetching the page never
 * writes. After the call the page's loaders run again and the count is zero.
 *
 * One call per attempt: a (booking, unread count) pair is posted at most once,
 * so a count that stays above zero after the call does not post again. An
 * error answer skips revalidation and leaves the count where it was, so after
 * one the hook posts nothing more while the page stays open.
 *
 * @see {@link file://./../routes/api+/notifications.mark-record-read.ts}
 */
import { useEffect, useRef } from "react";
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
  const fetcher = useFetcher<{ error?: unknown }>({
    key: MARK_RECORD_NOTIFICATIONS_READ_FETCHER_KEY,
  });
  const { state, data, submit } = fetcher;
  // The (booking, count) pair last posted, and whether a call was refused.
  const attemptRef = useRef<string | null>(null);
  const failedRef = useRef(false);

  useEffect(() => {
    // `payload()` stamps `error: null` onto a success, so test the value.
    if (state === "idle" && attemptRef.current && data?.error != null) {
      failedRef.current = true;
    }
  }, [state, data]);

  useEffect(() => {
    if (unread <= 0) {
      attemptRef.current = null;
      return;
    }
    const attempt = `${bookingId}:${unread}`;
    if (state !== "idle" || failedRef.current) return;
    if (attemptRef.current === attempt) return;
    attemptRef.current = attempt;
    void submit(
      { bookingId },
      { method: "post", action: "/api/notifications/mark-record-read" }
    );
  }, [bookingId, unread, state, submit]);
}
