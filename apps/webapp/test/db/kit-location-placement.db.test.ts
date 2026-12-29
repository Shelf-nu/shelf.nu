/**
 * Where a kit's members are placed, against a real database
 *
 * A kit's location can be set from the kit page, from the kits list (in bulk)
 * and from a location's "Add kits" picker. All of them must leave the same
 * `AssetLocation` rows: one plain row for an INDIVIDUAL member, and one row
 * linked to the kit for a QUANTITY_TRACKED member's slice. The single-location
 * trigger and the partial unique indexes decide whether a write is accepted,
 * so only a real database can prove it. The history each save leaves (asset
 * notes, location activity and recorded events) is checked next to the rows it
 * describes.
 *
 * @see {@link file://./../../app/modules/kit/service.server.ts} `cascadeKitLocationToAssets`
 * @see {@link file://./../../app/modules/location/service.server.ts} `updateLocationKits`
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { recordEvents } from "~/modules/activity-event/service.server";
import {
  bulkUpdateKitLocation,
  updateKitLocation,
} from "~/modules/kit/service.server";
import { updateLocationKits } from "~/modules/location/service.server";
import { ALL_SELECTED_KEY } from "~/utils/list";

import { disconnectTestDb, getTestDb } from "./client";
import { seedOrgWithPool } from "./fixtures";

// why: events are written for real, except in the test that makes the write
// fail, which no valid save can cause.
vi.mock("~/modules/activity-event/service.server", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("~/modules/activity-event/service.server")
    >();
  return { ...original, recordEvents: vi.fn(original.recordEvents) };
});

/** Ids of the workspace each test starts from. */
let organizationId: string;
let userId: string;
let warehouseId: string;
let vanId: string;
let cameraKitId: string;
let lensKitId: string;
let cameraId: string;
let lensId: string;
let filtersId: string;

/** One placement as a person reads it. `kit` is set on a kit's own slice. */
type Placement = {
  asset: string;
  at: string;
  units: number;
  kit: string | null;
};

/** Every placement in the workspace, in a stable order. */
async function placements(): Promise<Placement[]> {
  const rows = await getTestDb().assetLocation.findMany({
    where: { organizationId },
    select: {
      quantity: true,
      asset: { select: { title: true } },
      location: { select: { name: true } },
      assetKit: { select: { kit: { select: { name: true } } } },
    },
  });
  return rows
    .map((row) => ({
      asset: row.asset.title,
      at: row.location.name,
      units: row.quantity,
      kit: row.assetKit?.kit.name ?? null,
    }))
    .sort((a, b) =>
      `${a.asset} ${a.at} ${a.kit}`.localeCompare(`${b.asset} ${b.at} ${b.kit}`)
    );
}

/** Where each kit is, by kit name. */
async function kitLocations(): Promise<Record<string, string | null>> {
  const kits = await getTestDb().kit.findMany({
    where: { organizationId },
    select: { name: true, location: { select: { name: true } } },
  });
  return Object.fromEntries(
    kits.map((kit) => [kit.name, kit.location?.name ?? null])
  );
}

/** A note as the page shows it: each link tag replaced by its text. */
const readable = (content: string) =>
  content.replace(/\{% link [^%]*text="([^"]*)" \/%\}/g, "$1").trim();

/** An asset's history, sorted by text: notes of one save share a moment. */
async function assetHistory(assetId: string): Promise<string[]> {
  const notes = await getTestDb().note.findMany({
    where: { assetId },
    select: { content: true },
  });
  return notes.map((note) => readable(note.content)).sort();
}

/**
 * A location's activity, sorted by text: lines of one save share a moment.
 * Several assets on one line read as the page's list of them,
 * "2 assets (Camera, Lens)".
 */
async function locationActivity(locationId: string): Promise<string[]> {
  const notes = await getTestDb().locationNote.findMany({
    where: { locationId },
    select: { content: true },
  });
  const assets = await getTestDb().asset.findMany({
    where: { organizationId },
    select: { id: true, title: true },
  });
  const titles = new Map(assets.map((asset) => [asset.id, asset.title]));
  return notes
    .map((note) =>
      readable(note.content).replace(
        /\{% assets_list count=(\d+) ids="([^"]*)"[^%]*%\}/g,
        (_tag, count: string, ids: string) =>
          `${count} assets (${ids
            .split(",")
            .map((assetId) => titles.get(assetId))
            .sort()
            .join(", ")})`
      )
    )
    .sort();
}

/** One `ASSET_LOCATION_CHANGED` event, with names in place of ids. */
type MoveEvent = {
  asset: string;
  kit: string | null;
  from: string | null;
  to: string | null;
  /** Only recorded for a QUANTITY_TRACKED asset. */
  units?: number;
};

/** Every location change recorded in the workspace, in a stable order. */
async function moveEvents(): Promise<MoveEvent[]> {
  const db = getTestDb();
  const [events, assets, kits, locations] = await Promise.all([
    db.activityEvent.findMany({
      where: {
        organizationId,
        action: "ASSET_LOCATION_CHANGED",
        actorUserId: userId,
      },
      select: {
        assetId: true,
        kitId: true,
        fromValue: true,
        toValue: true,
        meta: true,
      },
    }),
    db.asset.findMany({
      where: { organizationId },
      select: { id: true, title: true },
    }),
    db.kit.findMany({
      where: { organizationId },
      select: { id: true, name: true },
    }),
    db.location.findMany({
      where: { organizationId },
      select: { id: true, name: true },
    }),
  ]);
  const names = new Map<unknown, string>([
    ...assets.map(({ id, title }) => [id, title] as const),
    ...[...kits, ...locations].map(({ id, name }) => [id, name] as const),
  ]);
  return events
    .map((event) => {
      const { quantity } = event.meta as { quantity?: number };
      return {
        asset: names.get(event.assetId) ?? "unknown",
        kit: names.get(event.kitId) ?? null,
        from: names.get(event.fromValue) ?? null,
        to: names.get(event.toValue) ?? null,
        ...(quantity === undefined ? {} : { units: quantity }),
      };
    })
    .sort((a, b) => `${a.asset} ${a.kit}`.localeCompare(`${b.asset} ${b.kit}`));
}

/** Forgets the notes and events of a test's own preparation. */
async function clearHistory() {
  const db = getTestDb();
  await db.activityEvent.deleteMany({ where: { organizationId } });
  await db.note.deleteMany({ where: { asset: { organizationId } } });
  await db.locationNote.deleteMany({ where: { location: { organizationId } } });
}

/** The ids of an asset's placement rows. */
async function rowIds(assetId: string): Promise<string[]> {
  const rows = await getTestDb().assetLocation.findMany({
    where: { assetId, organizationId },
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

/** Creates a kit without a location, holding the given members. */
async function createKitWith(
  name: string,
  members: Array<{ assetId: string; quantity: number }>
): Promise<string> {
  const kit = await getTestDb().kit.create({
    data: { name, createdById: userId, organizationId },
    select: { id: true },
  });
  await getTestDb().assetKit.createMany({
    data: members.map((member) => ({
      ...member,
      kitId: kit.id,
      organizationId,
    })),
  });
  return kit.id;
}

/** Creates an INDIVIDUAL asset without a placement. */
async function createIndividual(title: string): Promise<string> {
  const asset = await getTestDb().asset.create({
    data: { title, userId, organizationId },
    select: { id: true },
  });
  return asset.id;
}

/**
 * Saves a location's "Add kits" picker.
 *
 * @param locationId - The location whose picker is saved
 * @param kitIds - Every ticked kit, the ones already there included
 * @param removedKitIds - The kits the user unticked; alone, this is what
 *   "Remove" on the location's kits list submits
 */
function savePicker(
  locationId: string,
  kitIds: string[],
  removedKitIds: string[] = []
) {
  return updateLocationKits({
    locationId,
    kitIds,
    removedKitIds,
    organizationId,
    userId,
    request: new Request("http://localhost:3000/locations/kits/manage-kits"),
  });
}

/** Resolves once a save in this database waits for another one's lock. */
async function waitForBlockedSave() {
  await vi.waitFor(async () => {
    const [{ blocked }] = await getTestDb().$queryRaw<[{ blocked: number }]>`
      SELECT count(*)::int AS blocked FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    expect(blocked).toBe(1);
  });
}

/** Runs the kits list's bulk "Update location". */
function bulkMove(kitIds: string[], newLocationId: string) {
  return bulkUpdateKitLocation({
    kitIds,
    organizationId,
    newLocationId,
    userId,
  });
}

/**
 * Rewrites an INDIVIDUAL member's placement as a row linked to its kit. The
 * database accepts that shape too, so a workspace can hold both.
 */
async function linkPlacementToKit(assetId: string, kitId: string) {
  const assetKit = await getTestDb().assetKit.findUniqueOrThrow({
    where: { assetId_kitId: { assetId, kitId } },
    select: { id: true },
  });
  await getTestDb().assetLocation.updateMany({
    where: { assetId, organizationId },
    data: { assetKitId: assetKit.id },
  });
}

/** The pool of 10 as every test starts: 2 units at Van, 6 at Warehouse. */
const FILTERS_BY_HAND: Placement[] = [
  { asset: "Pool asset", at: "Van", units: 2, kit: null },
  { asset: "Pool asset", at: "Warehouse", units: 6, kit: null },
];

beforeEach(async () => {
  const seeded = await seedOrgWithPool(getTestDb(), {
    total: 10,
    placements: [
      { name: "Warehouse", quantity: 6 },
      { name: "Van", quantity: 2 },
    ],
  });
  filtersId = seeded.assetId;
  ({ organizationId, userId } = seeded);
  [warehouseId, vanId] = seeded.locationIds;

  cameraId = await createIndividual("Camera");
  lensId = await createIndividual("Lens");
  cameraKitId = await createKitWith("Camera kit", [
    { assetId: cameraId, quantity: 1 },
    { assetId: filtersId, quantity: 3 },
  ]);
  lensKitId = await createKitWith("Lens kit", [
    { assetId: lensId, quantity: 1 },
    { assetId: filtersId, quantity: 4 },
  ]);
});

afterAll(async () => {
  await disconnectTestDb();
});

/** Places an INDIVIDUAL asset on its own, outside any kit. */
async function placeByHand(assetId: string, locationId: string) {
  await getTestDb().assetLocation.create({
    data: { assetId, locationId, organizationId, quantity: 1 },
  });
}

/** Archives an asset. */
async function archive(assetId: string) {
  await getTestDb().asset.update({
    where: { id: assetId, organizationId },
    data: { archivedAt: new Date() },
  });
}

describe("setting a kit's location", () => {
  it.each([
    {
      from: "the kit page",
      move: () =>
        updateKitLocation({
          id: cameraKitId,
          organizationId,
          currentLocationId: null,
          newLocationId: vanId,
          userId,
        }),
    },
    {
      from: "the kits list, in bulk",
      move: () => bulkMove([cameraKitId], vanId),
    },
    {
      from: "the location's Add kits picker",
      move: () => savePicker(vanId, [cameraKitId]),
    },
  ])("leaves the same placements from $from", async ({ move }) => {
    await placeByHand(cameraId, warehouseId);

    await move();

    expect(await placements()).toEqual([
      { asset: "Camera", at: "Van", units: 1, kit: null },
      { asset: "Pool asset", at: "Van", units: 3, kit: "Camera kit" },
      ...FILTERS_BY_HAND,
    ]);
  });

  it.each([
    {
      shape: "plain",
      from: "bulk",
      move: () => bulkMove([cameraKitId], vanId),
    },
    {
      shape: "linked",
      from: "bulk",
      move: () => bulkMove([cameraKitId], vanId),
    },
    {
      shape: "plain",
      from: "picker",
      move: () => savePicker(vanId, [cameraKitId]),
    },
    {
      shape: "linked",
      from: "picker",
      move: () => savePicker(vanId, [cameraKitId]),
    },
  ])(
    "leaves an archived member's $shape row where it is ($from)",
    async ({ shape, move }) => {
      await bulkMove([cameraKitId], warehouseId);
      if (shape === "linked") await linkPlacementToKit(cameraId, cameraKitId);
      await archive(cameraId);

      await move();

      expect(await placements()).toEqual([
        {
          asset: "Camera",
          at: "Warehouse",
          units: 1,
          kit: shape === "linked" ? "Camera kit" : null,
        },
        { asset: "Pool asset", at: "Van", units: 3, kit: "Camera kit" },
        ...FILTERS_BY_HAND,
      ]);
    }
  );
});

describe("saving a location's Add kits picker", () => {
  it("accepts kits that got the location from the kits list's bulk action", async () => {
    await bulkMove([cameraKitId, lensKitId], vanId);

    await savePicker(vanId, [cameraKitId, lensKitId]);

    expect(await placements()).toEqual([
      { asset: "Camera", at: "Van", units: 1, kit: null },
      { asset: "Lens", at: "Van", units: 1, kit: null },
      { asset: "Pool asset", at: "Van", units: 3, kit: "Camera kit" },
      { asset: "Pool asset", at: "Van", units: 4, kit: "Lens kit" },
      ...FILTERS_BY_HAND,
    ]);
  });

  it.each(["plain", "linked"])(
    "moves a kit away from another location when its member's row is %s",
    async (shape) => {
      await bulkMove([cameraKitId], warehouseId);
      if (shape === "linked") await linkPlacementToKit(cameraId, cameraKitId);

      await savePicker(vanId, [cameraKitId]);

      expect(await kitLocations()).toEqual({
        "Camera kit": "Van",
        "Lens kit": null,
      });
      expect(await placements()).toEqual([
        { asset: "Camera", at: "Van", units: 1, kit: null },
        { asset: "Pool asset", at: "Van", units: 3, kit: "Camera kit" },
        ...FILTERS_BY_HAND,
      ]);
    }
  );

  it.each(["plain", "linked"])(
    "adds a kit next to one that is already there with a %s row",
    async (shape) => {
      await bulkMove([cameraKitId], vanId);
      if (shape === "linked") await linkPlacementToKit(cameraId, cameraKitId);
      const before = await rowIds(cameraId);

      await savePicker(vanId, [cameraKitId, lensKitId]);

      expect(await rowIds(cameraId)).toEqual(before);
      expect(await kitLocations()).toEqual({
        "Camera kit": "Van",
        "Lens kit": "Van",
      });
      expect(await placements()).toEqual([
        {
          asset: "Camera",
          at: "Van",
          units: 1,
          kit: shape === "linked" ? "Camera kit" : null,
        },
        { asset: "Lens", at: "Van", units: 1, kit: null },
        { asset: "Pool asset", at: "Van", units: 3, kit: "Camera kit" },
        { asset: "Pool asset", at: "Van", units: 4, kit: "Lens kit" },
        ...FILTERS_BY_HAND,
      ]);
    }
  );

  it("notes the move only on members that were not there yet", async () => {
    await placeByHand(cameraId, vanId);

    await savePicker(vanId, [cameraKitId, lensKitId]);

    expect(await assetHistory(cameraId)).toEqual([]);
    expect(await assetHistory(lensId)).toEqual([
      "Db set the location to Van via parent kit assignment.",
    ]);
    expect(await moveEvents()).toEqual([
      { asset: "Lens", kit: "Lens kit", from: null, to: "Van" },
      {
        asset: "Pool asset",
        kit: "Camera kit",
        from: null,
        to: "Van",
        units: 3,
      },
      { asset: "Pool asset", kit: "Lens kit", from: null, to: "Van", units: 4 },
    ]);
  });

  it("records nothing for kits that are already there", async () => {
    await bulkMove([cameraKitId, lensKitId], vanId);
    await clearHistory();

    await savePicker(vanId, [cameraKitId, lensKitId]);

    expect(await moveEvents()).toEqual([]);
    expect(await locationActivity(vanId)).toEqual([]);
  });

  it("records where each member of a kit came from", async () => {
    await bulkMove([cameraKitId], warehouseId);
    await placeByHand(lensId, warehouseId);
    await clearHistory();

    await savePicker(vanId, [cameraKitId, lensKitId]);

    // The Lens kit had no location, so its units of the pool came from none.
    expect(await moveEvents()).toEqual([
      { asset: "Camera", kit: "Camera kit", from: "Warehouse", to: "Van" },
      { asset: "Lens", kit: "Lens kit", from: "Warehouse", to: "Van" },
      {
        asset: "Pool asset",
        kit: "Camera kit",
        from: "Warehouse",
        to: "Van",
        units: 3,
      },
      { asset: "Pool asset", kit: "Lens kit", from: null, to: "Van", units: 4 },
    ]);
    expect(
      await getTestDb().activityEvent.count({
        where: { organizationId, locationId: vanId },
      })
    ).toBe(4);
  });

  it("leaves an unticked kit where another save moved it when all kits are selected", async () => {
    // The page still lists the Camera kit at Van, so it submits it as removed.
    await bulkMove([cameraKitId], warehouseId);

    await savePicker(vanId, [ALL_SELECTED_KEY], [cameraKitId]);

    expect(await kitLocations()).toEqual({
      "Camera kit": "Warehouse",
      "Lens kit": "Van",
    });
    expect(await placements()).toEqual([
      { asset: "Camera", at: "Warehouse", units: 1, kit: null },
      { asset: "Lens", at: "Van", units: 1, kit: null },
      { asset: "Pool asset", at: "Van", units: 4, kit: "Lens kit" },
      { asset: "Pool asset", at: "Van", units: 2, kit: null },
      { asset: "Pool asset", at: "Warehouse", units: 3, kit: "Camera kit" },
      { asset: "Pool asset", at: "Warehouse", units: 6, kit: null },
    ]);
  });

  it("records a member's departure on the location it leaves", async () => {
    await placeByHand(cameraId, warehouseId);

    await savePicker(vanId, [cameraKitId]);

    expect(await locationActivity(warehouseId)).toEqual([
      "Db removed Camera from Warehouse. Moved to Van.",
    ]);
    expect(await locationActivity(vanId)).toEqual([
      "Db added 3 units of Pool asset to Van.",
      "Db added Camera kit to Van.",
      "Db added Camera to Van. Moved from Warehouse.",
    ]);
  });

  it("notes each kit's own units of a quantity-tracked member", async () => {
    await bulkMove([cameraKitId], warehouseId);
    await getTestDb().note.deleteMany({ where: { assetId: filtersId } });

    await savePicker(vanId, [cameraKitId, lensKitId]);

    // The 6 units placed at Warehouse by hand did not move.
    expect(await assetHistory(filtersId)).toEqual([
      "Db moved 3 units from Warehouse to Van via parent kit assignment.",
      "Db placed 4 units at Van via parent kit assignment.",
    ]);
  });

  it("notes a removal only on what left the location", async () => {
    await bulkMove([cameraKitId], vanId);
    await getTestDb().assetLocation.updateMany({
      where: { assetId: cameraId, organizationId },
      data: { locationId: warehouseId },
    });
    await clearHistory();

    await savePicker(vanId, [], [cameraKitId]);

    expect(await assetHistory(cameraId)).toEqual([]);
    expect(await assetHistory(filtersId)).toEqual([
      "Db removed 3 units from Van via parent kit removal.",
    ]);
    expect(await locationActivity(vanId)).toEqual([
      "Db removed 3 units of Pool asset from Van.",
      "Db removed Camera kit from Van.",
    ]);
    expect(await moveEvents()).toEqual([
      {
        asset: "Pool asset",
        kit: "Camera kit",
        from: "Van",
        to: null,
        units: 3,
      },
    ]);
  });

  it.each(["plain", "linked"])(
    "records one event per placement the removed kits held when a member's row is %s",
    async (shape) => {
      await bulkMove([cameraKitId, lensKitId], vanId);
      if (shape === "linked") await linkPlacementToKit(cameraId, cameraKitId);
      await clearHistory();

      await savePicker(vanId, [], [cameraKitId, lensKitId]);

      // The 2 units placed at Van by hand stay there and are not recorded.
      expect(await moveEvents()).toEqual([
        { asset: "Camera", kit: "Camera kit", from: "Van", to: null },
        { asset: "Lens", kit: "Lens kit", from: "Van", to: null },
        {
          asset: "Pool asset",
          kit: "Camera kit",
          from: "Van",
          to: null,
          units: 3,
        },
        {
          asset: "Pool asset",
          kit: "Lens kit",
          from: "Van",
          to: null,
          units: 4,
        },
      ]);
      const left =
        "Db removed the asset from location Van via parent kit removal.";
      expect(await assetHistory(cameraId)).toEqual([left]);
      expect(await assetHistory(lensId)).toEqual([left]);
      expect(await assetHistory(filtersId)).toEqual([
        "Db removed 3 units from Van via parent kit removal.",
        "Db removed 4 units from Van via parent kit removal.",
      ]);
    }
  );

  it("lists a kit's assets leaving the location as it listed them arriving", async () => {
    await savePicker(vanId, [cameraKitId]);

    await savePicker(vanId, [], [cameraKitId]);

    expect(await locationActivity(vanId)).toEqual([
      "Db added 2 assets (Camera, Pool asset) to Van.",
      "Db added Camera kit to Van.",
      "Db removed 2 assets (Camera, Pool asset) from Van.",
      "Db removed Camera kit from Van.",
    ]);
  });

  it("names a removed kit that holds no assets", async () => {
    const emptyKitId = await createKitWith("Empty kit", []);
    await savePicker(vanId, [emptyKitId]);

    await savePicker(vanId, [], [emptyKitId]);

    expect(await locationActivity(vanId)).toEqual([
      "Db added Empty kit to Van.",
      "Db removed Empty kit from Van.",
    ]);
  });

  it.each([
    {
      change: "adding",
      save: () => savePicker(vanId, [lensKitId]),
    },
    {
      change: "removing",
      save: () => savePicker(vanId, [], [cameraKitId]),
    },
  ])(
    "leaves everything in place when $change a kit cannot be recorded",
    async ({ save }) => {
      await bulkMove([cameraKitId], vanId);
      const state = async () => [
        await kitLocations(),
        await placements(),
        await moveEvents(),
      ];
      const before = await state();
      const { recordEvents: write } = await vi.importActual<
        typeof import("~/modules/activity-event/service.server")
      >("~/modules/activity-event/service.server");
      vi.mocked(recordEvents).mockImplementationOnce(async (...args) => {
        await write(...args);
        throw new Error("not recorded");
      });

      await expect(save()).rejects.toThrow();

      expect(await state()).toEqual(before);
    }
  );

  it.each(["plain", "linked"])(
    "clears only the removed kit's own rows when its member's row is %s",
    async (shape) => {
      const tripodId = await createIndividual("Tripod");
      await placeByHand(tripodId, vanId);
      await bulkMove([cameraKitId, lensKitId], vanId);
      if (shape === "linked") await linkPlacementToKit(cameraId, cameraKitId);

      await savePicker(vanId, [], [cameraKitId]);

      expect(await kitLocations()).toEqual({
        "Camera kit": null,
        "Lens kit": "Van",
      });
      expect(await placements()).toEqual([
        { asset: "Lens", at: "Van", units: 1, kit: null },
        { asset: "Pool asset", at: "Van", units: 4, kit: "Lens kit" },
        ...FILTERS_BY_HAND,
        { asset: "Tripod", at: "Van", units: 1, kit: null },
      ]);
    }
  );

  it.each(["plain", "linked"])(
    "leaves a removed kit's archived member where it is when its row is %s",
    async (shape) => {
      await bulkMove([cameraKitId], vanId);
      if (shape === "linked") await linkPlacementToKit(cameraId, cameraKitId);
      await archive(cameraId);

      await savePicker(vanId, [], [cameraKitId]);

      expect(await placements()).toEqual([
        {
          asset: "Camera",
          at: "Van",
          units: 1,
          kit: shape === "linked" ? "Camera kit" : null,
        },
        ...FILTERS_BY_HAND,
      ]);
    }
  );

  it("leaves a removed kit's member that is placed somewhere else", async () => {
    await bulkMove([cameraKitId], vanId);
    await getTestDb().assetLocation.updateMany({
      where: { assetId: cameraId, organizationId },
      data: { locationId: warehouseId },
    });

    await savePicker(vanId, [], [cameraKitId]);

    expect(await placements()).toEqual([
      { asset: "Camera", at: "Warehouse", units: 1, kit: null },
      ...FILTERS_BY_HAND,
    ]);
  });

  it("skips a kit that loses its location during the removal", async () => {
    await bulkMove([cameraKitId, lensKitId], vanId);
    await clearHistory();

    // Another save has cleared the kit's location and is about to commit.
    let removal: Promise<void> | undefined;
    await getTestDb().$transaction(async (tx) => {
      await tx.kit.update({
        where: { id: cameraKitId, organizationId },
        data: { locationId: null },
      });
      removal = savePicker(vanId, [], [cameraKitId, lensKitId]);
      await waitForBlockedSave();
    });
    await removal;

    expect(await placements()).toEqual([
      { asset: "Camera", at: "Van", units: 1, kit: null },
      { asset: "Pool asset", at: "Van", units: 3, kit: "Camera kit" },
      ...FILTERS_BY_HAND,
    ]);
    expect(await locationActivity(vanId)).toEqual([
      "Db removed 2 assets (Lens, Pool asset) from Van.",
      "Db removed Lens kit from Van.",
    ]);
  });

  it("clears nothing when the removed kit has already left the location", async () => {
    await bulkMove([cameraKitId], vanId);
    await updateKitLocation({
      id: cameraKitId,
      organizationId,
      currentLocationId: vanId,
      newLocationId: null,
      userId,
    });
    const before = await locationActivity(vanId);

    await savePicker(vanId, [], [cameraKitId]);

    expect(await placements()).toEqual([
      { asset: "Camera", at: "Van", units: 1, kit: null },
      ...FILTERS_BY_HAND,
    ]);
    expect(await locationActivity(vanId)).toEqual(before);
  });
});
