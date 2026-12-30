/**
 * Mention tags in note content.
 *
 * A mention is stored in a comment as `{% mention id="<userId>" /%}`: the id
 * only, never a name, so a rename shows everywhere and no name has to be
 * escaped into a tag attribute. A role mention is stored as
 * `{% mention role="BASE" /%}` and names nobody: after the comment is saved,
 * a job writes a mention for each member of the role who may be told. Only this module builds those tags or
 * keeps them through a rewrite; `markdoc.config.ts` renders them and the
 * note sanitizer prints them.
 *
 * A mention tag is always built by the server. The editor sends the comment
 * text with numbered placeholders (`@[0]`, `@[1]`) and a separate list of user
 * ids; {@link buildNoteContentWithMentions} strips every Markdoc delimiter
 * from the text first and only then swaps a placeholder for a tag, and only
 * for an id the caller allows. So neither a typed tag nor a typed placeholder
 * can mention someone the author's picker would not offer.
 *
 * Pure: no database and no server imports.
 *
 * @see {@link file://./markdoc-sanitize.ts} the delimiter strip
 * @see {@link file://./markdoc.config.ts} where the tag is registered
 * @see {@link file://./../modules/notification/service.server.ts} the rows a mention writes
 */
import Markdoc from "@markdoc/markdoc";
import { stripMarkdocDelimiters } from "./markdoc-sanitize";
import {
  isOrganizationRole,
  mentionableRoleGroups,
  ROLE_PLURAL_LABELS,
} from "./permissions/role-access";
import type { OrganizationRole } from "./permissions/role-access";

/** The Markdoc tag name of a mention. */
export const MENTION_TAG_NAME = "mention";

/**
 * The most distinct people one comment can mention by name. Role mentions do
 * not count toward it: a role is how to reach more people.
 */
export const MAX_MENTIONS_PER_NOTE = 10;

/** The words an author sees when a comment names too many people. */
export const TOO_MANY_MENTIONS_MESSAGE = `A comment can mention up to ${MAX_MENTIONS_PER_NOTE} people. Mention a role to reach more.`;

/**
 * The most mention chips one comment can hold, counting each time a person is
 * named. A chip is sent as a short placeholder and stored as a much longer
 * tag, so this bounds how far a comment can grow past the length checked on
 * the submitted text.
 */
export const MAX_MENTION_TAGS_PER_NOTE = 50;

/** The words an author sees when a comment holds too many mention chips. */
export const TOO_MANY_MENTION_TAGS_MESSAGE = `A comment can hold up to ${MAX_MENTION_TAGS_PER_NOTE} mentions.`;

/**
 * Names in a sentence: "A", "A and B", "A, B and C".
 *
 * @param names - The names, in order
 * @returns The joined names
 */
export function joinMentionNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The refusal for mentions that can no longer be made here: named when the
 * names are known, "Someone" otherwise. The server and the comment form
 * (which names people as their chips do) build it the same way.
 *
 * @param names - The people or groups refused, or `null` when unnamed
 * @returns The message
 */
export function staleMentionMessage(names: readonly string[] | null): string {
  const who =
    names && names.length > 0
      ? joinMentionNames(names)
      : "Someone in this comment";
  return `${who} can no longer be mentioned here. Remove the mention and send again.`;
}

/** The words an author sees when a comment names the same role twice. */
export const ROLE_MENTIONED_TWICE_MESSAGE =
  "Mention each role only once in a comment.";

/** The words an author sees when the mentions cannot be placed in the text. */
export const UNREADABLE_MENTIONS_MESSAGE =
  "The mentions in this comment could not be saved. Remove the formatting around them and try again.";

/** A role a comment can mention as a group: every role the picker offers. */
export type MentionRole = OrganizationRole;

/**
 * How the editor submits a picked role in the id list: `role:BASE`. It can
 * never be a user id, which holds no colon.
 */
export const MENTION_ROLE_PICK_PREFIX = "role:";

/**
 * Whether a value names a role a comment can mention as a group: a known
 * role that `@shelf/permissions` offers as a role group.
 *
 * @param value - A candidate role, typically from a stored tag or a pick
 * @returns `true` for a mentionable role
 */
export function isMentionRole(value: unknown): value is MentionRole {
  return isOrganizationRole(value) && mentionableRoleGroups().includes(value);
}

/**
 * The role a submitted pick names, if it is a mentionable role.
 *
 * @param value - One entry of the submitted id list, untrusted
 * @returns The role, or null for a user id or anything else
 */
export function mentionRoleFromPick(value: unknown): MentionRole | null {
  if (typeof value !== "string") return null;
  if (!value.startsWith(MENTION_ROLE_PICK_PREFIX)) return null;
  const role = value.slice(MENTION_ROLE_PICK_PREFIX.length);
  return isMentionRole(role) ? role : null;
}

/**
 * The name a role group is shown by, in the chip, the picker, push, email and
 * plain text: the role's plural label ("Base users").
 *
 * @param role - The role
 * @returns The label, without the "@"
 */
export function mentionRoleLabel(role: MentionRole): string {
  return ROLE_PLURAL_LABELS[role];
}

/**
 * The shape of a user id that may go into a tag attribute. User ids are UUIDs
 * or cuids; anything else, such as a quote or a delimiter, is refused instead
 * of escaped.
 */
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Prefix of the stand-in ids {@link buildNoteContentWithMentions} gives each
 * placeholder while it asks the parser where a tag would really be a tag.
 */
const PROBE_ID_PREFIX = "probe-";

/** A numbered placeholder as the editor sends it: `@[0]`, `@[12]`. */
const PLACEHOLDER = /@\[(\d{1,3})\]/g;

/**
 * Whether a value is a user id that may go into a mention tag.
 *
 * @param value - A candidate id, typically from request input
 * @returns `true` when it has the shape of a user id
 */
export function isMentionUserId(value: unknown): value is string {
  return typeof value === "string" && USER_ID.test(value);
}

/**
 * Builds the tag for one mention.
 *
 * @param userId - The mentioned user's id
 * @returns The Markdoc tag to store in note content
 * @throws {TypeError} When the id does not have the shape of a user id
 */
export function buildMentionTag(userId: string): string {
  if (!isMentionUserId(userId)) {
    throw new TypeError("A mention needs a valid user id.");
  }
  return `{% ${MENTION_TAG_NAME} id="${userId}" /%}`;
}

/**
 * Builds the tag for one role mention.
 *
 * @param role - The role
 * @returns The Markdoc tag to store in note content
 * @throws {TypeError} When the role is not one a comment can mention
 */
export function buildMentionRoleTag(role: MentionRole): string {
  if (!isMentionRole(role)) {
    throw new TypeError("A role mention needs a mentionable role.");
  }
  return `{% ${MENTION_TAG_NAME} role="${role}" /%}`;
}

/** A line that holds only a mention, in a quote or list item too. */
const LONE_MENTION_LINE = /^[ \t>]*\{% mention [^%]*%\}\s*$/;
/** A line with no text, in a quote or list item too. */
const EMPTY_LINE = /^[ \t>]*\r?$/;

/**
 * Drops the line-break backslashes (Shift+Enter) right above a line that holds
 * only a mention. Markdoc ends the paragraph at such a line, so the backslash
 * would break nothing and show as text. In a code block it is code, and stays.
 *
 * @param content - Note content with its mention tags in place
 * @returns The content without those backslashes
 */
function dropBreaksAboveLoneMentions(content: string): string {
  const codeLines = new Set<number>();
  for (const node of Markdoc.parse(content).walk()) {
    if (node.type !== "fence") continue;
    const [start, end] = node.lines;
    for (let line = start; line < end; line += 1) codeLines.add(line);
  }
  const lines = content.split("\n");
  let aboveMention = false;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (codeLines.has(index)) {
      aboveMention = false;
      continue;
    }
    if (aboveMention) lines[index] = lines[index].replace(/\\\r?$/, "");
    aboveMention =
      LONE_MENTION_LINE.test(lines[index]) ||
      (aboveMention && EMPTY_LINE.test(lines[index]));
  }
  return lines.join("\n");
}

/** Note content with its mention tags in place, and who they mention. */
export type NoteContentWithMentions = {
  ok: true;
  /** The content to store. */
  content: string;
  /** The distinct users mentioned by name, in the order they first appear. */
  mentionedUserIds: string[];
  /** The distinct roles mentioned, in the order they first appear. */
  mentionedRoles: MentionRole[];
};

/**
 * Why a comment's mentions cannot be stored. The caller refuses the save
 * with the matching message as a field error, and nothing is written.
 * - `tooManyPeople`: more than {@link MAX_MENTIONS_PER_NOTE} distinct people
 * - `tooManyTags`: more than {@link MAX_MENTION_TAGS_PER_NOTE} mention chips
 * - `roleTwice`: the same role picked twice
 * - `unreadable`: the finished content would not parse to the mentions written
 */
export type MentionsRefusal = {
  ok: false;
  reason: "tooManyPeople" | "tooManyTags" | "roleTwice" | "unreadable";
  /** The words to show the author. */
  message: string;
};

/** One parsed mention tag: `user:<id>` or `role:<role>`. */
type ParsedMention = string;

/** Every parsed mention tag in a string, one per tag, in order. */
function parsedMentionTags(content: string): ParsedMention[] {
  const tags: ParsedMention[] = [];
  for (const node of Markdoc.parse(content).walk()) {
    if (node.type !== "tag" || node.tag !== MENTION_TAG_NAME) continue;
    const id: unknown = node.attributes.id;
    const role: unknown = node.attributes.role;
    if (isMentionUserId(id)) tags.push(`user:${id}`);
    else if (isMentionRole(role)) tags.push(`role:${role}`);
  }
  return tags;
}

/** The ids of every parsed user mention tag in a string, in order. */
function parsedMentionTagIds(content: string): string[] {
  return parsedMentionTags(content).flatMap((tag) =>
    tag.startsWith("user:") ? [tag.slice("user:".length)] : []
  );
}

/**
 * Turns comment text with numbered placeholders into the content to store,
 * or refuses it.
 *
 * Every Markdoc delimiter is stripped from the text first, so nothing the
 * author typed can be a tag. Then each `@[n]` whose `mentionUserIds[n]` is in
 * `allowedUserIds` becomes a mention tag, and each whose entry names a role in
 * `allowedRoles` (`role:BASE`) becomes a role tag. A placeholder with no entry
 * or with one that is not allowed stays as the text it was: it is text the
 * author typed, since the caller refuses a picked entry it does not allow
 * before it gets here.
 *
 * A placeholder becomes a tag only where a tag parses there. A tag written
 * where Markdoc reads no tags (inline code, after a backslash, image alt
 * text) would show as raw tag text while its person was notified, so there the
 * placeholder stays text and mentions nobody.
 *
 * Refused, and nothing is to be stored, when the comment names more than
 * {@link MAX_MENTIONS_PER_NOTE} distinct people, names one role twice, or
 * would not parse to exactly the mentions written. So a placeholder the editor
 * produced is never stored as text.
 *
 * @param args.content - The comment text as submitted
 * @param args.mentionUserIds - What each placeholder number stands for: a
 *   user id or `role:<role>`
 * @param args.allowedUserIds - The users this author may mention on this
 *   record: what their picker offers
 * @param args.allowedRoles - The roles this author may mention here
 * @returns The content to store with who it mentions, or the refusal
 */
export function buildNoteContentWithMentions({
  content,
  mentionUserIds,
  allowedUserIds,
  allowedRoles = [],
}: {
  content: string;
  mentionUserIds: readonly unknown[];
  allowedUserIds: ReadonlySet<string> | readonly string[];
  allowedRoles?: readonly MentionRole[];
}): NoteContentWithMentions | MentionsRefusal {
  const allowed = new Set(allowedUserIds);
  const roles = new Set(allowedRoles);
  const stripped = stripMarkdocDelimiters(content);

  /**
   * What a placeholder stands for when the author may mention it:
   * `user:<id>` or `role:<role>`.
   */
  const candidate = (index: string): ParsedMention | null => {
    const entry = mentionUserIds[Number(index)];
    if (isMentionUserId(entry) && allowed.has(entry)) return `user:${entry}`;
    const role = mentionRoleFromPick(entry);
    return role && roles.has(role) ? `role:${role}` : null;
  };

  /** The tag a candidate is stored as. */
  const tagFor = (mention: ParsedMention): string =>
    mention.startsWith("user:")
      ? buildMentionTag(mention.slice("user:".length))
      : buildMentionRoleTag(mention.slice("role:".length) as MentionRole);

  // Probe: write every candidate as a tag whose id is its position in the
  // text, and ask the parser which positions really are tags.
  let position = 0;
  const probe = stripped.replace(PLACEHOLDER, (placeholder, index: string) => {
    const tag = candidate(index)
      ? buildMentionTag(`${PROBE_ID_PREFIX}${position}`)
      : placeholder;
    position += 1;
    return tag;
  });
  const parsedPositions = new Set(parsedMentionTagIds(probe));

  const people = new Set<string>();
  const mentionedRoles: MentionRole[] = [];
  const written: ParsedMention[] = [];
  let roleTwice = false;
  position = 0;
  const swapped = dropBreaksAboveLoneMentions(
    stripped.replace(PLACEHOLDER, (placeholder, index: string) => {
      const here = `${PROBE_ID_PREFIX}${position}`;
      position += 1;

      const mention = candidate(index);
      if (!mention || !parsedPositions.has(here)) return placeholder;
      if (mention.startsWith("user:")) {
        people.add(mention.slice("user:".length));
      } else {
        const role = mention.slice("role:".length) as MentionRole;
        if (mentionedRoles.includes(role)) roleTwice = true;
        else mentionedRoles.push(role);
      }
      written.push(mention);
      return tagFor(mention);
    })
  );

  if (people.size > MAX_MENTIONS_PER_NOTE) {
    return {
      ok: false,
      reason: "tooManyPeople",
      message: TOO_MANY_MENTIONS_MESSAGE,
    };
  }
  if (written.length > MAX_MENTION_TAGS_PER_NOTE) {
    return {
      ok: false,
      reason: "tooManyTags",
      message: TOO_MANY_MENTION_TAGS_MESSAGE,
    };
  }
  if (roleTwice) {
    return {
      ok: false,
      reason: "roleTwice",
      message: ROLE_MENTIONED_TWICE_MESSAGE,
    };
  }

  // Leaving a placeholder as text can change how its neighbours parse, so the
  // finished content is read once more and must hold exactly the tags written.
  const parsed = parsedMentionTags(swapped);
  const agrees =
    parsed.length === written.length &&
    parsed.every((tag, index) => tag === written[index]);
  if (!agrees) {
    return {
      ok: false,
      reason: "unreadable",
      message: UNREADABLE_MENTIONS_MESSAGE,
    };
  }

  return {
    ok: true,
    content: swapped,
    mentionedUserIds: [...people],
    mentionedRoles,
  };
}

/**
 * Reads who a stored note mentions, from the parsed tree: the same reading the
 * renderer makes, so a tag that would not render is not counted.
 *
 * @param content - Stored note content
 * @returns The distinct mentioned user ids, in the order they first appear
 */
export function extractMentionedUserIds(content: string): string[] {
  return [...new Set(parsedMentionTagIds(content))];
}
