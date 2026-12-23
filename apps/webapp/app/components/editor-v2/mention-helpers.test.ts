/**
 * Tests for the pure helpers of the editor's "@" mention picker.
 *
 * `readMentionCandidates` is fed the same fixture the route test proves the
 * picker route emits, so the two sides of that payload cannot drift apart
 * unnoticed.
 *
 * @see {@link file://./mention-helpers.ts}
 * @see {@link file://../../../test/routes-tests/api+/bookings.$bookingId.mention-candidates.test.ts}
 */
import { describe, expect, it } from "vitest";
import { MENTION_CANDIDATES_FIXTURE } from "@helpers/mention-candidates-fixture";
import { MAX_MENTIONS_PER_NOTE } from "~/utils/mention-markdoc";
import {
  LEAF_PLACEHOLDER,
  MENTION_MENU_SIZE,
  describeMentionMenu,
  mentionMenuEmptyText,
  filterMentionCandidates,
  readMentionCandidates,
  readMentionQuery,
  ROLE_MENTION_DESCRIPTION,
} from "./mention-helpers";

const PEOPLE = [
  { id: "u-1", name: "Alex Stone" },
  { id: "u-2", name: "Robin Example" },
  { id: "u-3", name: "Sam Alexander" },
  { id: "u-4", name: "Maxine Lee" },
];

describe("readMentionQuery", () => {
  it.each([
    ["@", ""],
    ["@sa", "sa"],
    ["hello @ro", "ro"],
    ["(@ro", "ro"],
    [`${LEAF_PLACEHOLDER}@ro`, "ro"],
    ["line one\n@x", "x"],
  ])("opens the picker for %j with the query %j", (text, query) => {
    expect(readMentionQuery(text)).toBe(query);
  });

  it.each([
    ["no at sign", "hello"],
    ["an email address typed by hand", "sam@example"],
    ["a space after the query", "@sam "],
    ["a chip after the at sign", `@${LEAF_PLACEHOLDER}`],
    ["a run of text too long to be a name", `@${"a".repeat(41)}`],
  ])("stays closed for %s", (_case, text) => {
    expect(readMentionQuery(text)).toBeNull();
  });
});

describe("readMentionQuery across spaces", () => {
  /** Whether the query still names one of {@link PEOPLE}. */
  const matches = (query: string) =>
    filterMentionCandidates({
      candidates: PEOPLE,
      query,
      mentionedUserIds: [],
    }).length > 0;

  it.each([
    ["@alex ", "alex "],
    ["@Alex St", "Alex St"],
    ["hello @sam alexander", "sam alexander"],
  ])("keeps the picker open for %j while a name matches", (text, query) => {
    expect(readMentionQuery(text, matches)).toBe(query);
  });

  it.each([
    ["the rest of a sentence after a first name", "@alex is late"],
    ["a word nobody is named, then a space", "@nobody "],
    ["a space straight after the at sign", "@ alex"],
    ["a complete name, then a space", "@alex stone "],
  ])("closes the picker for %s", (_case, text) => {
    expect(readMentionQuery(text, matches)).toBeNull();
  });
});

describe("filterMentionCandidates", () => {
  const filter = (query: string, mentionedUserIds: string[] = []) =>
    filterMentionCandidates({ candidates: PEOPLE, query, mentionedUserIds });

  it("lists everyone for an empty query", () => {
    expect(filter("")).toEqual(PEOPLE);
  });

  it("puts names with a word that starts with the query before names that only contain it", () => {
    expect(filter("AL").map(({ name }) => name)).toEqual([
      "Alex Stone",
      "Sam Alexander",
    ]);
    expect(filter("ex").map(({ name }) => name)).toEqual([
      "Robin Example",
      "Alex Stone",
      "Sam Alexander",
    ]);
  });

  it("matches a full name typed with its space, whatever the case", () => {
    expect(filter("sam ALEX").map(({ name }) => name)).toEqual([
      "Sam Alexander",
    ]);
    expect(filter("alex ").map(({ name }) => name)).toEqual(["Alex Stone"]);
    expect(filter("alex stone ")).toEqual([]);
  });

  it("lists nobody when nothing matches", () => {
    expect(filter("zz")).toEqual([]);
  });

  it(`lists at most ${MENTION_MENU_SIZE} people`, () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      id: `u-${i}`,
      name: `Person ${i}`,
    }));

    expect(
      filterMentionCandidates({
        candidates: many,
        query: "",
        mentionedUserIds: [],
      })
    ).toHaveLength(MENTION_MENU_SIZE);
  });

  it("keeps a row for every role group on a bare @, however many people match", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      id: `u-${i}`,
      name: `Person ${i}`,
    }));
    const roles = [
      { id: "role:ADMIN", name: "Administrators" },
      { id: "role:BASE", name: "Base users" },
    ];

    const listed = filterMentionCandidates({
      candidates: [...many, ...roles],
      query: "",
      mentionedUserIds: [],
    });

    expect(listed).toHaveLength(MENTION_MENU_SIZE);
    expect(listed.slice(-2).map(({ id }) => id)).toEqual([
      "role:ADMIN",
      "role:BASE",
    ]);
    expect(listed.slice(0, -2).map(({ id }) => id)).toEqual(
      many.slice(0, MENTION_MENU_SIZE - 2).map(({ id }) => id)
    );
  });

  it("offers only the people already mentioned once a comment mentions the most it can", () => {
    const mentioned = Array.from(
      { length: MAX_MENTIONS_PER_NOTE },
      (_, i) => `other-${i}`
    );

    expect(filter("", mentioned)).toEqual([]);
    expect(filter("", [...mentioned.slice(1), "u-2"])).toEqual([PEOPLE[1]]);
    // One below the limit: everyone is still offered.
    expect(filter("", mentioned.slice(1))).toEqual(PEOPLE);
  });
});

describe("readMentionCandidates", () => {
  it("reads the people, then the role groups, out of the picker route's payload", () => {
    expect(
      readMentionCandidates({ error: null, ...MENTION_CANDIDATES_FIXTURE })
    ).toEqual([
      ...MENTION_CANDIDATES_FIXTURE.users,
      {
        id: "role:BASE",
        name: "Base users",
        terms: ["Base"],
        description: ROLE_MENTION_DESCRIPTION,
      },
    ]);
  });

  it("drops a role entry whose id is not a role pick", () => {
    expect(
      readMentionCandidates({
        roles: [{ id: "group:admins", name: "Admins" }],
      })
    ).toEqual([]);
  });

  it.each([
    ["nothing", undefined],
    ["an error answer", { error: { message: "Not allowed" } }],
    ["a body whose users is not a list", { users: "nope" }],
  ])("reads nobody out of %s", (_case, body) => {
    expect(readMentionCandidates(body)).toEqual([]);
  });

  it("drops entries without a text id and name", () => {
    expect(
      readMentionCandidates({
        users: [
          { id: "u-1", name: "Sam" },
          { id: 7, name: "Number id" },
          { id: "u-3" },
          { id: "", name: "Empty id" },
          null,
        ],
      })
    ).toEqual([{ id: "u-1", name: "Sam", terms: [] }]);
  });
});

describe("matching on every name a person goes by", () => {
  const SAM = {
    id: "user-sam",
    name: "Sam Example",
    terms: ["Samuel", "Example", "clx9z3k2p0001abcd1234efgh", "Stores Sam"],
  };
  const BASE_ROLE = {
    id: "role:BASE",
    name: "Base users",
    terms: ["Base"],
    description: ROLE_MENTION_DESCRIPTION,
  };

  it.each([
    ["the display name", "sam"],
    ["the first name", "samu"],
    ["the username", "clx9"],
    ["the workspace name", "stores"],
  ])("finds a person by %s, and shows the display name", (_case, query) => {
    expect(
      filterMentionCandidates({
        candidates: [SAM],
        query,
        mentionedUserIds: [],
      })
    ).toEqual([SAM]);
  });

  it("finds a role by its singular label too", () => {
    expect(
      filterMentionCandidates({
        candidates: [SAM, BASE_ROLE],
        query: "base",
        mentionedUserIds: [],
      })
    ).toEqual([BASE_ROLE]);
  });

  it("does not offer a role already in the comment", () => {
    expect(
      filterMentionCandidates({
        candidates: [SAM, BASE_ROLE],
        query: "",
        mentionedUserIds: ["role:BASE"],
      })
    ).toEqual([SAM]);
  });

  it("still offers a role once ten people are mentioned", () => {
    const ten = Array.from({ length: 10 }, (_, i) => `u-${i}`);
    expect(
      filterMentionCandidates({
        candidates: [SAM, BASE_ROLE],
        query: "",
        mentionedUserIds: ten,
      })
    ).toEqual([BASE_ROLE]);
  });
});

describe("describeMentionMenu", () => {
  const base = {
    open: true,
    emptyText: "No one to mention matches.",
    options: PEOPLE,
    index: 1,
  };

  it("says nothing while the menu is closed", () => {
    expect(describeMentionMenu({ ...base, open: false })).toBe("");
  });

  it("names the highlighted person and their place in the list", () => {
    expect(describeMentionMenu(base)).toBe(
      "4 suggestions. Robin Example, 2 of 4."
    );
    expect(
      describeMentionMenu({ ...base, options: [PEOPLE[0]], index: 0 })
    ).toBe("1 suggestion. Alex Stone, 1 of 1.");
  });

  it("says why the list is empty", () => {
    expect(describeMentionMenu({ ...base, options: [] })).toBe(
      "No one to mention matches."
    );
  });
});

describe("mentionMenuEmptyText", () => {
  const base = { loading: false, failed: false, offered: 3, atLimit: false };

  it("tells loading, a failed load, nobody to mention, the limit and no match apart", () => {
    expect(mentionMenuEmptyText({ ...base, loading: true })).toBe(
      "Loading who you can mention."
    );
    expect(mentionMenuEmptyText({ ...base, failed: true, offered: 0 })).toBe(
      "Who you can mention could not be loaded. Close this list and type @ again."
    );
    expect(mentionMenuEmptyText({ ...base, offered: 0 })).toBe(
      "There is no one you can mention here."
    );
    expect(mentionMenuEmptyText({ ...base, atLimit: true })).toBe(
      `A comment can mention up to ${MAX_MENTIONS_PER_NOTE} people.`
    );
    expect(mentionMenuEmptyText(base)).toBe("No one to mention matches.");
  });
});
