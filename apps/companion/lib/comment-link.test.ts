/**
 * Tests for reading and building links to one comment on a booking.
 *
 * @see ./comment-link.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bookingActivityHref,
  linkedCommentKey,
  linkedCommentStep,
  readLinkedCommentId,
  readLinkedCommentParam,
} from "./comment-link";

test("the comment a link names is read from its query", () => {
  assert.equal(readLinkedCommentId("comment=note_1&orgId=org_b"), "note_1");
  assert.equal(readLinkedCommentId("orgId=org_b"), null);
  assert.equal(readLinkedCommentId(""), null);
  // Anything that is not a plain record id names nothing.
  assert.equal(readLinkedCommentId("comment=..%2Fsettings"), null);
  assert.equal(readLinkedCommentId("comment="), null);
});

test("the activity screen reads its comment parameter as a plain id only", () => {
  assert.equal(readLinkedCommentParam("note_1"), "note_1");
  assert.equal(readLinkedCommentParam(["note_1", "note_2"]), "note_1");
  assert.equal(readLinkedCommentParam(undefined), null);
  assert.equal(readLinkedCommentParam("a/b"), null);
  assert.equal(readLinkedCommentParam(" "), null);
});

test("the activity route opens at a comment only when one is given", () => {
  assert.equal(
    bookingActivityHref("bk_1", "note_1"),
    "/(tabs)/bookings/activity?id=bk_1&comment=note_1"
  );
  assert.equal(
    bookingActivityHref("bk_1"),
    "/(tabs)/bookings/activity?id=bk_1"
  );
  assert.equal(
    bookingActivityHref("bk_1", null),
    "/(tabs)/bookings/activity?id=bk_1"
  );
});

test("a linked comment is opened at its row once, and a missing one leaves the top", () => {
  const rows = [{ id: "note_3" }, { id: "note_2" }, { id: "note_1" }];

  assert.deepEqual(
    linkedCommentStep({
      rows,
      linkedId: "note_1",
      linkKey: "note_1",
      openedKey: null,
      rowsReadFor: "note_1",
    }),
    { kind: "open", noteId: "note_1", index: 2 }
  );
  // A refresh of the activity never scrolls the reader back.
  assert.deepEqual(
    linkedCommentStep({
      rows,
      linkedId: "note_1",
      linkKey: "note_1",
      openedKey: "note_1",
      rowsReadFor: "note_1",
    }),
    { kind: "none" }
  );
  assert.deepEqual(
    linkedCommentStep({
      rows,
      linkedId: "note_gone",
      linkKey: "note_gone",
      openedKey: null,
      rowsReadFor: "note_gone",
    }),
    { kind: "missing", noteId: "note_gone" }
  );
  assert.deepEqual(
    linkedCommentStep({
      rows,
      linkedId: null,
      linkKey: null,
      openedKey: null,
      rowsReadFor: null,
    }),
    {
      kind: "none",
    }
  );
});

test("a link opened onto a mounted screen waits for the rows read for it", () => {
  // The screen shows the booking as read for note_1 when an inbox row opens
  // it at note_9, a comment written since.
  const stale = [{ id: "note_2" }, { id: "note_1" }];
  const waiting = linkedCommentStep({
    rows: stale,
    linkedId: "note_9",
    linkKey: "note_9",
    openedKey: "note_1",
    rowsReadFor: "note_1",
  });
  // Not "missing": that would close the link before its rows arrive.
  assert.deepEqual(waiting, { kind: "none" });

  // The read for the link lands: the comment is opened.
  assert.deepEqual(
    linkedCommentStep({
      rows: [{ id: "note_9" }, ...stale],
      linkedId: "note_9",
      linkKey: "note_9",
      openedKey: "note_1",
      rowsReadFor: "note_9",
    }),
    { kind: "open", noteId: "note_9", index: 0 }
  );

  // The same holds for a screen first opened without a link.
  assert.deepEqual(
    linkedCommentStep({
      rows: stale,
      linkedId: "note_9",
      linkKey: "note_9",
      openedKey: null,
      rowsReadFor: null,
    }),
    { kind: "none" }
  );
});

test("an inbox tap is its own opening, so the same comment opens again", () => {
  assert.equal(
    bookingActivityHref("bk_1", "note_1", 1700000000000),
    "/(tabs)/bookings/activity?id=bk_1&comment=note_1&opening=1700000000000"
  );
  // No comment, nothing to open again.
  assert.equal(
    bookingActivityHref("bk_1", null, 1700000000000),
    "/(tabs)/bookings/activity?id=bk_1"
  );

  const rows = [{ id: "note_2" }, { id: "note_1" }];
  const first = linkedCommentKey("note_1", "100");
  const second = linkedCommentKey("note_1", "200");
  assert.notEqual(first, second);
  assert.equal(linkedCommentKey(null, "100"), null);
  // A link without the parameter (a push, a tapped URL) keys on the comment.
  assert.equal(linkedCommentKey("note_1", undefined), "note_1");

  // The first tap's opening was handled; the second waits for its own read,
  // then opens the comment again.
  assert.deepEqual(
    linkedCommentStep({
      rows,
      linkedId: "note_1",
      linkKey: second,
      openedKey: first,
      rowsReadFor: first,
    }),
    { kind: "none" }
  );
  assert.deepEqual(
    linkedCommentStep({
      rows,
      linkedId: "note_1",
      linkKey: second,
      openedKey: first,
      rowsReadFor: second,
    }),
    { kind: "open", noteId: "note_1", index: 1 }
  );
  // A refresh after that leaves the reader where they are.
  assert.deepEqual(
    linkedCommentStep({
      rows,
      linkedId: "note_1",
      linkKey: second,
      openedKey: second,
      rowsReadFor: second,
    }),
    { kind: "none" }
  );
});
