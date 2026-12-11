/**
 * Tests for the comment box's state.
 *
 * @see ./comment-composer.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  composerQuery,
  composerReducer,
  composerSubmission,
  EMPTY_COMPOSER,
  type ComposerAction,
  type ComposerState,
} from "./comment-composer";

/** Runs the actions from an empty box. */
function run(...actions: ComposerAction[]): ComposerState {
  return actions.reduce(composerReducer, EMPTY_COMPOSER);
}

/** Types text at the end, with the cursor following it. */
function type(state: ComposerState, typed: string): ComposerState {
  const text = state.text + typed;
  return composerReducer(composerReducer(state, { type: "change", text }), {
    type: "select",
    selection: { start: text.length, end: text.length },
  });
}

const SAM = { id: "u-sam", name: "Sam Lee" };

test("a pick puts the name in, moves the cursor after it and closes the picker", () => {
  let state = type(EMPTY_COMPOSER, "  Hi @sa");
  assert.ok(composerQuery(state));
  state = composerReducer(state, { type: "pick", option: SAM });
  assert.equal(state.text, "  Hi @Sam Lee ");
  assert.deepEqual(state.forcedSelection, { start: 14, end: 14 });
  assert.equal(composerQuery(state), null);
  state = type(state, "please");
  assert.equal(composerQuery(state), null);
});

test("the body is built before trimming, so leading spaces never shift a pick", () => {
  let state = type(EMPTY_COMPOSER, "  Hi @sa");
  state = composerReducer(state, { type: "pick", option: SAM });
  state = type(state, "please  ");
  assert.deepEqual(composerSubmission(state), {
    content: "Hi @[0] please",
    mentions: ["u-sam"],
  });
});

test("a box with only spaces sends nothing, and sending empties it", () => {
  assert.equal(composerSubmission(type(EMPTY_COMPOSER, "   ")), null);
  assert.deepEqual(
    composerReducer(type(EMPTY_COMPOSER, "hi"), { type: "sent", text: "hi" }),
    EMPTY_COMPOSER
  );
});

test("after a send the box holds only what was typed since, never the sent text", () => {
  // "hi" was sent; " there" was typed before the server answered.
  const typedOn = type(type(EMPTY_COMPOSER, "hi"), " there");
  const after = composerReducer(typedOn, { type: "sent", text: "hi" });
  assert.equal(after.text, " there");
  // Sending again posts the new words alone.
  assert.deepEqual(composerSubmission(after), {
    content: "there",
    mentions: [],
  });
  // The cursor follows the text that stayed.
  assert.deepEqual(after.forcedSelection, { start: 6, end: 6 });
});

test("the sent comment's mentions go with it, and one picked since stays", () => {
  let state = type(EMPTY_COMPOSER, "Hi @sa");
  state = composerReducer(state, { type: "pick", option: SAM });
  const sentText = state.text;
  // While it sends: more words and a second mention.
  state = type(state, "and @sa");
  state = composerReducer(state, {
    type: "pick",
    option: { id: "u-sam-2", name: SAM.name },
  });
  const after = composerReducer(state, { type: "sent", text: sentText });
  assert.equal(after.text, `and @${SAM.name} `);
  // Only the mention picked since is sent, so nobody is told twice.
  assert.deepEqual(composerSubmission(after), {
    content: "and @[0]",
    mentions: ["u-sam-2"],
  });
});

test("text typed in front of or inside the sent text stays on its own", () => {
  const sent = type(EMPTY_COMPOSER, "hello world");
  const inFront = composerReducer(sent, {
    type: "change",
    text: "PS hello world",
  });
  assert.equal(
    composerReducer(inFront, { type: "sent", text: "hello world" }).text,
    "PS "
  );
  // Deleting part of the sent text adds nothing to send.
  const shorter = composerReducer(sent, { type: "change", text: "hello" });
  assert.deepEqual(
    composerReducer(shorter, { type: "sent", text: "hello world" }),
    EMPTY_COMPOSER
  );
});

test("a draft written over the sent text stays whole", () => {
  // While "Can you check camera?" sends, the box is cleared and a new
  // question typed that shares its first words.
  const sent = type(EMPTY_COMPOSER, "Can you check camera?");
  const cleared = composerReducer(sent, { type: "change", text: "" });
  const rewritten = type(cleared, "Can you check tripod?");
  const after = composerReducer(rewritten, {
    type: "sent",
    text: "Can you check camera?",
  });
  assert.equal(after.text, "Can you check tripod?");
  assert.deepEqual(composerSubmission(after), {
    content: "Can you check tripod?",
    mentions: [],
  });
});

test("deleting one of two identical names keeps the other one's person", () => {
  const SAM_2 = { id: "u-sam-2", name: SAM.name };
  let state = type(EMPTY_COMPOSER, "@sa");
  state = composerReducer(state, { type: "pick", option: SAM });
  state = type(state, "@sa");
  state = composerReducer(state, { type: "pick", option: SAM_2 });
  const both = state.text;
  const one = `@${SAM.name} `;
  assert.equal(both, one + one);

  // Select the first name and delete it: the second person stays.
  const firstGone = composerReducer(
    composerReducer(state, {
      type: "select",
      selection: { start: 0, end: one.length },
    }),
    { type: "change", text: one }
  );
  assert.deepEqual(composerSubmission(firstGone)?.mentions, ["u-sam-2"]);

  // Select the last name and delete it: the same text, the first person.
  const lastGone = composerReducer(
    composerReducer(state, {
      type: "select",
      selection: { start: one.length, end: both.length },
    }),
    { type: "change", text: one }
  );
  assert.deepEqual(composerSubmission(lastGone)?.mentions, [SAM.id]);
});

test("a pick with no @ being typed changes nothing", () => {
  const state = run({ type: "change", text: "hello" });
  assert.equal(composerReducer(state, { type: "pick", option: SAM }), state);
});
