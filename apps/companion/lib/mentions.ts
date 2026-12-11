/**
 * Mentions in a booking comment written on the phone: finding the "@" being
 * typed, filtering the picker, inserting a pick, and turning the typed text
 * into what the server's comment route takes.
 *
 * The phone's comment box is plain text. A pick is inserted as `@Name ` and
 * remembered with its id and where it starts, like a chip in the web editor:
 * two people with the same name stay two picks. Every edit moves the picks
 * after it ({@link applyTextEdit}) and drops a pick the edit touched. On send,
 * every pick still in place becomes a numbered placeholder (`@[0]`) and
 * `mentions[n]` the id it stands for, the same pair the web editor submits.
 * The server checks every id against the author's picker, builds the tags
 * itself and notifies; a name the author edited is plain text and notifies
 * nobody.
 *
 * MIRRORS, display and input only (the server decides who is mentioned and
 * who is told):
 * - `MENTION_GROUPS` and the placeholder form: `apps/webapp/app/utils/
 *   mention-markdoc.ts` (`MENTION_GROUPS`, `PLACEHOLDER`).
 * - `MAX_MENTIONS_PER_NOTE`: the same constant there; the server leaves any
 *   further person as plain text.
 * - The picker's match, order and cap rules in {@link filterMentionOptions}:
 *   `filterMentionCandidates` and `matchMentionName` in
 *   `apps/webapp/app/components/editor-v2/mention-helpers.ts`.
 * Extraction target: a pure `packages/*` mentions module (none yet).
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./mentions.test.ts}
 * @see {@link file://../components/bookings/booking-comment-composer.tsx}
 */

/** The groups a comment can mention, by the id the tag stores. */
export const MENTION_GROUPS: Record<string, { name: string }> = {
  admins: { name: "Admins" },
};

/**
 * The most people and groups one comment mentions. The server leaves any
 * further one as plain text, so the picker stops offering new ones there.
 */
export const MAX_MENTIONS_PER_NOTE = 10;

/** The most picker rows shown at once. */
export const MENTION_PICKER_LIMIT = 8;

/** The longest text after "@" still read as a name being typed. */
const MAX_QUERY_LENGTH = 40;

/** One person or group the picker offers, as the server lists them. */
export type MentionOption = {
  /** A user id, or `group:<name>` for a group. */
  id: string;
  name: string;
  /** Set for a group: who it is, in words. */
  description?: string;
};

/**
 * A pick the author made: the id, the label inserted for it, and where its
 * "@" sits in the text.
 */
export type MentionPick = { id: string; label: string; start: number };

/** The "@" being typed: where it starts and the text typed after it. */
export type MentionQuery = { start: number; end: number; query: string };

/**
 * Finds the "@" name being typed at the cursor.
 *
 * The "@" must start the text or follow a space or line break, so an email
 * address never opens the picker, and nothing between it and the cursor may
 * be a line break. Spaces are allowed, because names have them.
 *
 * @param text - The comment text
 * @param cursor - The cursor position (selection end)
 * @returns The query, or null when no "@" name is being typed
 */
export function findMentionQuery(
  text: string,
  cursor: number
): MentionQuery | null {
  const before = text.slice(0, cursor);
  const at = before.lastIndexOf("@");
  if (at === -1) return null;
  if (at > 0 && !/\s/.test(before[at - 1])) return null;
  const query = before.slice(at + 1);
  if (query.length > MAX_QUERY_LENGTH || /[\n\r]/.test(query)) return null;
  // A space right after "@" is a lone "@", not the start of a name.
  if (/^\s/.test(query)) return null;
  return { start: at, end: cursor, query };
}

/**
 * The picker rows for a query: the groups and people whose name matches it
 * ({@link matchMentionName}), case and accents ignored, at most
 * {@link MENTION_PICKER_LIMIT}. Names with a word that starts with the query
 * come first, then names that hold it anywhere; groups lead each of the two.
 *
 * The query keeps its spaces, so a full name ("@sam lee") goes on narrowing
 * the list, and the list empties, which closes the picker, at the first
 * space after which the text names nobody ("@sam can you").
 *
 * Once the comment mentions {@link MAX_MENTIONS_PER_NOTE} different people
 * and groups, only those are offered, as in the web editor.
 *
 * @param options - Everyone the server lets the author mention
 * @param query - The text typed after "@", spaces included
 * @param pickedIds - The ids the comment already mentions
 * @returns The rows to show
 */
export function filterMentionOptions(
  options: { users: MentionOption[]; groups: MentionOption[] },
  query: string,
  pickedIds: readonly string[] = []
): MentionOption[] {
  const picked = new Set(pickedIds);
  const atLimit = picked.size >= MAX_MENTIONS_PER_NOTE;
  // The trailing space stays: it is what tells a name from a sentence.
  const needle = fold(query).trimStart();
  const wordStart: MentionOption[] = [];
  const anywhere: MentionOption[] = [];
  for (const option of [...options.groups, ...options.users]) {
    if (atLimit && !picked.has(option.id)) continue;
    const match = matchMentionName(fold(option.name).trim(), needle);
    if (match === "wordStart") wordStart.push(option);
    else if (match === "anywhere") anywhere.push(option);
  }
  return [...wordStart, ...anywhere].slice(0, MENTION_PICKER_LIMIT);
}

/**
 * How well a name matches a query, both folded ({@link fold}).
 *
 * A one-word query matches a name with a word that starts with it, or
 * failing that a name that holds it anywhere. A query that holds a space is
 * a phrase: the name must hold all of it, in order. Its trailing space
 * counts, so "sam " matches "Sam Lee" and not a person named only "Sam":
 * the text typed after a complete name is the rest of the sentence.
 *
 * MIRROR of `matchMentionName` in
 * `apps/webapp/app/components/editor-v2/mention-helpers.ts`.
 *
 * @param name - The option's name
 * @param needle - The typed query
 * @returns `wordStart` or `anywhere`, or null when the name does not match
 */
function matchMentionName(
  name: string,
  needle: string
): "wordStart" | "anywhere" | null {
  if (!needle) return "wordStart";
  if (needle.includes(" ")) {
    if (name.startsWith(needle) || name.includes(` ${needle}`)) {
      return "wordStart";
    }
  } else if (name.split(" ").some((word) => word.startsWith(needle))) {
    return "wordStart";
  }
  return name.includes(needle) ? "anywhere" : null;
}

/**
 * Lower case without accents and with every run of whitespace as one space,
 * for matching names.
 */
function fold(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/** Where the cursor or selection sits in the text, as the input reports it. */
export type TextCursor = { start: number; end: number };

/**
 * Moves the picks for an edit of the text. The edit is read as one changed
 * stretch (what differs between the common start and the common end); a pick
 * wholly before it stays, a pick wholly after it moves by the change in
 * length, and a pick the stretch touches is dropped: its name was edited.
 *
 * The two texts alone do not always say where the stretch was. Deleting
 * either of two identical names leaves the same text, and so does typing a
 * letter before or after the same letter. When the possible places treat the
 * picks differently, the input's cursor decides. When it cannot, only the
 * picks that every possible place leaves alone are kept, so a pick is never
 * handed to the wrong name: a lost pick is plain text, a wrong one tells the
 * wrong person.
 *
 * @param picks - The picks in the text before the edit
 * @param before - The text before the edit
 * @param after - The text after it
 * @param cursor - The input's last reported cursor or selection. It may be
 *   from before the edit or from after it (the platforms report the two in
 *   different orders), so it only ever chooses between places the texts
 *   allow.
 * @returns The picks still in the text, at their new places
 */
export function applyTextEdit(
  picks: readonly MentionPick[],
  before: string,
  after: string,
  cursor?: TextCursor | null
): MentionPick[] {
  if (before === after) return [...picks];
  const shortest = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < shortest && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < shortest &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const delta = after.length - before.length;

  // The common start and end do not meet: the stretch between them is the
  // edit, and there is one place for it.
  if (prefix + suffix <= shortest) {
    return picksAfterEdit(
      picks,
      prefix,
      before.length - suffix - prefix,
      delta
    );
  }

  // They overlap, so the edit only removed text or only added it, and it can
  // have started anywhere from `first` to `last`.
  const removed = Math.max(0, -delta);
  const first = shortest - suffix;
  const last = prefix;
  const at = (start: number) => picksAfterEdit(picks, start, removed, delta);
  const everywhere = at(first);
  let samePicksEverywhere = true;
  for (
    let start = first + 1;
    start <= last && samePicksEverywhere;
    start += 1
  ) {
    samePicksEverywhere = samePicks(at(start), everywhere);
  }
  if (samePicksEverywhere) return everywhere;

  const hinted = cursorEditStarts(cursor, removed, Math.max(0, delta))
    .filter((start) => start >= first && start <= last)
    .map(at);
  if (
    hinted.length > 0 &&
    hinted.every((result) => samePicks(result, hinted[0]))
  ) {
    return hinted[0];
  }

  // Nothing settles it: keep what no possible place touches.
  return picks.flatMap((pick) => {
    if (pickEnd(pick) <= first) return [pick];
    if (pick.start >= last + removed) {
      return [{ ...pick, start: pick.start + delta }];
    }
    return [];
  });
}

/** Where a pick's inserted `@Label` ends in the text. */
function pickEnd(pick: MentionPick): number {
  return pick.start + 1 + pick.label.length;
}

/**
 * The picks after an edit that replaced `removed` characters from `start`.
 *
 * @param picks - The picks before the edit
 * @param start - Where the replaced stretch starts in the old text
 * @param removed - How many characters of the old text it covers
 * @param delta - The change in the text's length
 * @returns The picks the stretch does not touch, at their new places
 */
function picksAfterEdit(
  picks: readonly MentionPick[],
  start: number,
  removed: number,
  delta: number
): MentionPick[] {
  return picks.flatMap((pick) => {
    if (pickEnd(pick) <= start) return [pick];
    if (pick.start >= start + removed) {
      return [{ ...pick, start: pick.start + delta }];
    }
    return [];
  });
}

/** Whether two results hold the same picks at the same places. */
function samePicks(a: readonly MentionPick[], b: readonly MentionPick[]) {
  return (
    a.length === b.length &&
    a.every((pick, i) => pick.id === b[i].id && pick.start === b[i].start)
  );
}

/**
 * Where an edit that only removed or only added text can have started, going
 * by the input's cursor.
 *
 * A selection (start before end) is from before the edit, and the edit
 * starts where it does. A bare cursor is read every way it can be: the place
 * text was typed or deleted forward from, the place a backspace ended, or
 * the place the cursor landed after typing.
 *
 * @param cursor - The input's last reported cursor or selection
 * @param removed - How many characters the edit removed
 * @param added - How many it added
 * @returns The possible starts, in the old text
 */
function cursorEditStarts(
  cursor: TextCursor | null | undefined,
  removed: number,
  added: number
): number[] {
  if (!cursor) return [];
  if (cursor.start < cursor.end) return [cursor.start];
  return [...new Set([cursor.end, cursor.end - removed, cursor.end - added])];
}

/**
 * Puts a pick in place of the "@" name being typed.
 *
 * @param text - The comment text
 * @param query - The "@" name being typed
 * @param option - The person or group picked
 * @param picks - The picks already in the text
 * @returns The new text, the cursor after the inserted name and its space,
 *   and every pick, the new one included, at its place in the new text
 */
export function insertMention(
  text: string,
  query: MentionQuery,
  option: MentionOption,
  picks: readonly MentionPick[] = []
): { text: string; cursor: number; picks: MentionPick[] } {
  const label = option.name.replace(/\s+/g, " ").trim();
  const inserted = `@${label} `;
  const next = text.slice(0, query.start) + inserted + text.slice(query.end);
  return {
    text: next,
    cursor: query.start + inserted.length,
    picks: [
      ...applyTextEdit(picks, text, next),
      { id: option.id, label, start: query.start },
    ].sort((a, b) => a.start - b.start),
  };
}

/**
 * Whether the "@" being typed is a name already picked: the picker stays
 * closed over it, also while the author types on after it.
 *
 * @param query - The "@" name being typed
 * @param picks - The picks in the text
 * @returns True when a pick starts at the "@"
 */
export function isPickedMention(
  query: MentionQuery,
  picks: readonly MentionPick[]
): boolean {
  return picks.some((pick) => pick.start === query.start);
}

/** What the comment route takes. */
export type CommentSubmission = { content: string; mentions: string[] };

/**
 * Turns the typed text into the comment route's body.
 *
 * Every pick still in place (its `@Label` at its `start`) becomes `@[n]`,
 * with `mentions[n]` its id; the same id reuses its number. A pick whose
 * text was edited away is skipped. An `@[` the author typed is escaped
 * (`@\[`), so it can never act as a placeholder; it shows as typed.
 *
 * @param text - The comment text
 * @param picks - The picks, at their places in `text`
 * @returns The content with placeholders and the ids they stand for
 */
export function buildCommentSubmission(
  text: string,
  picks: readonly MentionPick[]
): CommentSubmission {
  const inPlace = picks
    .filter((pick) => text.startsWith(`@${pick.label}`, pick.start))
    .sort((a, b) => a.start - b.start);

  const mentions: string[] = [];
  const indexOf = (id: string) => {
    const known = mentions.indexOf(id);
    if (known !== -1) return known;
    mentions.push(id);
    return mentions.length - 1;
  };

  let content = "";
  let cursor = 0;
  for (const pick of inPlace) {
    if (pick.start < cursor) continue;
    content += escapePlaceholders(text.slice(cursor, pick.start));
    content += `@[${indexOf(pick.id)}]`;
    cursor = pick.start + 1 + pick.label.length;
  }
  content += escapePlaceholders(text.slice(cursor));

  return { content, mentions };
}

/** Escapes an `@[` the author typed, so the server never reads a placeholder. */
function escapePlaceholders(plain: string): string {
  return plain.replace(/@\[/g, "@\\[");
}
