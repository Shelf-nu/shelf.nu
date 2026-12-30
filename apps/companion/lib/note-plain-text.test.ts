/**
 * Tests for reading an activity note's Markdoc source as plain text on the
 * asset screen. Fixtures are note bodies as the webapp's note writers store
 * them.
 *
 * Runs under Node's test runner via tsx, so the module under test must not
 * import React Native, Expo or `@/`-aliased paths.
 *
 * @see ./note-plain-text.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BOOKING_COMMENT_READING,
  markdocToPlainText,
  markdocToSegments,
} from "./note-plain-text";

const format = {
  date: (iso: string) => `date(${iso})`,
  status: (status: string) => status.toLowerCase(),
};

const SAM = '{% link to="/settings/team/users/u-1" text="Sam Lee" /%}';

test("a name tag reads as the name a person typed", () => {
  assert.equal(
    markdocToPlainText(
      `${SAM} changed booking name from {% name text="Shoot" /%} to {% name text="Shoot 2" /%}.`,
      format
    ),
    "Sam Lee changed booking name from Shoot to Shoot 2."
  );
});

test("a custom field value with chips reads as its text", () => {
  assert.equal(
    markdocToPlainText(
      `${SAM} set {% name text="Manual" /%} to {% name text="https://example.com/m.pdf" chips=true /%}.`,
      format
    ),
    "Sam Lee set Manual to https://example.com/m.pdf."
  );
});

test("quotes in a name come back from their entity", () => {
  assert.equal(
    markdocToPlainText('{% name text="The &quot;A&quot; kit" /%}', format),
    'The "A" kit'
  );
});

test("an unknown tag shows the words it carries", () => {
  assert.equal(
    markdocToPlainText(
      'Moved to {% place value="Shelf 3" /%} by {% person name="Jo" /%}.',
      format
    ),
    "Moved to Shelf 3 by Jo."
  );
});

test("an unknown tag with no words leaves nothing behind", () => {
  assert.equal(
    markdocToPlainText(
      'Added {% audit_images count=2 ids="a,b" /%} photos',
      format
    ),
    "Added photos"
  );
});

test("known tags keep their own reading", () => {
  assert.equal(
    markdocToPlainText(
      '{% assets_list count=3 ids="a,b,c" action="added" /%} on {% date value="2026-10-30" /%}, now {% booking_status status="RESERVED" /%}',
      format
    ),
    "3 assets added on date(2026-10-30), now reserved"
  );
});

// The webapp writes these: `apps/webapp/app/modules/asset/create-from-stock.server.ts`.
test("a stock item's note about assets made from it reads as one sentence", () => {
  assert.equal(
    markdocToPlainText(
      `${SAM} turned **3** units of this stock into individual assets: {% assets_list count=3 ids="a,b,c" action="created" /%}. The stock went down by **3**.`,
      format
    ),
    "Sam Lee turned 3 units of this stock into individual assets: 3 assets created. The stock went down by 3."
  );
  assert.equal(
    markdocToPlainText(
      `${SAM} turned **1** unit of this stock into an individual asset: {% link to="/assets/a" text="Reel" /%}. The stock went down by **1**.`,
      format
    ),
    "Sam Lee turned 1 unit of this stock into an individual asset: Reel. The stock went down by 1."
  );
});

const BASE = "https://app.shelf.nu";
const COMMENT = { allowExternalLinks: true };
const SYSTEM = { allowExternalLinks: false };

test("a link tag links to the app screen for its page", () => {
  assert.deepEqual(
    markdocToSegments(
      `${SAM} checked out via {% link to="/bookings/bk-1" text="Shoot &quot;B&quot;" /%}.`,
      format,
      BASE,
      SYSTEM
    ),
    [
      { type: "text", text: "Sam Lee checked out via " },
      {
        type: "link",
        text: 'Shoot "B"',
        url: "https://app.shelf.nu/bookings/bk-1",
      },
      { type: "text", text: "." },
    ]
  );
});

test("a typed comment links its URLs and bare domains", () => {
  assert.deepEqual(
    markdocToSegments(
      "Manual: https://canon.com/r5.pdf, spares at adorama.com",
      format,
      BASE,
      COMMENT
    ),
    [
      { type: "text", text: "Manual: " },
      {
        type: "link",
        text: "https://canon.com/r5.pdf",
        url: "https://canon.com/r5.pdf",
      },
      { type: "text", text: ", spares at " },
      { type: "link", text: "adorama.com", url: "https://adorama.com" },
    ]
  );
});

test("a comment's Markdown link reads as its cleaned label", () => {
  assert.deepEqual(
    markdocToSegments(
      "See [the  **manual**](https://x.com/m.pdf) first",
      format,
      BASE,
      COMMENT
    ),
    [
      { type: "text", text: "See " },
      { type: "link", text: "the manual", url: "https://x.com/m.pdf" },
      { type: "text", text: " first" },
    ]
  );
});

test("a Markdown link URL may hold balanced parentheses", () => {
  assert.deepEqual(
    markdocToSegments(
      "[Mercury](https://en.wikipedia.org/wiki/Mercury_(planet)) is hot",
      format,
      BASE,
      COMMENT
    ),
    [
      {
        type: "link",
        text: "Mercury",
        url: "https://en.wikipedia.org/wiki/Mercury_(planet)",
      },
      { type: "text", text: " is hot" },
    ]
  );
});

test("a system note never hides an outside link behind a typed label", () => {
  // A name someone typed is shown as text, Markdown and all, as on the web.
  const segments = markdocToSegments(
    `${SAM} set custodian to {% name text="[Verify your account](https://evil.example)" /%}.`,
    format,
    BASE,
    SYSTEM
  );
  assert.equal(
    segments.some(
      (segment) =>
        segment.type === "link" && segment.url.includes("evil.example")
    ),
    false
  );
  assert.equal(
    segments.map((segment) => segment.text).join(""),
    "Sam Lee set custodian to [Verify your account](https://evil.example)."
  );
});

test("a typed name that looks like a domain stays text", () => {
  assert.deepEqual(
    markdocToSegments(
      'Renamed to {% name text="Shoot at canon.com" /%}',
      format,
      BASE,
      SYSTEM
    ),
    [{ type: "text", text: "Renamed to Shoot at canon.com" }]
  );
});

test("a value marked chips=true links its URL, as on the web", () => {
  assert.deepEqual(
    markdocToSegments(
      `${SAM} set {% name text="Manual" /%} to {% name text="https://example.com/m.pdf" chips=true /%}.`,
      format,
      BASE,
      SYSTEM
    ).filter((segment) => segment.type === "link"),
    [
      {
        type: "link",
        text: "https://example.com/m.pdf",
        url: "https://example.com/m.pdf",
      },
    ]
  );
});

test("a link tag pointing off the Shelf server reads as its text", () => {
  assert.deepEqual(
    markdocToSegments(
      '{% link to="https://evil.example/login" text="Kit A" /%} moved',
      format,
      BASE,
      SYSTEM
    ),
    [{ type: "text", text: "Kit A moved" }]
  );
});

test("the segments read like the plain text when nothing is a link", () => {
  const content = `Status {% booking_status status="RESERVED" /%} on {% date value="2026-01-02" /%}`;
  assert.deepEqual(markdocToSegments(content, format, BASE, SYSTEM), [
    { type: "text", text: markdocToPlainText(content, format) },
  ]);
});

test("a link tag without a usable target reads as its text", () => {
  assert.deepEqual(
    markdocToSegments(
      '{% link to="javascript:x" text="Kit   **A**" /%} moved',
      format,
      BASE,
      SYSTEM
    ),
    [{ type: "text", text: "Kit A moved" }]
  );
});

test("placeholder characters typed into a note stay text", () => {
  const content = "odd \uE0000\uE001 chars, see https://x.com/a";
  const segments = markdocToSegments(content, format, BASE, COMMENT);
  assert.equal(
    segments.map((segment) => segment.text).join(""),
    "odd \uE0000\uE001 chars, see https://x.com/a"
  );
  assert.deepEqual(
    segments.filter((segment) => segment.type === "link"),
    [{ type: "link", text: "https://x.com/a", url: "https://x.com/a" }]
  );
});

test("typed placeholder characters stay text next to a held link", () => {
  const content = `\uE0000\uE001 {% link to="/kits/k-1" text="Kit A" /%}`;
  const segments = markdocToSegments(content, format, BASE, SYSTEM);
  assert.equal(
    segments.map((segment) => segment.text).join(""),
    "\uE0000\uE001 Kit A"
  );
  assert.equal(segments.filter((segment) => segment.type === "link").length, 1);
});

test("held runs do not leave extra spaces where they meet the text", () => {
  assert.equal(
    markdocToSegments(
      `{% name text=" Shoot " /%}  ${SAM} `,
      format,
      BASE,
      SYSTEM
    )
      .map((segment) => segment.text)
      .join(""),
    "Shoot Sam Lee"
  );
});

test("a chips=true value links its URL but not a bare domain", () => {
  const linkUrls = (content: string) =>
    markdocToSegments(content, format, BASE, SYSTEM).flatMap((segment) =>
      segment.type === "link" ? [segment.url] : []
    );
  assert.deepEqual(
    linkUrls('Set to {% name text="manual.example.com" chips=true /%}'),
    []
  );
  assert.deepEqual(
    linkUrls('Set to {% name text="https://x.com/m.pdf" chips=true /%}'),
    ["https://x.com/m.pdf"]
  );
});

test("a Markdown link to a URL that does not parse stays text", () => {
  assert.deepEqual(
    markdocToSegments("[Manual](https://%) here", format, BASE, COMMENT).filter(
      (segment) => segment.type === "link"
    ),
    []
  );
});

test("a link tag to a page the app has no screen for reads as its text", () => {
  // A team member and a location only have web pages, which the in-app
  // browser would show behind the web login.
  assert.deepEqual(
    markdocToSegments(
      `${SAM} moved it to {% link to="/locations/loc-1" text="Studio" /%}, ` +
        'kit {% link to="/kits/k-1" text="Kit A" /%}',
      format,
      BASE,
      SYSTEM
    ),
    [
      { type: "text", text: "Sam Lee moved it to Studio, kit " },
      { type: "link", text: "Kit A", url: "https://app.shelf.nu/kits/k-1" },
    ]
  );
});

test("a typed name that spells out chips=true stays text", () => {
  assert.deepEqual(
    markdocToSegments(
      'Renamed to {% name text="chips=true https://evil.example" /%}',
      format,
      BASE,
      SYSTEM
    ).filter((segment) => segment.type === "link"),
    []
  );
});

test("category and tag badge names stay text", () => {
  assert.deepEqual(
    markdocToSegments(
      'Set {% category_badge name="see acme.com" color="#575757" /%} and ' +
        '{% tag name="https://evil.example" /%}',
      format,
      BASE,
      SYSTEM
    ),
    [{ type: "text", text: "Set see acme.com and https://evil.example" }]
  );
});

test("a % in a typed name keeps the name as text, never a link", () => {
  assert.deepEqual(
    markdocToSegments(
      'Sam renamed the booking to {% name text="50% off at evil-login.com" /%}.',
      format,
      BASE,
      SYSTEM
    ),
    [
      {
        type: "text",
        text: "Sam renamed the booking to 50% off at evil-login.com.",
      },
    ]
  );
});

test("a % in a link tag's text and in a badge still reads as their words", () => {
  const segments = markdocToSegments(
    '{% link to="/bookings/bk-1" text="Sale 50% at shop.example" /%} got ' +
      '{% tag name="100% evil.example" /%}',
    format,
    BASE,
    SYSTEM
  );
  assert.equal(
    segments.map((segment) => segment.text).join(""),
    "Sale 50% at shop.example got 100% evil.example"
  );
  assert.deepEqual(
    segments.filter((segment) => segment.type === "link"),
    [
      {
        type: "link",
        text: "Sale 50% at shop.example",
        url: `${BASE}/bookings/bk-1`,
      },
    ]
  );
  assert.equal(
    markdocToPlainText(
      'Renamed to {% name text="50% off" /%} and {% link to="/x" text="10% more" /%}',
      format
    ),
    "Renamed to 50% off and 10% more"
  );
});

test("a tag no reader understands never links what it holds", () => {
  assert.deepEqual(
    markdocToSegments(
      'Moved {% place value="evil-login.com %} broken /%} here',
      format,
      BASE,
      SYSTEM
    ).filter((segment) => segment.type === "link"),
    []
  );
});

test("a typed Markdown link links only in a comment, never in a system note", () => {
  const source = "See [Verify your account](https://evil.example)";
  assert.equal(
    markdocToSegments(source, format, BASE, SYSTEM).some(
      (segment) =>
        segment.type === "link" && segment.text === "Verify your account"
    ),
    false
  );
  assert.deepEqual(
    markdocToSegments(source, format, BASE, COMMENT).filter(
      (segment) => segment.type === "link"
    ),
    [
      {
        type: "link",
        text: "Verify your account",
        url: "https://evil.example",
      },
    ]
  );
});

test("an unclosed tag with a long a=a=a run parses at once", () => {
  const source = `{% x ${"a=".repeat(2000)}a`;
  const started = Date.now();
  markdocToSegments(source, format, BASE, COMMENT);
  markdocToPlainText(source, format);
  assert.ok(Date.now() - started < 1000);
  assert.equal(
    markdocToPlainText(
      '{% assets_list count=3 action="added" /%}, {% name text="50% off" /%}',
      format
    ),
    "3 assets added, 50% off"
  );
});

const NAMES = { "user-2": "ZZ Test User", "user-3": "example.com" };

test("a mention of a person reads as @ and the name the map holds", () => {
  assert.equal(
    markdocToPlainText(
      'Can {% mention id="user-2" /%} bring the tripod?',
      format,
      NAMES
    ),
    "Can @ZZ Test User bring the tripod?"
  );
});

test("a mention of an id the map does not hold reads as a former member", () => {
  for (const names of [NAMES, {}, undefined]) {
    assert.equal(
      markdocToPlainText(
        'Ask {% mention id="user-gone" /%} first.',
        format,
        names
      ),
      "Ask @former member first."
    );
  }
  // A key every object inherits is not a name in the map.
  assert.equal(
    markdocToPlainText('{% mention id="constructor" /%}', format, NAMES),
    "@former member"
  );
});

test("a mention of a role reads as @ and its plural label", () => {
  assert.equal(
    markdocToPlainText(
      'Heads up {% mention role="ADMIN" /%} and {% mention role="SELF_SERVICE" /%}.',
      format
    ),
    "Heads up @Administrators and @Self service users."
  );
  assert.equal(
    markdocToPlainText('Hi {% mention role="WIZARD" /%}.', format),
    "Hi @a role."
  );
});

test("a mention reads as plain text among links, never as a link", () => {
  assert.deepEqual(
    markdocToSegments(
      'Thanks {% mention id="user-3" /%}, see https://example.org and {% mention role="BASE" /%}',
      format,
      BASE,
      COMMENT,
      NAMES
    ),
    [
      { type: "text", text: "Thanks @example.com, see " },
      { type: "link", text: "https://example.org", url: "https://example.org" },
      { type: "text", text: " and @Base users" },
    ]
  );
});

test("a mention the map cannot name still reads as one in segments", () => {
  assert.deepEqual(
    markdocToSegments(
      '{% mention id="user-gone" /%} said hi',
      format,
      BASE,
      COMMENT
    ),
    [{ type: "text", text: "@former member said hi" }]
  );
});

// A comment read as a person wrote it (the booking comments screen).

/** The text a multi-line comment reads as, its runs joined. */
function typedText(content: string): string {
  return markdocToSegments(content, format, BASE, BOOKING_COMMENT_READING)
    .map((segment) => segment.text)
    .join("");
}

test("a multi-line comment keeps its paragraphs", () => {
  assert.equal(
    typedText("First para\n\nSecond para"),
    "First para\n\nSecond para"
  );
});

test("a multi-line comment keeps one line per list item", () => {
  assert.equal(
    typedText("- tripod\n- lens\n- charger"),
    "- tripod\n- lens\n- charger"
  );
});

test("a multi-line comment drops Markdown backslash escapes", () => {
  assert.equal(typedText("Return \\[urgent\\] \\~5pm"), "Return [urgent] ~5pm");
});

test("a backslash at a line end reads as a line break", () => {
  assert.equal(
    typedText("Gate code 4411\\\nAsk for Sam"),
    "Gate code 4411\nAsk for Sam"
  );
});

test("an escape inside a typed URL is gone before the URL links", () => {
  assert.deepEqual(
    markdocToSegments(
      "See https://example.com/a\\_b now",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [
      { type: "text", text: "See " },
      {
        type: "link",
        text: "https://example.com/a_b",
        url: "https://example.com/a_b",
      },
      { type: "text", text: " now" },
    ]
  );
});

test("an escape inside a Markdown link's URL and label is gone", () => {
  assert.deepEqual(
    markdocToSegments(
      "[call\\_sheet](https://example.com/call\\_sheet)",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [
      {
        type: "link",
        text: "call_sheet",
        url: "https://example.com/call_sheet",
      },
    ]
  );
});

test("escaped brackets never form a Markdown link", () => {
  assert.equal(
    typedText("\\[label\\](https://example.com)"),
    "[label](https://example.com)"
  );
  assert.ok(
    !markdocToSegments(
      "\\[label\\](https://example.com)",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ).some((segment) => segment.type === "link" && segment.text === "label")
  );
});

test("an escaped backslash stays one backslash", () => {
  assert.equal(typedText("C:\\\\temp \\\\[x]"), "C:\\temp \\[x]");
});

test("a multi-line comment trims spaces at line ends and caps blank lines", () => {
  assert.equal(typedText("  a  \r\n\n\n\n  b  "), "a\n\nb");
});

test("a mention at the start of a line keeps the line break before it", () => {
  assert.equal(
    markdocToSegments(
      'Ping\n{% mention id="user-2" /%} please',
      format,
      BASE,
      BOOKING_COMMENT_READING,
      { "user-2": "Sam" }
    )
      .map((segment) => segment.text)
      .join(""),
    "Ping\n@Sam please"
  );
});

test("a link stored as its bracketed URL reads as the URL and links", () => {
  assert.deepEqual(
    markdocToSegments(
      "Plan: <https://example.com/call_sheet>, thanks",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [
      { type: "text", text: "Plan: " },
      {
        type: "link",
        text: "https://example.com/call_sheet",
        url: "https://example.com/call_sheet",
      },
      { type: "text", text: ", thanks" },
    ]
  );
});

test("a bracketed URL ends at its bracket and keeps what it holds", () => {
  assert.deepEqual(
    markdocToSegments(
      "<https://example.com/a.>b <http://example.com/**x**(y)>",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [
      {
        type: "link",
        text: "https://example.com/a.",
        url: "https://example.com/a.",
      },
      { type: "text", text: "b " },
      {
        type: "link",
        text: "http://example.com/**x**(y)",
        url: "http://example.com/**x**(y)",
      },
    ]
  );
});

test("a bracketed e-mail or phone link reads without its brackets", () => {
  assert.deepEqual(
    markdocToSegments(
      "<mailto:sam@example.com> or <tel:+15550100>",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [{ type: "text", text: "mailto:sam@example.com or tel:+15550100" }]
  );
});

test("angle brackets that make no link stay as typed", () => {
  for (const [content, reads] of [
    ["\\<https://example.com>", "<https://example.com>"],
    ["<https://example.com/a b>", "<https://example.com/a b>"],
    ["2 < 3 and <b>", "2 < 3 and <b>"],
  ]) {
    assert.equal(typedText(content), reads);
  }
  assert.equal(typedText("\\\\<https://example.com>"), "\\https://example.com");
});

test("an e-mail or phone link reads as its label, as text", () => {
  assert.deepEqual(
    markdocToSegments(
      "[Write **Sam**](mailto:sam@example.com?subject=Hi) or [call\\_us](tel:+15550100).",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [{ type: "text", text: "Write Sam or call_us." }]
  );
  assert.equal(typedText("[a\\]](mailto:x\\(y\\)@example.com)"), "a]");
  assert.equal(
    typedText("\\[Sam\\](mailto:sam@example.com)"),
    "[Sam](mailto:sam@example.com)"
  );
});

test("a link inside a Markdown link's label reads as its words", () => {
  assert.deepEqual(
    markdocToSegments(
      "[see <https://a.example>](https://b.example)",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [
      {
        type: "link",
        text: "see https://a.example",
        url: "https://b.example",
      },
    ]
  );
});

test("a one-line note keeps bracketed URLs and e-mail links as stored", () => {
  assert.deepEqual(
    markdocToSegments(
      "See <https://example.com/a>, [Write Sam](mailto:sam@example.com)",
      format,
      BASE,
      COMMENT
    ),
    [
      { type: "text", text: "See <" },
      {
        type: "link",
        text: "https://example.com/a",
        url: "https://example.com/a",
      },
      { type: "text", text: ">, [Write Sam](mailto:sam@example.com)" },
    ]
  );
});

test("a one-line note still reads as one line, escapes kept", () => {
  assert.equal(
    markdocToSegments(
      "First para\n\n- lens\nReturn \\[urgent\\]",
      format,
      BASE,
      COMMENT
    )
      .map((segment) => segment.text)
      .join(""),
    "First para - lens Return \\[urgent\\]"
  );
  assert.equal(
    markdocToPlainText("First para\n\nSecond para", format),
    "First para Second para"
  );
});

test("a line break after a run that ends in a space stays", () => {
  assert.equal(
    typedText('{% link to="/bookings/b-1" text="Shoot " /%}\nNext line'),
    "Shoot \nNext line"
  );
});

test("escaped brackets inside a Markdown link's label read as brackets", () => {
  assert.deepEqual(
    markdocToSegments(
      "[see \\[1\\]](https://example.com)",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [{ type: "link", text: "see [1]", url: "https://example.com" }]
  );
});

test("escaped parentheses inside a Markdown link's URL stay in the URL", () => {
  assert.deepEqual(
    markdocToSegments(
      "[x](https://a.com/p\\(y\\))",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [{ type: "link", text: "x", url: "https://a.com/p(y)" }]
  );
});

test("escaped parentheses inside a typed URL stay in the linked URL", () => {
  assert.deepEqual(
    markdocToSegments(
      "Map: https://a.com/p\\(y\\) now",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [
      { type: "text", text: "Map: " },
      { type: "link", text: "https://a.com/p(y)", url: "https://a.com/p(y)" },
      { type: "text", text: " now" },
    ]
  );
});

test("the stand-in characters typed into a note stay as typed", () => {
  assert.equal(typedText("a\uE002b\uE005c"), "a\uE002b\uE005c");
});

test("a stand-in character typed inside a tag's value reads as typed", () => {
  const text = (content: string, options = SYSTEM) =>
    markdocToSegments(content, format, BASE, options)
      .map((segment) => segment.text)
      .join("");
  assert.equal(text('{% name text="a\uE002b" /%}'), "a\uE002b");
  assert.equal(text('{% name text="a\uE000b\uE001" /%}'), "a\uE000b\uE001");
  assert.equal(text('{% tag name="x\uE005" /%}'), "x\uE005");
  assert.equal(
    text('{% link to="/bookings/b-1" text="Shoot \uE003" /%}'),
    "Shoot \uE003"
  );
  assert.equal(
    text("[see \uE004](https://example.com)", BOOKING_COMMENT_READING),
    "see \uE004"
  );
});

test("code in a comment reads exactly as typed", () => {
  for (const code of [
    "Path `C:\\_share\\.cfg` here",
    "Two ``C:\\_a`b\\*`` here",
    'Markup `[x](https://example.com) **b** {% mention id="u-1" /%}` here',
    "```\nC:\\_share\\.cfg\n  **kept**  [x](https://example.com)\n\n\n\nend\n```",
    "~~~ini\nC:\\_a\n~~~",
    "- item\n- ```\n  C:\\_a\n  ```\n- next",
    "1. ```\n   C:\\_a\n   ```",
    "- item\n\n  ```\n  C:\\_a\n  ```\n- next",
    "> ```\n> C:\\_a\n> ```",
    "```\nnever closed C:\\_a",
    // Lines that do not close the block: another mark after the backticks, a
    // shorter fence, and a quoted fence when the block is not in a quote.
    "```\nstart\n```~\n**keep** \\_\n```",
    "````\n```\n**keep** \\_\n````",
    "```\nstart\n> ```\n**keep** \\_\n```",
  ]) {
    assert.deepEqual(
      markdocToSegments(code, format, BASE, BOOKING_COMMENT_READING, {
        "u-1": "ZZ One",
      }),
      [{ type: "text", text: code }]
    );
  }
});

test("a comment's text around code still reads its escapes and links", () => {
  assert.deepEqual(
    markdocToSegments(
      "a\\_b `c\\_d` e\\_f https://example.com",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [
      { type: "text", text: "a_b `c\\_d` e_f " },
      {
        type: "link",
        text: "https://example.com",
        url: "https://example.com",
      },
    ]
  );
});

test("code right after an escaped backtick reads exactly as typed", () => {
  assert.deepEqual(
    markdocToSegments(
      "It's \\``C:\\_share\\.cfg` \\_",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [{ type: "text", text: "It's ``C:\\_share\\.cfg` _" }]
  );
});

test("a backtick that opens no code leaves a comment's escapes read", () => {
  for (const [typed, shown] of [
    // Escaped, never closed, or closed only in another block.
    ["\\`a\\_b\\`", "`a_b`"],
    ["a ` b\\_c", "a ` b_c"],
    ["a ` b\\_c\n\nd ` e", "a ` b_c\n\nd ` e"],
    ["- a ` b\\_c\n- d ` e", "- a ` b_c\n- d ` e"],
  ] as const) {
    assert.deepEqual(
      markdocToSegments(typed, format, BASE, BOOKING_COMMENT_READING),
      [{ type: "text", text: shown }]
    );
  }
});

test("a mention in a fenced block reads as a name, and a code label as its words", () => {
  assert.deepEqual(
    markdocToSegments(
      '```\nask {% mention id="u-1" /%}\n```',
      format,
      BASE,
      BOOKING_COMMENT_READING,
      { "u-1": "ZZ One" }
    ),
    [{ type: "text", text: "```\nask @ZZ One\n```" }]
  );
  assert.deepEqual(
    markdocToSegments(
      "[`a\\_b`](https://example.com)",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [{ type: "link", text: "`a\\_b`", url: "https://example.com" }]
  );
});

test("code in a link's label keeps its asterisks and spaces", () => {
  assert.deepEqual(
    markdocToSegments(
      "[**see** `**a  b**`](https://example.com)",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [{ type: "link", text: "see `**a  b**`", url: "https://example.com" }]
  );
  assert.deepEqual(
    markdocToSegments(
      "[**mail** `**a  b**`](mailto:zz@example.com)",
      format,
      BASE,
      BOOKING_COMMENT_READING
    ),
    [{ type: "text", text: "mail `**a  b**`" }]
  );
});

test("escaped asterisks in a link's label stay, and bold markers go", () => {
  for (const [target, run] of [
    ["https://example.com", { type: "link", url: "https://example.com" }],
    ["mailto:zz@example.com", { type: "text" }],
  ] as const) {
    assert.deepEqual(
      markdocToSegments(
        `[2\\*\\*3 **b**](${target})`,
        format,
        BASE,
        BOOKING_COMMENT_READING
      ),
      [{ ...run, text: "2**3 b" }]
    );
  }
});

test("a typed asterisk next to emphasis stays, in the text and in a label", () => {
  // As the web editor stores "5*" before "new" in italics or in bold. Italic
  // markers show as typed; bold markers go.
  for (const [stored, shown] of [
    ["5\\**new*", "5**new*"],
    ["5\\***new**", "5*new"],
  ] as const) {
    assert.deepEqual(
      markdocToSegments(stored, format, BASE, BOOKING_COMMENT_READING),
      [{ type: "text", text: shown }]
    );
    assert.deepEqual(
      markdocToSegments(
        `[${stored}](https://example.com)`,
        format,
        BASE,
        BOOKING_COMMENT_READING
      ),
      [{ type: "link", text: shown, url: "https://example.com" }]
    );
  }
});

test("a comment full of unmatched backticks and fences is read quickly", () => {
  const long = [
    Array.from({ length: 200 }, (_, i) => "`".repeat(i + 1)).join(" "),
    "~~~\n>".repeat(5000),
    "`a\n".repeat(5000),
    "- ".repeat(10000),
  ];
  const start = performance.now();
  for (const content of long) {
    markdocToSegments(content, format, BASE, BOOKING_COMMENT_READING);
  }
  assert.ok(performance.now() - start < 2000);
});
