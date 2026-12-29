/**
 * A model pool and a booking whose units left ahead of its start, on a real
 * database.
 *
 * A check-out before the planned start that keeps the date leaves the
 * booking's dates alone, so its units are off the shelf over a stretch those
 * dates do not cover. The pool read reaches such a booking with a filter of
 * its own (it starts after the measured window, and a unit of the model is
 * already out), which only a real query can prove: a mocked read returns
 * whatever it is staged with, whatever the filter says.
 *
 * Runs only under `vitest.db.config.ts` (CI "Database tests" job). It creates
 * its own user and workspace and deletes them at the end.
 *
 * @see {@link file://./../../app/modules/booking-model-request/service.server.ts} `getAssetModelAvailability`
 */

import { BookingStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "~/database/db.server";
import { getAssetModelAvailability } from "~/modules/booking-model-request/service.server";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe("model pool with units out ahead of a booking's start (real database)", () => {
  const stamp = Date.now().toString(36);
  let userId = "";
  let organizationId = "";
  let teamMemberId = "";

  /** The measured window: tomorrow, for one day. */
  const windowFrom = new Date(Date.now() + DAY);
  const windowTo = new Date(windowFrom.getTime() + DAY);
  /** A booking that starts a day after the window ends. */
  const laterFrom = new Date(windowTo.getTime() + DAY);
  const laterTo = new Date(laterFrom.getTime() + DAY);

  beforeAll(async () => {
    userId = (
      await db.user.create({
        data: {
          email: `model-pool-early-test-${stamp}@example.com`,
          firstName: "ModelPool",
          lastName: "Test",
        },
      })
    ).id;
    organizationId = (
      await db.organization.create({
        data: { name: `ZZ Model pool early test ${stamp}`, userId },
      })
    ).id;
    teamMemberId = (
      await db.teamMember.create({
        data: { name: "ZZ Field Tech", organizationId },
      })
    ).id;
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    if (organizationId) {
      await db.organization.delete({ where: { id: organizationId } });
      await db.$executeRawUnsafe(
        `DROP SEQUENCE IF EXISTS "org_${organizationId}_asset_sequence"`
      );
    }
    if (userId) await db.user.delete({ where: { id: userId } });
  }, 60_000);

  /** A model with two units. Returns the model and the first unit. */
  async function modelWithTwoUnits(name: string) {
    const assetModelId = (
      await db.assetModel.create({
        data: { name, userId, organizationId },
      })
    ).id;
    const [first] = await Promise.all(
      [1, 2].map((n) =>
        db.asset.create({
          data: {
            title: `${name} #${n}`,
            userId,
            organizationId,
            assetModelId,
          },
        })
      )
    );
    return { assetModelId, unitId: first.id };
  }

  /**
   * A booking already out that runs after the window and names `unitId`,
   * with the unit's own markers.
   */
  function laterBooking(
    name: string,
    unitId: string,
    markers: { checkedOutAt?: Date; checkedInAt?: Date }
  ) {
    return db.booking.create({
      data: {
        name,
        status: BookingStatus.ONGOING,
        creatorId: userId,
        organizationId,
        custodianTeamMemberId: teamMemberId,
        from: laterFrom,
        to: laterTo,
        bookingAssets: { create: { assetId: unitId, ...markers } },
      },
    });
  }

  /** The pool of `assetModelId` over `window`, as any other booking sees it. */
  function poolOver(
    assetModelId: string,
    window: { from: Date; to: Date } = { from: windowFrom, to: windowTo }
  ) {
    return getAssetModelAvailability({
      assetModelId,
      organizationId,
      // No booking of this workspace: nothing is left out of the measure.
      bookingId: `none-${stamp}`,
      from: window.from,
      to: window.to,
    });
  }

  it("counts a unit that left before the window ends, on a booking that starts after it", async () => {
    expect.assertions(2);
    const { assetModelId, unitId } = await modelWithTwoUnits("ZZ Laptop A");
    await laterBooking("ZZ Out early", unitId, {
      checkedOutAt: new Date(windowFrom.getTime() + HOUR),
    });

    const pool = await poolOver(assetModelId);

    expect(pool.total).toBe(2);
    expect(pool.available).toBe(1);
  });

  it("leaves the pool whole when the unit has not left", async () => {
    expect.assertions(1);
    const { assetModelId, unitId } = await modelWithTwoUnits("ZZ Laptop B");
    await laterBooking("ZZ Not out", unitId, {});

    expect((await poolOver(assetModelId)).available).toBe(2);
  });

  it("leaves the pool whole when the unit left early and is back", async () => {
    expect.assertions(1);
    const { assetModelId, unitId } = await modelWithTwoUnits("ZZ Laptop C");
    await laterBooking("ZZ Back again", unitId, {
      checkedOutAt: new Date(windowFrom.getTime() + HOUR),
      checkedInAt: new Date(windowFrom.getTime() + 2 * HOUR),
    });

    expect((await poolOver(assetModelId)).available).toBe(2);
  });

  it("leaves the pool whole over a window that ends before the unit left", async () => {
    expect.assertions(1);
    const { assetModelId, unitId } = await modelWithTwoUnits("ZZ Laptop D");
    await laterBooking("ZZ Out later", unitId, {
      checkedOutAt: new Date(windowTo.getTime() + HOUR),
    });

    expect((await poolOver(assetModelId)).available).toBe(2);
  });

  it("still counts a booking whose own dates overlap the window", async () => {
    expect.assertions(1);
    const { assetModelId, unitId } = await modelWithTwoUnits("ZZ Laptop E");
    await db.booking.create({
      data: {
        name: "ZZ Overlapping",
        status: BookingStatus.RESERVED,
        creatorId: userId,
        organizationId,
        custodianTeamMemberId: teamMemberId,
        from: new Date(windowFrom.getTime() + HOUR),
        to: new Date(windowTo.getTime() - HOUR),
        bookingAssets: { create: { assetId: unitId } },
      },
    });

    expect((await poolOver(assetModelId)).available).toBe(1);
  });
});
