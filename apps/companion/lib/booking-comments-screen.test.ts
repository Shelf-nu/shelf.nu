/**
 * Tests for the comments screen's state and key (`lib/booking-comments-screen.ts`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  bookingCommentsFirstLoadError,
  bookingCommentsReducer,
  bookingCommentsRefused,
  bookingCommentsRefreshFailed,
  bookingCommentsScreenId,
  bookingCommentsScreenKey,
  INITIAL_BOOKING_COMMENTS_STATE,
  opensBookingByGoingBack,
  shouldReloadCommentsOnFocus,
} from "./booking-comments-screen";
import { BOOKING_FRESH_MS } from "./booking-refresh";
import type { BookingActivityPage } from "./api/types";

const page = (ids: string[], nextCursor: string | null = null) =>
  ({
    booking: null,
    comments: ids.map((id) => ({
      id,
      content: id,
      createdAt: "2026-12-01T09:00:00.000Z",
      author: null,
    })),
    nextCursor,
    mentionNames: {},
  }) as BookingActivityPage;

test("a failed refresh keeps the comments on screen and says so", () => {
  const shown = bookingCommentsReducer(INITIAL_BOOKING_COMMENTS_STATE, {
    type: "load_success",
    page: page(["c2", "c1"]),
  });
  const refreshing = bookingCommentsReducer(shown, { type: "load_start" });
  const failed = bookingCommentsReducer(refreshing, {
    type: "load_error",
    error: "Network request failed",
  });

  assert.deepEqual(failed.page?.comments.map((c) => c.id), ["c2", "c1"]);
  assert.equal(bookingCommentsRefreshFailed(failed), true);
});

test("a failed first load is the error screen, not the refresh message", () => {
  const failed = bookingCommentsReducer(INITIAL_BOOKING_COMMENTS_STATE, {
    type: "load_error",
    error: "Booking not found",
  });

  assert.equal(failed.page, null);
  assert.equal(failed.error, "Booking not found");
  assert.equal(bookingCommentsRefreshFailed(failed), false);
});

test("a successful refresh clears the refresh message", () => {
  const failed = bookingCommentsReducer(
    bookingCommentsReducer(INITIAL_BOOKING_COMMENTS_STATE, {
      type: "load_success",
      page: page(["c1"]),
    }),
    { type: "load_error", error: "x" }
  );
  const again = bookingCommentsReducer(failed, {
    type: "load_success",
    page: page(["c2", "c1"]),
  });

  assert.equal(bookingCommentsRefreshFailed(again), false);
});

test("a next page joins the list without repeating a comment", () => {
  const first = bookingCommentsReducer(INITIAL_BOOKING_COMMENTS_STATE, {
    type: "load_success",
    page: page(["c3", "c2"], "cur"),
  });
  const more = bookingCommentsReducer(first, {
    type: "more_success",
    page: page(["c2", "c1"]),
  });

  assert.deepEqual(more.page?.comments.map((c) => c.id), ["c3", "c2", "c1"]);
});

test("a failed load more keeps the list and offers a retry", () => {
  const shown = bookingCommentsReducer(INITIAL_BOOKING_COMMENTS_STATE, {
    type: "load_success",
    page: page(["c2", "c1"], "cur"),
  });
  const failed = bookingCommentsReducer(
    bookingCommentsReducer(shown, { type: "more_start" }),
    { type: "more_error", error: "Network request failed" }
  );

  assert.deepEqual(failed.page?.comments.map((c) => c.id), ["c2", "c1"]);
  assert.equal(failed.loadingMore, false);
  assert.equal(failed.loadMoreFailed, true);
});

test("a refresh that cuts off a load more leaves no spinner, even when it fails", () => {
  const shown = bookingCommentsReducer(INITIAL_BOOKING_COMMENTS_STATE, {
    type: "load_success",
    page: page(["c2", "c1"], "cur"),
  });
  // The load more starts, then a refresh cancels it before it answers.
  const loadingMore = bookingCommentsReducer(shown, { type: "more_start" });
  const refreshing = bookingCommentsReducer(loadingMore, {
    type: "load_start",
  });
  const failed = bookingCommentsReducer(refreshing, {
    type: "load_error",
    error: "Network request failed",
  });

  assert.equal(refreshing.loadingMore, false);
  assert.equal(failed.loadingMore, false);
  assert.equal(failed.loadMoreFailed, false);
});

test("a refresh the server refuses (403 or 404) takes the comments off the screen", () => {
  const shown = bookingCommentsReducer(INITIAL_BOOKING_COMMENTS_STATE, {
    type: "load_success",
    page: page(["c2", "c1"], "cur"),
  });
  for (const [status, message] of [
    [403, "You are not authorized to view this booking"],
    [404, "Booking not found"],
  ] as const) {
    const refused = bookingCommentsReducer(
      bookingCommentsReducer(shown, { type: "load_start" }),
      { type: "load_error", error: message, status }
    );
    assert.equal(refused.page, null, String(status));
    assert.equal(refused.error, message);
    assert.equal(bookingCommentsRefreshFailed(refused), false);
  }
});

test("a server error or no connection keeps the comments with the refresh message", () => {
  const shown = bookingCommentsReducer(INITIAL_BOOKING_COMMENTS_STATE, {
    type: "load_success",
    page: page(["c2", "c1"], "cur"),
  });
  for (const status of [500, undefined]) {
    const failed = bookingCommentsReducer(
      bookingCommentsReducer(shown, { type: "load_start" }),
      { type: "load_error", error: "x", status }
    );
    assert.deepEqual(
      failed.page?.comments.map((c) => c.id),
      ["c2", "c1"],
      String(status)
    );
    assert.equal(bookingCommentsRefreshFailed(failed), true);
  }
});

test("a load more the server refuses takes the comments off the screen too", () => {
  const shown = bookingCommentsReducer(INITIAL_BOOKING_COMMENTS_STATE, {
    type: "load_success",
    page: page(["c2", "c1"], "cur"),
  });
  const refused = bookingCommentsReducer(
    bookingCommentsReducer(shown, { type: "more_start" }),
    { type: "more_error", error: "Booking not found", status: 404 }
  );
  assert.equal(refused.page, null);
  assert.equal(refused.loadingMore, false);
  assert.equal(refused.error, "Booking not found");

  const failed = bookingCommentsReducer(
    bookingCommentsReducer(shown, { type: "more_start" }),
    { type: "more_error", error: "x", status: 500 }
  );
  assert.equal(failed.page?.comments.length, 2);
  assert.equal(failed.loadMoreFailed, true);
});

test("only a 403 or a 404 is a refusal", () => {
  assert.equal(bookingCommentsRefused(403), true);
  assert.equal(bookingCommentsRefused(404), true);
  for (const status of [400, 401, 500, 502, undefined]) {
    assert.equal(bookingCommentsRefused(status), false, String(status));
  }
});

test("the screen key changes with the workspace, the booking and the named comment", () => {
  const base = { workspaceId: "org_a", bookingId: "bk_1", commentId: "nt_1" };
  const key = bookingCommentsScreenKey(base);

  assert.notEqual(
    bookingCommentsScreenKey({ ...base, workspaceId: "org_b" }),
    key
  );
  assert.notEqual(
    bookingCommentsScreenKey({ ...base, bookingId: "bk_2" }),
    key
  );
  assert.notEqual(
    bookingCommentsScreenKey({ ...base, commentId: "nt_2" }),
    key
  );
  assert.equal(bookingCommentsScreenKey({ ...base }), key);
});

test("a reload on focus keeps the older pages shown and clears a refresh error", () => {
  const shown = {
    ...INITIAL_BOOKING_COMMENTS_STATE,
    loading: true,
    error: "Network request failed",
    // Two pages: the second one ended at c1.
    page: page(["c3", "c2", "c1"], "after-c1"),
  };
  // Same minute for every comment, so the order is by id, as the server pages.
  const next = bookingCommentsReducer(shown, {
    type: "reload_success",
    page: page(["c4", "c3"], "after-c3"),
  });
  assert.deepEqual(next.page?.comments.map((c) => c.id), [
    "c4",
    "c3",
    "c2",
    "c1",
  ]);
  assert.equal(next.page?.nextCursor, "after-c1");
  assert.equal(next.loading, false);
  assert.equal(next.error, null);
  assert.equal(bookingCommentsRefreshFailed(next), false);
});

test("the screen reloads on focus once its comments are a minute old", () => {
  const now = 1_000_000;
  // Nothing on screen yet: the first load is under way, no second one.
  assert.equal(shouldReloadCommentsOnFocus({ loadedAt: null, now }), false);
  assert.equal(
    shouldReloadCommentsOnFocus({ loadedAt: now - BOOKING_FRESH_MS + 1, now }),
    false
  );
  assert.equal(
    shouldReloadCommentsOnFocus({ loadedAt: now - BOOKING_FRESH_MS, now }),
    true
  );
  assert.equal(BOOKING_FRESH_MS, 60_000);
});

test("the booking's name goes back to the booking only when it is the screen below", () => {
  assert.equal(
    opensBookingByGoingBack({ name: "[id]", params: { id: "b-1" } }, "b-1"),
    true
  );
  // Another booking below (a link from its comments): open this one on top.
  assert.equal(
    opensBookingByGoingBack({ name: "[id]", params: { id: "b-2" } }, "b-1"),
    false
  );
  assert.equal(
    opensBookingByGoingBack({ name: "index", params: {} }, "b-1"),
    false
  );
  assert.equal(opensBookingByGoingBack(undefined, "b-1"), false);
});

test("each booking gets its own comments screen in the stack", () => {
  assert.equal(bookingCommentsScreenId({ params: { id: "b-1" } }), "b-1");
  // A named comment does not make a second screen for the same booking.
  assert.equal(
    bookingCommentsScreenId({ params: { id: "b-1", comment: "c-9" } }),
    "b-1"
  );
  assert.equal(bookingCommentsScreenId({ params: {} }), undefined);
  assert.equal(bookingCommentsScreenId({ params: { id: "" } }), undefined);
  assert.equal(bookingCommentsScreenId({}), undefined);
});

test("a failed workspace read is the screen's error, and its retry loads the workspace", () => {
  const waiting = INITIAL_BOOKING_COMMENTS_STATE;
  assert.deepEqual(
    bookingCommentsFirstLoadError({
      state: waiting,
      workspaceLoaded: false,
      workspaceError: "Network request failed",
    }),
    { message: "Network request failed", retry: "workspace" }
  );
  // Still loading the workspace: the spinner, no error yet.
  assert.equal(
    bookingCommentsFirstLoadError({
      state: waiting,
      workspaceLoaded: false,
      workspaceError: null,
    }),
    null
  );
  // A failed first load of the comments retries the comments.
  assert.deepEqual(
    bookingCommentsFirstLoadError({
      state: { ...waiting, loading: false, error: "Booking not found" },
      workspaceLoaded: true,
      workspaceError: null,
    }),
    { message: "Booking not found", retry: "comments" }
  );
  // Comments on screen: never the full error view.
  assert.equal(
    bookingCommentsFirstLoadError({
      state: { ...waiting, loading: false, error: "x", page: page(["c1"]) },
      workspaceLoaded: true,
      workspaceError: "y",
    }),
    null
  );
});
