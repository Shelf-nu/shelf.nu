/**
 * Pure helpers of the editor's "@" mention picker: reading the query out of
 * the text before the caret, filtering who is offered, and reading the picker
 * route's answer. No React and no ProseMirror view, so they are tested on
 * their own.
 *
 * @see {@link file://./hooks/use-mention-menu.ts} the hook that uses them
 * @see {@link file://./mention-helpers.test.ts}
 */
import { MAX_MENTIONS_PER_NOTE } from "~/utils/mention-markdoc";
import type { MentionCandidate } from "./types";

/** The most entries the menu lists at once. Typing narrows the rest down. */
export const MENTION_MENU_SIZE = 8;

/** The longest query the picker follows; a longer run of text is not a name. */
const MAX_QUERY_LENGTH = 40;

/**
 * Stands in for an inline chip or other leaf node when the text before the
 * caret is read, so a chip counts as a boundary and never as query text.
 */
export const LEAF_PLACEHOLDER = "￼";

/**
 * Reads the mention query at the end of the text before the caret.
 *
 * An "@" opens the picker only at the start of the text or after a space, a
 * chip or an opening bracket, so an email address typed by hand does not. The
 * query runs from the "@" to the caret.
 *
 * A query of one word always opens the picker. A query that holds a space
 * opens it only while `matchesSomeone` says the typed text still names
 * someone, so a full name ("@sam example") keeps narrowing the list while an
 * "@word" followed by the rest of a sentence closes it at the first space
 * that stops matching.
 *
 * @param textBefore - The text of the caret's block up to the caret, with
 *   {@link LEAF_PLACEHOLDER} for each leaf node
 * @param matchesSomeone - Whether a query that holds a space still matches
 *   at least one entry the picker would list. Left out, a space ends the
 *   query
 * @returns The query (possibly empty), or null when no picker should be open
 */
export function readMentionQuery(
  textBefore: string,
  matchesSomeone: (query: string) => boolean = () => false
): string | null {
  const at = textBefore.lastIndexOf("@");
  if (at === -1) return null;

  const before = at === 0 ? "" : textBefore[at - 1];
  if (before && !/[\s([]/.test(before) && before !== LEAF_PLACEHOLDER) {
    return null;
  }

  const query = textBefore.slice(at + 1);
  if (query.length > MAX_QUERY_LENGTH) return null;
  if (query.includes(LEAF_PLACEHOLDER)) return null;
  if (/\s/.test(query) && (/^\s/.test(query) || !matchesSomeone(query))) {
    return null;
  }
  return query;
}

/**
 * How well a name matches a query, both lowercased with single spaces.
 *
 * A one-word query matches a name with a word that starts with it, or
 * failing that a name that holds it anywhere. A query that holds a space is
 * a phrase: the name must hold all of it, in order. Its trailing space
 * counts, so "sam " matches "Sam Example" and not a person named only "Sam":
 * the text typed after a complete name is the rest of the sentence.
 *
 * @param name - The entry's display name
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

/** Lowercases and collapses every run of whitespace to one space. */
const normalizeForMatch = (text: string) =>
  text.toLocaleLowerCase().replace(/\s+/g, " ");

/**
 * The people and groups the menu lists for a query.
 *
 * Names are matched by {@link matchMentionName}, ignoring case; word-start
 * matches come first. Once a comment mentions {@link MAX_MENTIONS_PER_NOTE}
 * different people and groups (a group counts as one), only those are
 * offered, because the server leaves any further one as plain text.
 *
 * @param args.candidates - Everyone and every group the author may mention
 * @param args.query - The text typed after "@", spaces included
 * @param args.mentionedUserIds - Who the comment already mentions (user ids
 *   and `group:admins`)
 * @returns At most {@link MENTION_MENU_SIZE} entries, best match first
 */
export function filterMentionCandidates({
  candidates,
  query,
  mentionedUserIds,
}: {
  candidates: readonly MentionCandidate[];
  query: string;
  mentionedUserIds: readonly string[];
}): MentionCandidate[] {
  const mentioned = new Set(mentionedUserIds);
  const atLimit = mentioned.size >= MAX_MENTIONS_PER_NOTE;
  const needle = normalizeForMatch(query).trimStart();

  const wordStart: MentionCandidate[] = [];
  const anywhere: MentionCandidate[] = [];
  for (const candidate of candidates) {
    if (atLimit && !mentioned.has(candidate.id)) continue;
    const match = matchMentionName(
      normalizeForMatch(candidate.name).trim(),
      needle
    );
    if (match === "wordStart") wordStart.push(candidate);
    else if (match === "anywhere") anywhere.push(candidate);
  }
  return [...wordStart, ...anywhere].slice(0, MENTION_MENU_SIZE);
}

/**
 * Reads the picker route's answer: the people, then the groups. The body is
 * whatever the server sent (an error answer has neither), so every entry is
 * checked instead of trusted.
 *
 * @param body - The parsed JSON body
 * @returns The offered people and groups; empty when the body is not the
 *   expected shape
 */
export function readMentionCandidates(body: unknown): MentionCandidate[] {
  if (typeof body !== "object" || body === null) return [];
  const { users, groups } = body as { users?: unknown; groups?: unknown };
  const people = readEntries(users).map(({ id, name }) => ({ id, name }));
  const named = readEntries(groups).flatMap((group) =>
    typeof group.description === "string"
      ? [{ id: group.id, name: group.name, description: group.description }]
      : []
  );
  return [...people, ...named];
}

/** The entries of a list that carry a non-empty string id and name. */
function readEntries(
  list: unknown
): { id: string; name: string; description?: unknown }[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return [];
    const { id, name, description } = entry as {
      id?: unknown;
      name?: unknown;
      description?: unknown;
    };
    return typeof id === "string" && typeof name === "string" && id && name
      ? [{ id, name, description }]
      : [];
  });
}

/**
 * What a screen reader is told about the open menu.
 *
 * @param args.open - Whether the menu is open
 * @param args.loading - Whether the list of people is still loading
 * @param args.options - The people listed
 * @param args.index - The highlighted option
 * @returns One sentence, or an empty string when the menu is closed
 */
export function describeMentionMenu({
  open,
  loading,
  options,
  index,
}: {
  open: boolean;
  loading: boolean;
  options: readonly MentionCandidate[];
  index: number;
}): string {
  if (!open) return "";
  if (loading) return "Loading people.";
  if (options.length === 0) return "No one to mention matches.";
  const current = options[index] ?? options[0];
  // "Suggestions": the list holds people and groups.
  const count =
    options.length === 1 ? "1 suggestion" : `${options.length} suggestions`;
  const label = current.description
    ? `${current.name}, ${current.description}`
    : current.name;
  return `${count}. ${label}, ${index + 1} of ${options.length}.`;
}
