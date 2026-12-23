/**
 * Tests for {@link assertCanWriteBookingUnderLock} and its bulk twin
 * {@link assertCanWriteBookingsUnderLock}: the booking write rule
 * (`canWriteBooking`) re-read under the booking row locks inside a write
 * transaction.
 *
 * @see {@link file://./utils.server.ts}
 * @see {@link file://../../utils/bookings.ts} the rule it applies
 */
import { BookingStatus, OrganizationRoles } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { accessFor } from "@helpers/role-access";
import {
  assertCanWriteBookingUnderLock,
  assertCanWriteBookingsUnderLock,
} from "./utils.server";

/**
 * A transaction client whose raw query returns `rows`.
 *
 * why: the check is one raw `SELECT ... FOR UPDATE`; a recording client shows
 * the statement it sends and lets each case state the locked row.
 */
function txReturning(rows: unknown[]) {
  return { $queryRaw: vi.fn().mockResolvedValue(rows) };
}

const ADMIN = accessFor([OrganizationRoles.ADMIN]);
const BASE = accessFor([OrganizationRoles.BASE]);

/** The locked row, owned by nobody in particular unless a case says so. */
function row(overrides: {
  status?: BookingStatus;
  creatorId?: string;
  custodianUserId?: string | null;
  custodianTeamMemberUserId?: string | null;
}) {
  return {
    status: BookingStatus.RESERVED,
    creatorId: "someone-else",
    custodianUserId: "someone-else",
    custodianTeamMemberUserId: null,
    ...overrides,
  };
}

const ARGS = {
  bookingId: "booking-1",
  organizationId: "org-1",
  userId: "user-1",
};

describe("assertCanWriteBookingUnderLock", () => {
  describe("the draft rule, for every role", () => {
    it("refuses a draft someone else created, even to a role that writes every booking", async () => {
      const tx = txReturning([row({ status: BookingStatus.DRAFT })]);

      await expect(
        assertCanWriteBookingUnderLock(tx, { ...ARGS, access: ADMIN })
      ).rejects.toMatchObject({
        status: 403,
        message: "This booking is a draft someone else created.",
      });
    });

    it("lets the creator through on their own draft", async () => {
      const tx = txReturning([
        row({
          status: BookingStatus.DRAFT,
          creatorId: "user-1",
          custodianUserId: "user-1",
        }),
      ]);

      await expect(
        assertCanWriteBookingUnderLock(tx, { ...ARGS, access: BASE })
      ).resolves.toBeUndefined();
    });
  });

  describe("ownership, for a role that does not write every booking", () => {
    it("refuses a booking the caller neither created nor holds", async () => {
      const tx = txReturning([row({})]);

      await expect(
        assertCanWriteBookingUnderLock(tx, { ...ARGS, access: BASE })
      ).rejects.toMatchObject({
        status: 403,
        message:
          "You can only change bookings you hold, or created and can still see.",
      });
    });

    it("lets the custodian through", async () => {
      const tx = txReturning([row({ custodianUserId: "user-1" })]);

      await expect(
        assertCanWriteBookingUnderLock(tx, { ...ARGS, access: BASE })
      ).resolves.toBeUndefined();
    });

    it("lets the creator through while they hold it by the team-member link", async () => {
      const tx = txReturning([
        row({
          creatorId: "user-1",
          custodianUserId: null,
          custodianTeamMemberUserId: "user-1",
        }),
      ]);

      await expect(
        assertCanWriteBookingUnderLock(tx, { ...ARGS, access: BASE })
      ).resolves.toBeUndefined();
    });

    it("lets the creator through while their role sees every booking", async () => {
      const tx = txReturning([row({ creatorId: "user-1" })]);

      await expect(
        assertCanWriteBookingUnderLock(tx, {
          ...ARGS,
          access: accessFor([OrganizationRoles.BASE], {
            baseUserCanSeeBookings: true,
          }),
        })
      ).resolves.toBeUndefined();
    });

    it("refuses the creator of a booking they can no longer see", async () => {
      const tx = txReturning([row({ creatorId: "user-1" })]);

      await expect(
        assertCanWriteBookingUnderLock(tx, { ...ARGS, access: BASE })
      ).rejects.toMatchObject({ status: 403 });
    });

    it("lets a role that writes every booking through without owning it", async () => {
      const tx = txReturning([row({})]);

      await expect(
        assertCanWriteBookingUnderLock(tx, { ...ARGS, access: ADMIN })
      ).resolves.toBeUndefined();
    });
  });

  it("leaves a missing or cross-org booking to the caller's not-found handling", async () => {
    const tx = txReturning([]);

    await expect(
      assertCanWriteBookingUnderLock(tx, { ...ARGS, access: BASE })
    ).resolves.toBeUndefined();
  });

  it("reads status, creator and both custody links under a booking row lock scoped to the workspace", async () => {
    const tx = txReturning([]);

    await assertCanWriteBookingUnderLock(tx, { ...ARGS, access: BASE });

    const [strings, ...values] = tx.$queryRaw.mock.calls[0];
    const sql = (strings as string[]).join("?");
    expect(sql).toContain('"creatorId"');
    expect(sql).toContain('"custodianUserId"');
    expect(sql).toContain('LEFT JOIN "TeamMember"');
    expect(sql).toContain('tm.id = b."custodianTeamMemberId"');
    expect(sql).toContain('AS "custodianTeamMemberUserId"');
    expect(sql).toContain('"organizationId"');
    expect(sql).toContain("FOR UPDATE OF b");
    expect(values).toEqual(["booking-1", "org-1"]);
  });
});

describe("assertCanWriteBookingsUnderLock", () => {
  const BULK = {
    bookingIds: ["booking-2", "booking-1"],
    organizationId: "org-1",
    userId: "user-1",
  };

  it("refuses the whole action when one locked booking changed hands", async () => {
    const tx = txReturning([
      { id: "booking-1", ...row({ custodianUserId: "user-1" }) },
      { id: "booking-2", ...row({}) },
    ]);

    await expect(
      assertCanWriteBookingsUnderLock(tx, { ...BULK, access: BASE })
    ).rejects.toMatchObject({
      status: 403,
      additionalData: { bookingIds: ["booking-2"] },
    });
  });

  it("refuses someone else's draft even to a role that writes every booking", async () => {
    const tx = txReturning([
      { id: "booking-1", ...row({ status: BookingStatus.DRAFT }) },
    ]);

    await expect(
      assertCanWriteBookingsUnderLock(tx, { ...BULK, access: ADMIN })
    ).rejects.toMatchObject({
      status: 403,
      message: "One of these bookings is a draft someone else created.",
    });
  });

  it("lets a restricted member through when they created and see, or hold, every booking", async () => {
    const tx = txReturning([
      {
        id: "booking-1",
        ...row({
          creatorId: "user-1",
          custodianUserId: null,
          custodianTeamMemberUserId: "user-1",
        }),
      },
      { id: "booking-2", ...row({ custodianUserId: "user-1" }) },
    ]);

    await expect(
      assertCanWriteBookingsUnderLock(tx, { ...BULK, access: BASE })
    ).resolves.toBeUndefined();
  });

  it("locks every booking in byte order, scoped to the workspace", async () => {
    const tx = txReturning([]);

    await assertCanWriteBookingsUnderLock(tx, { ...BULK, access: BASE });

    const [strings] = tx.$queryRaw.mock.calls[0];
    const sql = (strings as string[]).join("?");
    expect(sql).toContain('"custodianUserId"');
    expect(sql).toContain('LEFT JOIN "TeamMember"');
    expect(sql).toContain('tm.id = b."custodianTeamMemberId"');
    expect(sql).toContain('AS "custodianTeamMemberUserId"');
    expect(sql).toContain('"organizationId"');
    expect(sql).toContain('ORDER BY b.id COLLATE "C"');
    expect(sql).toContain("FOR UPDATE OF b");
  });

  it("sends no query for an empty selection", async () => {
    const tx = txReturning([]);

    await assertCanWriteBookingsUnderLock(tx, {
      ...BULK,
      bookingIds: [],
      access: BASE,
    });

    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
});
