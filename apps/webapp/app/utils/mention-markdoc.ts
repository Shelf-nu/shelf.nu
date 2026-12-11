/**
 * Mention tags in note content.
 *
 * A mention is stored in a comment as `{% mention id="<userId>" /%}`: the id
 * only, never a name, so a rename shows everywhere and no name has to be
 * escaped into a tag attribute. This module is the only place that builds,
 * reads or preserves that tag.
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

/** The most people one comment can mention. */
export const MAX_MENTIONS_PER_NOTE = 10;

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
const STORED_MENTION_TAG = /\{% mention id="([A-Za-z0-9_-]{1,64})" \/%\}/;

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

/** Note content with its mention tags in place, and who they mention. */
export type NoteContentWithMentions = {
  /** The content to store. */
  content: string;
  /** The distinct users mentioned, in the order they first appear. */
  mentionedUserIds: string[];
};

/** The ids of every parsed mention tag in a string, one per tag, in order. */
function parsedMentionTagIds(content: string): string[] {
  const ids: string[] = [];
  for (const node of Markdoc.parse(content).walk()) {
    if (node.type !== "tag" || node.tag !== MENTION_TAG_NAME) continue;
    const id: unknown = node.attributes.id;
    if (isMentionUserId(id)) ids.push(id);
  }
  return ids;
}

/**
 * Turns comment text with numbered placeholders into the content to store.
 *
 * Every Markdoc delimiter is stripped from the text first, so nothing the
 * author typed can be a tag. Then each `@[n]` whose `mentionUserIds[n]` is in
 * `allowedUserIds` becomes a mention tag. A placeholder with no id, with an id
 * that is not allowed, or past {@link MAX_MENTIONS_PER_NOTE} distinct people
 * stays as the text it was and mentions nobody.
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
 * @returns The content to store and the users it mentions
 */
export function buildNoteContentWithMentions({
  content,
  mentionUserIds,
  allowedUserIds,
}: {
  content: string;
  mentionUserIds: readonly unknown[];
  allowedUserIds: ReadonlySet<string> | readonly string[];
}): NoteContentWithMentions {
  const allowed = new Set(allowedUserIds);
  const stripped = stripMarkdocDelimiters(content);

  /** The user a placeholder stands for, when the author may mention them. */
  const candidate = (index: string): string | null => {
    const userId = mentionUserIds[Number(index)];
    return isMentionUserId(userId) && allowed.has(userId) ? userId : null;
  };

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

  const mentioned = new Set<string>();
  const written: string[] = [];
  position = 0;
  const swapped = stripped.replace(
    PLACEHOLDER,
    (placeholder, index: string) => {
      const here = `${PROBE_ID_PREFIX}${position}`;
      position += 1;

      const userId = candidate(index);
      if (!userId || !parsedPositions.has(here)) return placeholder;
      if (!mentioned.has(userId) && mentioned.size >= MAX_MENTIONS_PER_NOTE) {
        return placeholder;
      }
      mentioned.add(userId);
      written.push(userId);
      return buildMentionTag(userId);
    }
  );

  // Leaving a placeholder as text can change how its neighbours parse, so the
  // finished content is read once more and must hold exactly the tags written.
  const parsed = parsedMentionTagIds(swapped);
  const agrees =
    parsed.length === written.length &&
    parsed.every((id, index) => id === written[index]);
  if (!agrees) return { content: stripped, mentionedUserIds: [] };

  return { content: swapped, mentionedUserIds: [...mentioned] };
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
  // With one capture group, the pieces alternate: text, id, text, id, text.
  const pieces = (stored ?? "").split(
    new RegExp(STORED_MENTION_TAG.source, "g")
  );
  return pieces
    .map((piece, index) =>
      index % 2 === 1 ? buildMentionTag(piece) : removeMarkdocDelimiters(piece)
    )
    .join("")
    .trim();
}
