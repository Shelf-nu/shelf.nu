/**
 * Tests for the mention tag: building it, swapping placeholders for it,
 * reading it back, and keeping it through a rewrite.
 *
 * The forgery cases assert on the parsed Markdoc tree, not on the string: a
 * mention exists only if the parser finds a `mention` tag.
 *
 * @see {@link file://./mention-markdoc.ts}
 */
import Markdoc from "@markdoc/markdoc";
import { describe, expect, it } from "vitest";
import { markdocConfig, MENTION_UNRESOLVED_NAME } from "./markdoc.config";
import {
  MAX_MENTIONS_PER_NOTE,
  buildMentionTag,
  buildNoteContentWithMentions,
  extractMentionedUserIds,
  isMentionUserId,
  sanitizeNoteContentKeepingMentions,
} from "./mention-markdoc";

// @vitest-environment node

const ALICE = "5f0c8a52-3d0e-4a53-9a4e-1f6c2f1f8a01";
const BOB = "clx9z3k2p0001abcd1234efgh";

/** Every tag node the parser finds, by tag name. */
const tagNamesIn = (content: string) =>
  [...Markdoc.parse(content).walk()]
    .filter((node) => node.type === "tag")
    .map((node) => node.tag);

describe("buildMentionTag", () => {
  it("stores the id only", () => {
    expect(buildMentionTag(ALICE)).toBe(`{% mention id="${ALICE}" /%}`);
  });

  it.each(['a" other="b', "a b", "{% x %}", "", "é", "a".repeat(65)])(
    "refuses %j as a user id",
    (value) => {
      expect(isMentionUserId(value)).toBe(false);
      expect(() => buildMentionTag(value)).toThrow(TypeError);
    }
  );
});

describe("buildNoteContentWithMentions", () => {
  it("swaps a placeholder for a tag when the id is allowed", () => {
    const result = buildNoteContentWithMentions({
      content: "hi @[0], see @[1]",
      mentionUserIds: [ALICE, BOB],
      allowedUserIds: [ALICE, BOB],
    });

    expect(result.content).toBe(
      `hi ${buildMentionTag(ALICE)}, see ${buildMentionTag(BOB)}`
    );
    expect(result.mentionedUserIds).toEqual([ALICE, BOB]);
    expect(extractMentionedUserIds(result.content)).toEqual([ALICE, BOB]);
  });

  it("counts a person mentioned twice once", () => {
    const result = buildNoteContentWithMentions({
      content: "@[0] and again @[0]",
      mentionUserIds: [ALICE],
      allowedUserIds: [ALICE],
    });

    expect(result.mentionedUserIds).toEqual([ALICE]);
    expect(tagNamesIn(result.content)).toEqual(["mention", "mention"]);
  });

  it("stops at the limit and leaves later placeholders as text", () => {
    const ids = Array.from(
      { length: MAX_MENTIONS_PER_NOTE + 2 },
      (_, index) => `user-${index}`
    );
    const result = buildNoteContentWithMentions({
      content: ids.map((_, index) => `@[${index}]`).join(" "),
      mentionUserIds: ids,
      allowedUserIds: ids,
    });

    expect(result.mentionedUserIds).toEqual(
      ids.slice(0, MAX_MENTIONS_PER_NOTE)
    );
    expect(result.content.endsWith("@[10] @[11]")).toBe(true);
  });

  describe("cannot be made to forge a mention", () => {
    it("drops a typed mention tag", () => {
      const result = buildNoteContentWithMentions({
        content: `hello {% mention id="${ALICE}" /%}`,
        mentionUserIds: [],
        allowedUserIds: [ALICE],
      });

      expect(tagNamesIn(result.content)).toEqual([]);
      expect(result.mentionedUserIds).toEqual([]);
      expect(extractMentionedUserIds(result.content)).toEqual([]);
    });

    it("drops a typed tag whose delimiters are doubled", () => {
      const result = buildNoteContentWithMentions({
        content: `{{% mention id="${ALICE}" /%}}`,
        mentionUserIds: [],
        allowedUserIds: [ALICE],
      });

      expect(tagNamesIn(result.content)).toEqual([]);
    });

    it("leaves a typed placeholder with no id as text", () => {
      const result = buildNoteContentWithMentions({
        content: "ping @[0] and @[7]",
        mentionUserIds: [],
        allowedUserIds: [ALICE],
      });

      expect(result.content).toBe("ping @[0] and @[7]");
      expect(tagNamesIn(result.content)).toEqual([]);
      expect(result.mentionedUserIds).toEqual([]);
    });

    it("leaves a placeholder whose id the picker would not offer as text", () => {
      const result = buildNoteContentWithMentions({
        content: "ping @[0] and @[1]",
        mentionUserIds: [BOB, ALICE],
        allowedUserIds: [ALICE],
      });

      expect(result.content).toBe(`ping @[0] and ${buildMentionTag(ALICE)}`);
      expect(result.mentionedUserIds).toEqual([ALICE]);
      expect(extractMentionedUserIds(result.content)).toEqual([ALICE]);
    });

    it.each([
      ['x" /%}{% audit_images count=1 ids="stolen'],
      [{ toString: () => ALICE }],
      [null],
      [42],
    ])("ignores a submitted id that is not a plain user id: %j", (id) => {
      const result = buildNoteContentWithMentions({
        content: "ping @[0]",
        mentionUserIds: [id],
        // Even if a caller's allow-list were wrong, the shape check holds.
        allowedUserIds: [String(id)],
      });

      expect(tagNamesIn(result.content)).toEqual([]);
      expect(result.mentionedUserIds).toEqual([]);
    });

    it("cannot complete a tag around a placeholder", () => {
      const result = buildNoteContentWithMentions({
        content: `{% audit_images count=1 ids="@[0]" /%} {@[0]%}`,
        mentionUserIds: [ALICE],
        allowedUserIds: [ALICE],
      });

      expect(tagNamesIn(result.content)).toEqual(["mention", "mention"]);
      expect(result.mentionedUserIds).toEqual([ALICE]);
    });
  });
});

describe("extractMentionedUserIds", () => {
  it("returns distinct ids in order and ignores other tags", () => {
    const content = `${buildMentionTag(
      BOB
    )} {% date value="2026-01-01" /%} ${buildMentionTag(
      ALICE
    )} ${buildMentionTag(BOB)}`;

    expect(extractMentionedUserIds(content)).toEqual([BOB, ALICE]);
  });

  it("returns nothing for plain text", () => {
    expect(extractMentionedUserIds("just @someone typed by hand")).toEqual([]);
  });
});

describe("sanitizeNoteContentKeepingMentions", () => {
  it("keeps mention tags and the spaces around them", () => {
    const stored = `thanks ${buildMentionTag(ALICE)} and ${buildMentionTag(
      BOB
    )}!`;

    expect(sanitizeNoteContentKeepingMentions(stored)).toBe(stored);
  });

  it("strips every other delimiter", () => {
    const stored = `{% audit_images count=1 ids="x" /%} ${buildMentionTag(
      ALICE
    )} {{% link to="javascript:alert(1)" text="x" /%}}`;

    const sanitized = sanitizeNoteContentKeepingMentions(stored);

    expect(tagNamesIn(sanitized)).toEqual(["mention"]);
    expect(extractMentionedUserIds(sanitized)).toEqual([ALICE]);
  });

  it("does not keep a tag that is not exactly the server's shape", () => {
    const sanitized = sanitizeNoteContentKeepingMentions(
      `{% mention id="${ALICE}" name="x" /%} {%mention id="${ALICE}"/%}`
    );

    expect(tagNamesIn(sanitized)).toEqual([]);
  });

  it("treats nullish content as empty", () => {
    expect(sanitizeNoteContentKeepingMentions(null)).toBe("");
    expect(sanitizeNoteContentKeepingMentions(undefined)).toBe("");
  });
});

describe("the mention tag in the Markdoc config", () => {
  /** The text a note renders to, with the given id-to-name map. */
  const render = (content: string, mentionNames?: Record<string, string>) =>
    Markdoc.renderers.html(
      Markdoc.transform(Markdoc.parse(content), {
        ...markdocConfig,
        variables: { mentionNames },
      })
    );

  it("renders the current name for the id", () => {
    expect(
      render(`hi ${buildMentionTag(ALICE)}`, { [ALICE]: "Alice Example" })
    ).toContain("hi @Alice Example");
  });

  it("escapes a name instead of rendering it as markup", () => {
    const html = render(buildMentionTag(ALICE), {
      [ALICE]: '<img src=x onerror="alert(1)">',
    });

    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("falls back to a neutral word without a name", () => {
    expect(render(buildMentionTag(ALICE))).toContain(
      `@${MENTION_UNRESOLVED_NAME}`
    );
    expect(render(buildMentionTag(ALICE), {})).toContain(
      `@${MENTION_UNRESOLVED_NAME}`
    );
  });

  it("does not read inherited properties as names", () => {
    expect(render(buildMentionTag("constructor"), {})).toContain(
      `@${MENTION_UNRESOLVED_NAME}`
    );
  });
});
