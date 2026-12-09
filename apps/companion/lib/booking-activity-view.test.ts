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
  mentionWords,
  notificationRowText,
  toActivityRows,
  unreadBadgeText,
} from "./booking-activity-view";
import { filterMentionOptions } from "./mentions";
import { markdocToPlainText, markdocToSegments } from "./note-plain-text";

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
  notifications: sample("notifications", readNotifications),
  notificationOpen: sample("notificationOpen", readOpenNotification),
  notificationsMarked: sample("notificationsMarked", readMarked),
  unreadCount: sample("unreadCount", readUnreadCount),
  markRecordRead: sample("markRecordRead", readMarked),
};

const format = {
  date: (iso: string) => iso,
  status: (status: string) => status,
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

test("a comment's mention tags read as names from the same answer", () => {
  const [comment] = contract.bookingActivity.notes;
  assert.equal(
    markdocToPlainText(comment.content, {
      ...format,
      mention: mentionWords(contract.bookingActivity),
    }),
    "Can you check this, @ZZ Reader? Also @Admins"
  );
});

test("a mention followed straight on by a word keeps a space before it", () => {
  assert.equal(
    markdocToPlainText(
      'Hi {% mention id="user-2" /%}can you, {% mention group="admins" /%}.',
      {
        ...format,
        mention: mentionWords(contract.bookingActivity),
      }
    ),
    "Hi @ZZ Reader can you, @Admins."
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

test("a comment's mentions come out as mention runs, set apart from the text", () => {
  const [comment] = contract.bookingActivity.notes;
  const runs = markdocToSegments(
    comment.content,
    { ...format, mention: mentionWords(contract.bookingActivity) },
    "https://app.example.com",
    { allowExternalLinks: true }
  );
  assert.deepEqual(
    runs.filter((run) => run.type === "mention"),
    [
      { type: "mention", text: "@ZZ Reader" },
      { type: "mention", text: "@Admins" },
    ]
  );
  assert.equal(
    runs.map((run) => run.text).join(""),
    "Can you check this, @ZZ Reader? Also @Admins"
  );
});
