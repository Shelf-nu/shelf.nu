/**
 * Tests for the inbox list's state and the bell's count: each stays with the
 * workspace it was read for, and an answer that arrives late changes nothing.
 *
 * @see ./notifications-inbox.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { NotificationItem, NotificationsResponse } from "./api/types";
import {
  EMPTY_INBOX,
  inboxFor,
  inboxReducer,
  unreadAfterAnswer,
  unreadShown,
  type InboxAction,
  type InboxState,
} from "./notifications-inbox";

/** One unread row. */
function row(id: string, unread = true): NotificationItem {
  return {
    id,
    unread,
    createdAt: "2026-12-09T10:00:00.000Z",
    actorName: "ZZ Author",
    groupName: null,
    booking: { id: "booking-1", name: "ZZ Camera kit", noteId: null },
    excerpt: null,
  };
}

/** A page of rows; its cursor is its last row, as the server's is. */
function page(ids: string[], more = true): NotificationsResponse {
  return {
    items: ids.map((id) => row(id)),
    perPage: ids.length,
    totalItems: 100,
    nextCursor: more ? ids[ids.length - 1] : null,
    unreadCount: 5,
    listedAt: 1000,
  };
}

/** Runs the actions from an empty inbox. */
function run(...actions: InboxAction[]): InboxState {
  return actions.reduce(inboxReducer, EMPTY_INBOX);
}

/** Workspace A with its newest page (n1, n2) loaded. */
const LOADED_A = run(
  { type: "opened", orgId: "org-a" },
  { type: "page", orgId: "org-a", cursor: null, page: page(["n1", "n2"]) }
);

/** The ids on screen. */
const ids = (state: InboxState) => state.list?.items.map(({ id }) => id);

test("an older page is appended where the list ends", () => {
  const next = inboxReducer(LOADED_A, {
    type: "page",
    orgId: "org-a",
    cursor: "n2",
    page: { ...page(["n3", "n4"], false), listedAt: 2000 },
  });
  assert.deepEqual(ids(next), ["n1", "n2", "n3", "n4"]);
  assert.equal(next.list?.nextCursor, null);
  // The list began at the newest page: mark all keeps that page's time.
  assert.equal(next.list?.listedAt, 1000);
});

test("switching workspace empties the list, and the old workspace's answers are dropped", () => {
  const switched = inboxReducer(LOADED_A, { type: "opened", orgId: "org-b" });
  assert.deepEqual(switched, { orgId: "org-b", list: null, error: null });

  // A's refresh and A's failure land after the switch.
  const lateAnswers: InboxAction[] = [
    { type: "page", orgId: "org-a", cursor: null, page: page(["n0"]) },
    { type: "page", orgId: "org-a", cursor: "n2", page: page(["n3"]) },
    { type: "failed", orgId: "org-a", cursor: null, message: "offline" },
    { type: "read", orgId: "org-a", id: "n1" },
  ];
  for (const action of lateAnswers) {
    assert.equal(inboxReducer(switched, action), switched, action.type);
  }

  // B's own failure keeps B empty: A's rows never show under B.
  const failed = inboxReducer(switched, {
    type: "failed",
    orgId: "org-b",
    cursor: null,
    message: "offline",
  });
  assert.equal(failed.list, null);
  assert.deepEqual(failed.error, { message: "offline", cursor: null });
});

test("only the open workspace's rows are shown, also before the next read starts", () => {
  assert.equal(inboxFor(LOADED_A, "org-a").list, LOADED_A.list);
  assert.deepEqual(inboxFor(LOADED_A, "org-b"), { list: null, error: null });
  assert.deepEqual(inboxFor(LOADED_A, null), { list: null, error: null });
});

test("an older page asked before a refresh is dropped after it", () => {
  // The page after n2 is on its way when a refresh brings a new row in.
  const refreshed = inboxReducer(LOADED_A, {
    type: "page",
    orgId: "org-a",
    cursor: null,
    page: page(["n0", "n1"]),
  });
  const late = inboxReducer(refreshed, {
    type: "page",
    orgId: "org-a",
    cursor: "n2",
    page: page(["n3", "n4"]),
  });
  // Appending would skip n2: the list now ends at n1.
  assert.equal(late, refreshed);
  assert.deepEqual(ids(late), ["n0", "n1"]);
  assert.equal(late.list?.nextCursor, "n1");
  // So is that page's failure.
  assert.equal(
    inboxReducer(refreshed, {
      type: "failed",
      orgId: "org-a",
      cursor: "n2",
      message: "offline",
    }),
    refreshed
  );
});

test("a failed request keeps the rows and names the page to read again", () => {
  const failedMore = inboxReducer(LOADED_A, {
    type: "failed",
    orgId: "org-a",
    cursor: "n2",
    message: "offline",
  });
  assert.deepEqual(ids(failedMore), ["n1", "n2"]);
  assert.deepEqual(failedMore.error, { message: "offline", cursor: "n2" });

  // The retried page clears the error.
  const retried = inboxReducer(failedMore, {
    type: "page",
    orgId: "org-a",
    cursor: "n2",
    page: page(["n3"], false),
  });
  assert.equal(retried.error, null);
  assert.deepEqual(ids(retried), ["n1", "n2", "n3"]);

  const failedRefresh = inboxReducer(LOADED_A, {
    type: "failed",
    orgId: "org-a",
    cursor: null,
    message: "offline",
  });
  assert.deepEqual(ids(failedRefresh), ["n1", "n2"]);
  assert.deepEqual(failedRefresh.error, { message: "offline", cursor: null });
});

test("a row the server did not mark read shows unread again", () => {
  const read = inboxReducer(LOADED_A, {
    type: "read",
    orgId: "org-a",
    id: "n1",
  });
  assert.equal(read.list?.items[0].unread, false);
  assert.equal(read.list?.unreadCount, 4);
  // Reading it twice moves the count once.
  assert.equal(
    inboxReducer(read, { type: "read", orgId: "org-a", id: "n1" }),
    read
  );

  const restored = inboxReducer(read, {
    type: "unread",
    orgId: "org-a",
    id: "n1",
    message: "Could not mark the notification as read.",
  });
  assert.equal(restored.list?.items[0].unread, true);
  assert.equal(restored.list?.unreadCount, 5);
  assert.deepEqual(restored.error, {
    message: "Could not mark the notification as read.",
    cursor: null,
  });

  // A refresh that already showed it unread is not counted a second time.
  const again = inboxReducer(restored, {
    type: "unread",
    orgId: "org-a",
    id: "n1",
    message: "Could not mark the notification as read.",
  });
  assert.equal(again.list?.unreadCount, 5);
});

test("mark all shows every row read", () => {
  const all = inboxReducer(LOADED_A, { type: "allRead", orgId: "org-a" });
  assert.deepEqual(all.list?.items.map(({ unread }) => unread), [false, false]);
  assert.equal(all.list?.unreadCount, 0);
});

test("the bell's count stays with the workspace it was read for", () => {
  const inA = unreadAfterAnswer(null, { orgId: "org-a", count: 3 }, "org-a");
  assert.deepEqual(inA, { orgId: "org-a", count: 3 });
  assert.equal(unreadShown(inA, "org-a"), 3);
  // In workspace B, A's count is not B's.
  assert.equal(unreadShown(inA, "org-b"), 0);
  assert.equal(unreadShown(inA, null), 0);

  // B's read fails: still nothing of A's on B's bell.
  const failedB = unreadAfterAnswer(
    inA,
    { orgId: "org-b", count: null },
    "org-b"
  );
  assert.equal(unreadShown(failedB, "org-b"), 0);

  // B's count is in, then A's slow answer lands: B's count stays.
  const inB = unreadAfterAnswer(inA, { orgId: "org-b", count: 1 }, "org-b");
  const lateA = unreadAfterAnswer(inB, { orgId: "org-a", count: 9 }, "org-b");
  assert.equal(lateA, inB);
  assert.equal(unreadShown(lateA, "org-b"), 1);

  // A failed read in the same workspace keeps its last count.
  const failedAgain = unreadAfterAnswer(
    inB,
    { orgId: "org-b", count: null },
    "org-b"
  );
  assert.equal(unreadShown(failedAgain, "org-b"), 1);
});
