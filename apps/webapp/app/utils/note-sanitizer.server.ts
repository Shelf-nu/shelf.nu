import { formatDate, type ResolvedFormatPrefs } from "./date-format";
import { MENTION_UNRESOLVED_NAME } from "./markdoc.config";
import { cleanMarkdownFormatting } from "./markdown-cleaner";
import {
  isMentionGroup,
  MENTION_GROUPS,
  MENTION_TAG_NAME,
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

const sanitizeMarkdocTags = (
  text: string,
  prefs: ResolvedFormatPrefs,
  { mentionNames }: SanitizeNoteContentOptions
): string =>
  text.replace(
    MARKDOC_TAG_REGEX,
    (_fullMatch, tagName: string, rawAttributes: string) => {
      const attrs = parseMarkdocAttributes(rawAttributes);
      switch (tagName) {
        case "link": {
          const textAttr = attrs.text ?? attrs.to ?? "";
          return decodeHtmlEntities(textAttr);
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
          const oldText = decodeHtmlEntities(attrs.oldText ?? "");
          const newText = decodeHtmlEntities(attrs.newText ?? "");
          if (oldText && newText) {
            return `${oldText} -> ${newText}`;
          }
          return newText || oldText;
        }
        case MENTION_TAG_NAME: {
          // Marked as a word of its own; see `spaceMentionWords`.
          if (isMentionGroup(attrs.group)) {
            return markMention(`@${MENTION_GROUPS[attrs.group].name}`);
          }
          const id = attrs.id ?? "";
          const name =
            mentionNames && Object.hasOwn(mentionNames, id)
              ? mentionNames[id]
              : "";
          // A name is printed as it is saved: its punctuation is set aside so
          // neither the entity decoding nor the Markdown cleanup reads `A_B`
          // or `R&amp;D` as anything but the name.
          return markMention(
            `@${shieldPunctuation(name) || MENTION_UNRESOLVED_NAME}`
          );
        }
        default: {
          const textAttr = attrs.text ?? "";
          return textAttr ? decodeHtmlEntities(textAttr) : "";
        }
      }
    }
  );

/*
 * While the text is cleaned, two kinds of mark sit in it, each starting with
 * NUL, which no stored text can hold (Postgres text cannot hold NUL):
 * - a printed mention is wrapped in `NUL<` and `NUL>` (spaced from its
 *   neighbours by `spaceMentionWords`, then split on and dropped by
 *   `toNoteTextRuns`);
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
 * Punctuation stays attached: "@Sam," and "(@Sam)". The marks stay, for
 * {@link toNoteTextRuns} to split on.
 *
 * @param text - Cleaned text with marked mentions
 * @returns The text with each mention spaced from its neighbours
 */
function spaceMentionWords(text: string): string {
  return text
    .replace(GLUED_BEFORE_MENTION, `$1 ${MENTION_START}`)
    .replace(GLUED_AFTER_MENTION, `${MENTION_END} `);
}

/** One run of a note's plain text: words, or one printed mention. */
export type NoteTextRun = {
  type: "text" | "mention";
  /** The words; a mention reads "@Name" or "@Admins". */
  text: string;
};

/**
 * Splits marked text into text and mention runs, dropping the marks and
 * empty runs.
 *
 * @param text - Spaced text with marked mentions
 * @returns The runs, in order
 */
function toNoteTextRuns(text: string): NoteTextRun[] {
  const runs: NoteTextRun[] = [];
  let rest = text;
  while (rest) {
    const start = rest.indexOf(MENTION_START);
    const end = start === -1 ? -1 : rest.indexOf(MENTION_END, start);
    if (start === -1 || end === -1) {
      runs.push({ type: "text", text: rest });
      break;
    }
    if (start > 0) runs.push({ type: "text", text: rest.slice(0, start) });
    runs.push({
      type: "mention",
      text: rest.slice(start + MENTION_START.length, end),
    });
    rest = rest.slice(end + MENTION_END.length);
  }
  return runs
    .map((run) => ({ ...run, text: run.text.replace(MENTION_MARK, "") }))
    .filter((run) => run.text !== "");
}

/**
 * What the author typed literally, read left to right in one pass: a Markdown
 * backslash escape (a backslash before ASCII punctuation, captured as
 * `escaped`), a fenced code block (its fence captured as `fence`) or an inline
 * code span (its delimiter captured as `ticks`, its inside as `code`). One
 * pass is what keeps them apart: an escaped backtick is taken as an escape
 * before it can open or close a code span, and a backslash inside a code span
 * is never read as an escape.
 *
 * An inline code span opens with a run of backticks and closes with a run of
 * the same length, so code that holds a backtick is written between longer
 * runs: the editor stores `` a`b `` for the code "a`b".
 */
const LITERAL_TEXT =
  /\\(?<escaped>[!-/:-@[-`{-~])|(?<fence>```)[\s\S]*?```|(?<!`)(?<ticks>`+)(?!`)(?<code>[^\n]*?[^`\n])\k<ticks>(?!`)/g;

/** The named groups of one {@link LITERAL_TEXT} match. */
type LiteralTextGroups = {
  escaped?: string;
  fence?: string;
  ticks?: string;
  code?: string;
};

/**
 * ASCII punctuation, or a mark already in the text (see the note on marks
 * above). A mark is matched whole so that it is never set aside a second time.
 */
// eslint-disable-next-line no-control-regex -- why: NUL starts every mark on purpose (see above)
const PUNCTUATION_OR_MARK = /\u0000(?:[<>]|\d+;)|[!-/:-@[-`{-~]/g;

/** Sets one character aside as `NUL<code>;`, out of reach of the cleanup. */
const shield = (character: string) => `\u0000${character.charCodeAt(0)};`;

/**
 * Sets aside every ASCII punctuation character of a text, so the text comes
 * out of the cleanup exactly as it went in. Marks already in it are kept.
 *
 * @param text - Text to print literally
 * @returns The text with its punctuation set aside
 */
function shieldPunctuation(text: string): string {
  return text.replace(PUNCTUATION_OR_MARK, (match) =>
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

/** A character {@link sanitizeNoteRuns} set aside, by its code. */
// eslint-disable-next-line no-control-regex -- why: NUL starts every mark on purpose (see above)
const SHIELDED_CHARACTER = /\u0000(\d+);/g;

/**
 * Turns stored note content into the plain text people read outside the web
 * page: the CSV export, the mention email, PDFs and the phone's activity.
 * Markdoc tags become their words (a mention is "@Name" or
 * "@Admins", always a word of its own), `{% date %}` tags are formatted with
 * the caller's resolved date/time preferences, Markdown formatting is
 * stripped, and line breaks are kept.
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
): string =>
  sanitizeNoteRuns(content, prefs, options)
    .map((run) => run.text)
    .join("");

/**
 * The same plain text as {@link sanitizeNoteContent}, split into runs so a
 * reader can set each mention apart (the phone shows them in an accent
 * style). Joined, the runs are exactly the sanitized text.
 *
 * @param content - Raw note content (may contain Markdoc tags + markdown)
 * @param prefs - Fully-resolved format prefs, for `{% date %}` tags
 * @param options - The names to print for mention tags
 * @returns Text and mention runs, in order; none for empty content
 */
export const sanitizeNoteRuns = (
  content: string,
  prefs: ResolvedFormatPrefs,
  options: SanitizeNoteContentOptions = {}
): NoteTextRun[] => {
  if (!content) return [];

  const withoutMarkdoc = sanitizeMarkdocTags(content, prefs, options);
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
      const fence = groups.fence ?? "";
      const inner = match.slice(fence.length, match.length - fence.length);
      return `${fence}${shieldPunctuation(inner)}${fence}`;
    }
  );
  return toNoteTextRuns(
    spaceMentionWords(
      cleanMarkdownFormatting(shielded, { preserveLineBreaks: true })
    )
  ).map((run) => ({
    ...run,
    text: run.text.replace(SHIELDED_CHARACTER, (_shield, code: string) =>
      String.fromCharCode(Number(code))
    ),
  }));
};
