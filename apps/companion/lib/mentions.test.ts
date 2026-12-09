/**
 * Tests for writing mentions on the phone: the "@" query, the picker filter,
 * inserting a pick, and the body the comment route takes.
 *
 * @see ./mentions.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildCommentSubmission,
  filterMentionOptions,
  findMentionQuery,
  insertMention,
  isPickedMention,
  mentionTagText,
  MENTION_PICKER_LIMIT,
} from "./mentions";

const OPTIONS = {
  users: [
    { id: "u-sam", name: "Sam Lee" },
    { id: "u-sammy", name: "Sam" },
    { id: "u-jose", name: "José Ruiz" },
  ],
  groups: [
    {
      id: "group:admins",
      name: "Admins",
      description: "Owners, admins and managers",
    },
  ],
};

test("an @ at the start or after a space opens the picker with what follows it", () => {
  assert.deepEqual(findMentionQuery("@Sa", 3), {
    start: 0,
    end: 3,
    query: "Sa",
  });
  assert.deepEqual(findMentionQuery("Hi @Sam L", 9), {
    start: 3,
    end: 9,
    query: "Sam L",
  });
  assert.deepEqual(findMentionQuery("Hi @", 4), {
    start: 3,
    end: 4,
    query: "",
  });
});

test("an email address, a line break or a lone @ opens nothing", () => {
  assert.equal(findMentionQuery("mail me@example.com", 19), null);
  assert.equal(findMentionQuery("@Sam\nnext", 9), null);
  assert.equal(findMentionQuery("look @ this", 8), null);
  assert.equal(findMentionQuery("no at sign", 5), null);
});

test("the picker matches names ignoring case and accents, groups first", () => {
  assert.deepEqual(
    filterMentionOptions(OPTIONS, "jose").map(({ id }) => id),
    ["u-jose"]
  );
  assert.deepEqual(
    filterMentionOptions(OPTIONS, "").map(({ id }) => id),
    ["group:admins", "u-sam", "u-sammy", "u-jose"]
  );
  const many = {
    users: Array.from({ length: 20 }, (_, i) => ({
      id: `u-${i}`,
      name: `P ${i}`,
    })),
    groups: [],
  };
  assert.equal(filterMentionOptions(many, "").length, MENTION_PICKER_LIMIT);
});

test("a pick replaces the typed @ name and leaves the cursor after a space", () => {
  const text = "Hi @sa, please";
  const query = findMentionQuery(text, 6);
  assert.ok(query);
  const result = insertMention(text, query, OPTIONS.users[0]);
  assert.equal(result.text, "Hi @Sam Lee , please");
  assert.equal(result.cursor, 12);
  assert.deepEqual(result.pick, { id: "u-sam", label: "Sam Lee" });
});

test("each picked name still in the text becomes a numbered placeholder with its id", () => {
  assert.deepEqual(
    buildCommentSubmission("Hi @Sam Lee and @Admins, check @Sam Lee again", [
      { id: "u-sam", label: "Sam Lee" },
      { id: "group:admins", label: "Admins" },
    ]),
    {
      content: "Hi @[0] and @[1], check @[0] again",
      mentions: ["u-sam", "group:admins"],
    }
  );
});

test("the longer of two names is matched first, and a longer word is not a name", () => {
  assert.deepEqual(
    buildCommentSubmission("@Sam Lee and @Sam and @Samuel", [
      { id: "u-sammy", label: "Sam" },
      { id: "u-sam", label: "Sam Lee" },
    ]),
    { content: "@[0] and @[1] and @Samuel", mentions: ["u-sam", "u-sammy"] }
  );
});

test("a pick whose name was edited away mentions nobody", () => {
  assert.deepEqual(
    buildCommentSubmission("Hi @Sa Lee", [{ id: "u-sam", label: "Sam Lee" }]),
    { content: "Hi @Sa Lee", mentions: [] }
  );
});

test("a typed placeholder is escaped, so it can never mention anyone", () => {
  assert.deepEqual(
    buildCommentSubmission("see @[0] and @Sam", [
      { id: "u-sammy", label: "Sam" },
    ]),
    { content: "see @\\[0] and @[0]", mentions: ["u-sammy"] }
  );
});

test("a mention tag reads as the person's current name, a group's name, or a former member", () => {
  const names = { "u-sam": "Sam Lee" };
  assert.equal(mentionTagText({ id: "u-sam" }, names), "@Sam Lee");
  assert.equal(mentionTagText({ id: "u-gone" }, names), "@Former member");
  assert.equal(mentionTagText({ group: "admins" }, names), "@Admins");
  assert.equal(mentionTagText({ group: "everyone" }, names), null);
  assert.equal(mentionTagText({ group: "constructor" }, names), null);
});

test("a picked name keeps the picker closed, also while typing on after it", () => {
  const picks = [{ id: "u-sam", label: "Sam Lee" }];
  const done = "Hi @Sam Lee ";
  const afterPick = findMentionQuery(done, done.length);
  assert.ok(afterPick);
  assert.equal(isPickedMention(done, afterPick, picks), true);
  const typedOn = "Hi @Sam Lee please";
  const later = findMentionQuery(typedOn, typedOn.length);
  assert.ok(later);
  assert.equal(isPickedMention(typedOn, later, picks), true);
  // A name still being typed is not a pick yet.
  const typing = "Hi @Sam L";
  const open = findMentionQuery(typing, typing.length);
  assert.ok(open);
  assert.equal(isPickedMention(typing, open, picks), false);
});
