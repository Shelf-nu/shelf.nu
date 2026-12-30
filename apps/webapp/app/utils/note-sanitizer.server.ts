import { checkExhaustiveSwitch } from "./check-exhaustive-switch";
import { formatDate, type ResolvedFormatPrefs } from "./date-format";
import { MENTION_UNRESOLVED_NAME } from "./markdoc.config";
import type { MarkdocTagName } from "./markdoc.config";
import { cleanMarkdownFormatting } from "./markdown-cleaner";
import {
  isMentionRole,
  MENTION_TAG_NAME,
  mentionRoleLabel,
} from "./mention-markdoc";

/** What {@link sanitizeNoteContent} needs besides the content. */
export type SanitizeNoteContentOptions = {
  /**
   * Display name per mentioned user id, from `getMentionNamesForNotes`. A
   * mention whose id is missing prints the same fallback the web viewer shows.
   */
  mentionNames?: Record<string, string>;
};

const decodeHtmlEntities = (text: string): string =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

/**
 * A self-closing Markdoc tag, captured as `(name)(attributes)`.
 *
 * Attributes are matched one at a time, so a quoted value may hold any
 * character but a quote. That matters most for `%`: it is ordinary text in the
 * values these tags carry — a title like `Summer Sale 50% Off`, a description
 * reading `Battery at 30% capacity` — and a pattern that treats it as part of
 * the closing delimiter matches no such tag at all, leaving raw tag syntax in
 * the CSV and PDF a customer downloads.
 */
const MARKDOC_TAG_REGEX = /{%\s*(\w+)((?:\s+\w+=(?:"[^"]*"|[^\s"]+))*)\s*\/%}/g;

const parseMarkdocAttributes = (rawAttributes: string) => {
  const attributes: Record<string, string> = {};
  const attributeRegex = /(\w+)=("([^"]*)"|(\S+))/g;

  let match: RegExpExecArray | null;
  while ((match = attributeRegex.exec(rawAttributes))) {
    const [, key, , quotedValue, bareValue] = match;
    attributes[key] = (quotedValue ?? bareValue ?? "").trim();
  }

  return attributes;
};

/**
 * A tag that can stand in a note on its own. `raw` is left out: it wraps text
 * between an opening and a closing tag, which `MARKDOC_TAG_REGEX` never
 * matches.
 */
type NoteTagName = Exclude<MarkdocTagName, "raw">;

/**
 * Marks where a name belongs while the note around it is cleaned, as
 * `<mark>index<mark>`. A private-use character: it has no meaning in ordinary
 * text, and the Markdown cleanup leaves it alone.
 */
const NAME_MARK = "\uE000";
const NAME_MARK_REGEX = /\uE000(\d+)\uE000/g;

/**
 * Replaces each Markdoc tag with the words it stands for.
 *
 * @param text - Raw note content
 * @param prefs - Fully-resolved format prefs for `{% date %}` tags
 * @param names - Collects what people typed: the names of records and of
 *   mentioned people, and the values and remarks stored in `name` tags. The
 *   returned text holds a mark for each instead of the name, so cleaning it
 *   cannot change them.
 * @param options - The names to print for mention tags
 */
const sanitizeMarkdocTags = (
  text: string,
  prefs: ResolvedFormatPrefs,
  names: string[],
  { mentionNames }: SanitizeNoteContentOptions
): string =>
  text.replace(
    MARKDOC_TAG_REGEX,
    (_fullMatch, tagName: string, rawAttributes: string) => {
      const attrs = parseMarkdocAttributes(rawAttributes);
      const setNameAside = (name: string) =>
        `${NAME_MARK}${names.push(name) - 1}${NAME_MARK}`;
      // The quote is the only character the note writers escape, so any other
      // entity in a name was typed.
      const markName = (name = "") =>
        name ? setNameAside(name.replace(/&quot;/g, '"')) : "";
      // Typed as the registered tags so a missing case fails typecheck. A
      // stored note can still hold any other tag, which `default` reads.
      const noteTag = tagName as NoteTagName;
      switch (noteTag) {
        case "link": {
          return markName(attrs.text ?? attrs.to);
        }
        case "date": {
          const value = attrs.value;
          if (!value) return "";

          const includeTime = attrs.includeTime
            ? attrs.includeTime !== "false"
            : true;

          const parsedDate = new Date(value);
          if (Number.isNaN(parsedDate.getTime())) {
            return value;
          }

          // The value goes to the formatter as written: a bare `YYYY-MM-DD`
          // is a calendar date, which `formatDate` renders as given in every
          // time zone. Parsed first, it would be UTC midnight and show the
          // day before west of UTC.
          try {
            return includeTime
              ? formatDate(value, prefs, { includeTime: true })
              : formatDate(value, prefs);
          } catch {
            return value;
          }
        }
        case "assets_list": {
          const count = Number.parseInt(attrs.count ?? "0", 10);
          if (!Number.isFinite(count) || count <= 0) {
            return "assets";
          }
          const unit = count === 1 ? "asset" : "assets";
          return `${count} ${unit}`;
        }
        case "kits_list": {
          const count = Number.parseInt(attrs.count ?? "0", 10);
          if (!Number.isFinite(count) || count <= 0) {
            return "kits";
          }
          const unit = count === 1 ? "kit" : "kits";
          return `${count} ${unit}`;
        }
        case "booking_status": {
          const status = attrs.status ?? "";
          return decodeHtmlEntities(status);
        }
        case "description": {
          // Typed text, like the names: it prints as typed, backslashes and
          // Markdown characters included.
          const oldText = markName(attrs.oldText);
          const newText = markName(attrs.newText);
          if (oldText && newText) {
            return `${oldText} -> ${newText}`;
          }
          return newText || oldText;
        }
        case "name": {
          return markName(attrs.text);
        }
        case "tag":
        case "category_badge": {
          return markName(attrs.name);
        }
        case MENTION_TAG_NAME: {
          // Marked as a word of its own; see `spaceMentionWords`.
          if (isMentionRole(attrs.role)) {
            return markMention(`@${mentionRoleLabel(attrs.role)}`);
          }
          const id = attrs.id ?? "";
          const name =
            mentionNames && Object.hasOwn(mentionNames, id)
              ? mentionNames[id]
              : "";
          // The name comes from the database, not from the tag, so nothing in
          // it was escaped and it prints as saved.
          return markMention(
            `@${setNameAside(name || MENTION_UNRESOLVED_NAME)}`
          );
        }
        // Thumbnails have no words; the text around the tag stands on its own.
        case "audit_images": {
          return "";
        }
        default: {
          checkExhaustiveSwitch(noteTag);
          const textAttr = attrs.text ?? "";
          return textAttr ? decodeHtmlEntities(textAttr) : "";
        }
      }
    }
  );

/*
 * Besides the name marks, two kinds of mark sit in the text while it is
 * cleaned, each starting with NUL. No stored text or name can hold one
 * (Postgres text cannot hold NUL):
 * - a printed mention is wrapped in `NUL<` and `NUL>` (spaced from its
 *   neighbours by `spaceMentionWords`, then dropped);
 * - a character typed literally is set aside as `NUL<code>;`. It ends in `;`,
 *   not in NUL, so a set-aside character followed by a typed `<` or `>` can
 *   never read as a mention mark.
 * The Markdown cleaner touches none of NUL, `<`, `>`, digits or `;`.
 */

/** The marks around a printed mention. */
const MENTION_START = "\u0000<";
const MENTION_END = "\u0000>";

/** A printed mention, marked so it can be spaced from its neighbours. */
function markMention(text: string): string {
  return `${MENTION_START}${text}${MENTION_END}`;
}

/* eslint-disable no-control-regex -- why: NUL starts every mark on purpose (see above) */
/** A letter or digit right before a mention. */
const GLUED_BEFORE_MENTION = /([\p{L}\p{N}])\u0000</gu;
/** A mention right before a letter, a digit or another mention. */
const GLUED_AFTER_MENTION = /\u0000>(?=[\p{L}\p{N}]|\u0000<)/gu;
/** Any mention mark. */
const MENTION_MARK = /\u0000[<>]/g;
/* eslint-enable no-control-regex */

/**
 * Makes each printed mention a word of its own: a mention that touches a
 * letter, a digit or another mention gets one space on that side, so a
 * stored `{% mention ... /%}can` prints as "@Sam can", not "@Samcan".
 * Punctuation stays attached: "@Sam," and "(@Sam)". Then drops the marks.
 *
 * @param text - Cleaned text with marked mentions
 * @returns The text with the marks gone
 */
function spaceMentionWords(text: string): string {
  return text
    .replace(GLUED_BEFORE_MENTION, `$1 ${MENTION_START}`)
    .replace(GLUED_AFTER_MENTION, `${MENTION_END} `)
    .replace(MENTION_MARK, "");
}

/**
 * What the author typed literally, read left to right in one pass: a Markdown
 * backslash escape (a backslash before ASCII punctuation, captured as
 * `escaped`), a line break the editor stores as a backslash at the end of a
 * line (Shift+Enter; no group), a fenced code block (its fence, a run of three
 * or more backticks closed by a run of the same length, captured as `fence`)
 * or an inline code span (its delimiter captured as `ticks`, its inside as
 * `code`). One pass is what keeps them apart: an escaped backtick is taken as
 * an escape before it can open or close a code span, and a backslash inside a
 * code span is never read as an escape.
 *
 * An inline code span opens with a run of backticks and closes with a run of
 * the same length, so code that holds a backtick is written between longer
 * runs: the editor stores `` a`b `` for the code "a`b".
 *
 * The pattern stays linear in the length of the note.
 */
const LITERAL_TEXT =
  /\\(?:(?<escaped>[!-/:-@[-`{-~])|\r?\n)|(?<!`)(?<fence>`{3,})(?!`)[\s\S]*?\k<fence>(?!`)|(?<!`)(?<ticks>`+)(?!`)(?<code>[^\n]*?[^`\n])\k<ticks>(?!`)/g;

/** The named groups of one {@link LITERAL_TEXT} match. */
type LiteralTextGroups = {
  escaped?: string;
  fence?: string;
  ticks?: string;
  code?: string;
};

/**
 * ASCII punctuation, or a mention mark (see the note on marks above), which is
 * matched whole so that its `<` or `>` is never set aside.
 */
// eslint-disable-next-line no-control-regex -- why: NUL starts every mark on purpose (see above)
const PUNCTUATION_OR_MENTION_MARK = /\u0000[<>]|[!-/:-@[-`{-~]/g;

/** Sets one character aside as `NUL<code>;`, out of reach of the cleanup. */
const shield = (character: string) => `\u0000${character.charCodeAt(0)};`;

/**
 * Sets aside every ASCII punctuation character of code, so the code comes out
 * of the cleanup exactly as it went in. The marks of names and mentions in it
 * are kept.
 *
 * @param text - Code to print literally
 * @returns The code with its punctuation set aside
 */
function shieldPunctuation(text: string): string {
  return text.replace(PUNCTUATION_OR_MENTION_MARK, (match) =>
    match.length > 1 ? match : shield(match)
  );
}

/**
 * The inside of an inline code span as it is read: one space of padding on
 * each side is not part of the code, unless the code is nothing but spaces.
 *
 * @param code - The text between the delimiters
 * @returns The code the span holds
 */
function unpadInlineCode(code: string): string {
  const padded = code.length > 2 && code.startsWith(" ") && code.endsWith(" ");
  return padded && code.trim() !== "" ? code.slice(1, -1) : code;
}

/** A character {@link sanitizeNoteContent} set aside, by its code. */
// eslint-disable-next-line no-control-regex -- why: NUL starts every mark on purpose (see above)
const SHIELDED_CHARACTER = /\u0000(\d+);/g;

/**
 * Turns stored note content into the plain text people read outside the web
 * page: the CSV export, the mention email and PDFs. Markdoc tags become their
 * words (a mention is "@Name" or a role's "@Base users", always a word of its
 * own), and `{% date %}` tags are formatted with the caller's resolved
 * date/time preferences. Markdown is stripped from the words around the tags,
 * and line breaks are kept. Names, and the values and remarks in `name` tags,
 * stay as typed, as on the Activity tab.
 *
 * @param content - Raw note content (may contain Markdoc tags + markdown)
 * @param prefs - Fully-resolved format prefs (acting user for exports/PDFs)
 * @param options - The names to print for mention tags
 * @returns Plain, human-readable text
 */
export const sanitizeNoteContent = (
  content: string,
  prefs: ResolvedFormatPrefs,
  options: SanitizeNoteContentOptions = {}
): string => {
  if (!content) return "";

  const names: string[] = [];
  const withoutMarkdoc = sanitizeMarkdocTags(
    // A mark already in the note would be taken for the place of a name.
    content.replaceAll(NAME_MARK, ""),
    prefs,
    names,
    options
  );
  const decodedEntities = decodeHtmlEntities(withoutMarkdoc);

  // Text the author typed literally keeps its characters: a backslash
  // escape (`@\[0\]`, `\*`) and the inside of code (`@[0]` in a code block)
  // are set aside before the formatting is stripped and put back as
  // themselves. An inline code span is written without its delimiters, so
  // none of its backticks is left for the cleanup to pair up.
  const shielded = decodedEntities.replace(
    LITERAL_TEXT,
    (match: string, ...rest: unknown[]) => {
      const groups = rest[rest.length - 1] as LiteralTextGroups;
      if (groups.escaped !== undefined) return shield(groups.escaped);
      if (groups.code !== undefined) {
        return shieldPunctuation(unpadInlineCode(groups.code));
      }
      // A backslash that ended a line stands for the line break itself.
      if (groups.fence === undefined) return "\n";
      // The cleanup removes three-backtick fences, so a longer fence is
      // written as one before its inside is set aside.
      const { fence } = groups;
      const inner = match.slice(fence.length, match.length - fence.length);
      return `\`\`\`${shieldPunctuation(inner)}\`\`\``;
    }
  );
  // The names go back before the mentions are spaced, so a mention that
  // touches a name gets its space too.
  const withNames = cleanMarkdownFormatting(shielded, {
    preserveLineBreaks: true,
  }).replace(NAME_MARK_REGEX, (mark, index) => names[Number(index)] ?? mark);

  return spaceMentionWords(withNames).replace(
    SHIELDED_CHARACTER,
    (_shield, code: string) => String.fromCharCode(Number(code))
  );
};
