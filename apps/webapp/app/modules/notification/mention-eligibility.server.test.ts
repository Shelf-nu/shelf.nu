/**
 * Tests for the mention eligibility rules, for every role under every
 * combination of the workspace's four visibility switches.
 *
 * Each expectation names what decides the answer for a role: always, never,
 * or the one switch it follows. The loops then check that answer under all
 * sixteen switch combinations, so a switch that should not matter is shown
 * not to.
 *
 * @see {@link file://./mention-eligibility.server.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { ALL_TOGGLES_OFF, accessFor } from "@helpers/role-access";
import {
  canBeMentioned,
  canMention,
  canMentionRoles,
  canReadBookingActivity,
  hasMentionRule,
  listMentionableUserIds,
  listRoleGroupUserIds,
  mentionPickerScope,
} from "./mention-eligibility.server";
import type {
  BookingMentionRecord,
  MentionWorkspace,
} from "./mention-eligibility.server";

// @vitest-environment node

const ROLES = [
  OrganizationRoles.OWNER,
  OrganizationRoles.ADMIN,
  OrganizationRoles.MANAGER,
  OrganizationRoles.SELF_SERVICE,
  OrganizationRoles.BASE,
] as const;
type Role = (typeof ROLES)[number];

const VISIBILITY_SWITCHES = [
  "selfServiceCanSeeBookings",
  "baseUserCanSeeBookings",
  "selfServiceCanSeeCustody",
  "baseUserCanSeeCustody",
] as const;
type VisibilitySwitch = (typeof VISIBILITY_SWITCHES)[number];

/** What decides an answer: a fixed value, or the switch it follows. */
type Decider = boolean | VisibilitySwitch;

/** All sixteen combinations of the four visibility switches. */
const WORKSPACES: MentionWorkspace[] = Array.from(
  { length: 16 },
  (_, bits) => ({
    ...ALL_TOGGLES_OFF,
    selfServiceCanSeeBookings: Boolean(bits & 1),
    baseUserCanSeeBookings: Boolean(bits & 2),
    selfServiceCanSeeCustody: Boolean(bits & 4),
    baseUserCanSeeCustody: Boolean(bits & 8),
  })
);

const describeWorkspace = (workspace: MentionWorkspace) =>
  VISIBILITY_SWITCHES.filter((name) => workspace[name]).join("+") || "all off";

const expected = (decider: Decider, workspace: MentionWorkspace) =>
  typeof decider === "boolean" ? decider : workspace[decider];

const AUTHOR = "user-author";
const CANDIDATE = "user-candidate";
const SOMEONE_ELSE = "user-someone-else";

/** A booking the candidate has no link to. */
const booking = (
  overrides: Partial<BookingMentionRecord> = {}
): BookingMentionRecord => ({
  kind: "booking",
  status: "RESERVED",
  creatorId: SOMEONE_ELSE,
  custodianUserId: SOMEONE_ELSE,
  custodianTeamMember: null,
  ...overrides,
});

/** How the candidate relates to the booking, as a record override. */
const RELATIONS = {
  unrelated: {},
  creator: { creatorId: CANDIDATE },
  "custodian (user link)": { custodianUserId: CANDIDATE },
  "custodian (team-member link only)": {
    custodianUserId: null,
    custodianTeamMember: { userId: CANDIDATE },
  },
} satisfies Record<string, Partial<BookingMentionRecord>>;
type Relation = keyof typeof RELATIONS;

/**
 * Whether the candidate can read an open booking, and so be mentioned on it,
 * per relation and role. Roles that see every booking need no switch;
 * restricted roles need their own bookings switch unless they hold the booking.
 */
const OPEN: Record<Relation, Record<Role, Decider>> = {
  unrelated: {
    OWNER: true,
    ADMIN: true,
    MANAGER: true,
    SELF_SERVICE: "selfServiceCanSeeBookings",
    BASE: "baseUserCanSeeBookings",
  },
  // Creating a booking does not let a restricted role open it.
  creator: {
    OWNER: true,
    ADMIN: true,
    MANAGER: true,
    SELF_SERVICE: "selfServiceCanSeeBookings",
    BASE: "baseUserCanSeeBookings",
  },
  "custodian (user link)": {
    OWNER: true,
    ADMIN: true,
    MANAGER: true,
    SELF_SERVICE: true,
    BASE: true,
  },
  "custodian (team-member link only)": {
    OWNER: true,
    ADMIN: true,
    MANAGER: true,
    SELF_SERVICE: true,
    BASE: true,
  },
};

/** Nobody, whatever their role or switches. */
const NOBODY: Record<Role, Decider> = {
  OWNER: false,
  ADMIN: false,
  MANAGER: false,
  SELF_SERVICE: false,
  BASE: false,
};

/**
 * On a draft only its creator can read it, whatever the role or the switches
 * (`isOthersDraft`, which `canSeeBooking` applies). So the creator keeps the
 * open answers, and everyone else, the custodian included, gets nobody.
 */
const DRAFT: Record<Relation, Record<Role, Decider>> = {
  unrelated: NOBODY,
  creator: OPEN.creator,
  "custodian (user link)": NOBODY,
  "custodian (team-member link only)": NOBODY,
};

/** Whether the candidate can be mentioned, per booking state. */
const CAN_BE_MENTIONED: Record<
  "open" | "draft",
  Record<Relation, Record<Role, Decider>>
> = { open: OPEN, draft: DRAFT };

describe("canBeMentioned on a booking comment", () => {
  for (const state of ["open", "draft"] as const) {
    for (const relation of Object.keys(RELATIONS) as Relation[]) {
      describe(`${state} booking, candidate is ${relation}`, () => {
        it.each(ROLES)("%s", (role) => {
          const decider = CAN_BE_MENTIONED[state][relation][role];
          for (const workspace of WORKSPACES) {
            expect(
              canBeMentioned({
                member: { userId: CANDIDATE, roles: [role] },
                authorUserId: AUTHOR,
                record: booking({
                  status: state === "draft" ? "DRAFT" : "RESERVED",
                  ...RELATIONS[relation],
                }),
                workspace,
              }),
              `${role} with ${describeWorkspace(workspace)}`
            ).toBe(expected(decider, workspace));
          }
        });
      });
    }
  }

  it.each([
    "RESERVED",
    "ONGOING",
    "OVERDUE",
    "COMPLETE",
    "ARCHIVED",
    "CANCELLED",
  ] as const)(
    "applies the draft restriction to no other status: %s",
    (status) => {
      expect(
        canBeMentioned({
          member: { userId: CANDIDATE, roles: [OrganizationRoles.ADMIN] },
          authorUserId: AUTHOR,
          record: booking({ status }),
          workspace: ALL_TOGGLES_OFF,
        })
      ).toBe(true);
    }
  );

  it.each(ROLES)("never offers the author, whatever their role: %s", (role) => {
    for (const workspace of WORKSPACES) {
      expect(
        canBeMentioned({
          member: { userId: AUTHOR, roles: [role] },
          authorUserId: AUTHOR,
          record: booking({ creatorId: AUTHOR, custodianUserId: AUTHOR }),
          workspace,
        })
      ).toBe(false);
    }
  });

  it("does not offer a membership with no roles it knows", () => {
    for (const roles of [[], ["NOT_A_ROLE"]]) {
      expect(
        canBeMentioned({
          member: { userId: CANDIDATE, roles },
          authorUserId: AUTHOR,
          record: booking({ custodianUserId: CANDIDATE }),
          workspace: {
            ...ALL_TOGGLES_OFF,
            selfServiceCanSeeBookings: true,
            baseUserCanSeeBookings: true,
          },
        })
      ).toBe(false);
    }
  });

  it("is not widened by the managers-can-edit switch", () => {
    expect(
      canBeMentioned({
        member: { userId: CANDIDATE, roles: [OrganizationRoles.BASE] },
        authorUserId: AUTHOR,
        record: booking(),
        workspace: { ...ALL_TOGGLES_OFF, managersCanEditAssets: true },
      })
    ).toBe(false);
  });
});

/**
 * Whether an author may write a booking comment, and so mention at all: the
 * comment action's gate. The authors here are never the creator, so on a draft
 * they may write nothing (see the loop below).
 */
const CAN_MENTION: Record<"unrelated" | "custodian", Record<Role, Decider>> = {
  unrelated: {
    OWNER: true,
    ADMIN: true,
    MANAGER: true,
    SELF_SERVICE: "selfServiceCanSeeBookings",
    BASE: "baseUserCanSeeBookings",
  },
  custodian: {
    OWNER: true,
    ADMIN: true,
    MANAGER: true,
    SELF_SERVICE: true,
    BASE: true,
  },
};

describe("canReadBookingActivity", () => {
  // Reading follows the same state matrix as mentioning, minus the author
  // rule: a draft is read by its creator only.
  for (const relation of Object.keys(RELATIONS) as Relation[]) {
    for (const status of ["RESERVED", "DRAFT"] as const) {
      describe(`${status} booking, member is ${relation}`, () => {
        const record = booking({
          status,
          ...RELATIONS[relation],
        });

        for (const role of ROLES) {
          it.each(WORKSPACES.map((w) => [describeWorkspace(w), w] as const))(
            `${role} with switches %s`,
            (_name, workspace) => {
              expect(
                canReadBookingActivity({
                  member: { userId: CANDIDATE, roles: [role] },
                  record,
                  workspace,
                })
              ).toBe(
                expected(
                  CAN_BE_MENTIONED[status === "DRAFT" ? "draft" : "open"][
                    relation
                  ][role],
                  workspace
                )
              );
            }
          );
        }
      });
    }
  }

  it("lets the author read the activity they cannot be mentioned in", () => {
    const record = booking({ creatorId: CANDIDATE });
    const member = { userId: CANDIDATE, roles: [OrganizationRoles.ADMIN] };

    expect(
      canReadBookingActivity({ member, record, workspace: ALL_TOGGLES_OFF })
    ).toBe(true);
    expect(
      canBeMentioned({
        member,
        authorUserId: CANDIDATE,
        record,
        workspace: ALL_TOGGLES_OFF,
      })
    ).toBe(false);
  });
});

describe("canMention on a booking", () => {
  for (const relation of ["unrelated", "custodian"] as const) {
    for (const status of ["RESERVED", "DRAFT"] as const) {
      describe(`${status} booking, author is ${relation}`, () => {
        const record = booking({
          status,
          ...(relation === "custodian" && { custodianUserId: AUTHOR }),
        });

        for (const role of ROLES) {
          it.each(WORKSPACES.map((w) => [describeWorkspace(w), w] as const))(
            `${role} with switches %s`,
            (_name, workspace) => {
              expect(
                canMention({
                  author: { userId: AUTHOR, roles: [role] },
                  record,
                  workspace,
                })
              ).toBe(
                expected(
                  status === "DRAFT"
                    ? NOBODY[role]
                    : CAN_MENTION[relation][role],
                  workspace
                )
              );
            }
          );
        }
      });
    }
  }

  it("refuses a membership with no roles it knows", () => {
    expect(
      canMention({
        author: { userId: AUTHOR, roles: [] },
        record: booking(),
        workspace: ALL_TOGGLES_OFF,
      })
    ).toBe(false);
  });
});

describe("hasMentionRule", () => {
  it("knows booking comments and no other kind", () => {
    expect(hasMentionRule("booking")).toBe(true);
    for (const kind of ["asset", "audit", "location", "toString", ""]) {
      expect(hasMentionRule(kind)).toBe(false);
    }
  });
});

describe("mentionPickerScope", () => {
  /** Whether the author sees every mentionable member, per role. */
  const SEES_EVERYONE: Record<Role, Decider> = {
    OWNER: true,
    ADMIN: true,
    MANAGER: true,
    SELF_SERVICE: "selfServiceCanSeeCustody",
    BASE: "baseUserCanSeeCustody",
  };

  it.each(ROLES)("%s", (role) => {
    for (const workspace of WORKSPACES) {
      expect(
        mentionPickerScope(accessFor([role], workspace)),
        `${role} with ${describeWorkspace(workspace)}`
      ).toBe(
        expected(SEES_EVERYONE[role], workspace) ? "everyone" : "commentAuthors"
      );
    }
  });
});

describe("listRoleGroupUserIds", () => {
  const reached = ({
    role,
    members,
    record = booking(),
    workspace = ALL_TOGGLES_OFF,
  }: {
    role: Role;
    members: { userId: string; roles: Role[] }[];
    record?: BookingMentionRecord;
    workspace?: MentionWorkspace;
  }) =>
    listRoleGroupUserIds({
      role,
      authorUserId: AUTHOR,
      members,
      record,
      workspace,
    });
  const baseUsers = [
    { userId: "base", roles: [OrganizationRoles.BASE] },
    { userId: "base-custodian", roles: [OrganizationRoles.BASE] },
  ];
  const record = booking({ custodianUserId: "base-custodian" });

  it("skips a member who may not read the booking, until their switch lets them", () => {
    const role = OrganizationRoles.BASE;

    expect(reached({ role, members: baseUsers, record })).toEqual([
      "base-custodian",
    ]);
    expect(
      reached({
        role,
        members: baseUsers,
        record,
        workspace: { ...ALL_TOGGLES_OFF, baseUserCanSeeBookings: true },
      })
    ).toEqual(["base", "base-custodian"]);
  });

  it("reaches nobody on someone else's draft, and never the author", () => {
    const members = [
      { userId: AUTHOR, roles: [OrganizationRoles.ADMIN] },
      { userId: "admin", roles: [OrganizationRoles.ADMIN] },
    ];
    const role = OrganizationRoles.ADMIN;

    expect(reached({ role, members })).toEqual(["admin"]);
    expect(
      reached({ role, members, record: booking({ status: "DRAFT" }) })
    ).toEqual([]);
  });

  it("reaches a member with two roles only through the higher one", () => {
    const members = [
      {
        userId: "both",
        roles: [OrganizationRoles.BASE, OrganizationRoles.ADMIN],
      },
    ];

    expect(reached({ role: OrganizationRoles.ADMIN, members })).toEqual([
      "both",
    ]);
    expect(
      reached({
        role: OrganizationRoles.BASE,
        members,
        workspace: { ...ALL_TOGGLES_OFF, baseUserCanSeeBookings: true },
      })
    ).toEqual([]);
  });
});

describe("listMentionableUserIds", () => {
  const members = [
    { userId: "owner", roles: [OrganizationRoles.OWNER] },
    { userId: "admin", roles: [OrganizationRoles.ADMIN] },
    { userId: "manager", roles: [OrganizationRoles.MANAGER] },
    { userId: "self-service", roles: [OrganizationRoles.SELF_SERVICE] },
    { userId: "base", roles: [OrganizationRoles.BASE] },
    { userId: "base-custodian", roles: [OrganizationRoles.BASE] },
  ];
  const record = booking({ custodianUserId: "base-custodian" });

  it("offers an admin everyone who can read the activity, except themself", () => {
    expect(
      listMentionableUserIds({
        author: members[1],
        members,
        record,
        workspace: ALL_TOGGLES_OFF,
        commentAuthorIds: [],
      })
    ).toEqual(["owner", "manager", "base-custodian"]);
  });

  it("offers a restricted author only comment authors while the custody switch is off", () => {
    expect(
      listMentionableUserIds({
        author: members[5],
        members,
        record,
        workspace: ALL_TOGGLES_OFF,
        commentAuthorIds: ["manager", "base-custodian"],
      })
    ).toEqual(["manager"]);
  });

  it("offers a restricted author nobody when nobody else has commented", () => {
    expect(
      listMentionableUserIds({
        author: members[5],
        members,
        record,
        workspace: ALL_TOGGLES_OFF,
        commentAuthorIds: [],
      })
    ).toEqual([]);
  });

  it("offers a restricted author everyone once their custody switch is on", () => {
    expect(
      listMentionableUserIds({
        author: members[5],
        members,
        record,
        workspace: { ...ALL_TOGGLES_OFF, baseUserCanSeeCustody: true },
        commentAuthorIds: [],
      })
    ).toEqual(["owner", "admin", "manager"]);
  });

  it("never offers a comment author who cannot read the activity", () => {
    // `base` commented while they could see the booking and can no longer.
    expect(
      listMentionableUserIds({
        author: members[5],
        members,
        record,
        workspace: ALL_TOGGLES_OFF,
        commentAuthorIds: ["base", "self-service", "admin"],
      })
    ).toEqual(["admin"]);
  });

  it("offers nobody on a draft, not even its custodian, since only its creator can read it", () => {
    expect(
      listMentionableUserIds({
        author: members[2],
        members,
        record: booking({
          status: "DRAFT",
          creatorId: "manager",
          custodianUserId: "base-custodian",
        }),
        workspace: {
          ...ALL_TOGGLES_OFF,
          selfServiceCanSeeBookings: true,
          baseUserCanSeeBookings: true,
        },
        commentAuthorIds: ["base-custodian"],
      })
    ).toEqual([]);
  });
});

describe("listMentionableUserIds for an author who may not comment", () => {
  const members = [
    { userId: "owner", roles: [OrganizationRoles.OWNER] },
    { userId: "base", roles: [OrganizationRoles.BASE] },
    { userId: "base-custodian", roles: [OrganizationRoles.BASE] },
  ];
  const record = booking({ custodianUserId: "base-custodian" });

  it("offers nobody, even people who commented, to a member who cannot open the booking", () => {
    expect(
      listMentionableUserIds({
        author: members[1],
        members,
        record,
        workspace: { ...ALL_TOGGLES_OFF, baseUserCanSeeCustody: true },
        commentAuthorIds: ["owner", "base-custodian"],
      })
    ).toEqual([]);
  });

  it("offers the same author people again once they can open the booking", () => {
    expect(
      listMentionableUserIds({
        author: members[1],
        members,
        record,
        workspace: {
          ...ALL_TOGGLES_OFF,
          baseUserCanSeeCustody: true,
          baseUserCanSeeBookings: true,
        },
        commentAuthorIds: [],
      })
    ).toEqual(["owner", "base-custodian"]);
  });
});

describe("canMentionRoles", () => {
  const admin = { userId: AUTHOR, roles: [OrganizationRoles.ADMIN] };

  it("lets an administrator mention a role on a booking they may comment on", () => {
    expect(
      canMentionRoles({
        author: admin,
        record: booking(),
        workspace: ALL_TOGGLES_OFF,
      })
    ).toBe(true);
  });

  it("refuses a Base user, whose policy does not allow role mentions", () => {
    expect(
      canMentionRoles({
        author: { userId: AUTHOR, roles: [OrganizationRoles.BASE] },
        record: booking({ custodianUserId: AUTHOR }),
        workspace: ALL_TOGGLES_OFF,
      })
    ).toBe(false);
  });

  it("refuses even an administrator on a booking they may not comment on: someone else's draft", () => {
    expect(
      canMentionRoles({
        author: admin,
        record: booking({ status: "DRAFT" }),
        workspace: ALL_TOGGLES_OFF,
      })
    ).toBe(false);
  });
});
