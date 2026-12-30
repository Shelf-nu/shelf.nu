/**
 * Two drafts reserving the same asset, or the same kit, at the same time, on a
 * real database. Also a reservation against an add to an already reserved
 * booking: `updateBookingAssets` judges the clash under the same row locks.
 *
 * `reserveBooking` judges conflicts with other bookings once before its
 * transaction, and again inside it once it holds the kit and asset rows. Only
 * Postgres can show why the second look has to come after the locks: two
 * requests for one item wait for the same row, and the one let through last
 * must see what the first one committed.
 *
 * Each race is made deterministic. A third transaction holds the row until both
 * requests are queued on it. By then neither has committed anything, and every
 * check either of them makes before that lock has already passed. So a refusal
 * can only come from a check made after the lock: remove it, or move it above
 * the lock, and both reservations commit.
 *
 * Runs only under `vitest.db.config.ts` (CI "Database tests" job). It creates
 * its own users and workspace and deletes them at the end.
 *
 * @see {@link file://./../../app/modules/booking/service.server.ts} `reserveBooking`
 */

import {
  AssetType,
  BookingStatus,
  OrganizationRoles,
  Prisma,
} from "@prisma/client";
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
import { db } from "~/database/db.server";
import * as bookings from "~/modules/booking/service.server";

import type { TestWindow } from "./booking-sources-helpers";
import {
  createSignal,
  hoursFromNow,
  messageOf,
  pause,
} from "./booking-sources-helpers";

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

const HINTS = { timeZone: "UTC", locale: "en-US" } as const;

/** What a draft holds: an asset on its own, or a kit's units of one. */
type DraftSlice = {
  assetId: string;
  quantity?: number;
  assetKitId?: string;
  sourceKitId?: string;
};

describe("reserve race (real database)", () => {
  const stamp = Date.now().toString(36);
  let userId = "";
  let organizationId = "";
  const custodians = { first: "", second: "" };
  /** Users behind the borrowers, deleted with the test user at the end. */
  const borrowerUserIds: string[] = [];

  beforeAll(async () => {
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
  }, 60_000);

  /** An individually tracked asset in the test workspace. */
  async function individualAsset(title: string) {
    return (await db.asset.create({ data: { title, userId, organizationId } }))
      .id;
  }

  /** Two hours, starting `hours` from now. */
  function windowIn(hours: number): TestWindow {
    return { from: hoursFromNow(hours), to: hoursFromNow(hours + 2) };
  }

  /** A draft booking holding `slice` over `window` for `custodianId`. */
  function draft(
    name: string,
    slice: DraftSlice,
    custodianId: string,
    window: TestWindow
  ) {
    return db.booking.create({
      data: {
        name,
        status: BookingStatus.DRAFT,
        creatorId: userId,
        organizationId,
        custodianTeamMemberId: custodianId,
        ...window,
        bookingAssets: { create: slice },
      },
    });
  }

  type Draft = Awaited<ReturnType<typeof draft>>;

  /** Reserves `booking` the way the booking page's Reserve button does. */
  function reserve(booking: Draft) {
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

  /** {@link runTogether} for reserving every one of `drafts`. */
  function reserveTogether(
    drafts: Draft[],
    queuedOn: { table: "Asset" | "Kit"; id: string }
  ) {
    return runTogether(
      drafts.map((booking) => () => reserve(booking)),
      queuedOn
    );
  }

  /**
   * Runs the writes against each other while another transaction holds the row
   * lock on one `Asset` or `Kit`, and lets go only once all of them are queued
   * on that row. Each starts once the one before it is queued, so they get the
   * row in the order of `writes`: the first commits, the last must see it.
   *
   * The queue is read from the row's own tuple lock: Postgres gives it to the
   * first backend that has to wait for a locked row, and the next ones wait
   * for it. It names the exact row (relation, page and position), and only
   * these writes know the row, so no other session on the server can be
   * counted, whatever it waits for.
   *
   * @returns How each write ended, in the order of `writes`
   */
  async function runTogether(
    writes: Array<() => Promise<unknown>>,
    queuedOn: { table: "Asset" | "Kit"; id: string }
  ) {
    const release = createSignal();
    let locked = (_row: string) => {};
    const lockHeld = new Promise<string>((resolve) => {
      locked = resolve;
    });

    const holder = db.$transaction(
      async (tx) => {
        const [held] = await tx.$queryRaw<[{ row: string }]>`
          SELECT ctid::text AS "row"
          FROM ${Prisma.raw(`"${queuedOn.table}"`)}
          WHERE id = ${queuedOn.id}
          FOR UPDATE`;
        locked(held.row);
        await release.wait();
      },
      { timeout: 30_000 }
    );
    // Racing the holder too: if it fails, the test fails with its error.
    const row = await Promise.race([lockHeld, holder]);

    const running: Array<Promise<PromiseSettledResult<unknown>>> = [];
    let queued = 0;
    try {
      const deadline = Date.now() + 20_000;
      for (const write of writes) {
        running.push(
          Promise.allSettled([write()]).then(([outcome]) => outcome)
        );
        while (queued < running.length && Date.now() < deadline) {
          await pause(25);
          [{ queued }] = await db.$queryRaw<[{ queued: number }]>`
            SELECT count(DISTINCT pid)::int AS queued
            FROM pg_locks
            WHERE locktype = 'tuple'
              AND database = (
                SELECT oid FROM pg_database WHERE datname = current_database()
              )
              AND relation = ${`"${queuedOn.table}"`}::text::regclass
              AND format('(%s,%s)', page, tuple) = ${row}`;
        }
      }
    } finally {
      release.fire();
      await holder;
    }

    const outcomes = await Promise.all(running);
    // Fewer would mean one of them read what the other had committed before it
    // reached the lock, and the race proves nothing.
    expect(queued, `ended as: ${describeOutcomes(outcomes)}`).toBe(
      writes.length
    );
    return outcomes;
  }

  /** The outcomes in words, for the message of a failed assertion. */
  function describeOutcomes(outcomes: PromiseSettledResult<unknown>[]) {
    return outcomes
      .map((outcome) =>
        outcome.status === "rejected"
          ? `rejected (${messageOf(outcome.reason)})`
          : "fulfilled"
      )
      .join("; ");
  }

  /**
   * Asserts that exactly one of `drafts` was reserved, that the other is still
   * a draft refused with `refusal`, and that only the winner was confirmed by
   * email.
   */
  async function expectOneWinner(
    drafts: Draft[],
    outcomes: PromiseSettledResult<unknown>[],
    refusal: { message: string; additionalData: Record<string, unknown> }
  ) {
    expect(outcomes.map((o) => o.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const rejected = outcomes.find(
      (o): o is PromiseRejectedResult => o.status === "rejected"
    );
    expect(rejected?.reason).toMatchObject({
      status: 400,
      title: "Booking conflict",
      message: expect.stringContaining(refusal.message),
      additionalData: expect.objectContaining(refusal.additionalData),
    });

    const stored = await db.booking.findMany({
      where: { id: { in: drafts.map((d) => d.id) }, organizationId },
      select: { name: true, status: true },
    });
    expect(stored.map((b) => b.status).sort()).toEqual([
      BookingStatus.DRAFT,
      BookingStatus.RESERVED,
    ]);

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
  }

  it("lets exactly one of two simultaneous reservations of one asset commit", async () => {
    const assetId = await individualAsset("ZZ Standby Pump");
    const window = windowIn(48);
    const drafts = [
      await draft("ZZ First job", { assetId }, custodians.first, window),
      await draft("ZZ Second job", { assetId }, custodians.second, window),
    ];

    const outcomes = await reserveTogether(drafts, {
      table: "Asset",
      id: assetId,
    });

    await expectOneWinner(drafts, outcomes, {
      message: "Some assets are already booked or checked out: ZZ Standby Pump",
      additionalData: { assetIds: [assetId] },
    });
  }, 60_000);

  it("lets exactly one of two simultaneous reservations of one kit commit", async () => {
    // The kit's only member is quantity-tracked, with stock for both bookings:
    // the asset rule exempts it and the pool guard has room, so the refusal
    // can only be the kit rule's.
    const assetId = (
      await db.asset.create({
        data: {
          title: "ZZ Hose Couplings",
          type: AssetType.QUANTITY_TRACKED,
          quantity: 20,
          consumptionType: "TWO_WAY",
          userId,
          organizationId,
        },
      })
    ).id;
    const kitId = (
      await db.kit.create({
        data: { name: "ZZ Pump Kit", createdById: userId, organizationId },
      })
    ).id;
    const assetKitId = (
      await db.assetKit.create({
        data: { assetId, kitId, organizationId, quantity: 4 },
      })
    ).id;
    const slice = { assetId, quantity: 4, assetKitId, sourceKitId: kitId };
    const window = windowIn(72);
    const drafts = [
      await draft("ZZ First kit job", slice, custodians.first, window),
      await draft("ZZ Second kit job", slice, custodians.second, window),
    ];

    const outcomes = await reserveTogether(drafts, { table: "Kit", id: kitId });

    await expectOneWinner(drafts, outcomes, {
      message:
        "Some kits are already booked or checked out for an overlapping period: ZZ Pump Kit",
      additionalData: { kitIds: [kitId] },
    });
  }, 60_000);

  // Both orders: whichever write gets the row last is the one whose own check
  // under the lock has to refuse.
  it.each([
    { refused: "the add", addFirst: false },
    { refused: "the reservation", addFirst: true },
  ])(
    "refuses $refused when an add to a reserved booking and a reservation race for one asset",
    async ({ addFirst }) => {
      const assetId = await individualAsset("ZZ Contested Pump");
      const ownAssetId = await individualAsset("ZZ Own Pump");
      const window = windowIn(120);
      const reserved = await draft(
        "ZZ Reserved job",
        { assetId: ownAssetId },
        custodians.first,
        window
      );
      await db.booking.update({
        where: { id: reserved.id, organizationId },
        data: { status: BookingStatus.RESERVED },
      });
      const drafted = await draft(
        "ZZ Drafted job",
        { assetId },
        custodians.second,
        window
      );

      const add = () =>
        bookings.updateBookingAssets({
          id: reserved.id,
          organizationId,
          userId,
          access: accessFor([OrganizationRoles.ADMIN]),
          assetIds: [assetId],
        });
      const reserveDraft = () => reserve(drafted);

      const outcomes = await runTogether(
        addFirst ? [add, reserveDraft] : [reserveDraft, add],
        { table: "Asset", id: assetId }
      );

      expect(outcomes).toMatchObject([
        { status: "fulfilled" },
        {
          status: "rejected",
          reason: { status: 400, title: "Booking conflict" },
        },
      ]);
      // Whoever won, one reserved booking holds the asset.
      expect(
        await db.bookingAsset.count({
          where: {
            assetId,
            booking: { organizationId, status: BookingStatus.RESERVED },
          },
        })
      ).toBe(1);
    },
    60_000
  );

  it("still reserves two drafts of one asset whose windows do not overlap", async () => {
    const assetId = await individualAsset("ZZ Spare Pump");
    const drafts = [
      await draft(
        "ZZ Morning job",
        { assetId },
        custodians.first,
        windowIn(96)
      ),
      await draft(
        "ZZ Afternoon job",
        { assetId },
        custodians.second,
        windowIn(100)
      ),
    ];

    const outcomes = await reserveTogether(drafts, {
      table: "Asset",
      id: assetId,
    });

    expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "fulfilled"]);
  }, 60_000);
});
