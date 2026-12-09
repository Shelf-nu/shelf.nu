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

          try {
            return includeTime
              ? formatDate(parsedDate, prefs, { includeTime: true })
              : formatDate(parsedDate, prefs);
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
          if (isMentionGroup(attrs.group)) {
            return `@${MENTION_GROUPS[attrs.group].name}`;
          }
          const id = attrs.id ?? "";
          const name =
            mentionNames && Object.hasOwn(mentionNames, id)
              ? mentionNames[id]
              : "";
          return `@${name || MENTION_UNRESOLVED_NAME}`;
        }
        default: {
          const textAttr = attrs.text ?? "";
          return textAttr ? decodeHtmlEntities(textAttr) : "";
        }
      }
    }
  );

/** A fenced code block or an inline code span, with its fence captured. */
const CODE = /(```)[\s\S]*?```|`[^`\n]+`/g;

/** A Markdown backslash escape: a backslash before ASCII punctuation. */
const ESCAPED_CHARACTER = /\\([!-/:-@[-`{-~])/g;

/** A character {@link sanitizeNoteContent} set aside, by its code. */
// eslint-disable-next-line no-control-regex -- why: NUL marks a set-aside character on purpose; stored text cannot contain one
const SHIELDED_CHARACTER = /\u0000(\d+)\u0000/g;

/**
 * Strips Markdoc tags from a note and formats any `{% date %}` tags with the
 * caller's resolved date/time preferences.
 *
 * @param content - Raw note content (may contain Markdoc tags + markdown)
 * @param prefs - Fully-resolved format prefs (acting user for exports/PDFs)
 * @param options - The names to print for mention tags
 * @returns Plain, human-readable text safe for CSV/PDF rendering
 */
export const sanitizeNoteContent = (
  content: string,
  prefs: ResolvedFormatPrefs,
  options: SanitizeNoteContentOptions = {}
): string => {
  if (!content) return "";

  const withoutMarkdoc = sanitizeMarkdocTags(content, prefs, options);
  const decodedEntities = decodeHtmlEntities(withoutMarkdoc);

  // Text the author typed literally keeps its characters: a backslash
  // escape (`@\[0\]`, `\*`) and the inside of code (`@[0]` in a code block)
  // are set aside before the formatting is stripped and put back as
  // themselves. NUL is free to mark them: Postgres text cannot hold one.
  const shield = (character: string) =>
    `\u0000${character.charCodeAt(0)}\u0000`;
  const shielded = decodedEntities
    .replace(CODE, (code, fence?: string) => {
      const marker = fence ?? "`";
      const inner = code.slice(marker.length, code.length - marker.length);
      return `${marker}${inner.replace(/[!-/:-@[-`{-~]/g, shield)}${marker}`;
    })
    .replace(ESCAPED_CHARACTER, (_escape, character: string) =>
      shield(character)
    );
  return cleanMarkdownFormatting(shielded, {
    preserveLineBreaks: true,
  }).replace(SHIELDED_CHARACTER, (_shield, code: string) =>
    String.fromCharCode(Number(code))
  );
};
