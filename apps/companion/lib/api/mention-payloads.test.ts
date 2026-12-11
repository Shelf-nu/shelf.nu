/**
 * The mention and notification answers, read from the samples the webapp's
 * route tests check the routes emit (`./contracts/mentions.json`). The JSON
 * is read as `unknown` and goes through the same readers the API calls use,
 * so a field renamed on either side fails here.
 *
 * @see ./mention-payloads.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  readAnswer,
  readBookingActivity,
  readBookingComment,
  readMarked,
  readMentionCandidates,
  readNotifications,
  readOpenNotification,
  readUnreadCount,
  UNREADABLE_ANSWER,
} from "./mention-payloads";

/** The samples as parsed JSON, with no type claimed. */
function samples(): Record<string, unknown> {
  const parsed: unknown = JSON.parse(
    readFileSync(join(__dirname, "contracts", "mentions.json"), "utf8")
  );
  assert.ok(typeof parsed === "object" && parsed !== null);
  return { ...parsed };
}

/** A deep copy of a sample with one field renamed, at a path. */
function renamed(value: unknown, path: (string | number)[]): unknown {
  const copy: unknown = JSON.parse(JSON.stringify(value));
  let node = copy as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) {
    node = node[key] as Record<string | number, unknown>;
  }
  const last = path[path.length - 1];
  node[`${last}Renamed`] = node[last];
  delete node[last];
  return copy;
}

const READERS = {
  bookingActivity: readBookingActivity,
  bookingComment: readBookingComment,
  mentionCandidates: readMentionCandidates,
  mentionCandidatesNoGroups: readMentionCandidates,
  notifications: readNotifications,
  notificationOpen: readOpenNotification,
  notificationsMarked: readMarked,
  unreadCount: readUnreadCount,
  markRecordRead: readMarked,
} as const;

test("every sample reads back whole through its reader", () => {
  const all = samples();
  for (const [name, read] of Object.entries(READERS)) {
    assert.deepEqual(read(all[name]), all[name], name);
  }
});

test("renaming any field the app reads makes the answer unreadable", () => {
  const all = samples();
  const fields: [keyof typeof READERS, (string | number)[]][] = [
    ["bookingActivity", ["notes"]],
    ["bookingActivity", ["notes", 0, "id"]],
    ["bookingActivity", ["notes", 0, "content"]],
    ["bookingActivity", ["notes", 0, "type"]],
    ["bookingActivity", ["notes", 0, "createdAt"]],
    ["bookingActivity", ["notes", 0, "user"]],
    ["bookingActivity", ["notes", 0, "user", "id"]],
    ["bookingActivity", ["notes", 0, "user", "displayName"]],
    ["bookingActivity", ["notes", 0, "user", "firstName"]],
    ["bookingActivity", ["notes", 0, "user", "lastName"]],
    ["bookingActivity", ["notes", 0, "runs"]],
    ["bookingActivity", ["notes", 0, "runs", 0, "type"]],
    ["bookingActivity", ["notes", 0, "runs", 0, "text"]],
    ["bookingActivity", ["unreadMentions"]],
    ["bookingActivity", ["canComment"]],
    ["bookingComment", ["note", "id"]],
    ["mentionCandidates", ["users"]],
    ["mentionCandidates", ["users", 0, "id"]],
    ["mentionCandidates", ["users", 0, "name"]],
    ["mentionCandidates", ["groups"]],
    ["mentionCandidates", ["groups", 0, "id"]],
    ["mentionCandidates", ["groups", 0, "name"]],
    ["mentionCandidates", ["groups", 0, "description"]],
    ["notifications", ["items"]],
    ["notifications", ["items", 0, "id"]],
    ["notifications", ["items", 0, "unread"]],
    ["notifications", ["items", 0, "createdAt"]],
    ["notifications", ["items", 0, "actorName"]],
    ["notifications", ["items", 0, "groupName"]],
    ["notifications", ["items", 0, "booking"]],
    ["notifications", ["items", 0, "booking", "id"]],
    ["notifications", ["items", 0, "booking", "name"]],
    ["notifications", ["items", 0, "excerpt"]],
    ["notifications", ["perPage"]],
    ["notifications", ["totalItems"]],
    ["notifications", ["nextCursor"]],
    ["notifications", ["unreadCount"]],
    ["notifications", ["listedAt"]],
    ["notificationOpen", ["bookingId"]],
    ["notificationsMarked", ["marked"]],
    ["unreadCount", ["unreadCount"]],
  ];
  for (const [name, path] of fields) {
    const read = READERS[name] as (body: unknown) => unknown;
    assert.equal(
      read(renamed(all[name], path)),
      null,
      `${name}.${path.join(".")}`
    );
  }
});

test("a body the reader refuses becomes an error answer, never a cast", () => {
  assert.deepEqual(
    readAnswer(
      { data: { notes: "nope" }, error: null, status: 200 },
      readBookingActivity
    ),
    { data: null, error: UNREADABLE_ANSWER, status: 200 }
  );
  assert.deepEqual(
    readAnswer(
      { data: null, error: "Not found", status: 404 },
      readBookingActivity
    ),
    { data: null, error: "Not found", status: 404 }
  );
});
