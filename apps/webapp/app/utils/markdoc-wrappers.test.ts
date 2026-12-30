import Markdoc from "@markdoc/markdoc";
import { stripMarkdocDelimiters } from "./markdoc-sanitize";
import {
  appendUserTextToNote,
  wrapDateForNote,
  wrapKitsForNote,
  wrapAssetsWithDataForNote,
  wrapKitsWithDataForNote,
  wrapUserLinkForNote,
  wrapLinkForNote,
  wrapNameForNote,
  wrapCustodianForNote,
  wrapDescriptionForNote,
  wrapTagForNote,
  wrapCategoryForNote,
  extractDateTags,
  extractAssetsListTags,
  DATE_TAG_REGEX,
  ASSETS_LIST_TAG_REGEX,
} from "./markdoc-wrappers";

// @vitest-environment node
// 👋 see https://vitest.dev/guide/environment.html#environments-for-specific-files

describe("markdoc-wrappers", () => {
  describe("wrapTagForNote", () => {
    it("should wrap tag name and optional id", () => {
      const result = wrapTagForNote({ id: "tag-1", name: "Operations" });
      expect(result).toBe('{% tag name="Operations" id="tag-1" /%}');
    });

    it("should omit id attribute when not provided", () => {
      const result = wrapTagForNote({ id: undefined, name: "Logistics" });
      expect(result).toBe('{% tag name="Logistics" /%}');
    });

    it("should escape quotes in tag name", () => {
      const result = wrapTagForNote({ id: "tag-2", name: 'Quality "Control"' });
      expect(result).toBe(
        '{% tag name="Quality &quot;Control&quot;" id="tag-2" /%}'
      );
    });
  });

  describe("wrapDateForNote", () => {
    it("should wrap date with Markdoc date tag", () => {
      const date = new Date("2023-12-25T10:30:00.000Z");
      const result = wrapDateForNote(date);

      expect(result).toBe('{% date value="2023-12-25T10:30:00.000Z" /%}');
    });

    it("should handle includeTime parameter", () => {
      const date = new Date("2023-12-25T10:30:00.000Z");
      const result = wrapDateForNote(date, false);

      expect(result).toBe(
        '{% date value="2023-12-25T10:30:00.000Z" includeTime=false /%}'
      );
    });

    it("should omit includeTime when true (default behavior)", () => {
      const date = new Date("2023-12-25T10:30:00.000Z");
      const result = wrapDateForNote(date, true);

      expect(result).toBe('{% date value="2023-12-25T10:30:00.000Z" /%}');
    });
  });

  describe("wrapKitsForNote", () => {
    it("should wrap single kit ID", () => {
      const kitIds = ["kit-1"];
      const result = wrapKitsForNote(kitIds, "added");

      expect(result).toBe(
        '{% kits_list count=1 ids="kit-1" action="added" /%}'
      );
    });

    it("should wrap multiple kit IDs", () => {
      const kitIds = ["kit-1", "kit-2"];
      const result = wrapKitsForNote(kitIds, "removed");

      expect(result).toBe(
        '{% kits_list count=2 ids="kit-1,kit-2" action="removed" /%}'
      );
    });

    it("should default action to 'added'", () => {
      const kitIds = ["kit-1"];
      const result = wrapKitsForNote(kitIds);

      expect(result).toBe(
        '{% kits_list count=1 ids="kit-1" action="added" /%}'
      );
    });
  });

  describe("wrapAssetsWithDataForNote", () => {
    it("should handle single asset with direct link", () => {
      const asset = { id: "asset-1", title: "Laptop" };
      const result = wrapAssetsWithDataForNote(asset, "added");

      expect(result).toBe('{% link to="/assets/asset-1" text="Laptop" /%}');
    });

    it("should handle multiple assets with tag", () => {
      const assets = [
        { id: "asset-1", title: "Laptop" },
        { id: "asset-2", title: "Mouse" },
      ];
      const result = wrapAssetsWithDataForNote(assets, "removed");

      expect(result).toBe(
        '{% assets_list count=2 ids="asset-1,asset-2" action="removed" /%}'
      );
    });

    it("should handle array with single asset", () => {
      const assets = [{ id: "asset-1", title: "Laptop" }];
      const result = wrapAssetsWithDataForNote(assets, "added");

      expect(result).toBe('{% link to="/assets/asset-1" text="Laptop" /%}');
    });

    it("should handle empty array", () => {
      const assets: Array<{ id: string; title: string }> = [];
      const result = wrapAssetsWithDataForNote(assets, "added");

      expect(result).toBe('{% assets_list count=0 ids="" action="added" /%}');
    });
  });

  describe("wrapKitsWithDataForNote", () => {
    it("should handle single kit with direct link", () => {
      const kit = { id: "kit-1", name: "Photography Kit" };
      const result = wrapKitsWithDataForNote(kit, "added");

      expect(result).toBe(
        '{% link to="/kits/kit-1" text="Photography Kit" /%}'
      );
    });

    it("should handle multiple kits with tag", () => {
      const kits = [
        { id: "kit-1", name: "Photography Kit" },
        { id: "kit-2", name: "Video Kit" },
      ];
      const result = wrapKitsWithDataForNote(kits, "removed");

      expect(result).toBe(
        '{% kits_list count=2 ids="kit-1,kit-2" action="removed" /%}'
      );
    });

    it("should handle array with single kit", () => {
      const kits = [{ id: "kit-1", name: "Photography Kit" }];
      const result = wrapKitsWithDataForNote(kits, "added");

      expect(result).toBe(
        '{% link to="/kits/kit-1" text="Photography Kit" /%}'
      );
    });
  });

  describe("extractDateTags", () => {
    it("should extract dates from date tags", () => {
      const content =
        'Booking extended from {% date value="2023-12-25T10:30:00.000Z" /%} to {% date value="2023-12-26T15:45:00.000Z" includeTime=false /%}';
      const result = extractDateTags(content);

      expect(result).toEqual([
        "2023-12-25T10:30:00.000Z",
        "2023-12-26T15:45:00.000Z",
      ]);
    });

    it("should return empty array if no date tags found", () => {
      const content = "No date tags in this content";
      const result = extractDateTags(content);

      expect(result).toEqual([]);
    });

    it("should handle mixed content with other tags", () => {
      const content =
        'Added {% assets_list count=2 ids="asset-1,asset-2" action="added" /%} on {% date value="2023-12-25T10:30:00.000Z" /%}';
      const result = extractDateTags(content);

      expect(result).toEqual(["2023-12-25T10:30:00.000Z"]);
    });
  });

  describe("extractAssetsListTags", () => {
    it("should extract asset list information from tags", () => {
      const content =
        'Added {% assets_list count=3 ids="asset-1,asset-2,asset-3" action="added" /%} and removed {% assets_list count=1 ids="asset-4" action="removed" /%}';
      const result = extractAssetsListTags(content);

      expect(result).toEqual([
        {
          count: 3,
          ids: ["asset-1", "asset-2", "asset-3"],
          action: "added",
        },
        {
          count: 1,
          ids: ["asset-4"],
          action: "removed",
        },
      ]);
    });

    it("should return empty array if no asset list tags found", () => {
      const content = "No asset list tags in this content";
      const result = extractAssetsListTags(content);

      expect(result).toEqual([]);
    });

    it("should handle mixed content with other tags", () => {
      const content =
        'Booking scheduled for {% date value="2023-12-25T10:30:00.000Z" /%} with {% assets_list count=2 ids="asset-1,asset-2" action="added" /%}';
      const result = extractAssetsListTags(content);

      expect(result).toEqual([
        {
          count: 2,
          ids: ["asset-1", "asset-2"],
          action: "added",
        },
      ]);
    });
  });

  describe("Regular expressions", () => {
    describe("DATE_TAG_REGEX", () => {
      it("should match date tags with and without includeTime", () => {
        const content =
          '{% date value="2023-12-25T10:30:00.000Z" /%} and {% date value="2023-12-26T15:45:00.000Z" includeTime=false /%}';
        const matches = Array.from(content.matchAll(DATE_TAG_REGEX));

        expect(matches).toHaveLength(2);
        expect(matches[0][1]).toBe("2023-12-25T10:30:00.000Z");
        expect(matches[0][2]).toBeUndefined(); // includeTime not specified
        expect(matches[1][1]).toBe("2023-12-26T15:45:00.000Z");
        expect(matches[1][2]).toBe("false");
      });

      it("should not match malformed date tags", () => {
        const content = "{% date invalid /%}";
        const matches = Array.from(content.matchAll(DATE_TAG_REGEX));

        expect(matches).toHaveLength(0);
      });
    });

    describe("ASSETS_LIST_TAG_REGEX", () => {
      it("should match assets_list tags", () => {
        const content =
          '{% assets_list count=3 ids="asset-1,asset-2,asset-3" action="added" /%}';
        const matches = Array.from(content.matchAll(ASSETS_LIST_TAG_REGEX));

        expect(matches).toHaveLength(1);
        expect(matches[0][1]).toBe("3");
        expect(matches[0][2]).toBe("asset-1,asset-2,asset-3");
        expect(matches[0][3]).toBe("added");
      });

      it("should not match malformed assets_list tags", () => {
        const content = "{% assets_list invalid /%}";
        const matches = Array.from(content.matchAll(ASSETS_LIST_TAG_REGEX));

        expect(matches).toHaveLength(0);
      });
    });
  });
});

// User Link Wrapper Tests
describe("wrapUserLinkForNote", () => {
  it("should wrap user with both first and last name", () => {
    const user = {
      displayName: null,
      id: "123",
      firstName: "John",
      lastName: "Doe",
    };
    const result = wrapUserLinkForNote(user);
    expect(result).toBe(
      `{% link to="/settings/team/users/123" text="John Doe" /%}`
    );
  });

  it("should handle user with only first name", () => {
    const user = {
      displayName: null,
      id: "456",
      firstName: "Jane",
      lastName: null,
    };
    const result = wrapUserLinkForNote(user);
    expect(result).toBe(
      `{% link to="/settings/team/users/456" text="Jane" /%}`
    );
  });

  it("should handle user with only last name", () => {
    const user = {
      displayName: null,
      id: "789",
      firstName: null,
      lastName: "Smith",
    };
    const result = wrapUserLinkForNote(user);
    expect(result).toBe(
      `{% link to="/settings/team/users/789" text="Smith" /%}`
    );
  });

  it("should handle user with empty names", () => {
    const user = { displayName: null, id: "abc", firstName: "", lastName: "" };
    const result = wrapUserLinkForNote(user);
    expect(result).toBe(
      `{% link to="/settings/team/users/abc" text="Unknown User" /%}`
    );
  });

  it("should handle user with null names", () => {
    const user = {
      displayName: null,
      id: "def",
      firstName: null,
      lastName: null,
    };
    const result = wrapUserLinkForNote(user);
    expect(result).toBe(
      `{% link to="/settings/team/users/def" text="Unknown User" /%}`
    );
  });

  it("should trim whitespace from names", () => {
    const user = {
      displayName: null,
      id: "ghi",
      firstName: "  John  ",
      lastName: "  Doe  ",
    };
    const result = wrapUserLinkForNote(user);
    expect(result).toBe(
      `{% link to="/settings/team/users/ghi" text="John Doe" /%}`
    );
  });

  it("should handle special characters in names", () => {
    const user = {
      displayName: null,
      id: "jkl",
      firstName: "José",
      lastName: "García-López",
    };
    const result = wrapUserLinkForNote(user);
    expect(result).toBe(
      `{% link to="/settings/team/users/jkl" text="José García-López" /%}`
    );
  });

  it("should handle names with quotes by escaping them", () => {
    const user = {
      displayName: null,
      id: "mno",
      firstName: 'John "Johnny"',
      lastName: "O'Malley",
    };
    const result = wrapUserLinkForNote(user);
    expect(result).toBe(
      `{% link to="/settings/team/users/mno" text="John &quot;Johnny&quot; O'Malley" /%}`
    );
  });
});

// Generic Link Wrapper Tests
describe("wrapLinkForNote", () => {
  it("should wrap generic link with to and text", () => {
    const result = wrapLinkForNote("/bookings/123", "My Booking");
    expect(result).toBe(`{% link to="/bookings/123" text="My Booking" /%}`);
  });

  it("should handle asset links", () => {
    const result = wrapLinkForNote("/assets/456", "Laptop Dell XPS");
    expect(result).toBe(`{% link to="/assets/456" text="Laptop Dell XPS" /%}`);
  });

  it("should handle kit links", () => {
    const result = wrapLinkForNote("/kits/789", "Camera Kit");
    expect(result).toBe(`{% link to="/kits/789" text="Camera Kit" /%}`);
  });

  it("should handle links with special characters in text", () => {
    const result = wrapLinkForNote("/bookings/abc", 'Booking "Special Event"');
    expect(result).toBe(
      `{% link to="/bookings/abc" text="Booking &quot;Special Event&quot;" /%}`
    );
  });

  it("should handle external-style paths", () => {
    const result = wrapLinkForNote(
      "/settings/organization",
      "Organization Settings"
    );
    expect(result).toBe(
      `{% link to="/settings/organization" text="Organization Settings" /%}`
    );
  });
});

describe("wrapCustodianForNote", () => {
  it("should wrap custodian with user as link", () => {
    const custodian = {
      teamMember: {
        name: "John's Team Member",
        user: {
          displayName: null,
          id: "user123",
          firstName: "John",
          lastName: "Doe",
        },
      },
    };
    const result = wrapCustodianForNote(custodian);
    expect(result).toBe(
      `{% link to="/settings/team/users/user123" text="John Doe" /%}`
    );
  });

  it("should wrap custodian without user in a name tag", () => {
    const custodian = {
      teamMember: {
        name: "External Team Member",
        user: null,
      },
    };
    const result = wrapCustodianForNote(custodian);
    expect(result).toBe('{% name text="External Team Member" /%}');
  });

  it("keeps a URL-shaped custodian name without a user inside a name tag", () => {
    const result = wrapCustodianForNote({
      teamMember: { name: "https://evil.example/login", user: null },
    });
    const nodes = [...Markdoc.parse(`Given to ${result}.`).walk()];
    expect(
      nodes.filter(
        (node) =>
          node.type === "text" &&
          String(node.attributes.content).includes("https://evil.example")
      )
    ).toEqual([]);
    expect(
      nodes.filter(
        (node) =>
          node.type === "tag" &&
          node.tag === "name" &&
          node.attributes.text === "https://evil.example/login"
      )
    ).toHaveLength(1);
  });

  it("should handle custodian with user having only firstName", () => {
    const custodian = {
      teamMember: {
        name: "Jane's Team Member",
        user: {
          displayName: null,
          id: "user456",
          firstName: "Jane",
          lastName: null,
        },
      },
    };
    const result = wrapCustodianForNote(custodian);
    expect(result).toBe(
      `{% link to="/settings/team/users/user456" text="Jane" /%}`
    );
  });

  it("should handle custodian with user having empty names", () => {
    const custodian = {
      teamMember: {
        name: "Anonymous Team Member",
        user: {
          displayName: null,
          id: "user789",
          firstName: "",
          lastName: "",
        },
      },
    };
    const result = wrapCustodianForNote(custodian);
    expect(result).toBe(
      `{% link to="/settings/team/users/user789" text="Unknown User" /%}`
    );
  });
});

describe("wrapNameForNote", () => {
  it("wraps plain text in a name tag", () => {
    expect(wrapNameForNote("Shoot 2")).toBe('{% name text="Shoot 2" /%}');
  });

  it("escapes quotes", () => {
    expect(wrapNameForNote('Box "A"')).toBe(
      '{% name text="Box &quot;A&quot;" /%}'
    );
  });

  it("strips Markdoc delimiters so the value cannot open a tag", () => {
    const result = wrapNameForNote('X{% link to="javascript:alert(1)" /%}');
    expect(result).toBe(
      '{% name text="X link to=&quot;javascript:alert(1)&quot; /" /%}'
    );
    const tags = [...Markdoc.parse(result).walk()].filter(
      (node) => node.type === "tag"
    );
    expect(tags.map((node) => node.tag)).toEqual(["name"]);
  });

  it("treats a missing value as empty text", () => {
    expect(wrapNameForNote(null)).toBe('{% name text="" /%}');
  });

  it("shows (empty) when cleaning leaves nothing of the value", () => {
    expect(wrapNameForNote("{%%}")).toBe('{% name text="(empty)" /%}');
    expect(wrapNameForNote("{%%}", { chips: true })).toBe(
      '{% name text="(empty)" chips=true /%}'
    );
  });

  it("gives the same result when the caller already cleaned the value", () => {
    expect(wrapNameForNote("")).toBe('{% name text="(empty)" /%}');
  });

  it("adds chips=true only when asked", () => {
    expect(wrapNameForNote("https://x.example/a.pdf", { chips: true })).toBe(
      '{% name text="https://x.example/a.pdf" chips=true /%}'
    );
    expect(wrapNameForNote("https://x.example/a.pdf")).toBe(
      '{% name text="https://x.example/a.pdf" /%}'
    );
  });
});

describe("wrapDescriptionForNote", () => {
  it("should wrap single new description", () => {
    const result = wrapDescriptionForNote(null, "This is a new description");
    expect(result).toBe(
      `{% description newText="This is a new description" /%}`
    );
  });

  it("should wrap single old description", () => {
    const result = wrapDescriptionForNote("This is an old description", null);
    expect(result).toBe(
      `{% description oldText="This is an old description" /%}`
    );
  });

  it("should wrap both old and new descriptions for changes", () => {
    const result = wrapDescriptionForNote(
      "Old description text",
      "New description text"
    );
    expect(result).toBe(
      `{% description oldText="Old description text" newText="New description text" /%}`
    );
  });

  it("should handle descriptions with quotes by escaping them", () => {
    const oldText = 'Description with "quotes" in it';
    const newText = 'Another "quoted" description';
    const result = wrapDescriptionForNote(oldText, newText);
    expect(result).toBe(
      `{% description oldText="Description with &quot;quotes&quot; in it" newText="Another &quot;quoted&quot; description" /%}`
    );
  });

  it("should handle empty strings as falsy values", () => {
    const result = wrapDescriptionForNote("", "");
    expect(result).toBe(`{% description /%}`);
  });

  it("should handle non-empty strings properly", () => {
    const result = wrapDescriptionForNote("old", "new");
    expect(result).toBe(`{% description oldText="old" newText="new" /%}`);
  });

  it("should handle undefined values gracefully", () => {
    const result = wrapDescriptionForNote(undefined, undefined);
    expect(result).toBe(`{% description /%}`);
  });

  it("should handle mixed undefined and string values", () => {
    const result1 = wrapDescriptionForNote("Some text", undefined);
    expect(result1).toBe(`{% description oldText="Some text" /%}`);

    const result2 = wrapDescriptionForNote(undefined, "New text");
    expect(result2).toBe(`{% description newText="New text" /%}`);
  });

  it("should handle long descriptions", () => {
    const longText =
      "This is a very long description that goes on and on and on and contains multiple sentences with lots of detail about the booking and what it includes and excludes.";
    const result = wrapDescriptionForNote(null, longText);
    expect(result).toBe(
      `{% description newText="This is a very long description that goes on and on and on and contains multiple sentences with lots of detail about the booking and what it includes and excludes." /%}`
    );
  });

  it("should handle descriptions with special characters", () => {
    const textWithSpecial =
      "Description with émojis 🚀 and spëcial chars & symbols < > /";
    const result = wrapDescriptionForNote(textWithSpecial, null);
    expect(result).toBe(
      `{% description oldText="Description with émojis 🚀 and spëcial chars & symbols < > /" /%}`
    );
  });

  it("should handle newlines and multiple quotes", () => {
    const textWithNewlines =
      'Multi-line\ndescription with\n"multiple" "quotes"';
    const result = wrapDescriptionForNote(null, textWithNewlines);
    expect(result).toBe(
      `{% description newText="Multi-line\ndescription with\n&quot;multiple&quot; &quot;quotes&quot;" /%}`
    );
  });
});

/** Tag nodes Markdoc finds — what an injected payload must never produce. */
const tagsIn = (content: string) =>
  [...Markdoc.parse(content).walk()].filter((node) => node.type === "tag");

describe("appendUserTextToNote", () => {
  const baseLine = "**Jane** released **5** unit(s) from custody.";

  it("appends a quoted remark", () => {
    expect(appendUserTextToNote(baseLine, "shelf was full")).toBe(
      `${baseLine} *"shelf was full"*`
    );
  });

  it("returns the base line unchanged when there is no remark", () => {
    expect(appendUserTextToNote(baseLine)).toBe(baseLine);
    expect(appendUserTextToNote(baseLine, null)).toBe(baseLine);
    expect(appendUserTextToNote(baseLine, "   ")).toBe(baseLine);
  });

  it("cannot be used to inject a Markdoc tag", () => {
    // The remark is free-form user input on the quantity custody/adjustment
    // endpoints and is persisted as an UPDATE note. A tag injected here would
    // forge the note's presentation (status badges, asset popovers) even
    // though the renderer now blocks link payloads.
    const payload = '{% booking_status status="COMPLETE" /%}';

    const result = appendUserTextToNote(baseLine, payload);

    expect(tagsIn(result)).toHaveLength(0);
    expect(result).not.toContain("{%");
  });

  it("resists the doubled-delimiter bypass", () => {
    const result = appendUserTextToNote(
      baseLine,
      '{{%% link to="javascript:alert(1)" text="x" /%%}}'
    );

    expect(tagsIn(result)).toHaveLength(0);
  });
});

describe("typed text inside a tag attribute", () => {
  /** Every wrapper that puts typed text in an attribute, called with `text`. */
  const wrappers: Array<{
    name: string;
    wrap: (text: string) => string;
    expected: (text: string) => string;
  }> = [
    {
      name: "wrapLinkForNote",
      wrap: (text) => wrapLinkForNote("/bookings/1", text),
      expected: (text) => `{% link to="/bookings/1" text="${text}" /%}`,
    },
    {
      name: "wrapAssetsWithDataForNote",
      wrap: (text) => wrapAssetsWithDataForNote({ id: "1", title: text }),
      expected: (text) => `{% link to="/assets/1" text="${text}" /%}`,
    },
    {
      name: "wrapKitsWithDataForNote",
      wrap: (text) => wrapKitsWithDataForNote({ id: "1", name: text }),
      expected: (text) => `{% link to="/kits/1" text="${text}" /%}`,
    },
    {
      name: "wrapUserLinkForNote",
      wrap: (text) =>
        wrapUserLinkForNote({
          id: "1",
          displayName: text,
          firstName: null,
          lastName: null,
        }),
      expected: (text) =>
        `{% link to="/settings/team/users/1" text="${text}" /%}`,
    },
    {
      name: "wrapTagForNote",
      wrap: (text) => wrapTagForNote({ id: "1", name: text }),
      expected: (text) => `{% tag name="${text}" id="1" /%}`,
    },
    {
      name: "wrapCategoryForNote",
      wrap: (text) =>
        wrapCategoryForNote({ id: "1", name: text, color: "#123456" }),
      expected: (text) =>
        `{% category_badge name="${text}" color="#123456" /%}`,
    },
    {
      name: "wrapCategoryForNote color",
      wrap: (text) => wrapCategoryForNote({ id: "1", name: "A", color: text }),
      expected: (text) => `{% category_badge name="A" color="${text}" /%}`,
    },
    {
      name: "wrapAssetsWithDataForNote action",
      wrap: (text) =>
        wrapAssetsWithDataForNote(
          [
            { id: "1", title: "A" },
            { id: "2", title: "B" },
          ],
          text
        ),
      expected: (text) =>
        `{% assets_list count=2 ids="1,2" action="${text}" /%}`,
    },
    {
      name: "wrapKitsForNote action",
      wrap: (text) => wrapKitsForNote(["1", "2"], text),
      expected: (text) => `{% kits_list count=2 ids="1,2" action="${text}" /%}`,
    },
    {
      name: "wrapKitsWithDataForNote action",
      wrap: (text) =>
        wrapKitsWithDataForNote(
          [
            { id: "1", name: "A" },
            { id: "2", name: "B" },
          ],
          text
        ),
      expected: (text) => `{% kits_list count=2 ids="1,2" action="${text}" /%}`,
    },
    {
      name: "wrapDescriptionForNote",
      wrap: (text) => wrapDescriptionForNote(text, text),
      expected: (text) =>
        `{% description oldText="${text}" newText="${text}" /%}`,
    },
  ];

  describe.each(wrappers)("$name", ({ wrap, expected }) => {
    it("removes Markdoc delimiters and escapes quotes", () => {
      const result = wrap('Box {% tag name="A" /%} 2');

      expect(result).toBe(expected("Box  tag name=&quot;A&quot; / 2"));
      expect(tagsIn(result)).toHaveLength(1);
    });

    it("keeps ordinary braces and percent signs", () => {
      expect(wrap("50% off {new} 100%")).toBe(expected("50% off {new} 100%"));
    });

    it("gives the same result for text the caller already stripped", () => {
      const typed = '{{%% Box "A" %%}} {draft}';

      expect(wrap(stripMarkdocDelimiters(typed))).toBe(
        expected("Box &quot;A&quot;  {draft}")
      );
    });
  });

  it.each([
    ["wrapLinkForNote", "Unnamed"],
    ["wrapAssetsWithDataForNote", "Unnamed"],
    ["wrapKitsWithDataForNote", "Unnamed"],
    ["wrapUserLinkForNote", "Unknown User"],
    ["wrapTagForNote", "Unnamed"],
    ["wrapCategoryForNote", "Unnamed"],
    ["wrapDescriptionForNote", "(empty)"],
  ])("%s shows %s when cleaning leaves nothing", (name, fallback) => {
    const { wrap, expected } = wrappers.find((w) => w.name === name)!;

    expect(wrap("{%%}")).toBe(expected(fallback));
  });

  it("keeps both sides of a description change when one is cleaned away", () => {
    expect(wrapDescriptionForNote("{%%}", "New")).toBe(
      '{% description oldText="(empty)" newText="New" /%}'
    );
  });
});
