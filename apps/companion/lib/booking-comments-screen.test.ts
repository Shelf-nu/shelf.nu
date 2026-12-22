/**
 * Tests for the comments screen's state and key (`lib/booking-comments-screen.ts`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  bookingCommentsReducer,
  bookingCommentsRefreshFailed,
  bookingCommentsScreenKey,
  INITIAL_BOOKING_COMMENTS_STATE,
} from "./booking-comments-screen";
import type { BookingActivityPage } from "./api/types";

const page = (ids: string[], nextCursor: string | null = null) =>
  ({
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
    { type: "more_error" }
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
