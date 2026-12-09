/**
 * Mentions in a booking comment written on the phone: finding the "@" being
 * typed, filtering the picker, inserting a pick, and turning the typed text
 * into what the server's comment route takes.
 *
 * The phone's comment box is plain text. A pick is inserted as `@Name ` and
 * remembered with its id. On send, every remembered `@Name` still in the text
 * becomes a numbered placeholder (`@[0]`) and `mentions[n]` the id it stands
 * for, the same pair the web editor submits. The server checks every id
 * against the author's picker, builds the tags itself and notifies; a name
 * the author edited away is plain text and notifies nobody.
 *
 * `MENTION_GROUPS`, `FORMER_MEMBER_NAME` and the placeholder form MIRROR
 * `apps/webapp/app/utils/mention-markdoc.ts` (`MENTION_GROUPS`, the
 * `PLACEHOLDER` pattern) and `FORMER_MEMBER_NAME` in
 * `apps/webapp/app/modules/notification/service.server.ts`. They only shape
 * what the phone shows and sends; the server decides who is mentioned and who
 * is told. Extraction target: a pure `packages/*` mentions module (none yet).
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

/** A pick the author made: the id and the label inserted for it. */
export type MentionPick = { id: string; label: string };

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
 * Whether the "@" being typed is a name already picked: the picker stays
 * closed over it, also while the author types on after it.
 *
 * @param text - The comment text
 * @param query - The "@" name being typed
 * @param picks - The picks made so far
 * @returns True when a picked name starts at the "@" and the cursor is past it
 */
export function isPickedMention(
  text: string,
  query: MentionQuery,
  picks: readonly MentionPick[]
): boolean {
  return picks.some(
    ({ label }) =>
      label !== "" &&
      text.startsWith(label, query.start + 1) &&
      query.query.length >= label.length
  );
}

/**
 * The picker rows for a query: groups and people whose name contains it,
 * case and accents ignored, groups first, at most
 * {@link MENTION_PICKER_LIMIT}.
 *
 * @param options - Everyone the server lets the author mention
 * @param query - The text typed after "@"
 * @returns The rows to show
 */
export function filterMentionOptions(
  options: { users: MentionOption[]; groups: MentionOption[] },
  query: string
): MentionOption[] {
  const needle = fold(query.trim());
  const matches = (option: MentionOption) =>
    needle === "" || fold(option.name).includes(needle);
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
 * Puts a pick in place of the "@" name being typed.
 *
 * @param text - The comment text
 * @param query - The "@" name being typed
 * @param option - The person or group picked
 * @returns The new text, the cursor after the inserted name and its space,
 *   and the pick to remember
 */
export function insertMention(
  text: string,
  query: MentionQuery,
  option: MentionOption
): { text: string; cursor: number; pick: MentionPick } {
  const label = option.name.replace(/\s+/g, " ").trim();
  const inserted = `@${label} `;
  return {
    text: text.slice(0, query.start) + inserted + text.slice(query.end),
    cursor: query.start + inserted.length,
    pick: { id: option.id, label },
  };
}

/** What the comment route takes. */
export type CommentSubmission = { content: string; mentions: string[] };

/**
 * Turns the typed text into the comment route's body.
 *
 * Every remembered pick whose `@Label` is still in the text, followed by the
 * end or a character that cannot continue a name, becomes `@[n]`, with
 * `mentions[n]` its id; the same id reuses its number. Longer labels are
 * matched first, so "@Sam Lee" is never read as "@Sam". An `@[` the author
 * typed is escaped (`@\[`), so it can never act as a placeholder; it shows as
 * typed.
 *
 * @param text - The comment text
 * @param picks - The picks made while typing, in any order
 * @returns The content with placeholders and the ids they stand for
 */
export function buildCommentSubmission(
  text: string,
  picks: readonly MentionPick[]
): CommentSubmission {
  const labels = [...new Map(picks.map((pick) => [pick.label, pick])).values()]
    .filter((pick) => pick.label !== "")
    .sort((a, b) => b.label.length - a.label.length);

  const mentions: string[] = [];
  const indexOf = (id: string) => {
    const known = mentions.indexOf(id);
    if (known !== -1) return known;
    mentions.push(id);
    return mentions.length - 1;
  };

  let content = "";
  let plainStart = 0;
  let cursor = 0;
  while (cursor < text.length) {
    const pick =
      text[cursor] === "@"
        ? labels.find((candidate) => endsName(text, cursor, candidate.label))
        : undefined;
    if (!pick) {
      cursor += 1;
      continue;
    }
    content += escapePlaceholders(text.slice(plainStart, cursor));
    content += `@[${indexOf(pick.id)}]`;
    cursor += pick.label.length + 1;
    plainStart = cursor;
  }
  content += escapePlaceholders(text.slice(plainStart));

  return { content, mentions };
}

/** Whether `@label` sits at `at` and ends where a name may end. */
function endsName(text: string, at: number, label: string): boolean {
  if (!text.startsWith(label, at + 1)) return false;
  const next = text[at + 1 + label.length];
  return next === undefined || !/[\p{L}\p{N}_]/u.test(next);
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
