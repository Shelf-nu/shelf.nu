/**
 * Pins the asset list scope in both of its forms. The Prisma fragment and the
 * SQL condition must describe the same set (bookable, or in the viewer's
 * custody), and the SQL is a string the compiler cannot check.
 *
 * @see {@link file://./list-scope.server.ts}
 */
import { describe, expect, it } from "vitest";
import { ROLE_POLICIES } from "~/utils/permissions/role-access";
import {
  bookableListScopeSql,
  bookableListScopeWhere,
  resolveBookableListScope,
} from "./list-scope.server";

/** The access shape `resolveBookableListScope` reads, for one role. */
function accessFor(role: keyof typeof ROLE_POLICIES) {
  return { policy: ROLE_POLICIES[role] };
}

describe("resolveBookableListScope", () => {
  it.each(["SELF_SERVICE", "BASE"] as const)(
    "limits %s to bookable assets plus the ones they hold",
    (role) => {
      expect(
        resolveBookableListScope({ access: accessFor(role), userId: "u-1" })
      ).toEqual({ holderUserId: "u-1" });
    }
  );

  it.each(["OWNER", "ADMIN"] as const)("does not limit %s", (role) => {
    expect(
      resolveBookableListScope({ access: accessFor(role), userId: "u-1" })
    ).toBeNull();
  });
});

describe("bookableListScopeWhere", () => {
  it("keeps bookable assets, the holder's custody and what is out to them on an active booking", () => {
    expect(bookableListScopeWhere({ holderUserId: "u-1" })).toEqual({
      OR: [
        { availableToBook: true },
        { custody: { some: { custodian: { userId: "u-1" } } } },
        {
          bookingAssets: {
            some: {
              checkedOutAt: { not: null },
              checkedInAt: null,
              booking: {
                status: { in: ["ONGOING", "OVERDUE"] },
                OR: [
                  { custodianUserId: "u-1" },
                  { custodianTeamMember: { userId: "u-1" } },
                ],
              },
            },
          },
        },
      ],
    });
  });
});

describe("bookableListScopeSql", () => {
  it("ORs bookable with a custody row held through one of the user's team members", () => {
    const sql = bookableListScopeSql({ holderUserId: "u-1" });

    expect(sql.sql).toContain(`a."availableToBook" = true OR EXISTS`);
    expect(sql.sql).toContain(`FROM "Custody" scope_cu`);
    expect(sql.sql).toContain(
      `JOIN "TeamMember" scope_tm ON scope_tm.id = scope_cu."teamMemberId"`
    );
    expect(sql.sql).toContain(`scope_cu."assetId" = a.id`);
    expect(sql.sql).toContain(`scope_tm."userId" = ?`);
    // The user id travels as a bound parameter, never spliced into the text.
    expect(sql.values.every((value) => value === "u-1")).toBe(true);
  });

  it("ORs in a slice checked out to the user on an active booking", () => {
    const sql = bookableListScopeSql({ holderUserId: "u-1" });

    expect(sql.sql).toContain(`FROM "BookingAsset" scope_ba`);
    expect(sql.sql).toContain(
      `JOIN "Booking" scope_b ON scope_b.id = scope_ba."bookingId"`
    );
    expect(sql.sql).toContain(`scope_ba."checkedOutAt" IS NOT NULL`);
    expect(sql.sql).toContain(`scope_ba."checkedInAt" IS NULL`);
    expect(sql.sql).toContain(`scope_b.status IN ('ONGOING', 'OVERDUE')`);
    expect(sql.sql).toContain(`scope_b."custodianUserId" = ?`);
    expect(sql.sql).toContain(`scope_btm."userId" = ?`);
  });
});

describe("list scope and the out-of-service state", () => {
  // Out of service leaves `availableToBook` alone, so a bookable asset that is
  // out of service stays in a Base or Self service member's list, where its
  // badge tells them it is out of service.
  it("admits a bookable asset whatever its out-of-service state", () => {
    const where = bookableListScopeWhere({ holderUserId: "u-1" });
    expect(where.OR?.[0]).toEqual({ availableToBook: true });
    expect(JSON.stringify(where)).not.toContain("outOfService");

    const sql = bookableListScopeSql({ holderUserId: "u-1" });
    expect(sql.sql).toMatch(/^\(a\."availableToBook" = true OR EXISTS/);
    expect(sql.sql).not.toContain("outOfService");
  });
});
