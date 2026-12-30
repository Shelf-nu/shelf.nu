/**
 * The booking comments answer, checked against the samples the webapp's route
 * test checks the route against (`./contracts/booking-activity.json`). The
 * JSON is read as `unknown` and goes through the reader the API call uses, so a
 * field renamed on either side fails here.
 *
 * @see ./booking-activity-payload.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  appendBookingActivityPage,
  bookingActivityResult,
  bookingCommentAuthorName,
  COMMENTS_UNREADABLE_MESSAGE,
  COMMENTS_UNSUPPORTED_MESSAGE,
  UNKNOWN_AUTHOR_NAME,
  indexOfBookingComment,
  mergeReloadedFirstPage,
  readBookingActivityPage,
} from "./booking-activity-payload";
import { extractErrorDetails } from "./error-details";
import { mobilePaths } from "./paths";
import { BOOKING_COMMENT_READING, markdocToSegments } from "../note-plain-text";

/** The samples as parsed JSON, with no type claimed. */
function samples(): Record<string, unknown> {
  const parsed: unknown = JSON.parse(
    readFileSync(join(__dirname, "contracts", "booking-activity.json"), "utf8")
  );
  assert.ok(typeof parsed === "object" && parsed !== null);
  return { ...parsed };
}

test("both page samples read back whole", () => {
  const all = samples();
  const first = readBookingActivityPage(all.firstPage);
  assert.ok(first);
  assert.equal(first.comments.length, 2);
  assert.deepEqual(first.comments[0]?.author, {
    id: "user-2",
    name: "ZZ Test User",
  });
  assert.equal(first.comments[1]?.author, null);
  assert.equal(typeof first.nextCursor, "string");
  assert.deepEqual(first.mentionNames, {});

  assert.deepEqual(first.booking, { id: "booking-1", name: "ZZ Test Shoot" });

  assert.deepEqual(readBookingActivityPage(all.lastPage), {
    booking: { id: "booking-1", name: "ZZ Test Shoot" },
    comments: [],
    nextCursor: null,
    mentionNames: {},
  });
});

test("the mentions sample reads as the names, a former member and a role", () => {
  const page = readBookingActivityPage(samples().mentionsPage);
  assert.ok(page);
  assert.deepEqual(
    page.comments.map((comment) =>
      markdocToSegments(
        comment.content,
        { date: (iso) => iso, status: (status) => status },
        "https://app.shelf.nu",
        BOOKING_COMMENT_READING,
        page.mentionNames
      )
        .map((segment) => segment.text)
        .join("")
    ),
    [
      "Ask @ZZ Third or @Managers for the key.",
      "@Former member has the lens.",
      "Picked up early.",
    ]
  );
});

test("a page keeps the names its mention tags read as", () => {
  const first = samples().firstPage as Record<string, unknown>;
  const mentionNames = { "user-1": "ZZ One" };

  assert.deepEqual(
    readBookingActivityPage({ ...first, mentionNames })?.mentionNames,
    mentionNames
  );
});

test("an answer of another shape is unreadable, never an empty list", () => {
  const first = samples().firstPage as Record<string, unknown>;
  const comment = (first.comments as Record<string, unknown>[])[0];
  for (const value of [
    null,
    [],
    { ...first, comments: undefined },
    { ...first, nextCursor: 3 },
    { ...first, mentionNames: undefined },
    { ...first, mentionNames: { "user-1": 4 } },
    { ...first, booking: null },
    { ...first, booking: { id: "booking-1" } },
    { ...first, comments: [{ ...comment, content: undefined }] },
    { ...first, comments: [{ ...comment, author: { id: "user-2" } }] },
    { ...first, comments: [{ id: "note-1", content: "Hi", author: null }] },
  ]) {
    assert.equal(readBookingActivityPage(value), null, JSON.stringify(value));
  }
});

test("a refusal is read by the app's error reader", () => {
  assert.deepEqual(extractErrorDetails(samples().refused), {
    message: "You are not authorized to view this booking",
  });
});

test("the route's 404 reads as a refusal, never as a server without the route", () => {
  // What apiFetch hands on for the route's own 404 body.
  const errorDetails = extractErrorDetails(samples().notFound);
  assert.ok(errorDetails);
  assert.deepEqual(
    bookingActivityResult({
      data: null,
      error: errorDetails.message,
      status: 404,
      errorDetails,
    }),
    { data: null, error: "Booking not found", status: 404 }
  );
});

test("the next page goes under the first, without repeating a comment", () => {
  const all = samples();
  const first = readBookingActivityPage(all.firstPage);
  assert.ok(first);
  const next = {
    booking: null,
    comments: [
      first.comments[1]!,
      {
        id: "note-0",
        content: "Booked.",
        createdAt: "2026-11-30T09:00:00.000Z",
        author: null,
      },
    ],
    nextCursor: null,
    mentionNames: { "user-3": "ZZ Mentioned" },
  };

  const combined = appendBookingActivityPage(
    { ...first, mentionNames: { "user-2": "ZZ Test User" } },
    next
  );

  assert.deepEqual(
    combined.comments.map((comment) => comment.id),
    ["note-2", "note-1", "note-0"]
  );
  assert.equal(combined.nextCursor, null);
  // A page without the booking keeps the one already read.
  assert.deepEqual(combined.booking, first.booking);
  // Names from both pages stay, so an earlier mention keeps its name.
  assert.deepEqual(combined.mentionNames, {
    "user-2": "ZZ Test User",
    "user-3": "ZZ Mentioned",
  });
});

test("a named comment is found in the list, and a missing one is not an error", () => {
  const first = readBookingActivityPage(samples().firstPage);
  assert.ok(first);
  assert.equal(indexOfBookingComment(first.comments, "note-1"), 1);
  assert.equal(indexOfBookingComment(first.comments, "note-404"), null);
  assert.equal(indexOfBookingComment(first.comments, undefined), null);
  assert.equal(indexOfBookingComment([], "note-1"), null);
});

test("a comment whose author is gone or has a blank name reads Unknown", () => {
  const first = readBookingActivityPage(samples().firstPage);
  assert.ok(first);
  assert.equal(bookingCommentAuthorName(first.comments[0]!), "ZZ Test User");
  assert.equal(
    bookingCommentAuthorName(first.comments[1]!),
    UNKNOWN_AUTHOR_NAME
  );
  assert.equal(
    bookingCommentAuthorName({
      ...first.comments[0]!,
      author: { id: "user-9", name: "  " },
    }),
    UNKNOWN_AUTHOR_NAME
  );
  assert.equal(UNKNOWN_AUTHOR_NAME, "Unknown");
});

test("the comments call's answer becomes a page, an error, or nothing", () => {
  const page = bookingActivityResult({
    data: samples().firstPage,
    error: null,
    status: 200,
  });
  assert.equal(page.error, null);
  assert.equal(page.data?.comments.length, 2);

  // The server's own answers, with their error body, keep their status, so
  // the screen can tell a refusal from a failure.
  for (const [status, message] of [
    [404, "Booking not found"],
    [403, "You are not authorized to view this booking"],
    [500, "Something went wrong"],
  ] as const) {
    assert.deepEqual(
      bookingActivityResult({
        data: null,
        error: message,
        status,
        errorDetails: { message },
      }),
      { data: null, error: message, status }
    );
  }
  // Offline: no answer from the server, so no status.
  assert.deepEqual(
    bookingActivityResult({ data: null, error: "Network request failed" }),
    { data: null, error: "Network request failed" }
  );
  // A 404 or 405 without an error body: the server has no comments route.
  for (const status of [404, 405]) {
    assert.deepEqual(
      bookingActivityResult({
        data: null,
        error: `Server error (${status})`,
        status,
      }),
      { data: null, error: COMMENTS_UNSUPPORTED_MESSAGE }
    );
  }
  // An older server answers the missing route with its web page: 200 HTML.
  assert.deepEqual(
    bookingActivityResult({
      data: null,
      error: "Invalid response from server",
      unreadableSuccess: true,
    }),
    { data: null, error: COMMENTS_UNSUPPORTED_MESSAGE }
  );
  // An abandoned request reports nothing; its successor does.
  assert.deepEqual(bookingActivityResult({ data: null, error: null }), {
    data: null,
    error: null,
  });
  // A body of another shape is an error, never an empty list.
  assert.deepEqual(
    bookingActivityResult({
      data: { comments: "x" },
      error: null,
      status: 200,
    }),
    { data: null, error: COMMENTS_UNREADABLE_MESSAGE }
  );
});

test("the comments path keeps the booking id one segment and the cursor a query value", () => {
  assert.equal(
    mobilePaths.bookingActivity("bk_1", "org_a"),
    "/api/mobile/bookings/bk_1/activity?orgId=org_a"
  );
  assert.equal(
    mobilePaths.bookingActivity("a/b", "org_a", "x&orgId=evil"),
    "/api/mobile/bookings/a%2Fb/activity?orgId=org_a&cursor=x%26orgId%3Devil"
  );
});

test("a server that does not name the booking still answers a page", () => {
  const { booking: _booking, ...withoutBooking } = samples()
    .firstPage as Record<string, unknown>;
  const page = readBookingActivityPage(withoutBooking);
  assert.ok(page);
  assert.equal(page.booking, null);
  assert.equal(page.comments.length, 2);
});

/** A comment for the merge tests: `n` minutes into the day, newest last. */
function comment(id: string, minute: number) {
  return {
    id,
    content: id,
    createdAt: `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`,
    author: null,
  };
}

test("a reloaded first page goes on top of the older pages shown", () => {
  const shown = {
    booking: { id: "booking-1", name: "ZZ Old Name" },
    // Two pages of two, newest first, with more after them.
    comments: [
      comment("c4", 4),
      comment("c3", 3),
      comment("c2", 2),
      comment("c1", 1),
    ],
    nextCursor: "after-c1",
    mentionNames: { "user-1": "ZZ One" },
  };
  const fresh = {
    booking: { id: "booking-1", name: "ZZ New Name" },
    // A new comment, and c4 deleted since.
    comments: [comment("c5", 5), comment("c3", 3)],
    nextCursor: "after-c3",
    mentionNames: { "user-2": "ZZ Two" },
  };

  const merged = mergeReloadedFirstPage(shown, fresh);

  assert.deepEqual(
    merged.comments.map((c) => c.id),
    ["c5", "c3", "c2", "c1"]
  );
  // Paging goes on after the oldest comment already shown.
  assert.equal(merged.nextCursor, "after-c1");
  assert.equal(merged.booking?.name, "ZZ New Name");
  assert.deepEqual(merged.mentionNames, {
    "user-1": "ZZ One",
    "user-2": "ZZ Two",
  });
});

test("a reloaded first page that reaches past the comments shown pages on from itself", () => {
  const shown = {
    booking: null,
    comments: [comment("c2", 2)],
    nextCursor: "after-c2",
    mentionNames: {},
  };
  const fresh = {
    booking: null,
    comments: [comment("c3", 3), comment("c2", 2), comment("c1", 1)],
    nextCursor: "after-c1",
    mentionNames: {},
  };
  const merged = mergeReloadedFirstPage(shown, fresh);
  assert.deepEqual(
    merged.comments.map((c) => c.id),
    ["c3", "c2", "c1"]
  );
  assert.equal(merged.nextCursor, "after-c1");
});

test("a reloaded first page with nothing after it replaces the whole list", () => {
  const shown = {
    booking: null,
    comments: [comment("c3", 3), comment("c2", 2), comment("c1", 1)],
    nextCursor: null,
    mentionNames: {},
  };
  const fresh = {
    booking: null,
    comments: [comment("c3", 3)],
    nextCursor: null,
    mentionNames: {},
  };
  assert.deepEqual(mergeReloadedFirstPage(shown, fresh), fresh);
});

test("comments at the same minute are ordered by id, as the server pages them", () => {
  const shown = {
    booking: null,
    comments: [comment("b", 1), comment("a", 1)],
    nextCursor: "after-a",
    mentionNames: {},
  };
  const fresh = {
    booking: null,
    comments: [comment("c", 1), comment("b", 1)],
    nextCursor: "after-b",
    mentionNames: {},
  };
  assert.deepEqual(
    mergeReloadedFirstPage(shown, fresh).comments.map((c) => c.id),
    ["c", "b", "a"]
  );
});

test("a reloaded first page that does not reach the comments shown replaces them", () => {
  // Shown: only c1, all loaded. Then 21 new comments: the fresh first page
  // holds c22 to c3, so c2 is on neither.
  const shown = {
    booking: null,
    comments: [comment("c01", 1)],
    nextCursor: null,
    mentionNames: {},
  };
  const freshComments = Array.from({ length: 20 }, (_, i) =>
    comment(`c${String(22 - i).padStart(2, "0")}`, 22 - i)
  );
  const fresh = {
    booking: null,
    comments: freshComments,
    nextCursor: "after-c03",
    mentionNames: {},
  };
  const merged = mergeReloadedFirstPage(shown, fresh);
  // Paging goes on from the fresh page, so c2 and c1 load next.
  assert.equal(merged.nextCursor, "after-c03");
  assert.deepEqual(
    merged.comments.map((c) => c.id),
    freshComments.map((c) => c.id)
  );
});
