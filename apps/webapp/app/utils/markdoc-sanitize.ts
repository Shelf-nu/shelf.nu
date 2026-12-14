/**
 * Markdoc delimiter sanitization.
 *
 * Note content is stored as text and rendered through Markdoc, so any `{%` /
 * `%}` sequence in stored content becomes a live tag at render time. Values a
 * user controls (booking names, asset titles, kit names, tag names, free-form
 * note bodies) must therefore be stripped of those delimiters before being
 * spliced into note content as literal text.
 *
 * Lives in its own module rather than in `~/utils/markdoc-wrappers` because
 * `asset-quantity` needs it too and `markdoc-wrappers` already imports from
 * `asset-quantity` — importing back the other way would be a cycle.
 *
 * Prefer a wrapper from `~/utils/markdoc-wrappers` when the value should render
 * as a link or badge; those place it inside a quoted, escaped attribute. Reach
 * for this only when the value must appear as plain text.
 *
 * @see {@link file://./markdoc-wrappers.ts}
 * @see {@link file://./../components/markdown/link-component.tsx} the
 *   render-time guard that also covers content stored before this existed
 */

/** Matches an opening or closing Markdoc tag delimiter. */
const DELIMITER = /\{%|%\}/g;

/**
 * Removes Markdoc tag delimiters (`{%` and `%}`) from text, leaving its
 * whitespace alone. The building block of {@link stripMarkdocDelimiters}, for
 * callers that sanitize a piece of a longer string and must keep the spaces at
 * its edges (see `sanitizeStoredNoteContentKeepingMentions`).
 *
 * Repeats until the string stops changing. A single pass is NOT enough: it
 * can *create* a delimiter out of the characters left behind:
 *
 * ```
 * "{{% … /%}}".replace(/\{%|%\}/g, "")  ===  "{% … /%}"   // a working tag!
 * ```
 *
 * so doubling the delimiters would slip a live tag past a single-pass strip.
 * Each pass strictly shortens the string, so the loop always terminates.
 *
 * @param raw - Untrusted user content
 * @returns The content with every `{%` / `%}` sequence removed, untrimmed
 */
export function removeMarkdocDelimiters(raw: string): string {
  let sanitized = raw;
  let previous: string;

  do {
    previous = sanitized;
    sanitized = sanitized.replace(DELIMITER, "");
  } while (sanitized !== previous);

  return sanitized;
}

/**
 * Removes Markdoc tag delimiters (`{%` and `%}`) from user-supplied text and
 * trims it, so the text can neither open nor close a tag once concatenated
 * into note content. See {@link removeMarkdocDelimiters} for why the removal
 * loops.
 *
 * Nullish input yields `""` rather than throwing. Many call sites splice
 * optional fields, and a sanitizer that can crash the mutation it guards
 * invites being skipped. Mirrors `sanitizeUnitOfMeasureLabel`.
 *
 * @param raw - Untrusted user content
 * @returns The content with every `{%` / `%}` sequence removed, trimmed
 */
export function stripMarkdocDelimiters(raw: string | null | undefined): string {
  return removeMarkdocDelimiters(raw ?? "").trim();
}
