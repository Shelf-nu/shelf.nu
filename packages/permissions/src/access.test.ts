/**
 * Tests for resolveRoleAccess and the helpers derived from it.
 *
 * @see ./access.ts
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  canManageBookingItems,
  canPartialCheckInOut,
  canRemoveBookingItems,
  canWriteBooking,
  describeRoleAudience,
  isExplicitScanRequired,
  isWorkspaceOwner,
  labelToRole,
  resolveRoleAccess,
  rolesWhere,
  transfersBookingsOnRoleChange,
  transfersOwnershipOnRoleChange,
} from "./access";

const OFF = {
  selfServiceCanSeeBookings: false,
  baseUserCanSeeBookings: false,
  selfServiceCanSeeCustody: false,
  baseUserCanSeeCustody: false,
  managersCanEditAssets: false,
};
const access = (roles: string[], workspace = OFF) =>
  resolveRoleAccess({ roles, workspace });

describe("resolveRoleAccess", () => {
  test("admins see and write everything", () => {
    const a = access(["ADMIN"]);
    assert.deepEqual(
      [
        a.bookings.seeAll,
        a.bookings.writeAll,
        a.custody.seeAll,
        a.audits.seeAll,
      ],
      [true, true, true, true]
    );
    assert.equal(a.custody.assign, "anyone");
  });

  test("a restricted role's toggle widens seeing, never writing", () => {
    const ss = access(["SELF_SERVICE"], {
      ...OFF,
      selfServiceCanSeeBookings: true,
    });
    assert.equal(ss.bookings.seeAll, true);
    assert.equal(ss.bookings.writeAll, false);
    // the BASE toggle does not widen SELF_SERVICE
    const ss2 = access(["SELF_SERVICE"], {
      ...OFF,
      baseUserCanSeeBookings: true,
    });
    assert.equal(ss2.bookings.seeAll, false);
  });

  test("custody assignment scopes", () => {
    assert.equal(access(["SELF_SERVICE"]).custody.assign, "self");
    assert.equal(access(["BASE"]).custody.assign, "none");
  });

  test("an empty membership gets BASE access", () => {
    assert.equal(access([]).role, "BASE");
    assert.equal(access([]).bookings.writeAll, false);
  });

  test("ownsWorkspace reads OWNER anywhere in the membership", () => {
    assert.equal(access(["ADMIN", "OWNER"]).ownsWorkspace, true);
    assert.equal(isWorkspaceOwner(["SELF_SERVICE", "OWNER"]), true);
    assert.equal(isWorkspaceOwner(["ADMIN"]), false);
    assert.equal(isWorkspaceOwner(undefined), false);
  });
});

describe("resolveRoleAccess workspace grants", () => {
  test("carries the permission switches and nothing else from the row", () => {
    const row = {
      ...OFF,
      managersCanEditAssets: true,
      name: "Workspace",
      barcodesEnabled: true,
    };
    assert.deepEqual(
      resolveRoleAccess({ roles: ["MANAGER"], workspace: row }).workspaceGrants,
      { managersCanEditAssets: true }
    );
    assert.deepEqual(access(["MANAGER"]).workspaceGrants, {
      managersCanEditAssets: false,
    });
  });
});

describe("booking item helpers", () => {
  test("BASE removes only in DRAFT, SELF_SERVICE through RESERVED, ADMIN until closed", () => {
    const can = (roles: string[], s: string) =>
      canRemoveBookingItems({
        access: access(roles),
        bookingStatus: s as never,
      });
    assert.deepEqual(
      ["DRAFT", "RESERVED", "ONGOING", "COMPLETE"].map((s) => can(["BASE"], s)),
      [true, false, false, false]
    );
    assert.deepEqual(
      ["DRAFT", "RESERVED", "ONGOING"].map((s) => can(["SELF_SERVICE"], s)),
      [true, true, false]
    );
    assert.deepEqual(
      ["OVERDUE", "COMPLETE", "ARCHIVED", "CANCELLED"].map((s) =>
        can(["ADMIN"], s)
      ),
      [true, false, false, false]
    );
  });

  test("adding items after DRAFT is admin-only and closed bookings refuse everyone", () => {
    const can = (roles: string[], s: string) =>
      canManageBookingItems({
        access: access(roles),
        bookingStatus: s as never,
      });
    assert.equal(can(["SELF_SERVICE"], "DRAFT"), true);
    assert.equal(can(["SELF_SERVICE"], "RESERVED"), false);
    assert.equal(can(["ADMIN"], "ONGOING"), true);
    assert.equal(can(["ADMIN"], "COMPLETE"), false);
  });

  test("partial scan: SELF_SERVICE custodian on a live booking, not a creator", () => {
    const run = (
      custodianUserId: string,
      status: string,
      direction: "checkout" | "checkin"
    ) =>
      canPartialCheckInOut({
        access: access(["SELF_SERVICE"]),
        booking: { status: status as never, custodianUserId },
        userId: "me",
        direction,
      });
    assert.equal(run("me", "ONGOING", "checkin"), true);
    assert.equal(run("me", "RESERVED", "checkin"), false);
    assert.equal(run("me", "RESERVED", "checkout"), true);
    assert.equal(run("someone-else", "ONGOING", "checkin"), false);
    assert.equal(run("someone-else", "DRAFT", "checkin"), true); // manage-items fallback, as today
  });
});

describe("isExplicitScanRequired", () => {
  const settings = {
    requireExplicitCheckoutForAdmin: true,
    requireExplicitCheckoutForSelfService: false,
    requireExplicitCheckinForAdmin: false,
    requireExplicitCheckinForSelfService: true,
  };
  test("each role reads its own switch; OWNER and BASE are never required", () => {
    const req = (roles: string[], direction: "checkout" | "checkin") =>
      isExplicitScanRequired({ access: access(roles), settings, direction });
    assert.equal(req(["ADMIN"], "checkout"), true);
    assert.equal(req(["ADMIN"], "checkin"), false);
    assert.equal(req(["SELF_SERVICE"], "checkin"), true);
    assert.equal(req(["OWNER"], "checkout"), false);
    assert.equal(req(["BASE"], "checkin"), false);
  });
});

describe("role change transfers", () => {
  test("ownership moves only when the tier drops; SELF_SERVICE <-> BASE never", () => {
    assert.equal(
      transfersOwnershipOnRoleChange({ from: "ADMIN", to: "SELF_SERVICE" }),
      true
    );
    assert.equal(
      transfersOwnershipOnRoleChange({ from: "SELF_SERVICE", to: "BASE" }),
      false
    );
    assert.equal(
      transfersOwnershipOnRoleChange({ from: "BASE", to: "ADMIN" }),
      false
    );
  });
  test("bookings for others move only when writing all becomes writing own", () => {
    assert.equal(
      transfersBookingsOnRoleChange({ from: "ADMIN", to: "BASE" }),
      true
    );
    assert.equal(
      transfersBookingsOnRoleChange({ from: "SELF_SERVICE", to: "BASE" }),
      false
    );
  });
});

describe("rolesWhere", () => {
  test("returns roles in rank order for a policy predicate", () => {
    assert.deepEqual(
      rolesWhere((p) => p.notifications.orgBookingBroadcasts),
      ["OWNER", "ADMIN", "MANAGER"]
    );
  });
});

describe("describeRoleAudience", () => {
  test("names everyone who receives problem reports, most privileged first", () => {
    assert.equal(
      describeRoleAudience((p) => p.notifications.problemReports),
      "owners, administrators and managers"
    );
  });

  test("names a single role without a list", () => {
    assert.equal(
      describeRoleAudience((p) => p.membership.ownsWorkspace),
      "owners"
    );
  });

  test("names every role in its own plural", () => {
    assert.equal(
      describeRoleAudience(() => true),
      "owners, administrators, managers, self service users and base users"
    );
  });

  test("returns an empty string when no role matches", () => {
    assert.equal(
      describeRoleAudience(() => false),
      ""
    );
  });
});

describe("labelToRole", () => {
  test("reads every role's own label", () => {
    assert.equal(labelToRole("Owner"), "OWNER");
    assert.equal(labelToRole("Administrator"), "ADMIN");
    assert.equal(labelToRole("Manager"), "MANAGER");
    assert.equal(labelToRole("Self service"), "SELF_SERVICE");
    assert.equal(labelToRole("Base"), "BASE");
  });

  test("ignores case and surrounding spaces", () => {
    assert.equal(labelToRole("  self SERVICE "), "SELF_SERVICE");
    assert.equal(labelToRole("administrator"), "ADMIN");
  });

  test("returns undefined for text that is no label", () => {
    assert.equal(labelToRole("Admin"), undefined);
    assert.equal(labelToRole(""), undefined);
  });
});

describe("canWriteBooking", () => {
  const booking = (
    over: Partial<Parameters<typeof canWriteBooking>[0]["booking"]> = {}
  ) => ({
    status: "RESERVED",
    creatorId: "someone-else",
    custodianUserId: "someone-else",
    custodianTeamMember: null,
    ...over,
  });

  test("a restricted role writes a booking it holds, and not one it neither created nor holds", () => {
    for (const roles of [["SELF_SERVICE"], ["BASE"]]) {
      const a = access(roles);
      const label = roles.join("+");
      assert.equal(
        canWriteBooking({
          access: a,
          userId: "me",
          booking: booking({ custodianUserId: "me" }),
        }),
        true,
        label
      );
      assert.equal(
        canWriteBooking({ access: a, userId: "me", booking: booking() }),
        false,
        label
      );
    }
  });

  test("a restricted creator writes only a booking it can see", () => {
    for (const [roles, toggle] of [
      [["SELF_SERVICE"], "selfServiceCanSeeBookings"],
      [["BASE"], "baseUserCanSeeBookings"],
    ] as const) {
      const label = roles.join("+");
      const created = booking({ creatorId: "me" });
      // Held by someone else and the workspace hides others' bookings.
      assert.equal(
        canWriteBooking({
          access: access([...roles]),
          userId: "me",
          booking: created,
        }),
        false,
        label
      );
      // The workspace lets the role see every booking.
      assert.equal(
        canWriteBooking({
          access: access([...roles], { ...OFF, [toggle]: true }),
          userId: "me",
          booking: created,
        }),
        true,
        label
      );
      // Held through the team-member link only, which reads as theirs.
      assert.equal(
        canWriteBooking({
          access: access([...roles]),
          userId: "me",
          booking: booking({
            creatorId: "me",
            custodianUserId: null,
            custodianTeamMember: { userId: "me" },
          }),
        }),
        true,
        label
      );
    }
  });

  test("seeing every booking does not let a role write one it did not create", () => {
    const a = access(["SELF_SERVICE"], {
      ...OFF,
      selfServiceCanSeeBookings: true,
    });
    assert.equal(
      canWriteBooking({ access: a, userId: "me", booking: booking() }),
      false
    );
  });

  test("the team-member link alone does not grant writing", () => {
    assert.equal(
      canWriteBooking({
        access: access(["SELF_SERVICE"]),
        userId: "me",
        booking: booking({
          custodianUserId: null,
          custodianTeamMember: { userId: "me" },
        }),
      }),
      false
    );
  });

  test("a role that writes every booking writes anyone's", () => {
    for (const roles of [["ADMIN"], ["MANAGER"], ["OWNER"]]) {
      assert.equal(
        canWriteBooking({
          access: access(roles),
          userId: "me",
          booking: booking(),
        }),
        true,
        roles.join("+")
      );
    }
  });

  test("someone else's draft is refused for every role, its creator's is not", () => {
    for (const roles of [["ADMIN"], ["SELF_SERVICE"]]) {
      assert.equal(
        canWriteBooking({
          access: access(roles),
          userId: "me",
          booking: booking({ status: "DRAFT", custodianUserId: "me" }),
        }),
        false,
        roles.join("+")
      );
    }
    assert.equal(
      canWriteBooking({
        access: access(["SELF_SERVICE"]),
        userId: "me",
        booking: booking({
          status: "DRAFT",
          creatorId: "me",
          custodianUserId: "me",
        }),
      }),
      true
    );
  });

  test("an unknown caller or missing links refuse a restricted role", () => {
    const a = access(["SELF_SERVICE"]);
    assert.equal(
      canWriteBooking({
        access: a,
        userId: undefined,
        booking: booking({ creatorId: undefined, custodianUserId: undefined }),
      }),
      false
    );
    assert.equal(
      canWriteBooking({
        access: a,
        userId: "me",
        booking: booking({ creatorId: null, custodianUserId: null }),
      }),
      false
    );
    // Even an admin's draft check fails closed while the caller is unknown.
    assert.equal(
      canWriteBooking({
        access: access(["ADMIN"]),
        userId: undefined,
        booking: booking({ status: "DRAFT", creatorId: undefined }),
      }),
      false
    );
  });
});
