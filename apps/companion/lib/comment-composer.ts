/**
 * State of the booking comment box: the text, the mentions picked in it,
 * the cursor, and the cursor to move to after a pick.
 *
 * The four change together (typing moves picks, a pick rewrites the text and
 * the cursor), so one reducer owns them. Building the body the comment route
 * takes, and the "@" query, read this state through `./mentions.ts`.
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./comment-composer.test.ts}
 * @see {@link file://../components/bookings/booking-comment-composer.tsx}
 */
import {
  applyTextEdit,
  buildCommentSubmission,
  findMentionQuery,
  insertMention,
  isPickedMention,
  type CommentSubmission,
  type MentionOption,
  type MentionPick,
  type MentionQuery,
  type TextCursor,
} from "./mentions";

/** A cursor or selection in the text. */
export type Selection = TextCursor;

/** The comment box's state. */
export type ComposerState = {
  text: string;
  picks: MentionPick[];
  selection: Selection;
  /**
   * The cursor to hand the input once, after a pick. The input owns its
   * cursor otherwise: a selection held as a controlled prop makes typing
   * jump on React Native.
   */
  forcedSelection: Selection | null;
};

/** An empty comment box. */
export const EMPTY_COMPOSER: ComposerState = {
  text: "",
  picks: [],
  selection: { start: 0, end: 0 },
  forcedSelection: null,
};

/** A change to the comment box. */
export type ComposerAction =
  | { type: "change"; text: string }
  | { type: "select"; selection: Selection }
  | { type: "pick"; option: MentionOption }
  /**
   * The comment was saved; `text` is the box's text when it was sent. The
   * box keeps only what was typed since.
   */
  | { type: "sent"; text: string };

/**
 * Applies one change to the comment box.
 *
 * @param state - The current state
 * @param action - What happened
 * @returns The next state
 */
export function composerReducer(
  state: ComposerState,
  action: ComposerAction
): ComposerState {
  switch (action.type) {
    case "change":
      return {
        ...state,
        text: action.text,
        // The cursor settles which of two identical names an edit removed.
        picks: applyTextEdit(
          state.picks,
          state.text,
          action.text,
          state.selection
        ),
      };
    case "select":
      return { ...state, selection: action.selection, forcedSelection: null };
    case "pick": {
      const query = composerQuery(state);
      if (!query) return state;
      const result = insertMention(
        state.text,
        query,
        action.option,
        state.picks
      );
      const cursor = { start: result.cursor, end: result.cursor };
      return {
        text: result.text,
        picks: result.picks,
        selection: cursor,
        forcedSelection: cursor,
      };
    }
    case "sent":
      return typedSinceSend(state, action.text);
  }
}

/**
 * The box after a comment was saved: the sent text goes, and only what was
 * typed (or picked) while the comment was on its way stays, to be sent as
 * its own comment. The sent text never stays, or sending again would post
 * it, and tell everyone it mentions, a second time.
 *
 * The box's text is compared with the sent text:
 * - the sent text is all still there, with text added in it, before it or
 *   after it: only the added stretch stays, with the picks inside it (the
 *   sent comment's picks go with their text);
 * - part of the sent text was deleted and nothing typed: nothing stays;
 * - the sent text was written over (cleared and typed again, or a word
 *   swapped): the box holds a draft of its own, and all of it stays. Words
 *   it shares with the sent comment are part of the new draft, not leftovers.
 *
 * @param state - The box now
 * @param sentText - The box's text when the comment was sent
 * @returns The box holding what is left to send
 */
function typedSinceSend(state: ComposerState, sentText: string): ComposerState {
  const { text } = state;
  if (text === sentText) return EMPTY_COMPOSER;
  const shortest = Math.min(text.length, sentText.length);
  let prefix = 0;
  while (prefix < shortest && text[prefix] === sentText[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < shortest - prefix &&
    text[text.length - 1 - suffix] === sentText[sentText.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const end = text.length - suffix;
  const typed = text.slice(prefix, end);
  if (typed === "") return EMPTY_COMPOSER;
  // Some of the sent text is gone and other text stands in its place: a
  // draft of its own.
  if (prefix + suffix < sentText.length) return state;
  const cursor = { start: typed.length, end: typed.length };
  return {
    text: typed,
    picks: state.picks
      .filter(
        (pick) =>
          pick.start >= prefix && pick.start + 1 + pick.label.length <= end
      )
      .map((pick) => ({ ...pick, start: pick.start - prefix })),
    selection: cursor,
    forcedSelection: cursor,
  };
}

/**
 * The "@" name being typed at the cursor, or null when none is, or when the
 * cursor sits in or after a name already picked.
 *
 * @param state - The comment box's state
 * @returns The query the picker filters by
 */
export function composerQuery(state: ComposerState): MentionQuery | null {
  const found = findMentionQuery(state.text, state.selection.end);
  return found && !isPickedMention(found, state.picks) ? found : null;
}

/**
 * The body to send: the text with a placeholder for each pick, trimmed.
 * Built before trimming, so every pick is read at its own place.
 *
 * @param state - The comment box's state
 * @returns The body, or null when there is nothing to send
 */
export function composerSubmission(
  state: ComposerState
): CommentSubmission | null {
  if (!state.text.trim()) return null;
  const built = buildCommentSubmission(state.text, state.picks);
  return { content: built.content.trim(), mentions: built.mentions };
}
