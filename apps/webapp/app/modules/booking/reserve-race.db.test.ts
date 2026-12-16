// @vitest-environment node
/**
 * Two drafts reserving the same asset at the same time, on a real database.
 *
 * `reserveBooking` judges an individual asset's conflicts with other
 * bookings before its transaction, then locks the booking row and the asset
 * rows inside it. Two drafts for the same asset and window both pass the
 * read, then queue on the asset row lock. Only Postgres can show what the
 * second one does once the first has committed, so this test makes the two
 * queue deterministically: a third transaction holds the asset row lock until
 * both requests are waiting on it, then lets them go.
 *
 * Needs a database with every migration applied, so it is skipped unless
 * `RESERVE_RACE_TEST_DATABASE_URL` is set. It creates its own user and
 * workspace and deletes them at the end:
 *
 *   RESERVE_RACE_TEST_DATABASE_URL="$DATABASE_URL" \
 *     pnpm webapp:test -- --run app/modules/booking/reserve-race.db.test.ts
 *
 * @see {@link file://./service.server.ts} `reserveBooking`
 */

import { BookingStatus, OrganizationRoles } from "@prisma/client";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { accessFor } from "@helpers/role-access";
// Types only: the modules are imported inside `beforeAll`, once the database
// URL points at the real database.
import type * as DbModule from "~/database/db.server";
import type * as BookingService from "./service.server";

// why: the reservation confirmation goes out through the mail queue, which
// does not run in tests. Capturing what is sent is how the test checks that
// a refused reservation tells nobody it was reserved.
const sentEmails = vi.hoisted(() => [] as Array<{ subject: string }>);
vi.mock("~/emails/mail.server", () => ({
  sendEmail: (payload: { subject: string }) => {
    sentEmails.push(payload);
  },
  sendEmailAndWait: (payload: { subject: string }) => {
    sentEmails.push(payload);
    return Promise.resolve(true);
  },
}));

const DATABASE_URL = process.env.RESERVE_RACE_TEST_DATABASE_URL;

const HOUR = 60 * 60 * 1000;
const HINTS = { timeZone: "UTC", locale: "en-US" } as const;

describe.skipIf(!DATABASE_URL)("reserve race (real database)", () => {
  let db: typeof DbModule.db;
  let bookings: typeof BookingService;

  const stamp = Date.now().toString(36);
  let userId = "";
  let organizationId = "";
  const custodians = { first: "", second: "" };
  /** Users behind the borrowers, deleted with the test user at the end. */
  const borrowerUserIds: string[] = [];

  beforeAll(async () => {
    // The test environment points Prisma at a placeholder; the client is
    // built on first import, so switch the URL before importing anything.
    process.env.DATABASE_URL = DATABASE_URL ?? "";
    process.env.DIRECT_URL = DATABASE_URL ?? "";
    delete (globalThis as { __db__?: unknown }).__db__;

    ({ db } = await import("~/database/db.server"));
    bookings = await import("./service.server");

    userId = (
      await db.user.create({
        data: {
          email: `reserve-race-test-${stamp}@example.com`,
          firstName: "ReserveRace",
          lastName: "Test",
        },
      })
    ).id;
    organizationId = (
      await db.organization.create({
        data: { name: `ZZ Reserve race test ${stamp}`, userId },
      })
    ).id;
    // Each borrower has an account, so a reservation emails its custodian.
    const borrower = async (name: string, slug: string) => {
      const user = await db.user.create({
        data: {
          email: `reserve-race-${slug}-${stamp}@example.com`,
          firstName: name,
        },
      });
      borrowerUserIds.push(user.id);
      await db.userOrganization.create({
        data: { userId: user.id, organizationId, roles: ["BASE"] },
      });
      return (
        await db.teamMember.create({
          data: { name, organizationId, userId: user.id },
        })
      ).id;
    };
    custodians.first = await borrower("ZZ First Borrower", "first");
    custodians.second = await borrower("ZZ Second Borrower", "second");
  }, 60_000);

  beforeEach(() => {
    sentEmails.length = 0;
  });

  afterAll(async () => {
    if (!db) return;
    if (organizationId) {
      await db.organization.delete({ where: { id: organizationId } });
      await db.$executeRawUnsafe(
        `DROP SEQUENCE IF EXISTS "org_${organizationId}_asset_sequence"`
      );
    }
    if (userId) await db.user.delete({ where: { id: userId } });
    if (borrowerUserIds.length > 0) {
      await db.user.deleteMany({ where: { id: { in: borrowerUserIds } } });
    }
    await db.$disconnect();
  }, 60_000);

  /** A draft booking holding `assetId` over `window` for `custodianId`. */
  async function draft(
    name: string,
    assetId: string,
    custodianId: string,
    window: { from: Date; to: Date }
  ) {
    return db.booking.create({
      data: {
        name,
        status: BookingStatus.DRAFT,
        creatorId: userId,
        organizationId,
        custodianTeamMemberId: custodianId,
        ...window,
        bookingAssets: { create: { assetId } },
      },
    });
  }

  /** Reserves `booking` the way the booking page's Reserve button does. */
  function reserve(booking: {
    id: string;
    name: string;
    from: Date | null;
    to: Date | null;
    custodianTeamMemberId: string | null;
  }) {
    return bookings.reserveBooking({
      id: booking.id,
      name: booking.name,
      from: booking.from ?? undefined,
      to: booking.to ?? undefined,
      custodianTeamMemberId: booking.custodianTeamMemberId,
      organizationId,
      hints: HINTS,
      alertsOrgOnReservation: false,
      actorApprovalSetting: null,
      tags: [],
      userId,
      access: accessFor([OrganizationRoles.ADMIN]),
    });
  }

  /**
   * Runs `requests` while another transaction holds the row lock on
   * `assetId`, and releases the lock only once `requests.length` backends
   * wait on it: those the holder blocks, and those queued behind them (a
   * second waiter for a row queues behind the first, not the holder). Every request has then passed
   * its pre-transaction checks and is queued at the same point, so the order
   * they run in afterwards is the only thing left to chance, and the outcome
   * must not depend on it.
   */
  async function raceOnAssetLock<T>(
    assetId: string,
    requests: Array<() => Promise<T>>
  ) {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const lockHeld = new Promise<void>((resolve) => {
      locked = resolve;
    });

    let holderPid = 0;
    const holder = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ${assetId} FOR UPDATE`;
        [{ pid: holderPid }] = await tx.$queryRaw<[{ pid: number }]>`
          SELECT pg_backend_pid() AS pid`;
        locked();
        await released;
      },
      { timeout: 30_000 }
    );
    await lockHeld;

    const settled = Promise.allSettled(requests.map((request) => request()));

    const deadline = Date.now() + 20_000;
    for (;;) {
      const [{ waiting }] = await db.$queryRaw<[{ waiting: number }]>`
        WITH behind_holder AS (
          SELECT pid FROM pg_stat_activity
          WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))
        )
        SELECT (
          (SELECT count(*) FROM behind_holder) +
          (SELECT count(*) FROM pg_stat_activity
            WHERE pid NOT IN (SELECT pid FROM behind_holder)
              AND pg_blocking_pids(pid) && ARRAY(SELECT pid FROM behind_holder))
        )::int AS waiting`;
      if (waiting >= requests.length) break;
      if (Date.now() > deadline) {
        release();
        await holder;
        const outcomes = (await settled).map((o) =>
          o.status === "rejected"
            ? `rejected: ${(o.reason as Error)?.message}`
            : "fulfilled"
        );
        throw new Error(
          `only ${waiting} request(s) reached the row lock (${outcomes.join(
            "; "
          )})`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    release();
    await holder;
    return settled;
  }

  it("lets exactly one of two simultaneous reservations of one asset commit", async () => {
    const assetId = (
      await db.asset.create({
        data: { title: "ZZ Standby Pump", userId, organizationId },
      })
    ).id;
    const start = new Date(Date.now() + 48 * HOUR);
    const window = { from: start, to: new Date(start.getTime() + 2 * HOUR) };
    const first = await draft(
      "ZZ First job",
      assetId,
      custodians.first,
      window
    );
    const second = await draft(
      "ZZ Second job",
      assetId,
      custodians.second,
      window
    );

    const outcomes = await raceOnAssetLock(assetId, [
      () => reserve(first),
      () => reserve(second),
    ]);

    expect(outcomes.map((o) => o.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const refusal = outcomes.find(
      (o): o is PromiseRejectedResult => o.status === "rejected"
    );
    expect(refusal?.reason).toMatchObject({
      status: 400,
      title: "Booking conflict",
    });

    const stored = await db.booking.findMany({
      where: { id: { in: [first.id, second.id] }, organizationId },
      select: { name: true, status: true },
    });
    expect(stored.map((b) => b.status).sort()).toEqual([
      BookingStatus.DRAFT,
      BookingStatus.RESERVED,
    ]);

    // Confirmations go out for the reservation that committed, never for
    // the refused one.
    const winner = stored.find((b) => b.status === BookingStatus.RESERVED);
    const loser = stored.find((b) => b.status === BookingStatus.DRAFT);
    const confirmations = sentEmails.filter((email) =>
      email.subject.includes("Booking reserved")
    );
    expect(confirmations.length).toBeGreaterThan(0);
    expect(
      confirmations.every((email) => email.subject.includes(winner!.name))
    ).toBe(true);
    expect(
      sentEmails.some((email) => email.subject.includes(loser!.name))
    ).toBe(false);
  }, 60_000);

  it("still reserves two drafts of one asset whose windows do not overlap", async () => {
    const assetId = (
      await db.asset.create({
        data: { title: "ZZ Spare Pump", userId, organizationId },
      })
    ).id;
    const start = new Date(Date.now() + 72 * HOUR);
    const early = await draft("ZZ Morning job", assetId, custodians.first, {
      from: start,
      to: new Date(start.getTime() + HOUR),
    });
    const late = await draft("ZZ Afternoon job", assetId, custodians.second, {
      from: new Date(start.getTime() + 2 * HOUR),
      to: new Date(start.getTime() + 3 * HOUR),
    });

    const outcomes = await raceOnAssetLock(assetId, [
      () => reserve(early),
      () => reserve(late),
    ]);

    expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "fulfilled"]);
  }, 60_000);
});
