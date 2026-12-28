/**
 * Where a kit's members are placed, against a real database
 *
 * A kit's location can be set from the kit page, from the kits list (in bulk)
 * and from a location's "Add kits" picker. All of them must leave the same
 * `AssetLocation` rows: one plain row for an INDIVIDUAL member, and one row
 * linked to the kit for a QUANTITY_TRACKED member's slice. The single-location
 * trigger and the partial unique indexes decide whether a write is accepted,
 * so only a real database can prove it.
 *
 * @see {@link file://./../../app/modules/kit/service.server.ts} `cascadeKitLocationToAssets`
 * @see {@link file://./../../app/modules/location/service.server.ts} `updateLocationKits`
 */

import { afterAll, beforeEach, describe, expect, it } from "vitest";

import {
  bulkUpdateKitLocation,
  updateKitLocation,
} from "~/modules/kit/service.server";
import { updateLocationKits } from "~/modules/location/service.server";

import { disconnectTestDb, getTestDb } from "./client";
import { seedOrgWithPool } from "./fixtures";

/** Ids of the workspace each test starts from. */
let organizationId: string;
let userId: string;
let warehouseId: string;
let vanId: string;
let cameraKitId: string;
let lensKitId: string;
let cameraId: string;
let lensId: string;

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
  const filtersId = seeded.assetId;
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

    const notes = await getTestDb().note.findMany({
      where: { assetId: { in: [cameraId, lensId] } },
      select: { assetId: true, content: true },
    });
    expect(notes).toEqual([
      {
        assetId: lensId,
        content: expect.stringContaining("set the location to"),
      },
    ]);
  });

  it.each(["plain", "linked"])(
    "clears only the removed kit's own rows when its member's row is %s",
    async (shape) => {
      const tripodId = await createIndividual("Tripod");
      await placeByHand(tripodId, vanId);
      await bulkMove([cameraKitId, lensKitId], vanId);
      if (shape === "linked") await linkPlacementToKit(cameraId, cameraKitId);

      await savePicker(vanId, [], [cameraKitId]);

      expect(await placements()).toEqual([
        { asset: "Lens", at: "Van", units: 1, kit: null },
        { asset: "Pool asset", at: "Van", units: 4, kit: "Lens kit" },
        ...FILTERS_BY_HAND,
        { asset: "Tripod", at: "Van", units: 1, kit: null },
      ]);
    }
  );

  it("leaves a removed kit's archived member where it is", async () => {
    await bulkMove([cameraKitId], vanId);
    await getTestDb().asset.update({
      where: { id: cameraId, organizationId },
      data: { archivedAt: new Date() },
    });

    await savePicker(vanId, [], [cameraKitId]);

    expect(await placements()).toEqual([
      { asset: "Camera", at: "Van", units: 1, kit: null },
      ...FILTERS_BY_HAND,
    ]);
  });
});
