/**
 * Tests for reading the booking activity and inbox answers. The inputs are the
 * samples in `./api/contracts/mentions.json`, which the webapp's route tests
 * check the routes emit, so a payload change on either side fails a test.
 *
 * @see ./booking-activity-view.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  readBookingActivity,
  readBookingComment,
  readMarked,
  readMentionCandidates,
  readNotifications,
  readOpenNotification,
  readUnreadCount,
} from "./api/mention-payloads";
import {
  activityLoadReducer,
  commentSegments,
  notificationRowText,
  toActivityRows,
  UNKNOWN_AUTHOR_TEXT,
  unreadBadgeText,
} from "./booking-activity-view";
import { filterMentionOptions } from "./mentions";

/**
 * The samples, read through the same readers the API calls use, so no type
 * is claimed for the JSON.
 */
const raw: unknown = JSON.parse(
  readFileSync(join(__dirname, "api", "contracts", "mentions.json"), "utf8")
);
assert.ok(typeof raw === "object" && raw !== null);
const all: Record<string, unknown> = { ...raw };

/** A sample read by its reader; the test fails when it does not read. */
function sample<T>(name: string, read: (body: unknown) => T | null): T {
  const value = read(all[name]);
  assert.ok(value !== null, `${name} does not read`);
  return value;
}

const contract = {
  bookingActivity: sample("bookingActivity", readBookingActivity),
  bookingComment: sample("bookingComment", readBookingComment),
  mentionCandidates: sample("mentionCandidates", readMentionCandidates),
  mentionCandidatesNoGroups: sample(
    "mentionCandidatesNoGroups",
    readMentionCandidates
  ),
  notifications: sample("notifications", readNotifications),
  notificationOpen: sample("notificationOpen", readOpenNotification),
  notificationsMarked: sample("notificationsMarked", readMarked),
  unreadCount: sample("unreadCount", readUnreadCount),
  markRecordRead: sample("markRecordRead", readMarked),
};

test("the activity answer reads as rows with each author's display name", () => {
  assert.deepEqual(
    toActivityRows(contract.bookingActivity).map(
      ({ id, isUpdate, authorName }) => ({ id, isUpdate, authorName })
    ),
    [
      { id: "note-2", isUpdate: false, authorName: "ZZ Author" },
      { id: "note-1", isUpdate: true, authorName: "System" },
    ]
  );
});

test("a comment whose author is gone is not signed by the system", () => {
  const [comment] = contract.bookingActivity.notes;
  assert.equal(comment.type, "COMMENT");
  const rows = toActivityRows({
    ...contract.bookingActivity,
    notes: [{ ...comment, user: null }],
  });
  assert.equal(rows[0].authorName, UNKNOWN_AUTHOR_TEXT);
  assert.notEqual(rows[0].authorName, "System");
});

test("a picker answer with no group to offer lists its people", () => {
  assert.deepEqual(contract.mentionCandidatesNoGroups.groups, []);
  assert.deepEqual(
    filterMentionOptions(contract.mentionCandidatesNoGroups, "").map(
      ({ id }) => id
    ),
    ["user-2"]
  );
});

test("the picker answer feeds the picker, the group first", () => {
  assert.deepEqual(
    filterMentionOptions(contract.mentionCandidates, "").map(({ id }) => id),
    ["group:admins", "user-2"]
  );
});

test("an inbox row reads like the web inbox row", () => {
  const [item] = contract.notifications.items;
  assert.deepEqual(notificationRowText(item), {
    actor: "ZZ Author",
    target: "you",
    bookingName: "ZZ Camera kit",
    sentence: "Unread: ZZ Author mentioned you on ZZ Camera kit",
    excerpt: "Can you check this, @ZZ Reader?",
  });
  assert.equal(
    notificationRowText({
      ...item,
      unread: false,
      groupName: "Admins",
    }).sentence,
    "ZZ Author mentioned Admins on ZZ Camera kit"
  );
  // A booking the reader can no longer open: no name, group or excerpt.
  assert.deepEqual(
    notificationRowText({
      ...item,
      groupName: null,
      booking: null,
      excerpt: null,
    }),
    {
      actor: "ZZ Author",
      target: "you",
      bookingName: null,
      sentence:
        "Unread: ZZ Author mentioned you on a booking you can no longer open",
      excerpt: null,
    }
  );
});

test("the count answers carry the numbers the screens read", () => {
  assert.equal(contract.notifications.unreadCount, 1);
  assert.equal(contract.notifications.nextCursor, null);
  assert.equal(unreadBadgeText(contract.unreadCount.unreadCount), "1");
  assert.equal(contract.notificationOpen.bookingId, "booking-1");
  assert.equal(typeof contract.notificationsMarked.marked, "number");
  assert.equal(typeof contract.markRecordRead.marked, "number");
  assert.equal(typeof contract.bookingComment.note.id, "string");
});

test("the badge shows nothing for zero and caps at 99+", () => {
  assert.equal(unreadBadgeText(0), null);
  assert.equal(unreadBadgeText(7), "7");
  assert.equal(unreadBadgeText(250), "99+");
});

test("a failed refresh keeps the loaded activity and shows the error over it", () => {
  const loaded = activityLoadReducer(
    { kind: "loading" },
    { type: "loaded", activity: contract.bookingActivity }
  );
  const failed = activityLoadReducer(loaded, {
    type: "failed",
    message: "Network request failed",
  });
  assert.deepEqual(failed, {
    kind: "loaded",
    activity: contract.bookingActivity,
    refreshError: "Network request failed",
  });
  // A retry while loaded keeps it on screen; the next answer clears the error.
  assert.equal(activityLoadReducer(failed, { type: "retry" }), failed);
  assert.deepEqual(
    activityLoadReducer(failed, {
      type: "loaded",
      activity: contract.bookingActivity,
    }),
    { kind: "loaded", activity: contract.bookingActivity, refreshError: null }
  );
});

test("a failed first load shows the error, and a retry loads again", () => {
  const failed = activityLoadReducer(
    { kind: "loading" },
    { type: "failed", message: "Not found" }
  );
  assert.deepEqual(failed, { kind: "failed", message: "Not found" });
  assert.deepEqual(activityLoadReducer(failed, { type: "retry" }), {
    kind: "loading",
  });
});

test("a comment shows the server's runs: mentions set apart, a typed placeholder as typed", () => {
  const [comment] = toActivityRows(contract.bookingActivity);
  assert.ok(comment.runs);
  const runs = commentSegments(comment.runs);
  assert.deepEqual(
    runs.filter((run) => run.type === "mention"),
    [
      { type: "mention", text: "@ZZ Reader" },
      { type: "mention", text: "@Admins" },
    ]
  );
  assert.equal(
    runs.map((run) => run.text).join(""),
    "Can you check this, @ZZ Reader? Typed: @[0]. Also @Admins"
  );
});

test("a URL typed in a comment stays tappable", () => {
  assert.deepEqual(
    commentSegments([
      { type: "mention", text: "@Sam" },
      { type: "text", text: " see https://example.com/x" },
    ]),
    [
      { type: "mention", text: "@Sam" },
      { type: "text", text: " see " },
      {
        type: "link",
        text: "https://example.com/x",
        url: "https://example.com/x",
      },
    ]
  );
});

test("a system note has no runs and is read from its Markdoc", () => {
  const [, update] = toActivityRows(contract.bookingActivity);
  assert.equal(update.runs, null);
  assert.equal(update.content, "Booking was reserved");
});
