/**
 * Location value against a real database
 *
 * `getLocationTotalValuation` counts each asset's units at a location in SQL,
 * while the location's asset list and the distribution report count them with
 * `getUnitsAtLocation`. The two are one rule written twice, and a mocked test
 * cannot run the SQL, so this file runs it and compares the totals with what
 * the helper gives for the same rows.
 *
 * @see {@link file://./../../app/modules/location/service.server.ts} `getLocationTotalValuation`
 * @see {@link file://./../../app/modules/location/utils.ts} `getUnitsAtLocation`
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getLocationTotalValuation } from "~/modules/location/service.server";
import { getUnitsAtLocation } from "~/modules/location/utils";

import { disconnectTestDb, getTestDb } from "./client";
import { seedOrgWithPool } from "./fixtures";

/** Per-unit value of the filters pool. */
const FILTER_VALUE = 3;
/** Per-unit value of the cables pool. */
const CABLE_VALUE = 1.5;
/** Value of the individual camera. */
const CAMERA_VALUE = 100;

/** Ids of the committed fixture. */
let organizationId: string;
let warehouseId: string;
let vanId: string;
let depotId: string;

/**
 * The value `getUnitsAtLocation` gives a location, from the workspace's
 * rows: every unarchived asset's value times its units there.
 */
async function valueByHelper(locationId: string): Promise<number> {
  const assets = await getTestDb().asset.findMany({
    where: { organizationId, archivedAt: null },
    select: {
      valuation: true,
      type: true,
      quantity: true,
      assetLocations: {
        select: { locationId: true, quantity: true, assetKitId: true },
      },
    },
  });
  return assets.reduce(
    (sum, asset) =>
      sum +
      (asset.valuation ?? 0) *
        getUnitsAtLocation({
          tracksQuantity: asset.type === "QUANTITY_TRACKED",
          stock: asset.quantity,
          placements: asset.assetLocations,
          locationId,
        }),
    0
  );
}

beforeAll(async () => {
  const db = getTestDb();

  // Filters, pool 10 at $3: Warehouse 8 and Van 2 by hand, and a kit at Van
  // holding 2. All 10 are placed by hand, so the kit's 2 are the 2 at Van.
  const seeded = await seedOrgWithPool(db, {
    total: 10,
    placements: [
      { name: "Warehouse", quantity: 8 },
      { name: "Van", quantity: 2 },
    ],
  });
  organizationId = seeded.organizationId;
  [warehouseId, vanId] = seeded.locationIds;
  const { userId, assetId: filtersId } = seeded;
  await db.asset.update({
    where: { id: filtersId, organizationId },
    data: { valuation: FILTER_VALUE },
  });

  const depot = await db.location.create({
    data: { name: "Depot", userId, organizationId },
    select: { id: true },
  });
  depotId = depot.id;

  /** Puts `quantity` units of a pool into a new kit at `locationId`. */
  const packIntoKit = async (
    assetId: string,
    locationId: string,
    quantity: number
  ) => {
    const kit = await db.kit.create({
      data: {
        name: `Kit ${quantity} at ${locationId}`,
        createdById: userId,
        organizationId,
        locationId,
      },
      select: { id: true },
    });
    const assetKit = await db.assetKit.create({
      data: { assetId, kitId: kit.id, organizationId, quantity },
      select: { id: true },
    });
    await db.assetLocation.create({
      data: {
        assetId,
        locationId,
        organizationId,
        quantity,
        assetKitId: assetKit.id,
      },
    });
  };
  await packIntoKit(filtersId, vanId, 2);

  // Cables, pool 6 at $1.50: Van and Depot each hold 2 by hand and a 2-unit
  // kit. 8 claims on 6 units: 2 are shared, and one location takes both.
  const cables = await db.asset.create({
    data: {
      title: "Cables",
      type: "QUANTITY_TRACKED",
      quantity: 6,
      consumptionType: "TWO_WAY",
      valuation: CABLE_VALUE,
      userId,
      organizationId,
    },
    select: { id: true },
  });
  for (const locationId of [vanId, depotId]) {
    await db.assetLocation.create({
      data: { assetId: cables.id, locationId, organizationId, quantity: 2 },
    });
    await packIntoKit(cables.id, locationId, 2);
  }

  // An individual camera at Van, and an archived one that adds nothing.
  for (const archivedAt of [null, new Date()]) {
    const camera = await db.asset.create({
      data: {
        title: archivedAt ? "Archived camera" : "Camera",
        valuation: CAMERA_VALUE,
        archivedAt,
        userId,
        organizationId,
      },
      select: { id: true },
    });
    await db.assetLocation.create({
      data: { assetId: camera.id, locationId: vanId, organizationId },
    });
  }
});

afterAll(async () => {
  await disconnectTestDb();
});

describe("getLocationTotalValuation on a real database", () => {
  it("values a kit's units once where the hand placements already claim them", async () => {
    // Warehouse holds only the 8 filters placed there by hand.
    expect(
      await getLocationTotalValuation({
        locationId: warehouseId,
        organizationId,
      })
    ).toBe(8 * FILTER_VALUE);
  });

  it("gives every location the value the shared helper gives it", async () => {
    for (const locationId of [warehouseId, vanId, depotId]) {
      expect(
        await getLocationTotalValuation({ locationId, organizationId })
      ).toBeCloseTo(await valueByHelper(locationId), 6);
    }
  });

  it("adds the locations up to the units that exist", async () => {
    // 10 filters, 6 cables and one camera, none counted twice.
    const totals = await Promise.all(
      [warehouseId, vanId, depotId].map((locationId) =>
        getLocationTotalValuation({ locationId, organizationId })
      )
    );

    expect(totals.reduce((sum, total) => sum + total, 0)).toBeCloseTo(
      10 * FILTER_VALUE + 6 * CABLE_VALUE + CAMERA_VALUE,
      6
    );
  });

  it("values nothing for a location of another workspace", async () => {
    const other = await seedOrgWithPool(getTestDb(), {
      total: 4,
      placements: [{ name: "Elsewhere", quantity: 4 }],
    });

    expect(
      await getLocationTotalValuation({
        locationId: vanId,
        organizationId: other.organizationId,
      })
    ).toBe(0);
  });
});
