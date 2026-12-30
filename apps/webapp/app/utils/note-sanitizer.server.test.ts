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
import { sanitizeNoteContent } from "./note-sanitizer.server";

// why: HARDCODED_DEFAULT_PREFS is the concrete fallback prefs the formatter
// consumes; using it keeps these assertions independent of any user row.
const prefs = HARDCODED_DEFAULT_PREFS;

describe("sanitizeNoteContent", () => {
  const sanitize = (content: string) => sanitizeNoteContent(content, prefs);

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
