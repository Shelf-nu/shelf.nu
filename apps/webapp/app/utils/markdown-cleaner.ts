/**
 * Cleans markdown formatting from a text string.
 * Shared between server and client utilities that need a plain-text representation.
 *
 * @param text - Text containing markdown to clean
 * @param options - Behaviour modifiers
 * @returns Plain text with markdown formatting removed
 */
export type CleanMarkdownFormattingOptions = {
  preserveLineBreaks?: boolean;
};

export const cleanMarkdownFormatting = (
  text: string,
  options: CleanMarkdownFormattingOptions = {}
): string => {
  const { preserveLineBreaks = false } = options;

  if (!text) return "";

  // Each bracket pattern also matches text it leaves as it is (a bracket that
  // closes nothing, up to the end), so that every pattern stays linear.
  let cleaned = text
    // Remove image references
    .replace(
      /!\[[^\]]*(?:\](?:\(([^)]*)(\)|$))?|$)/g,
      (match, target?: string, close?: string) => (target && close ? "" : match)
    )
    // Replace markdown links with their text
    .replace(
      /\[([^\]]+)(?:\](?:\(([^)]*)(\)|$))?|$)/g,
      (match, label: string, target?: string, close?: string) =>
        target && close ? label : match
    )
    .replace(/`{3}([\s\S]*?)`{3}/g, (_match, codeBlock) => codeBlock) // Remove code fence markers
    .replace(/`([^`]+)`/g, "$1") // Remove inline code markers
    .replace(/[*_~]+/g, "") // Remove emphasis characters
    .replace(/^\s{0,3}#{1,6}\s+/gm, "") // Remove heading markers
    .replace(/^\s{0,3}>\s?/gm, "") // Remove blockquote markers
    // Remove reference-style link definitions
    .replace(/\[[^\]]*(?:\](:\s*\S+)?|$)/g, (match, target?: string) =>
      target ? "" : match
    )
    // Remove remaining brackets
    .replace(/\[[^\]]*(?:\]|$)/g, (match) =>
      match.endsWith("]") ? match.replace(/\[|\]/g, "") : match
    );

  if (preserveLineBreaks) {
    cleaned = cleaned
      .replace(/\r/g, "")
      .split("\n")
      .map((line) => line.trim().replace(/[ \t]{2,}/g, " "))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n");
  } else {
    cleaned = cleaned.replace(/\r?\n/g, " ").replace(/\s+/g, " ");
  }

  return cleaned.trim();
};
