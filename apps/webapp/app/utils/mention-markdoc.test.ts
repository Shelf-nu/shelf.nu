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
  MAX_MENTION_TAGS_PER_NOTE,
  MAX_MENTIONS_PER_NOTE,
  buildMentionTag,
  buildNoteContentWithMentions,
  extractMentionedUserIds,
  isMentionUserId,
  buildMentionRoleTag,
  ROLE_MENTIONED_TWICE_MESSAGE,
  TOO_MANY_MENTION_TAGS_MESSAGE,
  TOO_MANY_MENTIONS_MESSAGE,
} from "./mention-markdoc";
import type { NoteContentWithMentions } from "./mention-markdoc";

// @vitest-environment node

const ALICE = "5f0c8a52-3d0e-4a53-9a4e-1f6c2f1f8a01";
const BOB = "clx9z3k2p0001abcd1234efgh";

/**
 * Builds the content and fails the test when it is refused, for the cases
 * where every mention is expected to be stored.
 */
const buildOk = (
  args: Parameters<typeof buildNoteContentWithMentions>[0]
): NoteContentWithMentions => {
  const result = buildNoteContentWithMentions(args);
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result;
};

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
    const result = buildOk({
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
    const result = buildOk({
      content: "@[0] and again @[0]",
      mentionUserIds: [ALICE],
      allowedUserIds: [ALICE],
    });

    expect(result.mentionedUserIds).toEqual([ALICE]);
    expect(tagNamesIn(result.content)).toEqual(["mention", "mention"]);
  });

  it("refuses an 11th person instead of storing a placeholder", () => {
    const ids = Array.from(
      { length: MAX_MENTIONS_PER_NOTE + 1 },
      (_, index) => `user-${index}`
    );
    const result = buildNoteContentWithMentions({
      content: ids.map((_, index) => `@[${index}]`).join(" "),
      mentionUserIds: ids,
      allowedUserIds: ids,
    });

    expect(result).toEqual({
      ok: false,
      reason: "tooManyPeople",
      message: TOO_MANY_MENTIONS_MESSAGE,
    });
  });

  it("accepts exactly 10 people and a role on top", () => {
    const ids = Array.from(
      { length: MAX_MENTIONS_PER_NOTE },
      (_, index) => `user-${index}`
    );
    const result = buildOk({
      content: `${ids.map((_, index) => `@[${index}]`).join(" ")} @[10]`,
      mentionUserIds: [...ids, "role:BASE"],
      allowedUserIds: ids,
      allowedRoles: ["BASE"],
    });

    expect(result.mentionedUserIds).toEqual(ids);
    expect(result.mentionedRoles).toEqual(["BASE"]);
    expect(result.content).not.toMatch(/@\[\d+\]/);
  });

  it("refuses a comment that names one person in more chips than a comment may hold", () => {
    const result = buildNoteContentWithMentions({
      content: Array.from(
        { length: MAX_MENTION_TAGS_PER_NOTE + 1 },
        () => "@[0]"
      ).join(" "),
      mentionUserIds: ["user-0"],
      allowedUserIds: ["user-0"],
    });

    expect(result).toEqual({
      ok: false,
      reason: "tooManyTags",
      message: TOO_MANY_MENTION_TAGS_MESSAGE,
    });
  });

  it("accepts one person named in as many chips as a comment may hold", () => {
    const result = buildOk({
      content: Array.from(
        { length: MAX_MENTION_TAGS_PER_NOTE },
        () => "@[0]"
      ).join(" "),
      mentionUserIds: ["user-0"],
      allowedUserIds: ["user-0"],
    });

    expect(result.mentionedUserIds).toEqual(["user-0"]);
  });

  it("refuses the same role twice", () => {
    const result = buildNoteContentWithMentions({
      content: "@[0] and @[1]",
      mentionUserIds: ["role:BASE", "role:BASE"],
      allowedUserIds: [],
      allowedRoles: ["BASE"],
    });

    expect(result).toEqual({
      ok: false,
      reason: "roleTwice",
      message: ROLE_MENTIONED_TWICE_MESSAGE,
    });
  });

  it("stores a role as one tag naming the role", () => {
    const result = buildOk({
      content: "ask @[0]",
      mentionUserIds: ["role:MANAGER"],
      allowedUserIds: [],
      allowedRoles: ["MANAGER"],
    });

    expect(result.content).toBe(`ask {% mention role="MANAGER" /%}`);
    expect(result.mentionedRoles).toEqual(["MANAGER"]);
    expect(result.mentionedUserIds).toEqual([]);
  });

  it("keeps a role the author may not mention as text", () => {
    const result = buildOk({
      content: "ask @[0]",
      mentionUserIds: ["role:BASE"],
      allowedUserIds: [],
      allowedRoles: [],
    });

    expect(tagNamesIn(result.content)).toEqual([]);
    expect(result.mentionedRoles).toEqual([]);
  });

  it("never offers the owner as a role", () => {
    expect(() => buildMentionRoleTag("OWNER")).toThrow(TypeError);
    const result = buildOk({
      content: "ask @[0]",
      mentionUserIds: ["role:OWNER"],
      allowedUserIds: [],
      allowedRoles: ["OWNER"],
    });
    expect(result.mentionedRoles).toEqual([]);
  });

  describe("cannot be made to forge a mention", () => {
    it("drops a typed mention tag", () => {
      const result = buildOk({
        content: `hello {% mention id="${ALICE}" /%}`,
        mentionUserIds: [],
        allowedUserIds: [ALICE],
      });

      expect(tagNamesIn(result.content)).toEqual([]);
      expect(result.mentionedUserIds).toEqual([]);
      expect(extractMentionedUserIds(result.content)).toEqual([]);
    });

    it("drops a typed role tag", () => {
      const result = buildOk({
        content: `hello {% mention role="ADMIN" /%}`,
        mentionUserIds: [],
        allowedUserIds: [],
        allowedRoles: ["ADMIN"],
      });

      expect(tagNamesIn(result.content)).toEqual([]);
      expect(result.mentionedRoles).toEqual([]);
    });

    it("drops a typed tag whose delimiters are doubled", () => {
      const result = buildOk({
        content: `{{% mention id="${ALICE}" /%}}`,
        mentionUserIds: [],
        allowedUserIds: [ALICE],
      });

      expect(tagNamesIn(result.content)).toEqual([]);
    });

    it("leaves a typed placeholder with no id as text", () => {
      const result = buildOk({
        content: "ping @[0] and @[7]",
        mentionUserIds: [],
        allowedUserIds: [ALICE],
      });

      expect(result.content).toBe("ping @[0] and @[7]");
      expect(tagNamesIn(result.content)).toEqual([]);
      expect(result.mentionedUserIds).toEqual([]);
    });

    it("leaves a placeholder whose id the picker would not offer as text", () => {
      const result = buildOk({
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
      const result = buildOk({
        content: "ping @[0]",
        mentionUserIds: [id],
        // Even if a caller's allow-list were wrong, the shape check holds.
        allowedUserIds: [String(id)],
      });

      expect(tagNamesIn(result.content)).toEqual([]);
      expect(result.mentionedUserIds).toEqual([]);
    });

    it("cannot complete a tag around a placeholder", () => {
      const result = buildOk({
        content: `{% audit_images count=1 ids="@[0]" /%} {@[0]%}`,
        mentionUserIds: [ALICE],
        allowedUserIds: [ALICE],
      });

      expect(tagNamesIn(result.content)).toEqual(["mention", "mention"]);
      expect(result.mentionedUserIds).toEqual([ALICE]);
    });
  });
});

describe("a placeholder where Markdoc reads no tag", () => {
  /**
   * What must hold wherever a placeholder sits: the returned ids are exactly
   * the mentions the parser finds, and no tag text is left outside a parsed
   * tag (which would render as raw `{% mention ... %}` with the person's id).
   */
  function expectAgreement(result: {
    content: string;
    mentionedUserIds: string[];
  }) {
    expect(result.mentionedUserIds).toEqual(
      extractMentionedUserIds(result.content)
    );
    const tagTexts = result.content.match(/\{%/g)?.length ?? 0;
    expect(tagTexts).toBe(tagNamesIn(result.content).length);
  }

  const build = (content: string) =>
    buildOk({
      content,
      mentionUserIds: [ALICE, BOB],
      allowedUserIds: [ALICE, BOB],
    });

  it.each([
    ["inline code", "see `@[0]` here"],
    ["after a backslash", "see \\@[0] here"],
    ["image alt text", "![@[0]](/static/images/pic.png)"],
  ])("mentions nobody from %s and leaves plain text", (_place, content) => {
    const result = build(content);

    expectAgreement(result);
    expect(result.mentionedUserIds).toEqual([]);
    expect(result.content).toContain("@[0]");
    expect(result.content).not.toContain("{%");
    expect(result.content).not.toContain(ALICE);
  });

  // Markdoc reads tags inside a fenced block and a link label, and the
  // renderer shows the name there, so these two are real mentions.
  it.each([
    ["a fenced code block", "```\n@[0]\n```"],
    ["a link label", "[ask @[0]](/bookings)"],
  ])(
    "mentions the person from %s, as the renderer shows them",
    (_p, content) => {
      const result = build(content);

      expectAgreement(result);
      expect(result.mentionedUserIds).toEqual([ALICE]);
      const rendered = JSON.stringify(
        Markdoc.transform(Markdoc.parse(result.content), {
          ...markdocConfig,
          variables: { mentionNames: { [ALICE]: "Sam" } },
        })
      );
      expect(rendered).toContain("@Sam");
      expect(rendered).not.toContain(ALICE);
    }
  );

  it("agrees with the parser for a placeholder in a link label", () => {
    const result = build("[ask @[0]](/bookings) and @[1]");

    expectAgreement(result);
    expect(result.mentionedUserIds).toContain(BOB);
  });

  it("still mentions the people placed in ordinary text beside one in code", () => {
    const result = build("`@[0]` but really @[1] and @[0]");

    expectAgreement(result);
    expect(result.mentionedUserIds).toEqual([BOB, ALICE]);
    expect(result.content).toContain("`@[0]`");
  });

  it("does not spend the limit on placeholders that are not tags", () => {
    const ids = Array.from(
      { length: MAX_MENTIONS_PER_NOTE + 1 },
      (_, index) => `user-${index}`
    );
    const inCode = "`@[0]` ";
    const rest = ids
      .slice(1)
      .map((_, index) => `@[${index + 1}]`)
      .join(" ");
    const result = buildOk({
      content: inCode + rest,
      mentionUserIds: ids,
      allowedUserIds: ids,
    });

    expectAgreement(result);
    expect(result.mentionedUserIds).toEqual(ids.slice(1));
  });
});

describe("a mention alone on a line after a line break (Shift+Enter)", () => {
  /** The stored content, and the note as it renders. */
  const store = (content: string) => {
    const stored = buildOk({
      content,
      mentionUserIds: [ALICE, BOB],
      allowedUserIds: [ALICE, BOB],
    }).content;
    const html = Markdoc.renderers.html(
      Markdoc.transform(Markdoc.parse(stored), {
        ...markdocConfig,
        variables: { mentionNames: { [ALICE]: "Alice", [BOB]: "Bob" } },
      })
    );
    return { stored, html };
  };
  const chip = (name: string) => `<span class="mention-chip">@${name}</span>`;

  it("stores no backslash, and shows the mention on its own line", () => {
    const { stored, html } = store("please check\\\n@[0] ");

    expect(stored).toBe(`please check\n${buildMentionTag(ALICE)}`);
    expect(html).toBe(
      `<article><p>please check</p><p>${chip("Alice")}</p></article>`
    );
  });

  it.each([
    ["more text after it", "check\\\n@[0]\n\nthanks"],
    ["two breaks before it", "check\\\n\\\n@[0]"],
    ["Windows line ends", "check\\\r\n@[0]\r\n"],
    ["a quote around it", "> check\\\n> @[0]"],
    ["a list item around it", "1. check\\\n   @[0]"],
  ])("shows no backslash with %s", (_name, content) => {
    const { html } = store(content);

    expect(html).not.toContain("\\");
    expect(html).toContain(chip("Alice"));
  });

  it("keeps mentions on lines of their own apart", () => {
    expect(store("@[0]\\\n@[1]").html).toBe(
      `<article><p>${chip("Alice")}</p><p>${chip("Bob")}</p></article>`
    );
  });

  it.each([
    ["text follows the mention", "check\\\n@[0], please"],
    ["the mention's line breaks again", "check\\\n@[0]\\\nthanks"],
  ])("keeps the line break when %s", (_name, content) => {
    const { stored, html } = store(content);

    expect(stored).toContain("check\\\n");
    expect(html).toContain(`check<br>${chip("Alice")}`);
  });

  it("keeps a backslash in a code block, which is code", () => {
    const code = "```\nrun \\\n@[0]\n```";

    expect(store(`${code}\n\nand\\\n@[0]`).stored).toBe(
      `${code}\n\nand\n@[0]`.replaceAll("@[0]", buildMentionTag(ALICE))
    );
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

describe("role mention tags", () => {
  it("never reads a role tag as a person", () => {
    const stored = `${buildMentionTag(ALICE)} ${buildMentionRoleTag("ADMIN")}`;

    expect(extractMentionedUserIds(stored)).toEqual([ALICE]);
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

  it("renders a role as its plural label, with no link and nobody listed", () => {
    const html = render(buildMentionRoleTag("BASE"), {
      [ALICE]: "Alice Example",
    });

    expect(html).toContain('<span class="mention-chip">@Base users</span>');
    expect(html).not.toContain("href");
    expect(html).not.toContain("Alice");
  });

  it("renders the current name for the id", () => {
    expect(
      render(`hi ${buildMentionTag(ALICE)}`, { [ALICE]: "Alice Example" })
    ).toContain('hi <span class="mention-chip">@Alice Example</span>');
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
