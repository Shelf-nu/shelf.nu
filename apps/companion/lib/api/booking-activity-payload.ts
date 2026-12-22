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
  const { comments, nextCursor, mentionNames } = value;
  if (!Array.isArray(comments)) return null;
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
  return { comments: read, nextCursor, mentionNames: names };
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
    comments: [
      ...shown.comments,
      ...next.comments.filter((comment) => !seen.has(comment.id)),
    ],
    nextCursor: next.nextCursor,
    mentionNames: { ...shown.mentionNames, ...next.mentionNames },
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
