/**
 * Pure helpers of the editor's "@" mention picker: reading the query out of
 * the text before the caret, filtering who is offered, and reading the picker
 * route's answer. No React and no ProseMirror view, so they are tested on
 * their own.
 *
 * @see {@link file://./hooks/use-mention-menu.ts} the hook that uses them
 * @see {@link file://./mention-helpers.test.ts}
 */
import { matchMentionTerms } from "@shelf/labels";
import {
  MAX_MENTIONS_PER_NOTE,
  MENTION_ROLE_PICK_PREFIX,
} from "~/utils/mention-markdoc";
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

/** The secondary line of a role group in the menu. */
export const ROLE_MENTION_DESCRIPTION =
  "Everyone with this role who can see this booking";

/**
 * The people and role groups the menu lists for a query.
 *
 * Each entry is matched on its name and its other terms by
 * `matchMentionTerms` (`@shelf/labels`); word-start matches come first.
 * Every matching role group keeps a row, so a bare "@" shows the roles even
 * when more people match than the menu holds. Once a comment names
 * {@link MAX_MENTIONS_PER_NOTE} different people, no further person is
 * offered, because the server refuses an eleventh. A role already in the
 * comment is not offered again: a comment mentions each role once.
 *
 * @param args.candidates - Everyone and every role the author may mention
 * @param args.query - The text typed after "@", spaces included
 * @param args.mentionedUserIds - What the comment already mentions (user ids
 *   and `role:<role>`)
 * @returns At most {@link MENTION_MENU_SIZE} entries: the best matching
 *   people, then the matching role groups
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
  const people = [...mentioned].filter(
    (id) => !id.startsWith(MENTION_ROLE_PICK_PREFIX)
  );
  const atLimit = people.length >= MAX_MENTIONS_PER_NOTE;

  const wordStart: MentionCandidate[] = [];
  const anywhere: MentionCandidate[] = [];
  for (const candidate of candidates) {
    const isRole = candidate.id.startsWith(MENTION_ROLE_PICK_PREFIX);
    if (isRole && mentioned.has(candidate.id)) continue;
    if (!isRole && atLimit && !mentioned.has(candidate.id)) continue;
    const match = matchMentionTerms(
      [candidate.name, ...(candidate.terms ?? [])],
      query
    );
    if (match === "wordStart") wordStart.push(candidate);
    else if (match === "anywhere") anywhere.push(candidate);
  }
  // Every matching role group keeps its row: there are only a handful, and
  // in a workspace with more people than the menu shows they would otherwise
  // never appear on a bare "@". People fill the rows left, best match first.
  const ranked = [...wordStart, ...anywhere];
  const roles = ranked
    .filter(({ id }) => id.startsWith(MENTION_ROLE_PICK_PREFIX))
    .slice(0, MENTION_MENU_SIZE);
  const peopleRows = ranked
    .filter(({ id }) => !id.startsWith(MENTION_ROLE_PICK_PREFIX))
    .slice(0, MENTION_MENU_SIZE - roles.length);
  return [...peopleRows, ...roles];
}

/**
 * Reads the picker route's answer: the people, then the role groups. The
 * body is whatever the server sent (an error answer has neither), so every
 * entry is checked instead of trusted.
 *
 * @param body - The parsed JSON body
 * @returns The offered people and roles; empty when the body is not the
 *   expected shape
 */
export function readMentionCandidates(body: unknown): MentionCandidate[] {
  if (typeof body !== "object" || body === null) return [];
  const { users, roles } = body as { users?: unknown; roles?: unknown };
  const people = readEntries(users).map(({ id, name, terms }) => ({
    id,
    name,
    terms,
  }));
  const groups = readEntries(roles).flatMap(({ id, name, terms }) =>
    id.startsWith(MENTION_ROLE_PICK_PREFIX)
      ? [{ id, name, terms, description: ROLE_MENTION_DESCRIPTION }]
      : []
  );
  return [...people, ...groups];
}

/** The entries of a list that carry a non-empty string id and name. */
function readEntries(
  list: unknown
): { id: string; name: string; terms: string[] }[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return [];
    const { id, name, terms } = entry as {
      id?: unknown;
      name?: unknown;
      terms?: unknown;
    };
    if (typeof id !== "string" || typeof name !== "string" || !id || !name) {
      return [];
    }
    return [
      {
        id,
        name,
        terms: Array.isArray(terms)
          ? terms.filter((term): term is string => typeof term === "string")
          : [],
      },
    ];
  });
}

/**
 * The line the menu shows when it lists nobody, and what a screen reader is
 * told then. Each says why, so an author never reads "no match" for a list
 * that failed to load, for a comment at its limit, or for a booking where
 * they may mention no one.
 *
 * @param args.loading - The list is still loading
 * @param args.failed - The list could not be loaded
 * @param args.offered - How many people and groups the author may mention
 *   here at all
 * @param args.atLimit - The comment already names the most people it can
 * @returns One sentence
 */
export function mentionMenuEmptyText({
  loading,
  failed,
  offered,
  atLimit,
}: {
  loading: boolean;
  failed: boolean;
  offered: number;
  atLimit: boolean;
}): string {
  if (loading) return "Loading who you can mention.";
  if (failed) {
    return "Who you can mention could not be loaded. Close this list and type @ again.";
  }
  if (offered === 0) return "There is no one you can mention here.";
  if (atLimit) {
    return `A comment can mention up to ${MAX_MENTIONS_PER_NOTE} people.`;
  }
  return "No one to mention matches.";
}

/**
 * What a screen reader is told about the open menu.
 *
 * @param args.open - Whether the menu is open
 * @param args.emptyText - What to say when it lists nobody
 *   ({@link mentionMenuEmptyText})
 * @param args.options - The people and groups listed
 * @param args.index - The highlighted option
 * @returns One sentence, or an empty string when the menu is closed
 */
export function describeMentionMenu({
  open,
  emptyText,
  options,
  index,
}: {
  open: boolean;
  emptyText: string;
  options: readonly MentionCandidate[];
  index: number;
}): string {
  if (!open) return "";
  if (options.length === 0) return emptyText;
  const current = options[index] ?? options[0];
  // "Suggestions": the list holds people and role groups.
  const count =
    options.length === 1 ? "1 suggestion" : `${options.length} suggestions`;
  const label = current.description
    ? `${current.name}, ${current.description}`
    : current.name;
  return `${count}. ${label}, ${index + 1} of ${options.length}.`;
}
