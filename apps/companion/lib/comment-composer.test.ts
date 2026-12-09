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
    composerReducer(type(EMPTY_COMPOSER, "hi"), { type: "sent" }),
    EMPTY_COMPOSER
  );
});

test("a pick with no @ being typed changes nothing", () => {
  const state = run({ type: "change", text: "hello" });
  assert.equal(composerReducer(state, { type: "pick", option: SAM }), state);
});
