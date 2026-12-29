/**
 * Tests for the comments screen's state and key (`lib/booking-comments-screen.ts`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  bookingCommentsFirstLoadError,
  bookingCommentsLoadsMore,
  bookingCommentsLoadsMoreAtEnd,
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
  const loadingMore = bookingCommentsReducer(first, { type: "more_start" });
  const more = bookingCommentsReducer(loadingMore, {
    type: "more_success",
    page: page(["c2", "c1"], "cur-2"),
  });

  assert.deepEqual(more.page?.comments.map((c) => c.id), ["c3", "c2", "c1"]);
  // The spinner goes, and the page after this one can be asked for.
  assert.equal(loadingMore.loadingMore, true);
  assert.equal(more.loadingMore, false);
  assert.equal(more.page?.nextCursor, "cur-2");
});

test("a pull to refresh or a retry shows its page alone, without the older pages", () => {
  const longer = afterFirstPage(
    { type: "more_start" },
    { type: "more_success", page: page(["c2"], "cur-2") }
  );
  const refreshed = bookingCommentsReducer(
    bookingCommentsReducer(longer, { type: "load_start" }),
    { type: "load_success", page: page(["c5", "c4"], "cur-3") }
  );

  assert.deepEqual(longer.page?.comments.map((c) => c.id), ["c4", "c3", "c2"]);
  assert.deepEqual(refreshed.page?.comments.map((c) => c.id), ["c5", "c4"]);
  assert.equal(refreshed.page?.nextCursor, "cur-3");
});

test("after a failed load more, the end of the list asks for nothing until the retry", () => {
  const shown = afterFirstPage();
  const failed = afterFirstPage(
    { type: "more_start" },
    { type: "more_error", error: "Network request failed" }
  );
  const retrying = bookingCommentsReducer(failed, { type: "more_start" });

  assert.equal(bookingCommentsLoadsMoreAtEnd(shown), true);
  assert.equal(bookingCommentsLoadsMoreAtEnd(failed), false);
  assert.equal(bookingCommentsLoadsMoreAtEnd(retrying), true);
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

/** The state after `actions`, from the first page of a longer list on screen. */
const afterFirstPage = (
  ...actions: Parameters<typeof bookingCommentsReducer>[1][]
) =>
  actions.reduce(
    bookingCommentsReducer,
    bookingCommentsReducer(INITIAL_BOOKING_COMMENTS_STATE, {
      type: "load_success",
      page: page(["c4", "c3"], "after-c3"),
    })
  );

test("reaching the end during a reload loads the next page once the reload ends", () => {
  const waiting = afterFirstPage(
    { type: "load_start" },
    { type: "more_wanted" }
  );
  // Never during the reload: its answer replaces the list.
  assert.equal(bookingCommentsLoadsMore(waiting), false);

  const endings: Parameters<typeof bookingCommentsReducer>[1][] = [
    { type: "reload_success", page: page(["c5", "c4", "c3"], "after-c3") },
    { type: "load_success", page: page(["c5", "c4"], "after-c4") },
    { type: "load_error", error: "x", status: 500 },
  ];
  for (const ending of endings) {
    const ended = bookingCommentsReducer(waiting, ending);
    assert.equal(bookingCommentsLoadsMore(ended), true, ending.type);
    // Asked for once: starting it settles it, so a failure waits for a tap.
    const started = bookingCommentsReducer(ended, { type: "more_start" });
    assert.equal(bookingCommentsLoadsMore(started), false, ending.type);
    const failed = bookingCommentsReducer(started, {
      type: "more_error",
      error: "x",
    });
    assert.equal(bookingCommentsLoadsMore(failed), false, ending.type);
  }
});

test("a load more that a reload cuts off loads again once the reload ends", () => {
  const cutOff = afterFirstPage({ type: "more_start" }, { type: "load_start" });
  assert.equal(bookingCommentsLoadsMore(cutOff), false);
  assert.equal(
    bookingCommentsLoadsMore(
      bookingCommentsReducer(cutOff, {
        type: "reload_success",
        page: page(["c4", "c3"], "after-c3"),
      })
    ),
    true
  );
});

test("a reload loads no next page that was not asked for or does not exist", () => {
  assert.equal(
    bookingCommentsLoadsMore(
      afterFirstPage(
        { type: "load_start" },
        { type: "load_success", page: page(["c4", "c3"], "after-c3") }
      )
    ),
    false
  );
  assert.equal(
    bookingCommentsLoadsMore(
      afterFirstPage(
        { type: "load_start" },
        { type: "more_wanted" },
        { type: "load_success", page: page(["c4"]) }
      )
    ),
    false
  );
  // A refusal takes the comments away, and the request with them.
  assert.equal(
    bookingCommentsLoadsMore(
      afterFirstPage(
        { type: "load_start" },
        { type: "more_wanted" },
        { type: "load_error", error: "Booking not found", status: 404 }
      )
    ),
    false
  );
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
  assert.equal(bookingCommentsScreenId("activity", { id: "b-1" }), "b-1");
  // A named comment does not make a second screen for the same booking.
  assert.equal(
    bookingCommentsScreenId("activity", { id: "b-1", comment: "c-9" }),
    "b-1"
  );
  assert.equal(bookingCommentsScreenId("activity", {}), undefined);
  assert.equal(bookingCommentsScreenId("activity", { id: "" }), undefined);
});

test("a failed workspace read is the screen's error, and its retry loads the workspace", () => {
  const waiting = INITIAL_BOOKING_COMMENTS_STATE;
  assert.deepEqual(
    bookingCommentsFirstLoadError({
      state: waiting,
      workspaceLoaded: false,
      workspaceError: "Network request failed",
    }),
    {
      message: "Network request failed",
      retry: "workspace",
      offersBooking: false,
    }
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
    { message: "Booking not found", retry: "comments", offersBooking: true }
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
