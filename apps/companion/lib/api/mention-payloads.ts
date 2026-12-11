/**
 * Readers for the answers of the mention and notification routes.
 *
 * `apiFetch` only casts a response body to a type. These readers check every
 * field the app reads and answer null for a body of another shape (a newer or
 * older server, an error page), so a screen shows "could not load" instead of
 * reading a missing field as undefined. The API calls in `./bookings.ts` and
 * `./notifications.ts` pass every answer through them, and the contract test
 * feeds them the samples the webapp's route tests check the routes against
 * (`./contracts/mentions.json`).
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./mention-payloads.test.ts}
 */
import type {
  ActivityTextRun,
  BookingActivityNote,
  BookingActivityResponse,
  BookingCommentResponse,
  MarkedNotificationsResponse,
  MentionCandidateGroup,
  MentionCandidateUser,
  MentionCandidatesResponse,
  NotificationItem,
  NotificationsResponse,
  OpenNotificationResponse,
  UnreadNotificationCountResponse,
} from "./types";

/** A plain object's fields, or null for anything else. */
function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A string, or undefined when the value is not one. */
function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** A string or null; undefined when the value is neither. */
function strOrNull(value: unknown): string | null | undefined {
  return value === null ? null : str(value);
}

/** A finite number, or undefined. */
function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/** Every item of an array read by `read`, or null when any item fails. */
function list<T>(
  value: unknown,
  read: (item: unknown) => T | null
): T[] | null {
  if (!Array.isArray(value)) return null;
  const items: T[] = [];
  for (const item of value) {
    const read_ = read(item);
    if (read_ === null) return null;
    items.push(read_);
  }
  return items;
}

/** One note of a booking's activity. */
function readNote(value: unknown): BookingActivityNote | null {
  const note = record(value);
  if (!note) return null;
  const { id, content, type, createdAt } = note;
  const runs = note.runs === null ? null : list(note.runs, readRun);
  if (runs === null && note.runs !== null) {
    return null;
  }
  if (
    str(id) === undefined ||
    str(content) === undefined ||
    (type !== "COMMENT" && type !== "UPDATE") ||
    str(createdAt) === undefined
  ) {
    return null;
  }
  let user: BookingActivityNote["user"] = null;
  if (note.user !== null) {
    const u = record(note.user);
    if (!u || str(u.id) === undefined) return null;
    const displayName = strOrNull(u.displayName);
    const firstName = strOrNull(u.firstName);
    const lastName = strOrNull(u.lastName);
    if (
      displayName === undefined ||
      firstName === undefined ||
      lastName === undefined
    ) {
      return null;
    }
    user = { id: u.id as string, displayName, firstName, lastName };
  }
  return {
    id: id as string,
    content: content as string,
    runs,
    type,
    createdAt: createdAt as string,
    user,
  };
}

/** One run of a comment's text. */
function readRun(value: unknown): ActivityTextRun | null {
  const run = record(value);
  const text = str(run?.text);
  if (!run || text === undefined) return null;
  return run.type === "text" || run.type === "mention"
    ? { type: run.type, text }
    : null;
}

/**
 * Reads `GET /api/mobile/bookings/:id/activity`.
 *
 * @param body - The parsed JSON body
 * @returns The activity, or null when the body is not its shape
 */
export function readBookingActivity(
  body: unknown
): BookingActivityResponse | null {
  const activity = record(body);
  if (!activity) return null;
  const notes = list(activity.notes, readNote);
  const unreadMentions = num(activity.unreadMentions);
  if (
    !notes ||
    unreadMentions === undefined ||
    typeof activity.canComment !== "boolean"
  ) {
    return null;
  }
  return {
    notes,
    unreadMentions,
    canComment: activity.canComment,
  };
}

/**
 * Reads `POST /api/mobile/bookings/:id/activity`.
 *
 * @param body - The parsed JSON body
 * @returns The new note's id, or null
 */
export function readBookingComment(
  body: unknown
): BookingCommentResponse | null {
  const note = record(record(body)?.note);
  const id = str(note?.id);
  return id === undefined ? null : { note: { id } };
}

/** One person the picker offers. */
function readCandidateUser(value: unknown): MentionCandidateUser | null {
  const user = record(value);
  const id = str(user?.id);
  const name = str(user?.name);
  return id === undefined || name === undefined ? null : { id, name };
}

/** One group the picker offers. */
function readCandidateGroup(value: unknown): MentionCandidateGroup | null {
  const group = record(value);
  const id = str(group?.id);
  const name = str(group?.name);
  const description = str(group?.description);
  return id === undefined || name === undefined || description === undefined
    ? null
    : { id, name, description };
}

/**
 * Reads `GET /api/mobile/bookings/:id/mention-candidates`.
 *
 * @param body - The parsed JSON body
 * @returns The people and groups, or null
 */
export function readMentionCandidates(
  body: unknown
): MentionCandidatesResponse | null {
  const answer = record(body);
  const users = list(answer?.users, readCandidateUser);
  const groups = list(answer?.groups, readCandidateGroup);
  return users && groups ? { users, groups } : null;
}

/** One inbox row. */
function readNotificationItem(value: unknown): NotificationItem | null {
  const item = record(value);
  if (!item) return null;
  const id = str(item.id);
  const createdAt = str(item.createdAt);
  const actorName = str(item.actorName);
  const groupName = strOrNull(item.groupName);
  const excerpt = strOrNull(item.excerpt);
  if (
    id === undefined ||
    typeof item.unread !== "boolean" ||
    createdAt === undefined ||
    actorName === undefined ||
    groupName === undefined ||
    excerpt === undefined
  ) {
    return null;
  }
  let booking: NotificationItem["booking"] = null;
  if (item.booking !== null) {
    const b = record(item.booking);
    const bookingId = str(b?.id);
    const name = str(b?.name);
    const noteId = strOrNull(b?.noteId);
    if (bookingId === undefined || name === undefined || noteId === undefined)
      return null;
    booking = { id: bookingId, name, noteId };
  }
  return {
    id,
    unread: item.unread,
    createdAt,
    actorName,
    groupName,
    booking,
    excerpt,
  };
}

/**
 * Reads `GET /api/mobile/notifications`.
 *
 * @param body - The parsed JSON body
 * @returns One page of the inbox, or null
 */
export function readNotifications(body: unknown): NotificationsResponse | null {
  const page = record(body);
  if (!page) return null;
  const items = list(page.items, readNotificationItem);
  const perPage = num(page.perPage);
  const totalItems = num(page.totalItems);
  const nextCursor = strOrNull(page.nextCursor);
  const unreadCount = num(page.unreadCount);
  const listedAt = num(page.listedAt);
  if (
    !items ||
    perPage === undefined ||
    totalItems === undefined ||
    nextCursor === undefined ||
    unreadCount === undefined ||
    listedAt === undefined
  ) {
    return null;
  }
  return { items, perPage, totalItems, nextCursor, unreadCount, listedAt };
}

/**
 * Reads `POST /api/mobile/notifications` with `intent: "open"`.
 *
 * @param body - The parsed JSON body
 * @returns The booking and comment to open, or null when the body is not
 *   the shape
 */
export function readOpenNotification(
  body: unknown
): OpenNotificationResponse | null {
  const answer = record(body);
  const bookingId = strOrNull(answer?.bookingId);
  const noteId = strOrNull(answer?.noteId);
  return bookingId === undefined || noteId === undefined
    ? null
    : { bookingId, noteId };
}

/**
 * Reads the answers that report how many rows became read.
 *
 * @param body - The parsed JSON body
 * @returns The count, or null
 */
export function readMarked(body: unknown): MarkedNotificationsResponse | null {
  const marked = num(record(body)?.marked);
  return marked === undefined ? null : { marked };
}

/**
 * Reads `GET /api/mobile/notifications/unread-count`.
 *
 * @param body - The parsed JSON body
 * @returns The count, or null
 */
export function readUnreadCount(
  body: unknown
): UnreadNotificationCountResponse | null {
  const unreadCount = num(record(body)?.unreadCount);
  return unreadCount === undefined ? null : { unreadCount };
}

/** What an API call answers, as `apiFetch` returns it. */
export type ApiAnswer<T> = {
  data: T | null;
  error: string | null;
  status?: number;
};

/** The error shown for an answer the app cannot read. */
export const UNREADABLE_ANSWER =
  "The server sent an answer this app cannot read.";

/**
 * Passes an answer's body through a reader. A body the reader refuses becomes
 * an error answer, so a screen never reads a field that is not there.
 *
 * @param answer - The raw answer
 * @param read - The reader for the route's body
 * @returns The answer with typed data, or with an error
 */
export function readAnswer<T>(
  answer: ApiAnswer<unknown>,
  read: (body: unknown) => T | null
): ApiAnswer<T> {
  if (answer.data === null) {
    return { data: null, error: answer.error, status: answer.status };
  }
  const data = read(answer.data);
  return data === null
    ? { data: null, error: UNREADABLE_ANSWER, status: answer.status }
    : { data, error: null, status: answer.status };
}
