/**
 * Tests for the bracket rules of the Markdown cleaner: which brackets it
 * removes and which it leaves as typed.
 *
 * The other rules, and how long a clean takes, are covered through its main
 * caller in `note-sanitizer.server.test.ts`.
 *
 * @see {@link file://./markdown-cleaner.ts}
 */
import { describe, expect, it } from "vitest";
import { cleanMarkdownFormatting } from "./markdown-cleaner";

// @vitest-environment node

describe("cleanMarkdownFormatting", () => {
  it.each([
    [
      "a link",
      "see [the manual](https://example.com) now",
      "see the manual now",
    ],
    ["two links", "[a](b) and [c](d)", "a and c"],
    ["an image", "before ![a photo](x.png) after", "before after"],
    ["a reference definition", "text [ref]: https://example.com", "text"],
    ["plain brackets", "size [L] only", "size L only"],
    ["a link without a target", "[a]() b", "a() b"],
    ["a target that never closes", "[a](b c", "a(b c"],
    ["a bracket that never closes", "see [1 and [2", "see [1 and [2"],
    ["an open bracket before a link", "[x [a](b)", "x [a"],
    ["brackets with nothing in them", "[](a[b](c)", "(ab"],
  ])("handles %s", (_name, markdown, text) => {
    expect(cleanMarkdownFormatting(markdown)).toBe(text);
  });
});
