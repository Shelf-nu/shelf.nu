/**
 * Tests for telling a server with the mention routes from one without.
 *
 * @see ./mentions-support.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  knownMentionsSupport,
  mentionsSupportFromAnswer,
  pushCategoriesOnServer,
  rememberMentionsSupport,
  subscribeMentionsSupport,
} from "./mentions-support";

test("a kept answer reaches every listening screen, and a failed ask none", () => {
  const server = "https://listen.example.com";
  let heard = 0;
  const stop = subscribeMentionsSupport(() => {
    heard += 1;
  });
  // A request that failed says nothing: nobody is told, nothing is kept.
  rememberMentionsSupport(server, "unknown");
  assert.equal(heard, 0);
  rememberMentionsSupport(server, "supported");
  assert.equal(heard, 1);
  assert.equal(knownMentionsSupport(server), "supported");
  // The same answer again is no change, and a later failure does not undo it.
  rememberMentionsSupport(server, "supported");
  rememberMentionsSupport(server, "unknown");
  assert.equal(heard, 1);
  assert.equal(knownMentionsSupport(server), "supported");
  stop();
  rememberMentionsSupport(server, "unsupported");
  assert.equal(heard, 1);
});

test("an older server's 404 means no mentions; a count means mentions", () => {
  assert.equal(
    mentionsSupportFromAnswer({ data: null, status: 404 }),
    "unsupported"
  );
  assert.equal(
    mentionsSupportFromAnswer({ data: { unreadCount: 0 }, status: 200 }),
    "supported"
  );
  // No answer, or another error, says nothing about the route.
  assert.equal(mentionsSupportFromAnswer({ data: null }), "unknown");
  assert.equal(
    mentionsSupportFromAnswer({ data: null, status: 500 }),
    "unknown"
  );
});

test("the answer is kept per server, and an unknown answer is asked again", () => {
  const old = "https://old.example.com";
  const cloud = "https://new.example.com";
  rememberMentionsSupport(old, "unknown");
  assert.equal(knownMentionsSupport(old), "unknown");
  rememberMentionsSupport(old, "unsupported");
  rememberMentionsSupport(cloud, "supported");
  assert.equal(knownMentionsSupport(old), "unsupported");
  assert.equal(knownMentionsSupport(cloud), "supported");
});

test("an older server's switches show no Mentions row", () => {
  // What a server without mentions answers for the switches.
  const older = {
    pushEnabled: true,
    bookings: true,
    audits: false,
    stockAndReminders: true,
  };
  assert.deepEqual(pushCategoriesOnServer(older), [
    "bookings",
    "audits",
    "stockAndReminders",
  ]);
  assert.deepEqual(pushCategoriesOnServer({ ...older, mentions: false }), [
    "bookings",
    "audits",
    "stockAndReminders",
    "mentions",
  ]);
});
