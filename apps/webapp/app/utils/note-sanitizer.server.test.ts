/**
 * Tests for the note sanitizer (`~/utils/note-sanitizer.server`).
 *
 * The sanitizer turns a stored note into the plain text that CSV exports and
 * generated PDFs carry, so these cases cover what a customer ends up reading:
 * each Markdoc tag the note builders emit is reduced to its human-readable
 * part, dates are formatted in the caller's preferences, and markdown
 * decoration is stripped while line breaks survive. A tag the sanitizer fails
 * to match leaks raw `{% … /%}` syntax into a downloaded file, which is the
 * failure these assertions exist to catch.
 *
 * @see {@link file://./note-sanitizer.server.ts}
 */
import { describe, expect, it } from "vitest";

import { buildAuditImagesNoteContent } from "~/modules/audit/note-content.server";
import { buildCategoryChangeNote } from "~/modules/note/helpers.server";
import { NOTE_MAX_CONTENT_LENGTH } from "./constants";
import { formatDate, HARDCODED_DEFAULT_PREFS } from "./date-format";
import {
  wrapAssetsWithDataForNote,
  wrapBookingStatusForNote,
  wrapCategoryForNote,
  wrapCustodianForNote,
  wrapDateForNote,
  wrapDescriptionForNote,
  wrapKitsForNote,
  wrapKitsWithDataForNote,
  wrapLinkForNote,
  wrapNameForNote,
  wrapTagForNote,
  wrapUserLinkForNote,
} from "./markdoc-wrappers";
import { buildMentionTag } from "./mention-markdoc";
import { sanitizeNoteContent } from "./note-sanitizer.server";

// why: HARDCODED_DEFAULT_PREFS is the concrete fallback prefs the formatter
// consumes; using it keeps these assertions independent of any user row.
const prefs = HARDCODED_DEFAULT_PREFS;

describe("sanitizeNoteContent", () => {
  const sanitize = (content: string) => sanitizeNoteContent(content, prefs);

  it("prints a backslash-escaped character as the character the author typed", () => {
    // The editor escapes typed Markdown characters: `@[0]` is stored escaped.
    expect(sanitize("typed by hand: @\\[0\\] and 2 \\* 3")).toBe(
      "typed by hand: @[0] and 2 * 3"
    );
  });

  it("keeps an escaped character followed by a typed < or > as typed", () => {
    expect(sanitize("2 \\*<3 and a \\_> b")).toBe("2 *<3 and a _> b");
  });

  it("keeps code ending in an escaped-looking character followed by <", () => {
    expect(sanitize("see `a*`<b>")).toBe("see a*<b>");
  });

  it("prints escaped backticks as backticks, not as code", () => {
    // Typed `a_b` as text: the editor stores each backtick and `_` escaped.
    expect(sanitize("see \\`a\\_b\\` here")).toBe("see `a_b` here");
  });

  it("prints a typed backslash before a backtick as typed", () => {
    // Typed \`a_b\`: each backslash, backtick and `_` is stored escaped.
    expect(sanitize("\\\\\\`a\\_b\\\\\\`")).toBe("\\`a_b\\`");
  });

  it("keeps a backslash inside code literal, even before the closing backtick", () => {
    expect(sanitize("run `a\\b` and `c\\`")).toBe("run a\\b and c\\");
  });

  it("keeps the characters inside code as typed", () => {
    expect(sanitize("see `a_[0]_b` and\n\n```\n@[0] stays *text*\n```")).toBe(
      "see a_[0]_b and\n\n@[0] stays *text*"
    );
  });

  it("keeps a fenced block that holds a three-backtick line, written between four-backtick fences", () => {
    expect(sanitize("````\n```\n````")).toBe("```");
    expect(sanitize("````\n```\n@[0] *text*\n```\n````")).toBe(
      "```\n@[0] *text*\n```"
    );
  });

  it("keeps code that holds a backtick, written between longer delimiters", () => {
    // The editor stores the code "a`*b*" padded, between two-backtick runs.
    expect(sanitize("run `` a`*b* `` now")).toBe("run a`*b* now");
    expect(sanitize("run ``a_b`` and `c_d`")).toBe("run a_b and c_d");
  });

  it("reads a single backtick inside longer delimiters as code, not as a delimiter", () => {
    expect(sanitize("``a`` *b* `c`")).toBe("a b c");
  });

  it("prints a mentioned name as saved, whatever punctuation it holds", () => {
    const names = { "u-1": "A_B", "u-2": "R&amp;D *team* [x]", "u-3": "`tick" };
    const print = (content: string) =>
      sanitizeNoteContent(content, prefs, { mentionNames: names });

    expect(print('hi {% mention id="u-1" /%}!')).toBe("hi @A_B!");
    expect(print('{% mention id="u-2" /%}')).toBe("@R&amp;D *team* [x]");
    expect(print('{% mention id="u-3" /%} and `code`')).toBe("@`tick and code");
    // Inside code a mention keeps its name and leaves no mark behind.
    expect(print('`{% mention id="u-1" /%}`')).toBe("@A_B");
  });

  describe("a mention prints as a word of its own", () => {
    const sam = '{% mention id="user-1" /%}';
    const zoe = '{% mention id="user-2" /%}';
    const admins = '{% mention role="ADMIN" /%}';
    const names = { "user-1": "QA Base", "user-2": "Zoe" };

    it.each([
      [
        "followed by a word",
        `hi ${sam} can you check`,
        "hi @QA Base can you check",
      ],
      [
        "glued to the next word",
        `hi ${sam}can you check`,
        "hi @QA Base can you check",
      ],
      ["glued to the word before", `hi${sam} there`, "hi @QA Base there"],
      [
        "followed by a comma",
        `thanks ${sam}, see you`,
        "thanks @QA Base, see you",
      ],
      ["in brackets", `ask (${sam})`, "ask (@QA Base)"],
      ["at the end", `thanks ${sam}`, "thanks @QA Base"],
      ["at the start", `${sam}can you check`, "@QA Base can you check"],
      [
        "next to another mention",
        `${sam}${zoe} please`,
        "@QA Base @Zoe please",
      ],
      [
        "a role glued to a word",
        `${admins}please check`,
        "@Administrators please check",
      ],
      [
        "next to a typed placeholder",
        `${sam} typed @\\[0\\]`,
        "@QA Base typed @[0]",
      ],
      ["before inline code", `${sam}\`npm test\``, "@QA Base npm test"],
      [
        "before a fenced block",
        `${sam}\n\n\`\`\`\n@[0] code\n\`\`\``,
        "@QA Base\n\n@[0] code",
      ],
      ["before a link", `${sam}[the docs](/docs)`, "@QA Base the docs"],
      ["inside bold", `**${sam}**can`, "@QA Base can"],
      ["glued to a digit", `room 4${sam}2`, "room 4 @QA Base 2"],
    ])("%s", (_case, content, expected) => {
      expect(sanitizeNoteContent(content, prefs, { mentionNames: names })).toBe(
        expected
      );
    });
  });

  // Both kinds of name are set aside while the note is cleaned: a record's
  // name comes escaped from its tag, a person's name comes from the database.
  describe("a mention next to the names of records", () => {
    const names = {
      zoe: "Zoe",
      markdown: "A_B *team* [x]",
      entities: "Tom &amp; &quot;TJ&quot;",
      marks: "\uE0000\uE000",
    };
    const at = (id: keyof typeof names) => buildMentionTag(id);
    const tag = (name: string) => wrapTagForNote({ name });

    it.each([
      ["right after a name", `${tag("Fragile")}${at("zoe")}`, "Fragile @Zoe"],
      ["right before a name", `${at("zoe")}${tag("Fragile")}`, "@Zoe Fragile"],
      [
        "after a name that ends in a bracket",
        `${tag("Lens [spare]")}${at("zoe")}`,
        "Lens [spare]@Zoe",
      ],
      [
        "two in a row, then a letter",
        `${at("zoe")}${at("markdown")}please`,
        "@Zoe @A_B *team* [x] please",
      ],
      [
        "Markdown in both names and around them",
        `**Move** ${tag("CAM_01 ~2 *x*")} to _${at("markdown")}_.`,
        "Move CAM_01 ~2 *x* to @A_B *team* [x].",
      ],
      [
        "entities in both names",
        `${tag('Tom &amp; "TJ"')} for ${at("entities")}`,
        'Tom &amp; "TJ" for @Tom &amp; &quot;TJ&quot;',
      ],
      [
        "both inside inline code",
        `see \`${tag("CAM_01")} *a* ${at("markdown")}\` now`,
        "see CAM_01 *a* @A_B *team* [x] now",
      ],
      [
        "both inside a fenced block",
        `\`\`\`\n${tag("CAM_01")} *a*\n${at("markdown")}\n\`\`\``,
        "CAM_01 *a*\n@A_B *team* [x]",
      ],
      [
        "names that look like the marks used while cleaning",
        `${tag("<")}${at("marks")}${tag("65;")} \\*${tag(">")}`,
        "<@\uE0000\uE000 65; *>",
      ],
    ])("%s", (_case, content, expected) => {
      expect(sanitizeNoteContent(content, prefs, { mentionNames: names })).toBe(
        expected
      );
    });
  });

  it("writes a role mention as its plural label", () => {
    expect(sanitize('ask {% mention role="BASE" /%} please')).toBe(
      "ask @Base users please"
    );
  });

  it("writes a mention as @Name, and as the viewer's fallback without a name", () => {
    const content =
      'hi {% mention id="user-1" /%}, see {% mention id="user-2" /%}';

    expect(
      sanitizeNoteContent(content, prefs, {
        mentionNames: { "user-1": "Sam", "user-2": "Former member" },
      })
    ).toBe("hi @Sam, see @Former member");
    expect(sanitize(content)).toBe("hi @member, see @member");
  });

  it("strips markdoc link tags and decodes entities", () => {
    const content =
      '{% link to="/bookings/abc" text="Booking &quot;A&quot;" /%} updated.';

    expect(sanitize(content)).toBe('Booking "A" updated.');
  });

  it("formats markdoc date tags via formatDate, respecting includeTime", () => {
    const iso = "2023-12-25T10:30:00.000Z";
    const content = `Due {% date value="${iso}" includeTime=false /%} and scheduled {% date value="${iso}" /%}.`;

    const expectedDate = formatDate(iso, prefs);
    const expectedDateTime = formatDate(iso, prefs, { includeTime: true });

    expect(sanitize(content)).toBe(
      `Due ${expectedDate} and scheduled ${expectedDateTime}.`
    );
  });

  it("returns the raw value for an unparseable date", () => {
    expect(sanitizeNoteContent('{% date value="not-a-date" /%}', prefs)).toBe(
      "not-a-date"
    );
  });

  it("converts assets and kits markdoc tags to readable counts", () => {
    const content =
      'Removed {% assets_list count=3 ids="1,2,3" action="removed" /%} and assigned {% kits_list count=1 ids="kit" action="added" /%}.';

    expect(sanitize(content)).toBe("Removed 3 assets and assigned 1 kit.");
  });

  it("normalizes description markdoc tags", () => {
    const content =
      'Description changed {% description oldText="Old text" newText="New text" /%}.';

    expect(sanitize(content)).toBe("Description changed Old text -> New text.");
  });

  it.each([
    ["a network path", "\\\\server\\share", "C:\\(old)"],
    ["Markdown characters", "a_b *c*", "# 1 [x](y) `z`"],
    ["an entity and quotes", "R&amp;D", 'the "big" one'],
  ])(
    "prints both sides of a description change as typed: %s",
    (_n, from, to) => {
      expect(sanitize(`Changed ${wrapDescriptionForNote(from, to)}`)).toBe(
        `Changed ${from} -> ${to}`
      );
      expect(sanitize(`Set ${wrapDescriptionForNote(null, to)}`)).toBe(
        `Set ${to}`
      );
    }
  );

  it("prints a line break made with Shift+Enter as a line break", () => {
    // The editor stores it as a backslash at the end of the line.
    expect(sanitize("line one\\\nline two\\\r\nline three")).toBe(
      "line one\nline two\nline three"
    );
    // A backslash typed at the end of a line is stored escaped, and stays.
    expect(sanitize("C:\\\\\nnext")).toBe("C:\\\nnext");
    // Code keeps its backslashes.
    expect(sanitize("```\nrun \\\n  now\n```")).toBe("run \\\nnow");
  });

  it("converts any comment in time that grows with its length", () => {
    // Eight times the longest comment: a pattern that stays linear needs a few
    // milliseconds for it on any computer, any other one many times the limit.
    const length = 8 * NOTE_MAX_CONTENT_LENGTH;
    const fill = (piece: string) =>
      piece.repeat(Math.ceil(length / piece.length)).slice(0, length);
    const pieces = [
      ...'`*_~[](){}!#>\\"&%\n ',
      "![",
      "](",
      "]:",
      "{%",
      "&#",
      "@[0]",
    ];
    for (const piece of pieces) {
      const long = piece.repeat(length / 4 / piece.length);
      const notes = [
        fill(piece),
        fill(`${piece}a`),
        fill(`${piece} \n`),
        fill(`${long}${long}a${long}a`),
        fill(`${long}a${piece}`),
      ];
      for (const note of notes) {
        const start = performance.now();
        sanitize(note);
        expect(
          performance.now() - start,
          `a comment made of ${JSON.stringify(piece)}`
        ).toBeLessThan(1_000);
      }
    }
  });

  it("reads through attribute values containing a percent sign", () => {
    // `%` is ordinary text in a title or a description, and it must not leave
    // raw tag syntax in the CSV/PDF a customer downloads.
    const content =
      '{% link to="/assets/1" text="Summer Sale 50% Off" /%} description set to {% description newText="Battery at 30% capacity" /%}.';

    expect(sanitize(content)).toBe(
      "Summer Sale 50% Off description set to Battery at 30% capacity."
    );
  });

  it("cleans markdown formatting while preserving line breaks", () => {
    const content = `# Heading

- one
- two

**Bold** text with [link](https://example.com) and code \`const x = 1\`.
`;

    expect(sanitize(content)).toBe(`Heading

- one
- two

Bold text with link and code const x = 1.`);
  });

  it("keeps the names of the tags an asset gained and lost", () => {
    const user = wrapUserLinkForNote({
      id: "user-1",
      firstName: "Sam",
      lastName: "Lee",
      displayName: null,
    });
    const added = [
      wrapTagForNote({ id: "tag-1", name: "Fragile" }),
      wrapTagForNote({ id: "tag-2", name: '12" lens' }),
    ].join(", ");
    const removed = wrapTagForNote({ name: "50% Off" });

    expect(
      sanitize(`${user} added tags ${added} and removed tag ${removed}.`)
    ).toBe('Sam Lee added tags Fragile, 12" lens and removed tag 50% Off.');
  });

  it("keeps both category names of a category change", () => {
    const note = buildCategoryChangeNote({
      userLink: "Sam Lee",
      previous: { id: "category-1", name: "Cameras", color: "#AB339F" },
      next: { id: "category-2", name: "Lenses & Filters", color: "#0E6B4F" },
    });

    expect(sanitize(note ?? "")).toBe(
      "Sam Lee changed the asset category from Cameras to Lenses & Filters."
    );
  });

  // One row per writer of note tags, with the words a reader of the export
  // must find in place of the tag.
  it.each([
    ["link", wrapLinkForNote("/bookings/1", "Shoot 2"), "Shoot 2"],
    ["user link", wrapUserLinkForNote({ id: "1", displayName: "Sam" }), "Sam"],
    [
      "one asset",
      wrapAssetsWithDataForNote({ id: "1", title: "Lens" }),
      "Lens",
    ],
    [
      "several assets",
      wrapAssetsWithDataForNote([
        { id: "1", title: "Lens" },
        { id: "2", title: "Tripod" },
      ]),
      "2 assets",
    ],
    ["one kit", wrapKitsWithDataForNote({ id: "1", name: "Audio" }), "Audio"],
    ["kit ids", wrapKitsForNote(["1", "2"]), "2 kits"],
    ["typed name", wrapNameForNote("SN-1", { chips: true }), "SN-1"],
    [
      "custom field value with Markdown and two lines",
      wrapNameForNote(
        "**Important** see [manual](https://example.com/m)\nSN_01",
        {
          chips: true,
        }
      ),
      "**Important** see [manual](https://example.com/m)\nSN_01",
    ],
    [
      "custodian without an account",
      wrapCustodianForNote({ teamMember: { name: "Front desk" } }),
      "Front desk",
    ],
    ["booking status", wrapBookingStatusForNote("RESERVED"), "RESERVED"],
    ["description", wrapDescriptionForNote("Old", "New"), "Old -> New"],
    ["date", wrapDateForNote("2026-12-25", false), "12/25/2026"],
    ["asset tag", wrapTagForNote({ name: "Fragile" }), "Fragile"],
    ["empty category", wrapCategoryForNote(null), "Uncategorized"],
  ])("keeps the words of a note's %s", (_writer, tag, words) => {
    expect(sanitize(`Before ${tag} after.`)).toBe(`Before ${words} after.`);
  });

  it.each([
    ["link", (name: string) => wrapLinkForNote("/assets/1", name)],
    ["typed name", (name: string) => wrapNameForNote(name)],
    ["asset tag", (name: string) => wrapTagForNote({ name })],
    [
      "category",
      (name: string) =>
        wrapCategoryForNote({ id: "1", name, color: "#AB339F" }),
    ],
  ])("keeps the name in a %s as typed", (_writer, wrap) => {
    // Markdown syntax in the note around the names, and an entity and a quote
    // that belong to the name.
    const first = wrap("CAM_01 [spare]");
    const second = wrap("Rack ~2 * A*B");
    const third = wrap('Tom &amp; Jerry &lt; 12"');

    expect(
      sanitize(`**Moved** ${first} to _the_ ${second} with ${third}.`)
    ).toBe(
      'Moved CAM_01 [spare] to the Rack ~2 * A*B with Tom &amp; Jerry &lt; 12".'
    );
  });

  it("never swaps a name into text that looks like its placeholder", () => {
    const asset = wrapLinkForNote("/assets/1", "Camera");

    expect(sanitize(`${asset} adjusted. "Seen \uE0000\uE000"`)).toBe(
      'Camera adjusted. "Seen 0"'
    );
  });

  it("leaves only the written text of a note with photos", () => {
    const note = buildAuditImagesNoteContent({
      content: "Lens is scratched",
      imageIds: ["image-1", "image-2"],
    });

    expect(sanitize(note)).toBe("Lens is scratched");
  });
});
