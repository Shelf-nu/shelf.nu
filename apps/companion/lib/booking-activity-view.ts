/**
 * What the phone shows for a booking's activity and the Notifications inbox,
 * read from the mobile API answers.
 *
 * Every answer is read through a function with a declared parameter type, so
 * a renamed field is a build error here, and the tests feed these functions
 * the samples the webapp's route tests check the routes against
 * (`lib/api/contracts/mentions.json`).
 *
 * The inbox sentence MIRRORS the row of the web inbox
 * (`apps/webapp/app/routes/_layout+/notifications.tsx`, `NotificationRow`):
 * "<actor> mentioned you|<group> on <booking>". Display only. Extraction
 * target: `@shelf/labels`.
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./booking-activity-view.test.ts}
 * @see {@link file://../app/(tabs)/bookings/activity.tsx}
 * @see {@link file://../app/(tabs)/notifications.tsx}
 */
import type {
  ActivityTextRun,
  BookingActivityNote,
  BookingActivityResponse,
  NotificationItem,
} from "./api/types";
import type { NoteRun } from "./note-runs";
import { formatPersonName } from "./person-name";
import { findTextLinks } from "./text-links";

/** One note of the activity, ready to render. */
export type ActivityRow = {
  id: string;
  /** A system note (a change the app or the web recorded). */
  isUpdate: boolean;
  /**
   * Who wrote the note. Without a user, a system note reads "System" and a
   * comment {@link UNKNOWN_AUTHOR_TEXT} (its author's account is gone).
   */
  authorName: string;
  createdAt: string;
  /** The stored Markdoc; a system note is read from it by `markdocToSegments`. */
  content: string;
  /** A comment's text and mention runs from the server; null for a system note. */
  runs: ActivityTextRun[] | null;
};

/** The author shown for a comment whose author's account no longer exists. */
export const UNKNOWN_AUTHOR_TEXT = "Unknown user";

/**
 * The rows of a booking's activity, newest first as the server sends them.
 *
 * @param activity - The activity answer
 * @returns One row per note
 */
export function toActivityRows(
  activity: BookingActivityResponse
): ActivityRow[] {
  return activity.notes.map((note: BookingActivityNote) => ({
    id: note.id,
    isUpdate: note.type === "UPDATE",
    authorName: noteAuthorName(note),
    createdAt: note.createdAt,
    content: note.content,
    runs: note.runs,
  }));
}

/**
 * The name a note is signed with. Only a system note is the system's: a
 * comment always had a person behind it, also once their account is gone.
 */
function noteAuthorName(note: BookingActivityNote): string {
  if (note.user) return formatPersonName(note.user) ?? "User";
  return note.type === "UPDATE" ? "System" : UNKNOWN_AUTHOR_TEXT;
}

/**
 * The runs a comment is shown in: its mentions set apart, and a URL typed in
 * its text tappable, as in any other note.
 *
 * @param runs - The comment's runs from the activity answer
 * @returns The runs to render
 */
export function commentSegments(runs: readonly ActivityTextRun[]): NoteRun[] {
  return runs.flatMap((run): NoteRun[] =>
    run.type === "mention"
      ? [{ type: "mention", text: run.text }]
      : [...findTextLinks(run.text)]
  );
}

/**
 * What a row says in place of a booking the reader can no longer open
 * (they lost access, or it is gone). Such a row names no group and shows no
 * excerpt either: the server sends neither.
 */
export const NO_BOOKING_TEXT = "a booking you can no longer open";

/** One inbox row's text, split where the row sets words in bold. */
export type NotificationRowText = {
  actor: string;
  /** "you", or the group the comment reached the reader through. */
  target: string;
  /** The booking's name; null when the reader can no longer open it. */
  bookingName: string | null;
  /** The whole sentence, for screen readers. */
  sentence: string;
  excerpt: string | null;
};

/**
 * The text of one inbox row, as the web inbox words it.
 *
 * @param item - One row of the inbox answer
 * @returns The parts and the whole sentence
 */
export function notificationRowText(
  item: NotificationItem
): NotificationRowText {
  const target = item.groupName ?? "you";
  const bookingName = item.booking?.name ?? null;
  const where = bookingName ?? NO_BOOKING_TEXT;
  return {
    actor: item.actorName,
    target,
    bookingName,
    sentence: `${item.unread ? "Unread: " : ""}${
      item.actorName
    } mentioned ${target} on ${where}`,
    excerpt: item.excerpt,
  };
}

/**
 * The count a badge shows: nothing for zero, "99+" past 99.
 *
 * @param count - The unread count
 * @returns The badge text, or null to show no badge
 */
export function unreadBadgeText(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return count > 99 ? "99+" : String(Math.floor(count));
}

/** What the activity screen has loaded, and the last load's error. */
export type ActivityLoadState =
  | { kind: "loading" }
  /** The first load failed: nothing to show but the error. */
  | { kind: "failed"; message: string }
  /**
   * The activity is on screen. `refreshError` is set while the latest
   * refresh failed; the loaded activity, and the comment box with what was
   * typed in it, stay.
   */
  | {
      kind: "loaded";
      activity: BookingActivityResponse;
      refreshError: string | null;
    };

/** A change to the activity screen's load state. */
export type ActivityLoadAction =
  | { type: "retry" }
  | { type: "loaded"; activity: BookingActivityResponse }
  | { type: "failed"; message: string };

/**
 * Applies one load result. A failed refresh never drops a loaded activity:
 * the screen keeps it and shows the error above it.
 *
 * @param state - The current state
 * @param action - What happened
 * @returns The next state
 */
export function activityLoadReducer(
  state: ActivityLoadState,
  action: ActivityLoadAction
): ActivityLoadState {
  switch (action.type) {
    case "retry":
      return state.kind === "failed" ? { kind: "loading" } : state;
    case "loaded":
      return { kind: "loaded", activity: action.activity, refreshError: null };
    case "failed":
      return state.kind === "loaded"
        ? { ...state, refreshError: action.message }
        : { kind: "failed", message: action.message };
  }
}
