/**
 * Links to one comment on a booking.
 *
 * A link to a comment is the booking's activity page with the comment's note
 * id in the `comment` query parameter:
 *
 *   /bookings/<bookingId>/activity?comment=<noteId>
 *
 * The page gives each comment the element id `comment-<noteId>`
 * ({@link bookingCommentAnchorId}); when it opens with the parameter it
 * scrolls that comment into view and highlights it for a moment. A query
 * parameter rather than a `#hash`, so the server, redirects and the phone app
 * all see it. Opening the link writes nothing: read state stays with the
 * page's mark-read action call.
 *
 * A link that arrives from outside the app (push, email) also names the
 * workspace (`orgId`); a link inside the app never does.
 *
 * Pure: no server imports, so pages, emails, pushes and tests share it.
 *
 * @see {@link file://../../components/booking/notes/index.tsx} the scroll and highlight
 * @see {@link file://../push/messages.ts} the mention push
 * @see {@link file://../../emails/mention-digest.tsx} the mention email
 */

/** The query parameter naming the comment to open. */
export const BOOKING_COMMENT_PARAM = "comment";

/**
 * The element id of a comment in the booking activity list.
 *
 * @param noteId - The comment's note id
 * @returns The id, for example `comment-cmx123`
 */
export function bookingCommentAnchorId(noteId: string): string {
  return `comment-${noteId}`;
}

/**
 * The in-app path that opens one comment on a booking.
 *
 * @param args.bookingId - The booking
 * @param args.noteId - The comment's note id
 * @param args.organizationId - Only for a link from outside the app: the
 *   workspace the booking is in, so the link opens there
 * @returns The path, for example `/bookings/b1/activity?comment=n1&orgId=o1`
 */
export function bookingCommentPath({
  bookingId,
  noteId,
  organizationId,
}: {
  bookingId: string;
  noteId: string;
  organizationId?: string;
}): string {
  const query = new URLSearchParams({ [BOOKING_COMMENT_PARAM]: noteId });
  if (organizationId) query.set("orgId", organizationId);
  return `/bookings/${encodeURIComponent(bookingId)}/activity?${query}`;
}
