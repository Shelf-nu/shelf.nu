/**
 * Mention tags in note content.
 *
 * A mention is stored in a comment as `{% mention id="<userId>" /%}`: the id
 * only, never a name, so a rename shows everywhere and no name has to be
 * escaped into a tag attribute. A group mention is stored as
 * `{% mention group="admins" /%}` and names nobody: the server expands it to
 * people when the comment is saved. Only this module builds those tags or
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
import {
  removeMarkdocDelimiters,
  stripMarkdocDelimiters,
} from "./markdoc-sanitize";

/** The Markdoc tag name of a mention. */
export const MENTION_TAG_NAME = "mention";

/** The most people and groups one comment can mention; a group counts as one. */
export const MAX_MENTIONS_PER_NOTE = 10;

/**
 * The groups a comment can mention. One for now: `admins`, every member whose
 * role is in the Admins group mention (`inAdminsMention` in
 * `@shelf/permissions`). There is no group for everyone.
 */
export const MENTION_GROUPS = {
  admins: { name: "Admins", description: "Owners, admins and managers" },
} as const;

/** A group a comment can mention. */
export type MentionGroup = keyof typeof MENTION_GROUPS;

/**
 * How the editor submits a picked group in the id list: `group:admins`. It
 * can never be a user id, which holds no colon.
 */
export const MENTION_GROUP_PICK_PREFIX = "group:";

/**
 * Whether a value names a group a comment can mention.
 *
 * @param value - A candidate group name, typically from a stored tag
 * @returns `true` for a known group
 */
export function isMentionGroup(value: unknown): value is MentionGroup {
  return typeof value === "string" && Object.hasOwn(MENTION_GROUPS, value);
}

/**
 * The group a submitted pick names, if it is a known group.
 *
 * @param value - One entry of the submitted id list, untrusted
 * @returns The group, or null for a user id or anything else
 */
export function mentionGroupFromPick(value: unknown): MentionGroup | null {
  if (typeof value !== "string") return null;
  if (!value.startsWith(MENTION_GROUP_PICK_PREFIX)) return null;
  const group = value.slice(MENTION_GROUP_PICK_PREFIX.length);
  return isMentionGroup(group) ? group : null;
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
 * A mention tag exactly as {@link buildMentionTag} writes it. Capturing, so
 * `String.split` keeps the ids between the text pieces.
 */
const STORED_MENTION_TAG =
  /\{% mention (?:id="([A-Za-z0-9_-]{1,64})"|group="([a-z]{1,32})") \/%\}/;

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
 * Builds the tag for one group mention.
 *
 * @param group - The group
 * @returns The Markdoc tag to store in note content
 */
export function buildMentionGroupTag(group: MentionGroup): string {
  return `{% ${MENTION_TAG_NAME} group="${group}" /%}`;
}

/** Note content with its mention tags in place, and who they mention. */
export type NoteContentWithMentions = {
  /** The content to store. */
  content: string;
  /** The distinct users mentioned by name, in the order they first appear. */
  mentionedUserIds: string[];
  /** The distinct groups mentioned, in the order they first appear. */
  mentionedGroups: MentionGroup[];
};

/** One parsed mention tag: `user:<id>` or `group:<name>`. */
type ParsedMention = string;

/** Every parsed mention tag in a string, one per tag, in order. */
function parsedMentionTags(content: string): ParsedMention[] {
  const tags: ParsedMention[] = [];
  for (const node of Markdoc.parse(content).walk()) {
    if (node.type !== "tag" || node.tag !== MENTION_TAG_NAME) continue;
    const id: unknown = node.attributes.id;
    const group: unknown = node.attributes.group;
    if (isMentionUserId(id)) tags.push(`user:${id}`);
    else if (isMentionGroup(group)) tags.push(`group:${group}`);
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
 * Turns comment text with numbered placeholders into the content to store.
 *
 * Every Markdoc delimiter is stripped from the text first, so nothing the
 * author typed can be a tag. Then each `@[n]` whose `mentionUserIds[n]` is in
 * `allowedUserIds` becomes a mention tag, and each whose entry names a group
 * in `allowedGroups` (`group:admins`) becomes a group tag. A placeholder with
 * no entry, with an id or group that is not allowed, or past
 * {@link MAX_MENTIONS_PER_NOTE} distinct people and groups stays as the text
 * it was and mentions nobody.
 *
 * The stored content and the returned ids always agree with the parsed tree,
 * which is what the renderer reads. A tag written where Markdoc reads no tags
 * (inline code, after a backslash, image alt text) would show as raw tag text
 * while its person was notified. So a placeholder becomes a tag only where a
 * tag parses there; anywhere else it stays plain text and mentions nobody.
 * Markdoc does read tags in a fenced code block and in a link label, so a
 * placeholder there is a mention like anywhere else. Should the finished content still parse to other mentions
 * than the ones written, nothing is swapped at all.
 *
 * @param args.content - The comment text as submitted
 * @param args.mentionUserIds - The user id each placeholder number stands for
 * @param args.allowedUserIds - The users this author may mention on this
 *   record: what their picker offers
 * @param args.allowedGroups - The groups this author may mention here
 * @returns The content to store and the users and groups it mentions
 */
export function buildNoteContentWithMentions({
  content,
  mentionUserIds,
  allowedUserIds,
  allowedGroups = [],
}: {
  content: string;
  mentionUserIds: readonly unknown[];
  allowedUserIds: ReadonlySet<string> | readonly string[];
  allowedGroups?: readonly MentionGroup[];
}): NoteContentWithMentions {
  const allowed = new Set(allowedUserIds);
  const groups = new Set(allowedGroups);
  const stripped = stripMarkdocDelimiters(content);

  /**
   * What a placeholder stands for when the author may mention it:
   * `user:<id>` or `group:<name>`.
   */
  const candidate = (index: string): ParsedMention | null => {
    const entry = mentionUserIds[Number(index)];
    if (isMentionUserId(entry) && allowed.has(entry)) return `user:${entry}`;
    const group = mentionGroupFromPick(entry);
    return group && groups.has(group) ? `group:${group}` : null;
  };

  /** The tag a candidate is stored as. */
  const tagFor = (mention: ParsedMention): string =>
    mention.startsWith("user:")
      ? buildMentionTag(mention.slice("user:".length))
      : buildMentionGroupTag(mention.slice("group:".length) as MentionGroup);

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

  // People and groups together, so a group counts as one of the limit.
  const mentioned = new Set<ParsedMention>();
  const written: ParsedMention[] = [];
  position = 0;
  const swapped = stripped.replace(
    PLACEHOLDER,
    (placeholder, index: string) => {
      const here = `${PROBE_ID_PREFIX}${position}`;
      position += 1;

      const mention = candidate(index);
      if (!mention || !parsedPositions.has(here)) return placeholder;
      if (!mentioned.has(mention) && mentioned.size >= MAX_MENTIONS_PER_NOTE) {
        return placeholder;
      }
      mentioned.add(mention);
      written.push(mention);
      return tagFor(mention);
    }
  );

  // Leaving a placeholder as text can change how its neighbours parse, so the
  // finished content is read once more and must hold exactly the tags written.
  const parsed = parsedMentionTags(swapped);
  const agrees =
    parsed.length === written.length &&
    parsed.every((tag, index) => tag === written[index]);
  if (!agrees) {
    return { content: stripped, mentionedUserIds: [], mentionedGroups: [] };
  }

  return {
    content: swapped,
    mentionedUserIds: [...mentioned].flatMap((mention) =>
      mention.startsWith("user:") ? [mention.slice("user:".length)] : []
    ),
    mentionedGroups: [...mentioned].flatMap((mention) =>
      mention.startsWith("group:")
        ? [mention.slice("group:".length) as MentionGroup]
        : []
    ),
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

/**
 * Reads which groups a stored note mentions, from the parsed tree.
 *
 * @param content - Stored note content
 * @returns The distinct mentioned groups, in the order they first appear
 */
export function extractMentionedGroups(content: string): MentionGroup[] {
  return [
    ...new Set(
      parsedMentionTags(content).flatMap((tag) =>
        tag.startsWith("group:")
          ? [tag.slice("group:".length) as MentionGroup]
          : []
      )
    ),
  ];
}

/**
 * The group a comment reached someone through, when it mentions a group and
 * not them by name. A person named in the comment was mentioned directly,
 * whatever groups it also mentions.
 *
 * @param args.content - The stored comment
 * @param args.recipientUserId - Who was told
 * @returns The group, or null when they were named or no group is mentioned
 */
export function mentionedThroughGroup({
  content,
  recipientUserId,
}: {
  content: string;
  recipientUserId: string;
}): MentionGroup | null {
  if (extractMentionedUserIds(content).includes(recipientUserId)) return null;
  return extractMentionedGroups(content)[0] ?? null;
}

/**
 * Strips Markdoc delimiters from STORED note content while keeping its
 * mention tags, for code that rewrites a note (appending images to it, for
 * example). A plain {@link stripMarkdocDelimiters} would break every mention
 * in the note.
 *
 * Only for content read back from the database. There, a mention tag can only
 * be one the server built, because everything a person submits is stripped
 * before it is stored. Never pass fresh request input: a typed tag would
 * survive.
 *
 * Each stretch of text between two mention tags is stripped on its own and the
 * tags are rebuilt from their ids, so the text can neither forge a tag nor
 * complete one across a kept tag.
 *
 * @param stored - Note content as stored
 * @returns The content with every delimiter removed except its mention tags',
 *   trimmed
 */
export function sanitizeStoredNoteContentKeepingMentions(
  stored: string | null | undefined
): string {
  // With two capture groups, the pieces repeat in threes: text, then the
  // tag's id or undefined, then its group or undefined. A group tag is kept
  // only for a known group.
  const pieces = (stored ?? "").split(
    new RegExp(STORED_MENTION_TAG.source, "g")
  );
  return pieces
    .map((piece: string | undefined, index) => {
      if (index % 3 === 0) return removeMarkdocDelimiters(piece ?? "");
      if (piece === undefined) return "";
      if (index % 3 === 1) return buildMentionTag(piece);
      return isMentionGroup(piece) ? buildMentionGroupTag(piece) : "";
    })
    .join("")
    .trim();
}
