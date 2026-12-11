/**
 * Tests for writing mentions on the phone: the "@" query, the picker filter,
 * inserting a pick, and the body the comment route takes.
 *
 * @see ./mentions.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyTextEdit,
  buildCommentSubmission,
  filterMentionOptions,
  findMentionQuery,
  insertMention,
  isPickedMention,
  MAX_MENTIONS_PER_NOTE,
  MENTION_PICKER_LIMIT,
  type MentionPick,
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

test("a full name keeps narrowing the picker across its space", () => {
  const ids = (query: string) =>
    filterMentionOptions(OPTIONS, query).map(({ id }) => id);
  assert.deepEqual(ids("sam"), ["u-sam", "u-sammy"]);
  // The space is part of the name being typed: only "Sam Lee" has it.
  assert.deepEqual(ids("sam "), ["u-sam"]);
  assert.deepEqual(ids("Sam  le"), ["u-sam"]);
  assert.deepEqual(ids("josé r"), ["u-jose"]);
  // A phrase can start at any word of the name, not in the middle of one.
  assert.deepEqual(ids("lee"), ["u-sam"]);
});

test("the picker closes at the first space after which nobody is named", () => {
  assert.deepEqual(filterMentionOptions(OPTIONS, "sam can you"), []);
  assert.deepEqual(filterMentionOptions(OPTIONS, "admins please"), []);
  // The whole box state agrees: the "@" is still read, the list is empty.
  const found = findMentionQuery("@sam can", 8);
  assert.ok(found);
  assert.deepEqual(filterMentionOptions(OPTIONS, found.query), []);
});

test("names with a word starting with the query come before the rest", () => {
  const options = {
    users: [
      { id: "u-inside", name: "Rosamund Pike" },
      { id: "u-start", name: "Sam Lee" },
    ],
    groups: [],
  };
  assert.deepEqual(
    filterMentionOptions(options, "sam").map(({ id }) => id),
    ["u-start", "u-inside"]
  );
});

test("a picker answer without groups lists people only", () => {
  const people = { users: OPTIONS.users, groups: [] };
  assert.deepEqual(
    filterMentionOptions(people, "").map(({ id }) => id),
    ["u-sam", "u-sammy", "u-jose"]
  );
  assert.deepEqual(filterMentionOptions(people, "admins"), []);
});

/** Types `typed` at the end of `text`, moving the picks like the box does. */
function typeOn(
  state: { text: string; picks: MentionPick[] },
  typed: string
): { text: string; picks: MentionPick[] } {
  const text = state.text + typed;
  return { text, picks: applyTextEdit(state.picks, state.text, text) };
}

/** Types "@" plus `query`, then picks `option`. */
function pick(
  state: { text: string; picks: MentionPick[] },
  query: string,
  option: { id: string; name: string }
): { text: string; picks: MentionPick[] } {
  const typed = typeOn(state, `@${query}`);
  const found = findMentionQuery(typed.text, typed.text.length);
  assert.ok(found);
  const result = insertMention(typed.text, found, option, typed.picks);
  return { text: result.text, picks: result.picks };
}

test("a pick replaces the typed @ name and leaves the cursor after a space", () => {
  const text = "Hi @sa, please";
  const query = findMentionQuery(text, 6);
  assert.ok(query);
  const result = insertMention(text, query, OPTIONS.users[0]);
  assert.equal(result.text, "Hi @Sam Lee , please");
  assert.equal(result.cursor, 12);
  assert.deepEqual(result.picks, [{ id: "u-sam", label: "Sam Lee", start: 3 }]);
});

test("each pick in place becomes a numbered placeholder with its id", () => {
  let state = { text: "", picks: [] as MentionPick[] };
  state = typeOn(state, "Hi ");
  state = pick(state, "sam l", { id: "u-sam", name: "Sam Lee" });
  state = typeOn(state, "and ");
  state = pick(state, "adm", { id: "group:admins", name: "Admins" });
  state = typeOn(state, ", check ");
  state = pick(state, "sam l", { id: "u-sam", name: "Sam Lee" });
  assert.deepEqual(buildCommentSubmission(state.text, state.picks), {
    content: "Hi @[0] and @[1] , check @[0] ",
    mentions: ["u-sam", "group:admins"],
  });
});

test("two people with the same name stay two mentions, each with its own id", () => {
  let state = { text: "", picks: [] as MentionPick[] };
  state = pick(state, "sam", { id: "u-sam-1", name: "Sam Lee" });
  state = typeOn(state, "and ");
  state = pick(state, "sam", { id: "u-sam-2", name: "Sam Lee" });
  assert.deepEqual(buildCommentSubmission(state.text, state.picks), {
    content: "@[0] and @[1] ",
    mentions: ["u-sam-1", "u-sam-2"],
  });
  // Inserted in the other order, each name keeps the id picked for it.
  let reversed = { text: "and ", picks: [] as MentionPick[] };
  reversed = pick(reversed, "sam", { id: "u-sam-2", name: "Sam Lee" });
  const query = { start: 0, end: 0, query: "" };
  const first = insertMention(
    `@${reversed.text}`,
    { ...query, end: 1 },
    { id: "u-sam-1", name: "Sam Lee" },
    applyTextEdit(reversed.picks, reversed.text, `@${reversed.text}`)
  );
  assert.deepEqual(buildCommentSubmission(first.text, first.picks), {
    content: "@[0] and @[1] ",
    mentions: ["u-sam-1", "u-sam-2"],
  });
});

test("typing before a pick moves it, and editing inside it drops it", () => {
  const state = pick({ text: "", picks: [] }, "sam", {
    id: "u-sam",
    name: "Sam Lee",
  });
  const moved = applyTextEdit(state.picks, state.text, `Hi ${state.text}`);
  assert.deepEqual(moved, [{ id: "u-sam", label: "Sam Lee", start: 3 }]);
  assert.deepEqual(buildCommentSubmission(`Hi ${state.text}`, moved).mentions, [
    "u-sam",
  ]);
  const edited = state.text.replace("Lee", "Le");
  assert.deepEqual(applyTextEdit(state.picks, state.text, edited), []);
  assert.deepEqual(buildCommentSubmission(edited, []), {
    content: "@Sam Le ",
    mentions: [],
  });
});

test("an edit the texts cannot place never keeps the wrong pick", () => {
  const picks: MentionPick[] = [
    { id: "u-sam-1", label: "Sam Lee", start: 0 },
    { id: "u-sam-2", label: "Sam Lee", start: 9 },
  ];
  const both = "@Sam Lee @Sam Lee ";
  const one = "@Sam Lee ";
  // The selection that was deleted says which name went.
  assert.deepEqual(applyTextEdit(picks, both, one, { start: 0, end: 9 }), [
    { id: "u-sam-2", label: "Sam Lee", start: 0 },
  ]);
  assert.deepEqual(applyTextEdit(picks, both, one, { start: 9, end: 18 }), [
    { id: "u-sam-1", label: "Sam Lee", start: 0 },
  ]);
  // So does the cursor a platform reports after the edit, when only one
  // place fits it.
  assert.deepEqual(applyTextEdit(picks, both, one, { start: 0, end: 0 }), [
    { id: "u-sam-2", label: "Sam Lee", start: 0 },
  ]);
  // With nothing to go by, neither pick is kept: plain text mentions nobody.
  assert.deepEqual(applyTextEdit(picks, both, one), []);
  assert.deepEqual(applyTextEdit(picks, both, one, { start: 9, end: 9 }), []);
  // A pick outside every possible place is untouched by the doubt.
  const lead: MentionPick = { id: "u-ana", label: "Ana", start: 0 };
  const moved = picks.map((pick) => ({ ...pick, start: pick.start + 5 }));
  assert.deepEqual(
    applyTextEdit([lead, ...moved], `@Ana ${both}`, `@Ana ${one}`),
    [lead]
  );
});

test("typing a space after a name's own space keeps the pick", () => {
  const state = pick({ text: "", picks: [] }, "sam", {
    id: "u-sam",
    name: "Sam Lee",
  });
  // The new space can sit before or after the old one; the name is clear
  // of both places.
  assert.deepEqual(typeOn(state, " ").picks, state.picks);
});

test("a typed placeholder is escaped, so it can never mention anyone", () => {
  const state = pick({ text: "see @[0] and ", picks: [] }, "sam", {
    id: "u-sammy",
    name: "Sam",
  });
  assert.deepEqual(buildCommentSubmission(state.text, state.picks), {
    content: "see @\\[0] and @[0] ",
    mentions: ["u-sammy"],
  });
});

test("after ten people only those ten are offered, as in the web editor", () => {
  const users = Array.from({ length: 12 }, (_, i) => ({
    id: `u-${i}`,
    name: `Person ${i}`,
  }));
  const options = { users, groups: OPTIONS.groups };
  const nine = users.slice(0, 9).map(({ id }) => id);
  assert.equal(filterMentionOptions(options, "person 1", nine).length, 3);
  const ten = [...nine, "group:admins"];
  assert.equal(MAX_MENTIONS_PER_NOTE, 10);
  assert.deepEqual(
    filterMentionOptions(options, "person", ten).map(({ id }) => id),
    nine.slice(0, MENTION_PICKER_LIMIT)
  );
  assert.deepEqual(filterMentionOptions(options, "person 11", ten), []);
});

test("a picked name keeps the picker closed, also while typing on after it", () => {
  const state = pick({ text: "Hi ", picks: [] }, "sam", {
    id: "u-sam",
    name: "Sam Lee",
  });
  const afterPick = findMentionQuery(state.text, state.text.length);
  assert.ok(afterPick);
  assert.equal(isPickedMention(afterPick, state.picks), true);
  const typedOn = typeOn(state, "please");
  const later = findMentionQuery(typedOn.text, typedOn.text.length);
  assert.ok(later);
  assert.equal(isPickedMention(later, typedOn.picks), true);
  // A name still being typed is not a pick yet.
  const open = findMentionQuery("Hi @Sam L", 9);
  assert.ok(open);
  assert.equal(isPickedMention(open, []), false);
});
