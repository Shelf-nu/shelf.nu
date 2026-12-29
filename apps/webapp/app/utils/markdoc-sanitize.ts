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

/**
 * Removes Markdoc tag delimiters (`{%` and `%}`) from user-supplied text and
 * trims it, so the text can neither open nor close a tag once concatenated
 * into note content.
 *
 * Removing a pair can bring two characters together that form a NEW delimiter,
 * so a plain replace is NOT enough:
 *
 * ```
 * "{{% … /%}}".replace(/\{%|%\}/g, "")  ===  "{% … /%}"   // a working tag!
 * ```
 *
 * The text is therefore walked once, and each character is compared with the
 * last one KEPT. When the two form a delimiter, both are dropped, so the next
 * character meets whatever stood before the pair. No two neighbours in the
 * result can form a delimiter, and cleaning it again changes nothing.
 *
 * Nullish input yields `""` rather than throwing. Many call sites splice
 * optional fields, and a sanitizer that can crash the mutation it guards
 * invites being skipped — mirrors `sanitizeUnitOfMeasureLabel`.
 *
 * @param raw - Untrusted user content
 * @returns The content with every `{%` / `%}` sequence removed, trimmed
 */
export function stripMarkdocDelimiters(raw: string | null | undefined): string {
  const kept: string[] = [];

  for (const char of raw ?? "") {
    const pair = `${kept.at(-1) ?? ""}${char}`;
    if (pair === "{%" || pair === "%}") {
      kept.pop();
    } else {
      kept.push(char);
    }
  }

  return kept.join("").trim();
}
