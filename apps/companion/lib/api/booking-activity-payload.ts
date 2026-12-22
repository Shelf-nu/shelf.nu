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

/** The name shown for a comment whose author's account was deleted. */
export const DELETED_AUTHOR_NAME = "Former member";

/**
 * The name shown above a comment.
 *
 * @param comment - The comment
 * @returns The author's name, or {@link DELETED_AUTHOR_NAME} when the account
 *   is gone or carries no name
 */
export function bookingCommentAuthorName(comment: BookingComment): string {
  return comment.author?.name.trim() || DELETED_AUTHOR_NAME;
}
