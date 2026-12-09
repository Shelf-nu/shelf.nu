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
 * - The picker's cap rule in {@link filterMentionOptions}: `filterMentionCandidates`
 *   in `apps/webapp/app/components/editor-v2/mention-helpers.ts`.
 * - `FORMER_MEMBER_NAME`: `apps/webapp/app/modules/notification/service.server.ts`.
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

/** The name shown for a mentioned person who is no longer a member. */
export const FORMER_MEMBER_NAME = "Former member";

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
 * The picker rows for a query: groups and people whose name contains it,
 * case and accents ignored, groups first, at most
 * {@link MENTION_PICKER_LIMIT}. Once the comment mentions
 * {@link MAX_MENTIONS_PER_NOTE} different people and groups, only those are
 * offered, as in the web editor.
 *
 * @param options - Everyone the server lets the author mention
 * @param query - The text typed after "@"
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
  const needle = fold(query.trim());
  const matches = (option: MentionOption) =>
    (!atLimit || picked.has(option.id)) &&
    (needle === "" || fold(option.name).includes(needle));
  return [
    ...options.groups.filter(matches),
    ...options.users.filter(matches),
  ].slice(0, MENTION_PICKER_LIMIT);
}

/** Lower case without accents, for matching names. */
function fold(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/**
 * Moves the picks for an edit of the text. The edit is read as one changed
 * stretch (what differs between the common start and the common end); a pick
 * wholly before it stays, a pick wholly after it moves by the change in
 * length, and a pick the stretch touches is dropped: its name was edited.
 *
 * @param picks - The picks in the text before the edit
 * @param before - The text before the edit
 * @param after - The text after it
 * @returns The picks still in the text, at their new places
 */
export function applyTextEdit(
  picks: readonly MentionPick[],
  before: string,
  after: string
): MentionPick[] {
  if (before === after) return [...picks];
  let prefix = 0;
  const shortest = Math.min(before.length, after.length);
  while (prefix < shortest && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < shortest - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const changedEnd = before.length - suffix;
  const delta = after.length - before.length;
  return picks.flatMap((pick) => {
    const end = pick.start + 1 + pick.label.length;
    if (end <= prefix) return [pick];
    if (pick.start >= changedEnd)
      return [{ ...pick, start: pick.start + delta }];
    return [];
  });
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

/**
 * The words a stored mention tag shows on the phone: `@Name` for a person,
 * `@Admins` for a group. A chip is plain text here.
 *
 * @param attributes - The tag's `id` or `group`
 * @param names - The name for each mentioned user id, from the activity
 *   answer
 * @returns The words, or null for a tag that names neither
 */
export function mentionTagText(
  attributes: { id?: string; group?: string },
  names: Readonly<Record<string, string>>
): string | null {
  if (attributes.id !== undefined) {
    return `@${names[attributes.id] ?? FORMER_MEMBER_NAME}`;
  }
  if (attributes.group !== undefined) {
    const group = Object.hasOwn(MENTION_GROUPS, attributes.group)
      ? MENTION_GROUPS[attributes.group]
      : undefined;
    return group ? `@${group.name}` : null;
  }
  return null;
}
