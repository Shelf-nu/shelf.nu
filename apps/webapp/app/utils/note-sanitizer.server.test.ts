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

import { formatDate, HARDCODED_DEFAULT_PREFS } from "./date-format";
import { sanitizeNoteContent, sanitizeNoteRuns } from "./note-sanitizer.server";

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
    const admins = '{% mention group="admins" /%}';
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
        "a group glued to a word",
        `${admins}please check`,
        "@Admins please check",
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

  it("writes a group mention as @Admins", () => {
    expect(sanitize('ask {% mention group="admins" /%} please')).toBe(
      "ask @Admins please"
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
});

describe("sanitizeNoteRuns", () => {
  const names = { "user-1": "Sam Lee" };
  const runs = (content: string) =>
    sanitizeNoteRuns(content, prefs, { mentionNames: names });

  it("splits the sanitized text into text and mention runs that join back to it", () => {
    const content =
      'Hi {% mention id="user-1" /%}can you check **this**? {% mention group="admins" /%}';

    expect(runs(content)).toEqual([
      { type: "text", text: "Hi " },
      { type: "mention", text: "@Sam Lee" },
      { type: "text", text: " can you check this? " },
      { type: "mention", text: "@Admins" },
    ]);
    expect(
      runs(content)
        .map((run) => run.text)
        .join("")
    ).toBe(sanitizeNoteContent(content, prefs, { mentionNames: names }));
  });

  it("reads a typed placeholder and a code block as the author typed them", () => {
    expect(
      runs(
        'ZZ planner retest: {% mention id="user-1" /%}\u00a0please check. ' +
          "Typed by hand: @\\[0\\] and \\`@\\[1\\]\\`"
      )
    ).toEqual([
      { type: "text", text: "ZZ planner retest: " },
      { type: "mention", text: "@Sam Lee" },
      {
        type: "text",
        text: "\u00a0please check. Typed by hand: @[0] and `@[1]`",
      },
    ]);
    expect(
      runs(
        'ZZ live check {% mention id="user-1" /%} please confirm. Typed in code below:\n```\n@[0] stays text\n```'
      )
    ).toEqual([
      { type: "text", text: "ZZ live check " },
      { type: "mention", text: "@Sam Lee" },
      {
        type: "text",
        text: " please confirm. Typed in code below:\n\n@[0] stays text",
      },
    ]);
  });

  it("never reads a < typed right after an escaped character as a mention", () => {
    expect(runs('2 \\* 3 <b> {% mention id="user-1" /%}')).toEqual([
      { type: "text", text: "2 * 3 <b> " },
      { type: "mention", text: "@Sam Lee" },
    ]);
  });
});
