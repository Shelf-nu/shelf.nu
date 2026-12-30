/**
 * Reads an activity note's Markdoc source as plain text, or as text and link
 * runs, for the asset screen's notes list and a booking's comments.
 *
 * A note reads as one line (asset notes), or, with `multiline`, as a person
 * wrote it (booking comments): its lines stay, and its Markdown escapes,
 * bracketed URLs (`<https://...>`) and e-mail links read as on the web.
 *
 * Notes come from the webapp as stored, with its Markdoc tags (`link`, `name`,
 * `date`, `booking_status`, lists and badges). Each known tag becomes the words
 * it shows on the web. A tag this build does not know yet shows its `text`,
 * `value` or `name` attribute, so a tag the webapp adds later still reads as
 * its words instead of leaving a gap in the sentence.
 *
 * A `mention` tag names a person or a role. A person reads as "@" and the
 * name the caller's names map holds for their id, or "@former member" when the
 * map has none (the account is gone); a role reads as "@" and its plural label.
 * A mention always reads as plain text, never as a link.
 *
 * `markdocToSegments` reads the same note as text and link runs: each `link`
 * tag the app has a screen for (a booking, kit or asset the note names)
 * links to it, one it has none for (a person) stays text, a value someone
 * typed stays text, a comment's
 * Markdown `[label](https://...)` link reads as its label, and every other
 * URL or bare domain in the text links as typed.
 *
 * Pure (no React Native, Expo or `@/` imports) so it runs under Node's test
 * runner.
 *
 * @see {@link file://./../components/asset-detail/notes-section.tsx} one line
 * @see {@link file://./../components/bookings/booking-comment-row.tsx} `multiline`
 * @see {@link file://./text-links.ts} `findTextLinks`
 */

import { segmentText, type TextSegment } from "@shelf/links";
import { isOrganizationRole, ROLE_PLURAL_LABELS } from "@shelf/permissions";
import { opensInApp, parseWebUrl } from "./open-link";
import { findTextLinks } from "./text-links";

/** How the caller formats the parts that depend on the user's preferences. */
export interface NoteTextFormatters {
  /** A `date` tag's ISO value in the user's date format and timezone. */
  date: (iso: string) => string;
  /** A `booking_status` tag's status, as the app labels it. */
  status: (status: string) => string;
}

/** The name to show for each user id a mention tag names. */
export type MentionNames = Readonly<Record<string, string>>;

/** What a mention of a person reads as when the names map has no name for them. */
export const FORMER_MEMBER_MENTION = "@former member";

/** What a mention of a role this build does not know reads as. */
export const UNKNOWN_ROLE_MENTION = "@a role";

/** The words an unknown tag carries, in the order they are looked for. */
const FALLBACK_ATTRIBUTE = /\b(?:text|value|name)="([^"]*)"/;

/**
 * A Markdoc tag's attributes, as one capture group: `key="value"` pairs
 * (the value may hold any character but a quote, `%` included, because the
 * web app strips only whole `{%` and `%}` from typed values) and bare
 * `key=value` pairs (`count=3`, `chips=true`). A bare value never holds
 * `=`: otherwise a run like `a=a=a=...` in an unclosed tag splits into
 * pairs in exponentially many ways and the match never finishes.
 */
const ATTRIBUTES = String.raw`((?:[A-Za-z_][\w-]*=(?:"[^"]*"|[^\s"%/}=]+)\s*)*)`;

/**
 * Matches a self-closing Markdoc tag by name, attributes in group 1.
 *
 * @param names - A tag name, or names joined with `|`.
 * @returns A global pattern for `{% <name> <attributes> /%}`.
 */
function tagPattern(names: string): RegExp {
  return new RegExp(String.raw`{%\s*(?:${names})\s+${ATTRIBUTES}\/%}`, "g");
}

/** Any self-closing Markdoc tag, attributes in group 1. */
const ANY_TAG = new RegExp(
  String.raw`{%\s*[A-Za-z_][\w-]*\s*${ATTRIBUTES}\/%}`,
  "g"
);

/** A Markdoc tag left unread, which never links whatever it holds. */
const UNREAD_TAG = /{%[\s\S]*?%}/g;

/** Whether a self-closing tag is a `mention` tag. */
const IS_MENTION_TAG = /^{%\s*mention\s/;

/**
 * The words a mention tag reads as. Never empty: a mention the reader cannot
 * name still reads as one, so the sentence around it keeps its meaning.
 *
 * @param attributes - The tag's attributes
 * @param names - The name per user id; a missing id reads as a former member
 * @returns "@" and the person's name or the role's plural label
 */
function mentionText(attributes: string, names: MentionNames = {}): string {
  const id = tagAttribute(attributes, "id");
  const role = tagAttribute(attributes, "role");
  if (id === undefined && role !== undefined) {
    return isOrganizationRole(role)
      ? `@${ROLE_PLURAL_LABELS[role]}`
      : UNKNOWN_ROLE_MENTION;
  }
  const name =
    id !== undefined && Object.prototype.hasOwnProperty.call(names, id)
      ? names[id]?.trim()
      : "";
  return name ? `@${name}` : FORMER_MEMBER_MENTION;
}

/**
 * Converts Markdoc tag syntax in note content to readable plain text.
 *
 * @param content - The note's stored Markdoc source
 * @param format - Date and status formatting from the user's preferences
 * @param mentionNames - The name per user id for mention tags; an id it does
 *   not hold reads as a former member
 * @param layout - `multiline` keeps the note's line breaks and blank lines
 *   (at most one blank line in a row); otherwise the note reads as one line
 * @returns The note as plain text, one line unless `multiline` is set
 */
export function markdocToPlainText(
  content: string,
  format: NoteTextFormatters,
  mentionNames?: MentionNames,
  layout: { multiline?: boolean } = {}
): string {
  /** Replaces a tag by `read(attributes)`, or keeps it when that is null. */
  const readTag =
    (read: (attributes: string) => string | null | undefined) =>
    (tag: string, attributes: string) =>
      read(attributes) ?? tag;

  const text = content
    // {% link to="..." text="Display Text" /%} -> Display Text
    .replace(
      tagPattern("link"),
      readTag((a) => tagAttribute(a, "text"))
    )
    // {% name text="Shoot 2" /%} -> Shoot 2 (a value a person typed)
    .replace(
      tagPattern("name"),
      readTag((a) => tagAttribute(a, "text"))
    )
    // {% date value="2024-01-01T..." /%} -> date in the user's format + timezone
    .replace(
      tagPattern("date"),
      readTag((a) => {
        const iso = tagAttribute(a, "value");
        if (iso === undefined) return null;
        try {
          return format.date(iso);
        } catch {
          return iso;
        }
      })
    )
    // {% category_badge name="..." /%} and {% tag name="..." /%} -> name
    .replace(
      tagPattern("category_badge|tag"),
      readTag((a) => tagAttribute(a, "name"))
    )
    // {% booking_status status="RESERVED" ... /%} -> Reserved
    .replace(
      tagPattern("booking_status"),
      readTag((a) => {
        const status = tagAttribute(a, "status");
        return status === undefined ? null : format.status(status);
      })
    )
    // {% assets_list count=3 ... action="added" /%} -> 3 assets added
    // {% kits_list count=2 ... action="added" /%} -> 2 kits added
    .replace(tagPattern("assets_list|kits_list"), (tag, attributes: string) => {
      const count = /\bcount=(\d+)/.exec(attributes)?.[1];
      const action = tagAttribute(attributes, "action");
      if (count === undefined || action === undefined) return tag;
      const noun = tag.includes("kits_list") ? "kits" : "assets";
      return `${count} ${noun} ${action}`;
    })
    // {% description newText="..." /%} -> (description updated)
    .replace(tagPattern("description"), "(description updated)")
    // {% mention id="..." /%} -> @Name. Read in this last tag pass so a
    // name is never read as a tag itself. Any other tag shows the words it
    // carries, or nothing if it has none.
    .replace(ANY_TAG, (tag, attributes: string) =>
      IS_MENTION_TAG.test(tag)
        ? mentionText(attributes, mentionNames)
        : FALLBACK_ATTRIBUTE.exec(tag)?.[1] ?? ""
    )
    // Strip **bold** markers
    .replace(/\*\*/g, "")
    // Clean up &quot; entities
    .replace(/&quot;/g, '"');
  if (!layout.multiline) return text.replace(/\s+/g, " ").trim();
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * A Markdown backslash escape: a backslash before ASCII punctuation (group 1
 * is the character), or before a line break, which Markdown reads as a hard
 * line break.
 */
const MARKDOWN_ESCAPE = /\\([!-/:-@[-`{-~]|\n)/g;

/**
 * A one-character stand-in for each escaped bracket, parenthesis and
 * asterisk, so an escaped one never starts or ends a Markdown link and is
 * never taken for part of a bold marker. Private-use characters
 * no step of `markdocToPlainText` rewrites; the same characters typed into a
 * note are held as text first, so every stand-in is a generated one.
 */
const ESCAPED_STAND_IN: Readonly<Record<string, string>> = {
  "[": "\uE002",
  "]": "\uE003",
  "(": "\uE004",
  ")": "\uE005",
  "*": "\uE006",
};

/** The character each stand-in stands for. */
const STOOD_IN = Object.fromEntries(
  Object.entries(ESCAPED_STAND_IN).map(([character, standIn]) => [
    standIn,
    character,
  ])
);

/**
 * Removes Markdown backslash escapes, as a Markdown reader shows them: the
 * escaped character stays, the backslash goes, and an escaped line break is
 * a line break. Escaped characters already replaced by their stand-ins
 * ({@link ESCAPED_STAND_IN}) read as the characters again.
 */
function unescapeMarkdown(text: string): string {
  return text
    .replace(MARKDOWN_ESCAPE, (_escape, character: string) => character)
    .replace(/[\uE002-\uE006]/g, (standIn) => STOOD_IN[standIn] ?? standIn);
}

/** A Markdoc `link` tag, with its attributes in group 1. */
const LINK_TAG = tagPattern("link");

/**
 * A Markdoc `category_badge` or `tag` badge, with its attributes in group 1.
 * Its `name` is a value someone typed, shown as badge text on the web.
 */
const BADGE_TAG = tagPattern("category_badge|tag");

/** A Markdoc `name` tag, with its attributes in group 1. */
const NAME_TAG = tagPattern("name");

/** A Markdoc `mention` tag, with its attributes in group 1. */
const MENTION_TAG = tagPattern("mention");

/**
 * A Markdown link to an http(s) URL: label in group 1, URL in group 2. The
 * URL may hold balanced parentheses (`.../Mercury_(planet)`).
 */
const MARKDOWN_LINK =
  /\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/gi;

/**
 * A Markdown link to an e-mail address or a phone number, the other two kinds
 * of link the web app's comment editor makes: label in group 1.
 */
const MARKDOWN_CONTACT_LINK =
  /\[([^\]\n]+)\]\((?:mailto|tel):(?:[^\s()]|\([^\s()]*\))+\)/gi;

/**
 * A URL in angle brackets, which is how the web app's comment editor stores a
 * link whose text is its own URL: the URL in group 1. The first alternative
 * takes an escaped character whole, so `\<` never opens one.
 */
const BRACKETED_URL =
  /\\[!-/:-@[-`{-~]|<((?:https?:\/\/|mailto:|tel:)[^\s<>]+)>/gi;

/**
 * Markdown code. Group 1 is a fenced block, from its opening line (which may
 * follow a list or quote marker) to its closing line, or to the end of the
 * note without one. A closing line holds at least as many of the opener's own
 * character and nothing after them, behind a quote marker only when the
 * opener is. Group 5 is a code span, which closes on as many backticks
 * as open it and stays inside its paragraph or list item. The first two
 * alternatives take an escaped character and a Markdoc tag whole, so a
 * backtick in either never opens code; the last takes backticks that open
 * none.
 */
const MARKDOWN_CODE =
  /\\[!-/:-@[-`{-~]|{%[\s\S]*?%}|(^(?=(?:[ \t]|(?:[-*+]|\d+[.)])[ \t])*(>)?)(?:[ \t]*(?:>|(?:[-*+]|\d+[.)])[ \t]))*[ \t]*(([`~])\4{2,})(?!\4)(?:(?<=~)|(?=[^`\n]*$))[^\n]*(?:\n(?:[\s\S]*?\n)??(?:[ \t]|\2)*\3\4*[ \t]*$|[\s\S]*))|((`+)(?!`)(?:[^\n]|\n(?![ \t]*(?:\n|>|#|`{3}|~{3}|[-*+][ \t]|\d+[.)][ \t])))*?(?<!`)\6(?!`))|`+/gm;

/**
 * Stand-in for a held run while the rest of the note is flattened: a
 * private-use character pair around the run's index, which no step of
 * `markdocToPlainText` rewrites. The same characters typed into a note are
 * held as text before anything else, so every stand-in is a generated one.
 */
const HELD_RUN = /\uE000(\d+)\uE001/g;

/** One attribute of a Markdoc tag, or undefined when the tag has none. */
function tagAttribute(attributes: string, name: string): string | undefined {
  return new RegExp(`\\b${name}="([^"]*)"`).exec(attributes)?.[1];
}

/** Text from a tag attribute or a Markdown label, cleaned like a note. */
function cleanRunText(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ");
}

/**
 * `to` resolved against the Shelf server, when that makes a page on that
 * server. A `link` tag names a Shelf page, so a `to` on any other host
 * opens nothing.
 */
function shelfPageUrl(to: string, shelfBaseUrl: string): string | null {
  try {
    const base = new URL(shelfBaseUrl);
    const url = new URL(to, base);
    return url.origin === base.origin ? url.href : null;
  } catch {
    return null;
  }
}

/** How much of a note may link outside Shelf. */
export interface NoteLinkOptions {
  /**
   * True for a comment a person wrote, whose Markdown `[label](url)` links
   * read as their label. False for a system note, where any Markdown in it
   * came from a value someone typed (a name, a custom field value) and must
   * not become a link that hides where it goes. The web app draws the same
   * line (`allowExternalLinks` on comments only).
   */
  allowExternalLinks: boolean;
  /**
   * True to read the note as a person wrote it: paragraphs, line breaks and
   * list lines stay on their own lines, and Markdown backslash escapes
   * (`\[`, `\~`, a backslash at a line end) read as the web shows them. With
   * `allowExternalLinks`, so do a URL in angle brackets (the URL alone) and a
   * link to an e-mail address or phone number (its label, as text: the app
   * opens web links only). Code (a span between backticks, a fenced block)
   * reads exactly as typed, backticks included: nothing in it is an escape, a
   * link or emphasis.
   * False (the default) reads the note as one line, as the asset notes list
   * shows it.
   */
  multiline?: boolean;
}

/**
 * How a booking comment is read: a person wrote it, so its Markdown links
 * read as their labels, as on the web, and its paragraphs and lines stay as
 * they were typed.
 */
export const BOOKING_COMMENT_READING: NoteLinkOptions = {
  allowExternalLinks: true,
  multiline: true,
};

/**
 * Reads an activity note as text and link runs, for a note shown with
 * tappable links.
 *
 * - A `link` tag links to the app screen for its page on the connected
 *   Shelf server. A page the app has no screen for (a team member) reads as
 *   its text: the in-app browser holds no Shelf session, so it would only
 *   show the web login.
 * - A `category_badge` or `tag` badge reads as its name, plain text.
 * - A `name` tag (a value someone typed) is plain text, unless the note's
 *   writer marked it `chips=true` (a custom field value), whose http(s)
 *   URLs link as typed, as on the web.
 * - A `mention` tag reads as "@" and a name, plain text.
 * - A Markdown link reads as its label and links, in comments only.
 * - In a multi-line comment, a URL in angle brackets reads as the URL and
 *   links, and an e-mail or phone link reads as its label, plain text.
 * - Every other URL or bare domain in the text links as typed.
 *
 * @param content - The note's stored Markdoc source
 * @param format - Date and status formatting from the user's preferences
 * @param shelfBaseUrl - Base URL of the connected Shelf server; a `link`
 *   tag's relative `to` resolves against it
 * @param options - Whether the note may link outside Shelf
 * @param mentionNames - The name per user id for mention tags; an id it does
 *   not hold reads as a former member
 * @returns The runs in order; their `text` joined reads exactly as
 *   `markdocToPlainText` does, except that a Markdown link reads as its label
 */
export function markdocToSegments(
  content: string,
  format: NoteTextFormatters,
  shelfBaseUrl: string,
  options: NoteLinkOptions,
  mentionNames?: MentionNames
): readonly TextSegment[] {
  const multiline = options.multiline === true;
  const code = new Set<TextSegment>();
  const held: (readonly TextSegment[])[] = [];
  const hold = (...runs: readonly TextSegment[]) =>
    `\uE000${held.push(runs) - 1}\uE001`;
  /**
   * A value read out of the note (a tag attribute, a Markdown label or URL)
   * with the stand-in characters it typed itself put back: they were held
   * before the value was read, and a held run inside another run is never
   * read back. A multi-line note's Markdown label may also hold a link of its
   * own, which reads as that link's words.
   */
  const typed = (value: string) =>
    value.replace(HELD_RUN, (token, index: string) => {
      const runs = held[Number(index)];
      const only = runs?.length === 1 ? runs[0] : undefined;
      return only && (multiline || only.type === "text") ? only.text : token;
    });

  // The stand-in characters a note types itself are held as text first,
  // so every stand-in left in the note is one this function made.
  let source = content.replace(/[\uE000-\uE006]/g, (character) =>
    hold({ type: "text", text: character })
  );
  if (multiline) {
    // Before anything in the note is read: the web shows code as typed. A
    // mention in a fenced block still reads as a name there; in a code span
    // the tag is code too.
    source = source
      .replace(/\r\n?/g, "\n")
      .replace(
        MARKDOWN_CODE,
        (
          match,
          fence?: string,
          _quote?: string,
          _run?: string,
          _mark?: string,
          span?: string
        ) => {
          const typedCode =
            fence?.replace(MENTION_TAG, (_tag, attributes: string) =>
              mentionText(attributes, mentionNames)
            ) ?? span;
          if (typedCode === undefined) return match;
          const run: TextSegment = { type: "text", text: typed(typedCode) };
          code.add(run);
          return hold(run);
        }
      );
  }
  source = source
    .replace(LINK_TAG, (tag, attributes: string) => {
      const text = tagAttribute(attributes, "text");
      const to = tagAttribute(attributes, "to");
      const url =
        to === undefined ? null : shelfPageUrl(typed(to), shelfBaseUrl);
      if (text === undefined || url === null) return tag;
      return opensInApp(url, shelfBaseUrl)
        ? hold({ type: "link", text: cleanRunText(typed(text)), url })
        : hold({ type: "text", text: cleanRunText(typed(text)) });
    })
    .replace(BADGE_TAG, (tag, attributes: string) => {
      const name = tagAttribute(attributes, "name");
      return name === undefined
        ? tag
        : hold({ type: "text", text: cleanRunText(typed(name)) });
    })
    .replace(NAME_TAG, (tag, attributes: string) => {
      const text = tagAttribute(attributes, "text");
      if (text === undefined) return tag;
      // A value marked chips=true (a custom field value) links its http(s)
      // URLs, exactly as the field itself does on the phone and the web;
      // any other typed value is plain text. The flag is read with the
      // typed text taken out, so a name that spells it out stays text.
      const flags = attributes.replace(/\btext="[^"]*"/g, "");
      return /\bchips=true\b/.test(flags)
        ? hold(...segmentText(cleanRunText(typed(text))))
        : hold({ type: "text", text: cleanRunText(typed(text)) });
    })
    // A name is held as text, so a name that reads like a domain never links.
    .replace(MENTION_TAG, (_tag, attributes: string) =>
      hold({
        type: "text",
        text: cleanRunText(mentionText(attributes, mentionNames)),
      })
    );
  if (multiline && options.allowExternalLinks) {
    // Before the escapes are read: a backslash inside the brackets is part of
    // the URL, as on the web.
    source = source.replace(BRACKETED_URL, (match, bracketed?: string) => {
      if (bracketed === undefined) return match;
      const url = typed(bracketed);
      return hold(
        parseWebUrl(url) !== null
          ? { type: "link", text: url, url }
          : { type: "text", text: url }
      );
    });
  }
  if (multiline) {
    // An escaped bracket, parenthesis or asterisk is a literal character: its
    // stand-in never starts or ends a Markdown link or a bold marker, and
    // reads as the character again in a link's label, its URL and the text. Every escape
    // is read before anything is linked, so an escape inside a typed URL is
    // gone from the URL.
    source = source.replace(
      MARKDOWN_ESCAPE,
      (escape, character: string) => ESCAPED_STAND_IN[character] ?? escape
    );
  }
  const unescape = multiline ? unescapeMarkdown : (text: string) => text;
  if (options.allowExternalLinks) {
    source = source.replace(
      MARKDOWN_LINK,
      (match, text: string, typedUrl: string) => {
        // Escapes first: a typed stand-in is still a held run here, so
        // reading the escapes never turns it into a bracket.
        // The label is cleaned before its escapes are read and its held runs
        // come back, so escaped asterisks and code in it stay as typed.
        const url = typed(unescape(typedUrl));
        return parseWebUrl(url) !== null
          ? hold({
              type: "link",
              text: typed(unescape(cleanRunText(text))),
              url,
            })
          : match;
      }
    );
    if (multiline) {
      source = source.replace(MARKDOWN_CONTACT_LINK, (_match, text: string) =>
        hold({ type: "text", text: typed(unescape(cleanRunText(text))) })
      );
    }
  }

  const plain = unescape(
    markdocToPlainText(source, format, undefined, { multiline })
  );
  const segments: TextSegment[] = [];
  let cursor = 0;
  for (const match of plain.matchAll(HELD_RUN)) {
    const runs = held[Number(match[1])];
    if (runs === undefined) continue;
    if (match.index > cursor) {
      segments.push(...linkPlainText(plain.slice(cursor, match.index)));
    }
    segments.push(...runs);
    cursor = match.index + match[0].length;
  }
  if (cursor < plain.length) {
    segments.push(...linkPlainText(plain.slice(cursor)));
  }
  return collapseBoundaries(segments, code);
}

/**
 * Links the URLs and domains in a stretch of a note's plain text. A tag
 * still in it (one no reader understood) stays text, so a value typed into
 * its attributes never becomes a link.
 */
function linkPlainText(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(UNREAD_TAG)) {
    if (match.index > cursor) {
      segments.push(...findTextLinks(text.slice(cursor, match.index)));
    }
    segments.push({ type: "text", text: match[0] });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) segments.push(...findTextLinks(text.slice(cursor)));
  return segments;
}

/**
 * Collapses the whitespace where runs meet, the way `markdocToPlainText`
 * collapses it inside one string: no space at the start or end of the note
 * and never two in a row across a run boundary. A run's own text is left
 * alone otherwise, so "Sam" next to " Lee" still reads "Sam Lee". Code keeps
 * the spaces it starts with: they are its first line's indentation.
 *
 * @param segments - The runs, in order
 * @param code - The runs that are Markdown code
 * @returns The runs with the whitespace between them collapsed
 */
function collapseBoundaries(
  segments: readonly TextSegment[],
  code: ReadonlySet<TextSegment>
): TextSegment[] {
  const out: TextSegment[] = [];
  let endsWithSpace = true;
  for (const segment of segments) {
    let text = segment.text;
    // Only spaces are dropped where runs meet: a line break a multi-line
    // note keeps stays.
    if (endsWithSpace && !code.has(segment))
      text = text.replace(/^[^\S\n]+/, "");
    if (text === "") continue;
    const previous = out[out.length - 1];
    // Neighbouring text runs read as one run, so a held name and the words
    // around it render as a single piece of text.
    if (segment.type === "text" && previous?.type === "text") {
      out[out.length - 1] = { ...previous, text: previous.text + text };
    } else {
      out.push({ ...segment, text });
    }
    endsWithSpace = /\s$/.test(text);
  }
  const last = out[out.length - 1];
  if (last && endsWithSpace) {
    const text = last.text.replace(/\s+$/, "");
    if (text === "") out.pop();
    else out[out.length - 1] = { ...last, text };
  }
  return out;
}
