/**
 * Tests for {@link assertNotOthersDraftUnderLock}: the draft rule re-read under
 * the booking row lock inside a write transaction.
 *
 * @see {@link file://./utils.server.ts}
 * @see {@link file://./draft-visibility.ts} the rule it applies
 */
import { BookingStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { assertNotOthersDraftUnderLock } from "./utils.server";

/**
 * A transaction client whose raw query returns `rows`.
 *
 * why: the check is one raw `SELECT ... FOR UPDATE`; a recording client shows
 * the statement it sends and lets each case state the locked row.
 */
function txReturning(rows: unknown[]) {
  return { $queryRaw: vi.fn().mockResolvedValue(rows) };
}

const ARGS = {
  bookingId: "booking-1",
  organizationId: "org-1",
  userId: "user-1",
};

describe("assertNotOthersDraftUnderLock", () => {
  it("refuses a draft someone else created", async () => {
    const tx = txReturning([
      { status: BookingStatus.DRAFT, creatorId: "someone-else" },
    ]);

    await expect(assertNotOthersDraftUnderLock(tx, ARGS)).rejects.toMatchObject(
      { status: 403 }
    );
  });

  it("lets the creator through on their own draft", async () => {
    const tx = txReturning([
      { status: BookingStatus.DRAFT, creatorId: "user-1" },
    ]);

    await expect(
      assertNotOthersDraftUnderLock(tx, ARGS)
    ).resolves.toBeUndefined();
  });

  it("lets anyone through once the booking is no longer a draft", async () => {
    const tx = txReturning([
      { status: BookingStatus.RESERVED, creatorId: "someone-else" },
    ]);

    await expect(
      assertNotOthersDraftUnderLock(tx, ARGS)
    ).resolves.toBeUndefined();
  });

  it("leaves a missing or cross-org booking to the caller's not-found handling", async () => {
    const tx = txReturning([]);

    await expect(
      assertNotOthersDraftUnderLock(tx, ARGS)
    ).resolves.toBeUndefined();
  });

  it("reads status and creator under a row lock scoped to the workspace", async () => {
    const tx = txReturning([]);

    await assertNotOthersDraftUnderLock(tx, ARGS);

    const [strings, ...values] = tx.$queryRaw.mock.calls[0];
    const sql = (strings as string[]).join("?");
    expect(sql).toContain('"creatorId"');
    expect(sql).toContain('"organizationId"');
    expect(sql).toContain("FOR UPDATE");
    expect(values).toEqual(["booking-1", "org-1"]);
  });
});
