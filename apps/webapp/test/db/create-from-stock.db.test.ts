/**
 * "Create assets from stock" against a real database.
 *
 * Runs `createAssetsFromStock` on quantity pools placed at two locations,
 * with units in custody and on bookings, and checks the rows it leaves: the
 * new assets and what they copied, the pool's total and placement, the stock
 * ledger, the notes that link both sides, and that a refusal or a failure
 * part-way leaves nothing behind. The row locks and the rollback are what is
 * under test, which a mocked suite cannot see.
 *
 * Runs only under `vitest.db.config.ts` (CI "Database tests" job). It creates
 * its own user and workspaces and deletes them at the end.
 *
 * @see {@link file://./../../app/modules/asset/create-from-stock.server.ts}
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import {
  createAssetsFromStock,
  getAssetsFromStockChoices,
} from "~/modules/asset/create-from-stock.server";
import type * as SequentialIds from "~/modules/asset/sequential-id.server";
import { createAsset } from "~/modules/asset/service.server";
import { adjustQuantity } from "~/modules/consumption-log/service.server";
import { replayStockLedger } from "~/modules/consumption-log/stock-ledger";

import { insertSource, setSliceMode } from "./booking-sources-helpers";
import { seedBooking } from "./fixtures";

/**
 * Hands out the sequential ids the next create should use, so one test can
 * make the third asset of a batch collide with an existing one.
 */
const sequentialIds = vi.hoisted(() => ({
  override: null as null | ((count: number) => string[]),
}));

// why: the only way to make a create fail part-way on a real database without
// changing the code under test is to give it an id that is already taken.
vi.mock("~/modules/asset/sequential-id.server", async (importOriginal) => {
  const original = await importOriginal<typeof SequentialIds>();
  return {
    ...original,
    getNextSequentialIds: (
      ...args: Parameters<typeof original.getNextSequentialIds>
    ) =>
      sequentialIds.override
        ? Promise.resolve(sequentialIds.override(args[1]))
        : original.getNextSequentialIds(...args),
  };
});

// why: the low-stock check may email the workspace; there is no mail server
// here, and the email has nothing to do with these rows.
vi.mock("~/emails/mail.server", () => ({ sendEmail: vi.fn() }));

describe("create assets from stock (real database)", () => {
  const stamp = Date.now().toString(36);
  let userId = "";
  let organizationId = "";
  let otherOrganizationId = "";
  let teamMemberId = "";
  const loc = { shelf: "", van: "" };
  let modelId = "";
  let otherModelId = "";
  let categoryId = "";
  let tagId = "";

  beforeAll(async () => {
    userId = (
      await db.user.create({
        data: {
          email: `from-stock-test-${stamp}@example.com`,
          firstName: "Stock",
          lastName: "Test",
        },
      })
    ).id;
    organizationId = (
      await db.organization.create({
        data: { name: `ZZ From stock ${stamp}`, userId },
      })
    ).id;
    otherOrganizationId = (
      await db.organization.create({
        data: { name: `ZZ From stock other ${stamp}`, userId },
      })
    ).id;
    teamMemberId = (
      await db.teamMember.create({
        data: { name: "ZZ Holder", organizationId },
      })
    ).id;
    for (const key of Object.keys(loc) as Array<keyof typeof loc>) {
      loc[key] = (
        await db.location.create({
          data: { name: `ZZ ${key}`, userId, organizationId },
        })
      ).id;
    }
    modelId = (
      await db.assetModel.create({
        data: { name: "ZZ Model", organizationId, userId },
      })
    ).id;
    otherModelId = (
      await db.assetModel.create({
        data: {
          name: "ZZ Foreign model",
          organizationId: otherOrganizationId,
          userId,
        },
      })
    ).id;
    categoryId = (
      await db.category.create({
        data: { name: "ZZ Cables", color: "#123456", userId, organizationId },
      })
    ).id;
    tagId = (
      await db.tag.create({
        data: { name: "ZZ Tag", userId, organizationId },
      })
    ).id;
  }, 60_000);

  afterAll(async () => {
    for (const id of [organizationId, otherOrganizationId]) {
      if (!id) continue;
      await db.organization.delete({ where: { id } });
      await db.$executeRawUnsafe(
        `DROP SEQUENCE IF EXISTS "org_${id}_asset_sequence"`
      );
    }
    if (userId) await db.user.delete({ where: { id: userId } });
  }, 60_000);

  /**
   * A pool of `shelf + van` units: `shelf` placed at the shelf, `van` at the
   * van, valued 12.5 per unit, with a category, a tag and a description.
   */
  async function createPool(title: string, shelf: number, van: number) {
    const pool = await createAsset({
      title,
      description: "ZZ pool description",
      userId,
      organizationId,
      categoryId,
      valuation: 12.5,
      tags: { set: [{ id: tagId }] },
      type: "QUANTITY_TRACKED",
      quantity: shelf,
      consumptionType: "TWO_WAY",
      unitOfMeasure: "pcs",
      locationId: loc.shelf,
    });
    if (van > 0) {
      await adjustQuantity({
        assetId: pool.id,
        quantity: van,
        category: "RESTOCK",
        direction: "add",
        userId,
        organizationId,
        locationId: loc.van,
      });
    }
    return pool.id;
  }

  /** Resolves once a session waits for another's row lock. */
  async function untilASessionWaitsForALock() {
    await vi.waitFor(
      async () => {
        const [{ waiting }] = await db.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted
        `;
        expect(waiting).toBeGreaterThan(0);
      },
      { timeout: 10_000, interval: 50 }
    );
  }

  async function poolState(poolId: string) {
    const [row, placements] = await Promise.all([
      db.asset.findFirstOrThrow({
        where: { id: poolId, organizationId, archivedAt: null },
        select: { quantity: true },
      }),
      db.assetLocation.findMany({
        where: { assetId: poolId, organizationId, assetKitId: null },
        select: { locationId: true, quantity: true },
      }),
    ]);
    return {
      total: row.quantity,
      placed: Object.fromEntries(
        placements.map((p) => [p.locationId, p.quantity])
      ),
    };
  }

  async function expectLedgerMatchesLive(poolId: string) {
    const rows = await db.consumptionLog.findMany({
      where: { assetId: poolId, stockChange: { not: null } },
      select: {
        category: true,
        quantity: true,
        stockChange: true,
        locationId: true,
      },
      orderBy: { createdAt: "asc" },
    });
    const live = await poolState(poolId);
    const byPlace = new Map<string, number>(Object.entries(live.placed));
    const placedSum = [...byPlace.values()].reduce((a, b) => a + b, 0);
    if ((live.total ?? 0) - placedSum !== 0) {
      byPlace.set("", (live.total ?? 0) - placedSum);
    }
    expect(replayStockLedger(rows)).toEqual({
      total: live.total,
      byPlace,
    });
    return rows;
  }

  function assetsTitled(prefix: string) {
    return db.asset.findMany({
      where: {
        organizationId,
        title: { startsWith: prefix },
        archivedAt: null,
      },
      select: {
        id: true,
        title: true,
        type: true,
        quantity: true,
        valuation: true,
        description: true,
        categoryId: true,
        assetModelId: true,
        availableToBook: true,
        tags: { select: { id: true } },
        assetLocations: { select: { locationId: true, quantity: true } },
        qrCodes: { select: { id: true } },
        notes: { select: { content: true } },
        customFields: { select: { customFieldId: true, value: true } },
      },
      orderBy: { title: "asc" },
    });
  }

  it("turns units at a location into placed individual assets with a model, and lowers the pool there", async () => {
    const poolId = await createPool("ZZ Pool A", 6, 4);
    // The pool has a colour; the model fills the length it leaves empty.
    const [colour, length] = await Promise.all(
      ["ZZ Colour", "ZZ Length"].map((name) =>
        db.customField.create({
          data: {
            name: `${name} ${stamp}`,
            type: "TEXT",
            organizationId,
            userId,
          },
        })
      )
    );
    await db.assetCustomFieldValue.create({
      data: {
        assetId: poolId,
        customFieldId: colour.id,
        value: { raw: "blue", valueText: "blue" },
      },
    });
    await db.assetModelCustomFieldDefault.create({
      data: {
        assetModelId: modelId,
        customFieldId: length.id,
        value: { raw: "25 m", valueText: "25 m" },
      },
    });

    const result = await createAssetsFromStock({
      poolId,
      organizationId,
      userId,
      count: 3,
      source: loc.van,
      title: "  ZZ Cam  ",
      assetModelId: modelId,
    });

    const created = await assetsTitled("ZZ Cam");
    expect(created.map((a) => a.title)).toEqual([
      "ZZ Cam 1",
      "ZZ Cam 2",
      "ZZ Cam 3",
    ]);
    expect(result.assets.map((a) => a.id).sort()).toEqual(
      created.map((a) => a.id).sort()
    );
    for (const made of created) {
      expect(made).toMatchObject({
        type: "INDIVIDUAL",
        quantity: null,
        valuation: 12.5,
        description: "ZZ pool description",
        categoryId,
        assetModelId: modelId,
        availableToBook: true,
        tags: [{ id: tagId }],
        assetLocations: [{ locationId: loc.van, quantity: 1 }],
      });
      expect(made.qrCodes).toHaveLength(1);
      expect(made.notes).toHaveLength(1);
      expect(made.notes[0].content).toContain(`/assets/${poolId}`);
      expect(made.notes[0].content).toContain(
        "created this asset from the stock of"
      );
      expect(
        made.customFields
          .map((field) => [field.customFieldId, field.value])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
      ).toEqual(
        [
          [colour.id, { raw: "blue", valueText: "blue" }],
          [length.id, { raw: "25 m", valueText: "25 m" }],
        ].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
      );
    }

    const events = await db.activityEvent.groupBy({
      by: ["action"],
      where: { organizationId, entityId: { in: created.map((a) => a.id) } },
      _count: { _all: true },
    });
    expect(
      Object.fromEntries(events.map((e) => [e.action, e._count._all]))
    ).toEqual({ ASSET_CREATED: 3, ASSET_LOCATION_CHANGED: 3 });

    expect(await poolState(poolId)).toEqual({
      total: 7,
      placed: { [loc.shelf]: 6, [loc.van]: 1 },
    });
    const rows = await expectLedgerMatchesLive(poolId);
    expect(rows.at(-1)).toMatchObject({
      category: "INDIVIDUALIZED",
      quantity: 3,
      stockChange: -3,
      locationId: loc.van,
    });

    const poolNotes = await db.note.findMany({
      where: { assetId: poolId, type: "UPDATE" },
      select: { content: true },
    });
    const conversionNote = poolNotes.find((n) =>
      n.content.includes("The stock went down by **3**.")
    );
    expect(conversionNote?.content).toContain(
      `ids="${created.map((a) => a.id).join(",")}"`
    );
  }, 60_000);

  it("keeps the name as typed for one asset, and leaves it unplaced when the units are unplaced", async () => {
    const poolId = await createPool("ZZ Pool B", 2, 0);
    await db.assetLocation.updateMany({
      where: { assetId: poolId, organizationId },
      data: { quantity: 1 },
    });

    await createAssetsFromStock({
      poolId,
      organizationId,
      userId,
      count: 1,
      source: "unplaced",
      title: "ZZ Single",
    });

    const [made] = await assetsTitled("ZZ Single");
    expect(made).toMatchObject({
      title: "ZZ Single",
      assetModelId: null,
      assetLocations: [],
    });
    expect(await poolState(poolId)).toEqual({
      total: 1,
      placed: { [loc.shelf]: 1 },
    });
  }, 60_000);

  it("never takes units in custody or reserved by a booking, and refuses with nothing created", async () => {
    // 10 units: 4 in custody from the shelf, 3 reserved on a booking.
    const poolId = await createPool("ZZ Pool C", 6, 4);
    await db.custody.create({
      data: {
        assetId: poolId,
        teamMemberId,
        quantity: 4,
        locationId: loc.shelf,
      },
    });
    const booking = await db.booking.create({
      data: {
        name: `ZZ Reservation ${stamp}`,
        creatorId: userId,
        organizationId,
        status: "RESERVED",
        from: new Date(Date.now() + 86_400_000),
        to: new Date(Date.now() + 2 * 86_400_000),
        custodianTeamMemberId: teamMemberId,
      },
    });
    await db.bookingAsset.create({
      data: { bookingId: booking.id, assetId: poolId, quantity: 3 },
    });

    const choices = await getAssetsFromStockChoices({
      assetId: poolId,
      organizationId,
      total: 10,
    });
    expect(choices.free).toBe(3);

    await expect(
      createAssetsFromStock({
        poolId,
        organizationId,
        userId,
        count: 4,
        source: loc.van,
        title: "ZZ Too many",
      })
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("committed"),
    });
    expect(await assetsTitled("ZZ Too many")).toEqual([]);
    expect((await poolState(poolId)).total).toBe(10);

    await createAssetsFromStock({
      poolId,
      organizationId,
      userId,
      count: 3,
      source: loc.van,
      title: "ZZ Free",
    });
    expect(await assetsTitled("ZZ Free")).toHaveLength(3);
    expect((await poolState(poolId)).total).toBe(7);
    await expectLedgerMatchesLive(poolId);
  }, 60_000);

  it("reports what bookings plan at each place, and still lets those units go", async () => {
    // 10 units, 5 in each place. Two bookings a day apart plan the van: 4
    // units, then 3. At most 4 are planned there at one time.
    const poolId = await createPool("ZZ Pool J", 5, 5);
    const DAY = 86_400_000;
    for (const [units, startsInDays] of [
      [4, 1],
      [3, 3],
    ]) {
      await db.$transaction(async (tx) => {
        const from = new Date(Date.now() + startsInDays * DAY);
        const { sliceIds } = await seedBooking(tx, {
          organizationId,
          userId,
          status: "RESERVED",
          from,
          to: new Date(from.getTime() + DAY),
          slices: [{ assetId: poolId, quantity: units }],
        });
        await setSliceMode(tx, sliceIds[0], "MANUAL");
        await insertSource(tx, {
          organizationId,
          sliceId: sliceIds[0],
          kind: "LOCATION",
          locationId: loc.van,
          quantity: units,
        });
      });
    }
    const readPlanned = async (total: number) => {
      const { options } = await getAssetsFromStockChoices({
        assetId: poolId,
        organizationId,
        total,
      });
      return Object.fromEntries(
        options.map((o) => [o.value, { placed: o.placed, planned: o.planned }])
      );
    };

    expect(await readPlanned(10)).toEqual({
      [loc.shelf]: { placed: 5, planned: 0 },
      [loc.van]: { placed: 5, planned: 4 },
    });

    await createAssetsFromStock({
      poolId,
      organizationId,
      userId,
      count: 3,
      source: loc.van,
      title: "ZZ Planned",
    });

    expect(await assetsTitled("ZZ Planned")).toHaveLength(3);
    expect(await readPlanned(7)).toEqual({
      [loc.shelf]: { placed: 5, planned: 0 },
      [loc.van]: { placed: 2, planned: 4 },
    });
    await expectLedgerMatchesLive(poolId);
  }, 60_000);

  it("continues the names of a first batch from the number asked for", async () => {
    const poolId = await createPool("ZZ Pool K", 5, 0);
    const batch = {
      poolId,
      organizationId,
      userId,
      source: loc.shelf,
      title: "ZZ Batch",
    };

    await createAssetsFromStock({ ...batch, count: 2 });
    await createAssetsFromStock({ ...batch, count: 3, startNumber: 3 });

    expect((await assetsTitled("ZZ Batch")).map((a) => a.title)).toEqual([
      "ZZ Batch 1",
      "ZZ Batch 2",
      "ZZ Batch 3",
      "ZZ Batch 4",
      "ZZ Batch 5",
    ]);
  }, 60_000);

  it("waits for a transaction holding the model, which can then lock the pool", async () => {
    // A check-out locks the model's row, then the pool's. Locking the pool
    // first here would leave the two waiting for each other.
    const poolId = await createPool("ZZ Pool L", 2, 0);

    const { conversion } = await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM "AssetModel" WHERE id = ${modelId} FOR UPDATE
        `;
        const pending = createAssetsFromStock({
          poolId,
          organizationId,
          userId,
          count: 1,
          source: loc.shelf,
          title: "ZZ Locked",
          assetModelId: modelId,
        });
        // Awaited after the commit; a failure before then is reported there.
        pending.catch(() => undefined);
        await untilASessionWaitsForALock();
        await tx.$queryRaw`
          SELECT id FROM "Asset" WHERE id = ${poolId} FOR UPDATE
        `;
        return { conversion: pending };
      },
      { timeout: 20_000 }
    );

    await expect(conversion).resolves.toMatchObject({
      assets: [{ title: "ZZ Locked" }],
    });
  }, 60_000);

  it("caps the count at what the chosen location has left", async () => {
    const poolId = await createPool("ZZ Pool D", 6, 2);

    await expect(
      createAssetsFromStock({
        poolId,
        organizationId,
        userId,
        count: 3,
        source: loc.van,
        title: "ZZ Van",
      })
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("ZZ van has only 2 pcs"),
    });
    expect(await assetsTitled("ZZ Van")).toEqual([]);
    expect(await poolState(poolId)).toEqual({
      total: 8,
      placed: { [loc.shelf]: 6, [loc.van]: 2 },
    });
  }, 60_000);

  it("lets only one of two people take the same free units at the same time", async () => {
    const poolId = await createPool("ZZ Pool E", 3, 0);

    const outcomes = await Promise.allSettled(
      ["ZZ Race A", "ZZ Race B"].map((title) =>
        createAssetsFromStock({
          poolId,
          organizationId,
          userId,
          count: 3,
          source: loc.shelf,
          title,
        })
      )
    );

    expect(outcomes.map((o) => o.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(await assetsTitled("ZZ Race")).toHaveLength(3);
    expect(await poolState(poolId)).toEqual({ total: 0, placed: {} });
    await expectLedgerMatchesLive(poolId);
  }, 60_000);

  it("leaves no asset and the pool as it was when a create fails part-way", async () => {
    const poolId = await createPool("ZZ Pool F", 5, 0);
    const [taken] = await db.asset.findMany({
      where: {
        organizationId,
        sequentialId: { not: null },
        archivedAt: null,
      },
      select: { sequentialId: true },
      take: 1,
    });
    // The third asset's id is already in use, on every attempt.
    sequentialIds.override = (count) =>
      Array.from({ length: count }, (_, i) =>
        i === 2 ? taken.sequentialId! : `ZZ-${stamp}-${Math.random()}`
      );

    try {
      await expect(
        createAssetsFromStock({
          poolId,
          organizationId,
          userId,
          count: 3,
          source: loc.shelf,
          title: "ZZ Broken",
        })
      ).rejects.toBeTruthy();
    } finally {
      sequentialIds.override = null;
    }

    expect(await assetsTitled("ZZ Broken")).toEqual([]);
    expect(await poolState(poolId)).toEqual({
      total: 5,
      placed: { [loc.shelf]: 5 },
    });
    const rows = await expectLedgerMatchesLive(poolId);
    expect(rows.some((r) => r.category === "INDIVIDUALIZED")).toBe(false);
  }, 60_000);

  it("tries again when another writer took a sequential id, and creates every asset", async () => {
    const poolId = await createPool("ZZ Pool H", 2, 0);
    const [taken] = await db.asset.findMany({
      where: {
        organizationId,
        sequentialId: { not: null },
        archivedAt: null,
      },
      select: { sequentialId: true },
      take: 1,
    });
    let calls = 0;
    // Only the first attempt collides; the retry draws real ids.
    sequentialIds.override = (count) => {
      calls += 1;
      if (calls > 1) {
        sequentialIds.override = null;
        return Array.from({ length: count }, (_, i) => `ZZ-${stamp}-H${i}`);
      }
      return Array.from({ length: count }, () => taken.sequentialId!);
    };

    try {
      await createAssetsFromStock({
        poolId,
        organizationId,
        userId,
        count: 2,
        source: loc.shelf,
        title: "ZZ Retry",
      });
    } finally {
      sequentialIds.override = null;
    }

    expect(calls).toBe(2);
    expect((await assetsTitled("ZZ Retry")).map((a) => a.title)).toEqual([
      "ZZ Retry 1",
      "ZZ Retry 2",
    ]);
    expect((await poolState(poolId)).total).toBe(0);
  }, 60_000);

  it("writes the pool leaving and the assets arriving when a conversion empties the pool's only placement", async () => {
    const poolId = await createPool("ZZ Pool I", 2, 0);
    const before = new Date();

    const { assets } = await createAssetsFromStock({
      poolId,
      organizationId,
      userId,
      count: 2,
      source: loc.shelf,
      title: "ZZ Emptied",
    });

    expect(await poolState(poolId)).toEqual({ total: 0, placed: {} });
    const notes = await db.locationNote.findMany({
      where: { locationId: loc.shelf, createdAt: { gte: before } },
      select: { content: true },
    });
    const left = notes.filter(
      (n) => n.content.includes(" removed ") && n.content.includes(poolId)
    );
    const arrived = notes.filter(
      (n) =>
        n.content.includes(" added ") &&
        assets.every((asset) => n.content.includes(asset.id))
    );
    expect(left).toHaveLength(1);
    expect(arrived).toHaveLength(1);
  }, 60_000);

  it("refuses another workspace's asset model", async () => {
    const poolId = await createPool("ZZ Pool G", 2, 0);

    await expect(
      createAssetsFromStock({
        poolId,
        organizationId,
        userId,
        count: 1,
        source: loc.shelf,
        title: "ZZ Foreign",
        assetModelId: otherModelId,
      })
    ).rejects.toMatchObject({ status: 404 });
    expect(await assetsTitled("ZZ Foreign")).toEqual([]);
    expect((await poolState(poolId)).total).toBe(2);
  }, 60_000);
});
