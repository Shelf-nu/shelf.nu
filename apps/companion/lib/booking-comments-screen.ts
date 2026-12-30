/**
 * The state of the booking comments screen (`app/(tabs)/bookings/activity.tsx`)
 * and the key that decides when the screen starts afresh.
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it: the screen itself is not rendered by any test, so every decision it
 * makes about what to show lives here.
 *
 * @see {@link file://../app/(tabs)/bookings/activity.tsx}
 */
import {
  appendBookingActivityPage,
  COMMENTS_UNREADABLE_MESSAGE,
  mergeReloadedFirstPage,
} from "./api/booking-activity-payload";
import type { BookingActivityPage } from "./api/types";
import { BOOKING_FRESH_MS } from "./booking-refresh";
import { isBookingDetailRoute } from "./booking-scan-route";

/** What the comments screen shows. */
export type BookingCommentsState = {
  /** A first-page load (or a refresh) is in flight. */
  loading: boolean;
  /** The last first-page load failed, with this message. */
  error: string | null;
  /** The comments shown so far, or null before the first page arrives. */
  page: BookingActivityPage | null;
  /** A "load more" is in flight. */
  loadingMore: boolean;
  /** The last "load more" failed; the comments shown stay (unless refused). */
  loadMoreFailed: boolean;
  /**
   * The next page was asked for while a first-page load was in flight, and is
   * still to be loaded ({@link bookingCommentsLoadsMore}). The list reports
   * reaching its end once, not again until the reader scrolls away and back,
   * so the request is kept instead of dropped.
   */
  moreWanted: boolean;
};

/** What happens to the comments screen. */
export type BookingCommentsAction =
  | { type: "load_start" }
  | { type: "load_success"; page: BookingActivityPage }
  /** A reload on focus: the first page again, kept on top of older pages. */
  | { type: "reload_success"; page: BookingActivityPage }
  | { type: "load_error"; error: string; status?: number }
  /** The end of the list was reached while a first-page load was in flight. */
  | { type: "more_wanted" }
  | { type: "more_start" }
  | { type: "more_success"; page: BookingActivityPage }
  | { type: "more_error"; error: string | null; status?: number };

/** The screen before anything has loaded. */
export const INITIAL_BOOKING_COMMENTS_STATE: BookingCommentsState = {
  loading: true,
  error: null,
  page: null,
  loadingMore: false,
  loadMoreFailed: false,
  moreWanted: false,
};

/**
 * The comments screen's reducer. A failed load keeps the comments already
 * shown: the screen then says the list could not be refreshed
 * ({@link bookingCommentsRefreshFailed}) instead of replacing it. A refusal
 * ({@link bookingCommentsRefused}) is the exception: it clears them.
 *
 * @param state - The current state
 * @param action - What happened
 * @returns The next state
 */
export function bookingCommentsReducer(
  state: BookingCommentsState,
  action: BookingCommentsAction
): BookingCommentsState {
  switch (action.type) {
    case "load_start":
      // A first-page load cancels any "load more" in flight, which then
      // reports nothing: its spinner must not outlive it, and its page is
      // still wanted once this load ends.
      return {
        ...state,
        loading: true,
        error: null,
        loadingMore: false,
        loadMoreFailed: false,
        moreWanted: state.moreWanted || state.loadingMore,
      };
    case "load_success":
    case "reload_success": {
      const page =
        action.type === "reload_success" && state.page
          ? mergeReloadedFirstPage(state.page, action.page)
          : action.page;
      return {
        ...INITIAL_BOOKING_COMMENTS_STATE,
        loading: false,
        page,
        moreWanted: state.moreWanted && page.nextCursor !== null,
      };
    }
    case "load_error":
      // A refusal means the reader may no longer see this booking: its
      // comments leave the screen and the server's message shows instead.
      if (bookingCommentsRefused(action.status)) {
        return {
          ...INITIAL_BOOKING_COMMENTS_STATE,
          loading: false,
          error: action.error,
        };
      }
      return { ...state, loading: false, error: action.error };
    case "more_wanted":
      return { ...state, moreWanted: true };
    case "more_start":
      return {
        ...state,
        loadingMore: true,
        loadMoreFailed: false,
        moreWanted: false,
      };
    case "more_success":
      return {
        ...state,
        loadingMore: false,
        page: state.page
          ? appendBookingActivityPage(state.page, action.page)
          : action.page,
      };
    case "more_error":
      if (bookingCommentsRefused(action.status)) {
        return {
          ...INITIAL_BOOKING_COMMENTS_STATE,
          loading: false,
          // The server's refusal always carries its message; the fallback only
          // guards the type.
          error: action.error ?? COMMENTS_UNREADABLE_MESSAGE,
        };
      }
      return { ...state, loadingMore: false, loadMoreFailed: true };
  }
}

/**
 * Whether a failed load is the server refusing this booking to this reader: a
 * 403, or a 404 for a booking they cannot open (anymore). The web activity
 * page shows its error in place of the comments for the same answers. Every
 * other failure (offline, a server error, an unreadable answer) is temporary
 * and keeps the comments on screen.
 *
 * @param status - The server's status, set only when the server answered with
 *   its own error (`bookingActivityResult`)
 * @returns Whether the comments must leave the screen
 */
export function bookingCommentsRefused(status: number | undefined): boolean {
  return status === 403 || status === 404;
}

/**
 * Whether a refresh failed while comments are on screen: the list stays and
 * the screen says it could not be refreshed. With nothing on screen the
 * screen shows the error with a retry instead.
 *
 * @param state - The screen's state
 * @returns Whether to show the refresh-failed message above the list
 */
export function bookingCommentsRefreshFailed(
  state: BookingCommentsState
): boolean {
  return state.error !== null && state.page !== null;
}

/**
 * Whether to load the next page now because it was asked for during a
 * first-page load: once that load has ended, whether it worked or not.
 *
 * @param state - The screen's state
 * @returns Whether to load the next page
 */
export function bookingCommentsLoadsMore(state: BookingCommentsState): boolean {
  return state.moreWanted && !state.loading;
}

/**
 * Whether reaching the end of the list asks for the next page. Not after a
 * failed "load more": its message changes the list's height, which makes the
 * list report its end again, so the next try is only the reader's tap on that
 * message.
 *
 * @param state - The screen's state
 * @returns Whether to load the next page
 */
export function bookingCommentsLoadsMoreAtEnd(
  state: BookingCommentsState
): boolean {
  return !state.loadMoreFailed;
}

/**
 * The key the comments screen is mounted under. A new workspace, booking or
 * named comment changes it, so the screen starts afresh: another workspace's
 * comments leave at once, and a second link or push for the same booking
 * reloads and shows its comment.
 *
 * @param args.workspaceId - The current workspace, if known
 * @param args.bookingId - The booking
 * @param args.commentId - The comment the link or push names, if any
 * @returns The key
 */
export function bookingCommentsScreenKey({
  workspaceId,
  bookingId,
  commentId,
}: {
  workspaceId: string | null | undefined;
  bookingId: string;
  commentId: string | null | undefined;
}): string {
  return `${workspaceId ?? ""}:${bookingId}:${commentId ?? ""}`;
}

/**
 * Whether the comments screen reloads when it comes back into view: once
 * comments are on screen and they are as old as a booking detail lets its
 * booking get ({@link BOOKING_FRESH_MS}). Before then the first load is
 * still the screen's own.
 *
 * @param args.loadedAt - When the comments on screen were loaded, or null
 *   when none are
 * @param args.now - The current time
 * @returns Whether to reload
 */
export function shouldReloadCommentsOnFocus({
  loadedAt,
  now,
}: {
  loadedAt: number | null;
  now: number;
}): boolean {
  return loadedAt !== null && now - loadedAt >= BOOKING_FRESH_MS;
}

/**
 * Whether opening the booking from its comments goes back instead of
 * forward: when the screen under the comments is that booking's own screen,
 * so the stack never holds the same booking twice.
 *
 * @param previous - The route under the comments screen in its stack, if any
 * @param bookingId - The booking the comments belong to
 * @returns Whether to go back to it
 */
export function opensBookingByGoingBack(
  previous: { name: string; params?: object } | undefined,
  bookingId: string
): boolean {
  return isBookingDetailRoute(previous, bookingId);
}

/**
 * The identity of a comments screen in the bookings stack: its booking
 * (the route's `dangerouslySingular`).
 * Opening another booking's comments then adds a screen instead of
 * replacing the one shown, so Back returns to the first booking's comments.
 * The same booking keeps one screen; a second link to it reloads it through
 * {@link bookingCommentsScreenKey}.
 *
 * @param _name - The route's name, always the comments screen's
 * @param params - The route's params
 * @returns The booking id, or undefined (the stack's default) without one
 */
export function bookingCommentsScreenId(
  _name: string,
  params: Record<string, unknown>
): string | undefined {
  const { id } = params;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * The error the comments screen shows in place of the list, with what its
 * retry loads again: the workspace, when it failed to load (the comments
 * cannot load without one), otherwise the comments. Null once comments are
 * on screen: a later failure keeps them, with the refresh banner instead.
 *
 * A failed comments load also offers the booking itself, which may open when
 * its comments cannot (a server without the comments route). Without a
 * workspace the booking cannot load either, so it is not offered.
 *
 * @param args.state - The screen's state
 * @param args.workspaceLoaded - Whether a workspace is selected
 * @param args.workspaceError - The workspace read's error, if it failed
 * @returns The message, what to retry and whether to offer the booking, or null
 */
export function bookingCommentsFirstLoadError({
  state,
  workspaceLoaded,
  workspaceError,
}: {
  state: BookingCommentsState;
  workspaceLoaded: boolean;
  workspaceError: string | null;
}): {
  message: string;
  retry: "workspace" | "comments";
  offersBooking: boolean;
} | null {
  if (state.page) return null;
  if (!workspaceLoaded && workspaceError) {
    return {
      message: workspaceError,
      retry: "workspace",
      offersBooking: false,
    };
  }
  return state.error
    ? { message: state.error, retry: "comments", offersBooking: true }
    : null;
}
