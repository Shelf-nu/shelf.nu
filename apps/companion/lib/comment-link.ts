/**
 * Links to one comment on a booking, as the phone reads and builds them.
 *
 * A link to a comment is the booking's activity page with the comment's note
 * id in the `comment` query parameter:
 *
 *   /bookings/<bookingId>/activity?comment=<noteId>
 *
 * A mention push carries that link, an inbox row names the note id, and a
 * tapped Shelf link can be one. Each opens the phone's activity screen with
 * `?id=<bookingId>&comment=<noteId>`, which scrolls that comment into view and
 * tints it for {@link LINKED_COMMENT_HIGHLIGHT_MS}.
 *
 * MIRROR of `apps/webapp/app/modules/booking-note/comment-link.ts`
 * (`BOOKING_COMMENT_PARAM`, the shape `bookingCommentPath` builds) and of
 * `LINKED_COMMENT_HIGHLIGHT_MS` in `apps/webapp/app/hooks/use-linked-comment.ts`.
 * The server decides who may read a booking's activity; this copy only reads
 * where to scroll. Extraction target: a pure `packages/*` mentions module
 * (none yet).
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./comment-link.test.ts}
 * @see {@link file://../app/(tabs)/bookings/activity.tsx} the scroll and tint
 */
import { isPlainRecordId } from "./resource-path";

/** The query parameter naming the comment to open. */
export const BOOKING_COMMENT_PARAM = "comment";

/**
 * The route parameter that tells one opening of a comment from the next. An
 * inbox row sets it on every tap, so tapping the row of a comment the
 * mounted screen already opened is a new opening and scrolls there again.
 */
export const COMMENT_OPENING_PARAM = "opening";

/** How long the linked comment stays tinted before the tint fades. */
export const LINKED_COMMENT_HIGHLIGHT_MS = 3000;

/**
 * How many times the activity screen tries to scroll to a comment the list
 * has not laid out yet before it leaves the reader at the top.
 */
export const MAX_COMMENT_SCROLL_ATTEMPTS = 3;

/**
 * The comment a link's query names.
 *
 * @param query - The query string, without its `?`
 * @returns The note id, or null when the link names none or names something
 *   that is not a plain record id
 */
export function readLinkedCommentId(query: string): string | null {
  const value = new URLSearchParams(query).get(BOOKING_COMMENT_PARAM)?.trim();
  return value && isPlainRecordId(value) ? value : null;
}

/**
 * The comment the activity screen's own `comment` route parameter names.
 *
 * @param value - The parameter as the router hands it (a string, a repeated
 *   parameter's list, or nothing)
 * @returns The note id, or null when it is absent or not a plain record id
 */
export function readLinkedCommentParam(value: unknown): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  if (typeof first !== "string") return null;
  const id = first.trim();
  return id && isPlainRecordId(id) ? id : null;
}

/**
 * The phone route of a booking's activity, opened at one comment when a note
 * id is given.
 *
 * @param bookingId - The booking
 * @param noteId - The comment to open, or null for the top of the activity
 * @param opening - Anything that differs per opening (a tap's time). Given,
 *   the screen opens the comment again even when it already opened it; left
 *   out, a comment is opened once per screen
 * @returns The route, e.g. `/(tabs)/bookings/activity?id=b1&comment=n1`
 */
export function bookingActivityHref(
  bookingId: string,
  noteId?: string | null,
  opening?: string | number
): `/(tabs)/bookings/activity?id=${string}` {
  const query = new URLSearchParams({ id: bookingId });
  if (noteId) {
    query.set(BOOKING_COMMENT_PARAM, noteId);
    if (opening !== undefined) {
      query.set(COMMENT_OPENING_PARAM, String(opening));
    }
  }
  return `/(tabs)/bookings/activity?id=${query.toString().slice("id=".length)}`;
}

/**
 * The identity of one opening of a comment: the comment, and which opening
 * of it this is. The activity screen opens (scrolls to and tints) a comment
 * once per key.
 *
 * @param linkedId - The note id the screen was opened with, or null
 * @param opening - The screen's `opening` route parameter, as the router
 *   hands it
 * @returns The key, or null when no comment is linked
 */
export function linkedCommentKey(
  linkedId: string | null,
  opening: unknown
): string | null {
  if (!linkedId) return null;
  const first = Array.isArray(opening) ? opening[0] : opening;
  return typeof first === "string" && first ? `${linkedId}@${first}` : linkedId;
}

/** What the activity screen does with the comment a link names. */
export type LinkedCommentStep =
  /**
   * No link, this opening was already handled, or the rows are from before
   * it: leave the list alone.
   */
  | { kind: "none" }
  /** Scroll the row at `index` into view and tint it. */
  | { kind: "open"; noteId: string; index: number }
  /**
   * The answer has no such comment (deleted, or never on this booking): stay
   * at the top, and never try again for it.
   */
  | { kind: "missing"; noteId: string };

/**
 * Decides what to do with a linked comment once the activity has loaded.
 *
 * Runs once per opening of a comment ({@link linkedCommentKey}): a refresh
 * of the activity (after posting, or the pull to refresh) never scrolls the
 * reader back to it, and opening the same comment again does.
 *
 * The screen can already be showing the booking when a link to another
 * comment opens it (an inbox row, with the activity still in the Bookings
 * tab). The rows on screen were then read before that comment was linked,
 * and a new comment is not among them. Such rows decide nothing: the step
 * waits for the rows read for this opening (`rowsReadFor`), so the comment
 * is never written off as missing by a list that could not hold it.
 *
 * @param args.rows - The rows the list shows, in order
 * @param args.linkedId - The note id the screen was opened with, or null
 * @param args.linkKey - This opening's key ({@link linkedCommentKey})
 * @param args.openedKey - The key already opened (or found missing)
 * @param args.rowsReadFor - The key the screen had when it asked the server
 *   for `rows`
 * @returns The step to take
 */
export function linkedCommentStep({
  rows,
  linkedId,
  linkKey,
  openedKey,
  rowsReadFor,
}: {
  rows: readonly { id: string }[];
  linkedId: string | null;
  linkKey: string | null;
  openedKey: string | null;
  rowsReadFor: string | null;
}): LinkedCommentStep {
  if (!linkedId || linkKey === openedKey) return { kind: "none" };
  // Rows from before this opening: the read for it is on its way.
  if (rowsReadFor !== linkKey) return { kind: "none" };
  const index = rows.findIndex((row) => row.id === linkedId);
  return index === -1
    ? { kind: "missing", noteId: linkedId }
    : { kind: "open", noteId: linkedId, index };
}
