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

/** When every row of {@link row} was created. */
const CREATED_AT = "2026-12-09T10:00:00.000Z";
/** A mark-all cutoff after all of them. */
const NOW = Date.parse(CREATED_AT) + 60_000;

/** One unread row. */
function row(id: string, unread = true): NotificationItem {
  return {
    id,
    unread,
    createdAt: CREATED_AT,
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
  assert.deepEqual(switched, { ...EMPTY_INBOX, orgId: "org-b" });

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
  assert.deepEqual(failed.error, {
    message: "offline",
    retry: { kind: "page", cursor: null },
  });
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
  assert.deepEqual(failedMore.error, {
    message: "offline",
    retry: { kind: "page", cursor: "n2" },
  });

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
  assert.deepEqual(failedRefresh.error, {
    message: "offline",
    retry: { kind: "page", cursor: null },
  });
});

/** What the screen shows of workspace A. */
const shown = (state: InboxState) => inboxFor(state, "org-a").list;

/** The unread flags on screen, in order. */
const unreadFlags = (state: InboxState) =>
  shown(state)?.items.map(({ unread }) => unread);

const READ_FAILED = "Could not mark the notification as read.";
const ALL_FAILED = "Could not mark your notifications as read.";

test("a row shows read ahead of the server, and unread again when it refuses", () => {
  const read = inboxReducer(LOADED_A, {
    type: "read",
    orgId: "org-a",
    id: "n1",
  });
  assert.deepEqual(unreadFlags(read), [false, true]);
  assert.equal(shown(read)?.unreadCount, 4);
  // Tapping it twice moves the count once.
  assert.equal(
    inboxReducer(read, { type: "read", orgId: "org-a", id: "n1" }),
    read
  );

  const refused = inboxReducer(read, {
    type: "readFailed",
    orgId: "org-a",
    id: "n1",
    message: READ_FAILED,
  });
  assert.deepEqual(unreadFlags(refused), [true, true]);
  assert.equal(shown(refused)?.unreadCount, 5);
  // The error names the mark to send again, not a page to read.
  assert.deepEqual(refused.error, {
    message: READ_FAILED,
    retry: { kind: "markRead", id: "n1" },
  });

  // Sending it again takes the error down; the server's yes keeps it read.
  const retried = inboxReducer(refused, {
    type: "read",
    orgId: "org-a",
    id: "n1",
  });
  assert.equal(retried.error, null);
  const done = inboxReducer(retried, {
    type: "readDone",
    orgId: "org-a",
    id: "n1",
  });
  assert.deepEqual(unreadFlags(done), [false, true]);
  assert.equal(shown(done)?.unreadCount, 4);
});

test("a list read before a confirmed mark does not show the row unread again", () => {
  // A refresh reads n1 as unread on the server, then n1 is marked read and
  // confirmed, and only then does the refresh land.
  const late = [
    { type: "read", orgId: "org-a", id: "n1" } as const,
    { type: "readDone", orgId: "org-a", id: "n1" } as const,
    {
      type: "page",
      orgId: "org-a",
      cursor: null,
      page: page(["n1", "n2"]),
    } as const,
  ].reduce<InboxState>(inboxReducer, LOADED_A);
  assert.deepEqual(unreadFlags(late), [false, true]);
  assert.equal(shown(late)?.unreadCount, 4);

  // A list read after the mark already has the row read: counted once.
  const fresh: NotificationsResponse = {
    ...page(["n1", "n2"]),
    items: [row("n1", false), row("n2")],
    unreadCount: 4,
  };
  const current = inboxReducer(late, {
    type: "page",
    orgId: "org-a",
    cursor: null,
    page: fresh,
  });
  assert.deepEqual(unreadFlags(current), [false, true]);
  assert.equal(shown(current)?.unreadCount, 4);
});

test("each mark all answers for its own cutoff", () => {
  // Mark all A is sent at NOW. A refresh brings in a newer row, and mark
  // all B is sent with the later cutoff. A succeeds, B is refused.
  const later = NOW + 5000;
  const newer: NotificationItem = {
    ...row("n0"),
    createdAt: new Date(NOW + 1000).toISOString(),
  };
  const refreshed: NotificationsResponse = {
    ...page(["n1", "n2"]),
    items: [newer, row("n1"), row("n2")],
    unreadCount: 3,
    listedAt: later,
  };
  const bothSent = [
    { type: "allRead", orgId: "org-a", listedAt: NOW } as const,
    { type: "page", orgId: "org-a", cursor: null, page: refreshed } as const,
    { type: "allRead", orgId: "org-a", listedAt: later } as const,
  ].reduce<InboxState>(inboxReducer, LOADED_A);
  assert.deepEqual(unreadFlags(bothSent), [false, false, false]);

  const aDone = inboxReducer(bothSent, {
    type: "allReadDone",
    orgId: "org-a",
    listedAt: NOW,
  });
  // A confirmed only its own rows; B is still on its way.
  assert.equal(aDone.list?.items[0].unread, true);
  assert.equal(aDone.pending.allUpTo, later);

  const bRefused = inboxReducer(aDone, {
    type: "allReadFailed",
    orgId: "org-a",
    listedAt: later,
    message: ALL_FAILED,
  });
  // The newer row, which the server never marked, shows unread again.
  assert.deepEqual(unreadFlags(bRefused), [true, false, false]);
  assert.equal(shown(bRefused)?.unreadCount, 1);
});

test("a refused mark all shows the rows unread again without a re-read", () => {
  const marking = inboxReducer(LOADED_A, {
    type: "allRead",
    orgId: "org-a",
    listedAt: NOW,
  });
  assert.deepEqual(unreadFlags(marking), [false, false]);
  assert.equal(shown(marking)?.unreadCount, 0);

  // The mark fails, and so does every read of the list after it.
  const refused = [
    {
      type: "allReadFailed",
      orgId: "org-a",
      listedAt: NOW,
      message: ALL_FAILED,
    } as const,
    {
      type: "failed",
      orgId: "org-a",
      cursor: null,
      message: "offline",
    } as const,
  ].reduce<InboxState>(inboxReducer, marking);
  assert.deepEqual(unreadFlags(refused), [true, true]);
  assert.equal(shown(refused)?.unreadCount, 5);

  // The mark's own error names the mark to send again.
  const markError = inboxReducer(marking, {
    type: "allReadFailed",
    orgId: "org-a",
    listedAt: NOW,
    message: ALL_FAILED,
  }).error;
  assert.deepEqual(markError, {
    message: ALL_FAILED,
    retry: { kind: "markAll" },
  });
});

test("a confirmed mark all keeps the rows read, also when the re-read fails", () => {
  const done = run(
    { type: "opened", orgId: "org-a" },
    { type: "page", orgId: "org-a", cursor: null, page: page(["n1", "n2"]) },
    { type: "allRead", orgId: "org-a", listedAt: NOW },
    { type: "allReadDone", orgId: "org-a", listedAt: NOW },
    { type: "failed", orgId: "org-a", cursor: null, message: "offline" }
  );
  assert.deepEqual(unreadFlags(done), [false, false]);
  assert.equal(shown(done)?.unreadCount, 0);
  assert.equal(done.pending.allUpTo, null);
});

test("mark all leaves a row that arrived after its cutoff unread", () => {
  // Mark all is sent with the list's cutoff; a refresh then brings in a row
  // created after it, which the server will not mark.
  const newer: NotificationItem = {
    ...row("n0"),
    createdAt: new Date(NOW + 1000).toISOString(),
  };
  const refreshed: NotificationsResponse = {
    ...page(["n1", "n2"]),
    items: [newer, row("n1"), row("n2")],
    unreadCount: 3,
  };
  const marking = [
    { type: "allRead", orgId: "org-a", listedAt: NOW } as const,
    { type: "page", orgId: "org-a", cursor: null, page: refreshed } as const,
  ].reduce<InboxState>(inboxReducer, LOADED_A);
  // Ahead of the server, only the rows up to the cutoff show read.
  assert.deepEqual(unreadFlags(marking), [true, false, false]);
  assert.equal(shown(marking)?.unreadCount, 1);

  // The server's yes changes the same rows, also when no re-read follows.
  const done = inboxReducer(marking, {
    type: "allReadDone",
    orgId: "org-a",
    listedAt: NOW,
  });
  assert.deepEqual(unreadFlags(done), [true, false, false]);
  assert.equal(shown(done)?.unreadCount, 1);
  assert.equal(done.list?.items[0].unread, true);
});

test("an older page adds rows and leaves the count to the marks made since", () => {
  // The page after n2 is asked for while the count is 5, then n1 is marked
  // read and confirmed before the page lands with its earlier count.
  const marked = [
    { type: "read", orgId: "org-a", id: "n1" } as const,
    { type: "readDone", orgId: "org-a", id: "n1" } as const,
  ].reduce<InboxState>(inboxReducer, LOADED_A);
  assert.equal(shown(marked)?.unreadCount, 4);

  const late = inboxReducer(marked, {
    type: "page",
    orgId: "org-a",
    cursor: "n2",
    page: { ...page(["n3"], false), unreadCount: 5 },
  });
  assert.deepEqual(ids(late), ["n1", "n2", "n3"]);
  assert.equal(shown(late)?.unreadCount, 4);
  assert.deepEqual(unreadFlags(late), [false, true, true]);

  // With no mark in between the page appends just the same.
  const plain = inboxReducer(LOADED_A, {
    type: "page",
    orgId: "org-a",
    cursor: "n2",
    page: page(["n3"], false),
  });
  assert.deepEqual(ids(plain), ["n1", "n2", "n3"]);
  assert.equal(shown(plain)?.unreadCount, 5);
});

test("a refusal that lands after the row was read another way changes nothing", () => {
  // n1's own mark is still on its way when mark all succeeds and the list
  // is read again, with both rows read on the server.
  const allRead: NotificationsResponse = {
    ...page(["n1", "n2"]),
    items: [row("n1", false), row("n2", false)],
    unreadCount: 0,
  };
  const superseded = [
    { type: "read", orgId: "org-a", id: "n1" } as const,
    { type: "allRead", orgId: "org-a", listedAt: NOW } as const,
    { type: "allReadDone", orgId: "org-a", listedAt: NOW } as const,
    { type: "page", orgId: "org-a", cursor: null, page: allRead } as const,
  ].reduce<InboxState>(inboxReducer, LOADED_A);

  const late = inboxReducer(superseded, {
    type: "readFailed",
    orgId: "org-a",
    id: "n1",
    message: READ_FAILED,
  });
  assert.deepEqual(unreadFlags(late), [false, false]);
  assert.equal(shown(late)?.unreadCount, 0);
  // Nothing is left to send again.
  assert.equal(late.error, null);
  assert.deepEqual(late.pending.readIds, []);
});

test("a re-read that lands while a mark is on its way keeps the row read", () => {
  const reread = [
    { type: "read", orgId: "org-a", id: "n1" } as const,
    {
      type: "page",
      orgId: "org-a",
      cursor: null,
      page: page(["n1", "n2"]),
    } as const,
  ].reduce<InboxState>(inboxReducer, LOADED_A);
  assert.deepEqual(unreadFlags(reread), [false, true]);
  assert.equal(shown(reread)?.unreadCount, 4);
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
