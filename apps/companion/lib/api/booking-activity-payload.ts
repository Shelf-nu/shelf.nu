/**
 * The answer of `GET /api/mobile/bookings/:bookingId/activity`, read field by
 * field, and the list rules the comments screen builds on it.
 *
 * `apiFetch` only casts a response body to a type. {@link readBookingActivityPage}
 * reads it instead, so an answer of another shape (a newer or older server, an
 * error page behind a proxy) is an error and never an empty list. The contract
 * test feeds it the samples the webapp's route test checks the route against
 * (`./contracts/booking-activity.json`).
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./booking-activity-payload.test.ts}
 * @see {@link file://../../../webapp/app/routes/api+/mobile+/bookings.$bookingId.activity.ts}
 */
import type { BookingActivityPage, BookingComment } from "./types";

/** Whether a value is a plain object (not null, not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads one comment.
 *
 * @param value - One element of the answer's `comments`
 * @returns The comment, or null when a field is missing or of another type
 */
function readComment(value: unknown): BookingComment | null {
  if (!isRecord(value)) return null;
  const { id, content, createdAt, author } = value;
  if (
    typeof id !== "string" ||
    typeof content !== "string" ||
    typeof createdAt !== "string"
  ) {
    return null;
  }
  if (author === null) return { id, content, createdAt, author: null };
  if (
    !isRecord(author) ||
    typeof author.id !== "string" ||
    typeof author.name !== "string"
  ) {
    return null;
  }
  return {
    id,
    content,
    createdAt,
    author: { id: author.id, name: author.name },
  };
}

/**
 * Reads the route's answer.
 *
 * @param value - The parsed JSON body
 * @returns The page, or null unless every field has the shape the route sends
 */
export function readBookingActivityPage(
  value: unknown
): BookingActivityPage | null {
  if (!isRecord(value)) return null;
  const { booking, comments, nextCursor, mentionNames } = value;
  if (!Array.isArray(comments)) return null;
  // A server without the field still answers a readable page; one that sends
  // it in another shape does not.
  let readBooking: BookingActivityPage["booking"] = null;
  if (booking !== undefined) {
    if (
      !isRecord(booking) ||
      typeof booking.id !== "string" ||
      typeof booking.name !== "string"
    ) {
      return null;
    }
    readBooking = { id: booking.id, name: booking.name };
  }
  if (nextCursor !== null && typeof nextCursor !== "string") return null;
  if (!isRecord(mentionNames)) return null;

  const read: BookingComment[] = [];
  for (const entry of comments) {
    const comment = readComment(entry);
    if (!comment) return null;
    read.push(comment);
  }
  const names: Record<string, string> = {};
  for (const [userId, name] of Object.entries(mentionNames)) {
    if (typeof name !== "string") return null;
    names[userId] = name;
  }
  return {
    booking: readBooking,
    comments: read,
    nextCursor,
    mentionNames: names,
  };
}

/**
 * Adds the next page under the pages already shown. A comment already in the
 * list is not shown twice, and the mention names of both pages are kept.
 *
 * @param shown - The pages loaded so far, as one page
 * @param next - The page that just arrived
 * @returns The combined list, with `next`'s cursor
 */
export function appendBookingActivityPage(
  shown: BookingActivityPage,
  next: BookingActivityPage
): BookingActivityPage {
  const seen = new Set(shown.comments.map((comment) => comment.id));
  return {
    booking: next.booking ?? shown.booking,
    comments: [
      ...shown.comments,
      ...next.comments.filter((comment) => !seen.has(comment.id)),
    ],
    nextCursor: next.nextCursor,
    mentionNames: { ...shown.mentionNames, ...next.mentionNames },
  };
}

/**
 * Whether comment `a` comes after comment `b` in the list's order: newest
 * first by `createdAt`, then by `id`, as the server pages them.
 */
function comesAfter(a: BookingComment, b: BookingComment): boolean {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt;
  return a.id < b.id;
}

/**
 * Puts a freshly loaded first page on top of the pages already shown, for a
 * reload that must not take the reader back to the top or drop the older
 * pages they loaded.
 *
 * The fresh page replaces everything it covers: new comments appear, edited
 * or deleted ones in its range update. Comments older than its last one stay
 * as they were, and paging goes on from where it was. The fresh page replaces
 * the whole list when it holds every comment (nothing after it), and when it
 * does not reach the newest comment shown: more comments arrived than a page
 * holds, and joining the two would leave the ones in between unreachable.
 *
 * @param shown - The pages loaded so far, as one page
 * @param fresh - The first page, just loaded again
 * @returns The list to show
 */
export function mergeReloadedFirstPage(
  shown: BookingActivityPage,
  fresh: BookingActivityPage
): BookingActivityPage {
  const last = fresh.comments.at(-1);
  const newestShown = shown.comments[0];
  if (fresh.nextCursor === null || !last || !newestShown) return fresh;
  // A gap between the fresh page and the comments shown: start over from it.
  if (comesAfter(newestShown, last)) return fresh;
  const older = shown.comments.filter((comment) => comesAfter(comment, last));
  return {
    booking: fresh.booking ?? shown.booking,
    comments: [...fresh.comments, ...older],
    // Older pages already shown: page on from the last of them.
    nextCursor: older.length > 0 ? shown.nextCursor : fresh.nextCursor,
    mentionNames: { ...shown.mentionNames, ...fresh.mentionNames },
  };
}

/**
 * Where a comment named by a link or a push sits in the list.
 *
 * @param comments - The comments shown
 * @param commentId - The comment to find; absent when none was named
 * @returns Its index, or null when none was named or it is not in the list
 */
export function indexOfBookingComment(
  comments: readonly BookingComment[],
  commentId: string | null | undefined
): number | null {
  if (!commentId) return null;
  const index = comments.findIndex((comment) => comment.id === commentId);
  return index === -1 ? null : index;
}

/**
 * The name shown above a comment whose author's account is gone, the word the
 * web activity page shows then, and also when the author's name is blank.
 *
 * MIRROR of the deleted-author fallback in the web note card
 * (`apps/webapp/app/components/assets/notes/note.tsx`: `note.user ?
 * resolveUserDisplayName(note.user) : "Unknown"`). Display only; change both
 * together. Extraction target: `@shelf/labels`.
 */
export const UNKNOWN_AUTHOR_NAME = "Unknown";

/**
 * The name shown above a comment.
 *
 * @param comment - The comment
 * @returns The author's name, or {@link UNKNOWN_AUTHOR_NAME} when the account
 *   is gone or carries no name
 */
export function bookingCommentAuthorName(comment: BookingComment): string {
  return comment.author?.name.trim() || UNKNOWN_AUTHOR_NAME;
}

/** The comments call's result: a page, or an error with the server's status. */
export type BookingActivityResult =
  | { data: BookingActivityPage | null; error: string | null; status?: never }
  /** The server answered with its own error, which always has a message. */
  | { data: null; error: string; status: number };

/** What the comments screen shows when the server has no comments route. */
export const COMMENTS_UNSUPPORTED_MESSAGE =
  "This server does not show comments on the phone yet.";

/** What the comments screen shows when it cannot read the server's answer. */
export const COMMENTS_UNREADABLE_MESSAGE =
  "The comments could not be read. Try again.";

/**
 * Turns `apiFetch`'s answer into the comments call's result.
 *
 * - The server's own refusal (a 403, or a 404 for a booking the member cannot
 *   open) carries an error body and is shown as it is.
 * - A server that does not have the route yet (an older dedicated instance,
 *   or an update that reached the phone before the server) answers with its
 *   web page: a success status with a body that is not JSON, or a 404 or 405
 *   without an error body. Both read as {@link COMMENTS_UNSUPPORTED_MESSAGE}.
 * - An abandoned request (neither data nor error) stays empty, so the caller
 *   lets its successor report.
 * - A body the reader refuses is an error, never an empty list.
 *
 * `status` is set only when the server itself answered with an error body, so
 * the screen can tell a refusal (`bookingCommentsRefused`) from a failure:
 * offline, a server without the route and an unreadable body carry none.
 *
 * @param answer - What `apiFetch` returned
 * @returns The page, or the error to show (with the server's status when it
 *   answered), or neither for an abandoned request
 */
export function bookingActivityResult(answer: {
  data: unknown;
  error: string | null;
  status?: number;
  errorDetails?: unknown;
  unreadableSuccess?: true;
}): BookingActivityResult {
  if (answer.error !== null) {
    const serverLacksRoute =
      answer.unreadableSuccess === true ||
      (!answer.errorDetails &&
        (answer.status === 404 || answer.status === 405));
    if (serverLacksRoute) {
      return { data: null, error: COMMENTS_UNSUPPORTED_MESSAGE };
    }
    return answer.errorDetails && answer.status !== undefined
      ? { data: null, error: answer.error, status: answer.status }
      : { data: null, error: answer.error };
  }
  if (answer.data === null) return { data: null, error: null };
  const data = readBookingActivityPage(answer.data);
  return data
    ? { data, error: null }
    : { data: null, error: COMMENTS_UNREADABLE_MESSAGE };
}
