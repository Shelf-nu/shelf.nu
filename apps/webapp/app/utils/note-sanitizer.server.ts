import { checkExhaustiveSwitch } from "./check-exhaustive-switch";
import { formatDate, type ResolvedFormatPrefs } from "./date-format";
import type { MarkdocTagName } from "./markdoc.config";
import { cleanMarkdownFormatting } from "./markdown-cleaner";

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
 * @param names - Collects what people typed: the names of records, and the
 *   values and remarks stored in `name` tags. The returned text holds a mark
 *   for each instead of the name, so cleaning it cannot change them.
 */
const sanitizeMarkdocTags = (
  text: string,
  prefs: ResolvedFormatPrefs,
  names: string[]
): string =>
  text.replace(
    MARKDOC_TAG_REGEX,
    (_fullMatch, tagName: string, rawAttributes: string) => {
      const attrs = parseMarkdocAttributes(rawAttributes);
      // The quote is the only character the note writers escape, so any other
      // entity in a name was typed.
      const markName = (name = "") =>
        name
          ? `${NAME_MARK}${
              names.push(name.replace(/&quot;/g, '"')) - 1
            }${NAME_MARK}`
          : "";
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
          const oldText = decodeHtmlEntities(attrs.oldText ?? "");
          const newText = decodeHtmlEntities(attrs.newText ?? "");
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

/**
 * Strips Markdoc tags from a note and formats any `{% date %}` tags with the
 * caller's resolved date/time preferences. Markdown is stripped from the words
 * around the tags. Names, and the values and remarks in `name` tags, stay as
 * typed, as on the Activity tab.
 *
 * @param content - Raw note content (may contain Markdoc tags + markdown)
 * @param prefs - Fully-resolved format prefs (acting user for exports/PDFs)
 * @returns Plain, human-readable text safe for CSV/PDF rendering
 */
export const sanitizeNoteContent = (
  content: string,
  prefs: ResolvedFormatPrefs
): string => {
  if (!content) return "";

  const names: string[] = [];
  const withoutMarkdoc = sanitizeMarkdocTags(
    // A mark already in the note would be taken for the place of a name.
    content.replaceAll(NAME_MARK, ""),
    prefs,
    names
  );
  const decodedEntities = decodeHtmlEntities(withoutMarkdoc);

  return cleanMarkdownFormatting(decodedEntities, {
    preserveLineBreaks: true,
  }).replace(NAME_MARK_REGEX, (mark, index) => names[Number(index)] ?? mark);
};
