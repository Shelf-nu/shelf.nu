/**
 * Placement reconciliation on stock decrease — unit tests.
 *
 * The invariant under test comes from the quantitative-assets PRD:
 * `SUM(AssetLocation.quantity WHERE assetKitId IS NULL) <= Asset.quantity`.
 * Consumption lowers the right-hand side, so these tests pin what happens to
 * the left-hand side in each shape.
 *
 * @see {@link file://./placement-reconcile.server.ts}
 */

import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import {
  assertStockNotBelowManualPlacements,
  kitPlacementReductions,
  reconcileManualPlacementsForStockDecrease,
  reportAmbiguousPlacementReconcile,
} from "./placement-reconcile.server";

/**
 * Builds a tx double over the two delegate methods the module uses.
 *
 * why: the module is a pure decision over a row set plus at most one write.
 * A hand-rolled double keeps each test's placement shape visible at the call
 * site, which is the thing under test.
 */
function txWith(
  placements: Array<{ id: string; locationId: string; quantity: number }>
) {
  // why: the unit under test is a decision over a row set, not the Prisma
  // round-trip. Faking the two delegate methods keeps each scenario's
  // placement shape at the call site and lets the assertions be about WHICH
  // write happened, which a real client would hide behind the database.
  const update = vi.fn().mockResolvedValue({});
  const destroy = vi.fn().mockResolvedValue({});
  return {
    tx: {
      assetLocation: {
        findMany: vi.fn().mockResolvedValue(placements),
        update,
        delete: destroy,
      },
    },
    update,
    // Named `destroy` locally because `delete` is a reserved word in strict
    // mode; the delegate method it stands in for is `assetLocation.delete`.
    destroy,
  };
}

describe("reconcileManualPlacementsForStockDecrease", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does nothing while the unplaced residual still absorbs the decrease", async () => {
    // 100 total dropping to 90, only 50 placed — the residual takes it.
    const { tx, update } = txWith([
      { id: "p1", locationId: "loc-gear", quantity: 50 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: 90,
      tx,
    });

    expect(result).toEqual({ outcome: "within_total" });
    // The honest default: shrinking the residual asserts nothing about any
    // location, so no placement may be touched.
    expect(update).not.toHaveBeenCalled();
  });

  it("does nothing when the sum exactly equals the new total", async () => {
    // Boundary: 87 placed, total lands on 87. Still valid, still no write.
    const { tx, update } = txWith([
      { id: "p1", locationId: "loc-gear", quantity: 87 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: 87,
      tx,
    });

    expect(result).toEqual({ outcome: "within_total" });
    expect(update).not.toHaveBeenCalled();
  });

  it("reduces the single placement once the residual is exhausted", async () => {
    // The reproduced bug: 87 placed, all 87 owned, consume 5 -> total 82.
    // One placement, so the source is a fact rather than a guess.
    const { tx, update } = txWith([
      { id: "p1", locationId: "loc-gear", quantity: 87 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: 82,
      tx,
    });

    expect(result).toEqual({
      outcome: "reduced",
      locationId: "loc-gear",
      reducedBy: 5,
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: "p1" },
      data: { quantity: 82 },
    });
  });

  it("reduces only by the overshoot when the residual covers part of it", async () => {
    // 88 placed of 90 owned (residual 2), consume 10 -> total 80.
    // The residual absorbs 2, so only the remaining 8 comes off the placement.
    const { tx, update } = txWith([
      { id: "p1", locationId: "loc-gear", quantity: 88 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: 80,
      tx,
    });

    expect(result).toEqual({
      outcome: "reduced",
      locationId: "loc-gear",
      reducedBy: 8,
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: "p1" },
      data: { quantity: 80 },
    });
  });

  it("deletes the placement rather than leaving a zero-unit row", async () => {
    // Consuming the last placed unit must remove the row. Placement lists and
    // the editor treat row existence as "the asset is here", and
    // `replaceAssetPlacements` rejects any quantity below 1, so a 0-unit row
    // would render as a location holding nothing that the user cannot clear.
    // Mirrors `moveAssetLocationUnits`, which deletes a drained source row.
    const { tx, update, destroy } = txWith([
      { id: "p1", locationId: "loc-gear", quantity: 5 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: 0,
      tx,
    });

    expect(result).toEqual({
      outcome: "reduced",
      locationId: "loc-gear",
      reducedBy: 5,
    });
    expect(destroy).toHaveBeenCalledWith({ where: { id: "p1" } });
    expect(update).not.toHaveBeenCalled();
  });

  it("never writes a negative placement", async () => {
    // Defensive: a caller passing a nonsense total must not produce a
    // negative row, which would breach the pivot's own semantics. The row is
    // removed at zero rather than clamped in place.
    const { tx, update, destroy } = txWith([
      { id: "p1", locationId: "loc-gear", quantity: 5 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: -3,
      tx,
    });

    expect(result).toEqual({
      outcome: "reduced",
      locationId: "loc-gear",
      reducedBy: 5,
    });
    expect(destroy).toHaveBeenCalledWith({ where: { id: "p1" } });
    expect(update).not.toHaveBeenCalled();
  });

  it("reports ambiguity instead of guessing across several placements", async () => {
    // 100 placed across two rooms, total drops to 90. Nothing records which
    // room the units left, so any rule here would invent provenance.
    const { tx, update } = txWith([
      { id: "p1", locationId: "loc-baghdad", quantity: 60 },
      { id: "p2", locationId: "loc-erbil", quantity: 40 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: 90,
      tx,
    });

    expect(result).toEqual({
      outcome: "ambiguous",
      deficit: 10,
      locationIds: ["loc-baghdad", "loc-erbil"],
    });
    // The point of this branch: no fabricated write.
    expect(update).not.toHaveBeenCalled();
  });

  it("survives a negative total with nothing placed", async () => {
    // Both defensive inputs at once. With no rows, `placedSum` is 0, which is
    // NOT <= a negative total — so without the explicit empty-set term this
    // fell through to the single-placement branch and destructured `undefined`
    // out of an empty array, throwing a TypeError inside the caller's
    // transaction instead of reporting "nothing to reconcile".
    const { tx, update, destroy } = txWith([]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: -3,
      tx,
    });

    expect(result).toEqual({ outcome: "within_total" });
    expect(update).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });

  it("still absorbs into the residual when several placements fit", async () => {
    // Multi-placement is only ambiguous once the residual is gone.
    const { tx, update } = txWith([
      { id: "p1", locationId: "loc-baghdad", quantity: 30 },
      { id: "p2", locationId: "loc-erbil", quantity: 20 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: 60,
      tx,
    });

    expect(result).toEqual({ outcome: "within_total" });
    expect(update).not.toHaveBeenCalled();
  });

  it("reads only manual placements, never kit-driven rows", async () => {
    // Kit-driven rows are bounded by enforce_asset_kit_sum_within_total and
    // were deliberately excluded from the location-axis sum. Reaching across
    // that boundary would re-conflate the two axes.
    const { tx } = txWith([]);

    await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: 10,
      tx,
    });

    expect(tx.assetLocation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { assetId: "asset-1", assetKitId: null },
      })
    );
  });
});

/**
 * A tx double over manual and kit-driven rows that answers each `findMany`
 * by its `where`, for the reconcile of units destroyed out of a kit.
 */
function txWithRows(
  rows: Array<{
    id: string;
    locationId: string;
    assetKitId: string | null;
    quantity: number;
  }>
) {
  // why: the kit step reads the kit-driven row and the manual rows with
  // different filters, and the reconcile re-reads what it wrote; answering by
  // `where` over rows the writes change keeps both shapes visible at the call
  // site, and the assertions are about which placement was lowered.
  const live = rows.map((row) => ({ ...row }));
  const update = vi.fn((args: Prisma.AssetLocationUpdateArgs) => {
    const row = live.find((candidate) => candidate.id === args.where.id);
    if (row && typeof args.data.quantity === "number") {
      row.quantity = args.data.quantity;
    }
    return Promise.resolve({});
  });
  const destroy = vi.fn((args: Prisma.AssetLocationDeleteArgs) => {
    const index = live.findIndex((candidate) => candidate.id === args.where.id);
    if (index >= 0) live.splice(index, 1);
    return Promise.resolve({});
  });
  const findMany = vi.fn((args: Prisma.AssetLocationFindManyArgs) => {
    const { assetKitId, locationId } = args.where ?? {};
    return Promise.resolve(
      live
        .filter(
          (row) =>
            (assetKitId === undefined ||
              (assetKitId !== null &&
              typeof assetKitId === "object" &&
              "not" in assetKitId
                ? row.assetKitId !== null
                : row.assetKitId === assetKitId)) &&
            (locationId === undefined || row.locationId === locationId)
        )
        .map(({ id, locationId: at, quantity }) => ({
          id,
          locationId: at,
          quantity,
        }))
    );
  });
  return {
    tx: { assetLocation: { findMany, update, delete: destroy } },
    update,
    destroy,
  };
}

describe("reconcileManualPlacementsForStockDecrease with kit units", () => {
  it("lowers the hand placement at the kit's location when it claims the kit's units", async () => {
    // Pool 10: Warehouse 8 and Van 2 by hand, a 2-unit kit at Van. One kit
    // unit is used up: the total drops to 9 and Van's 2 were the kit's units.
    const { tx, update } = txWithRows([
      { id: "wh", locationId: "warehouse", assetKitId: null, quantity: 8 },
      { id: "van", locationId: "van", assetKitId: null, quantity: 2 },
      { id: "kit-van", locationId: "van", assetKitId: "ak-1", quantity: 2 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: 9,
      tx,
      previousTotal: 10,
      kitSlices: [{ assetKitId: "ak-1", quantity: 1 }],
    });

    expect(result).toEqual({
      outcome: "reduced",
      locationId: "van",
      reducedBy: 1,
      assetKitId: "ak-1",
    });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: "van" },
      data: { quantity: 1 },
    });
  });

  it("leaves hand placements alone while they fit the new total", async () => {
    // Pool 10: Warehouse 6 by hand, a 2-unit kit at Van; one kit unit used up.
    const { tx, update, destroy } = txWithRows([
      { id: "wh", locationId: "warehouse", assetKitId: null, quantity: 6 },
      { id: "kit-van", locationId: "van", assetKitId: "ak-1", quantity: 2 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: 9,
      tx,
      previousTotal: 10,
      kitSlices: [{ assetKitId: "ak-1", quantity: 1 }],
    });

    // No kit rows are read when nothing is over the new total: neither the
    // pool's kit rows nor any one membership's.
    // Every read but an explicit manual-only one can return kit rows.
    const kitReads = tx.assetLocation.findMany.mock.calls.filter(
      ([args]) => args?.where?.assetKitId !== null
    );
    expect(kitReads).toEqual([]);
    expect(result).toEqual({ outcome: "within_total" });
    expect(update).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });

  it("lowers the kit's location by no more than the excess", async () => {
    // Pool 10: Warehouse 7 and Van 2 by hand (1 unplaced), a 2-unit kit at
    // Van; both kit units used up. Only 1 of them was claimed by hand.
    const { tx, update } = txWithRows([
      { id: "wh", locationId: "warehouse", assetKitId: null, quantity: 7 },
      { id: "van", locationId: "van", assetKitId: null, quantity: 2 },
      { id: "kit-van", locationId: "van", assetKitId: "ak-1", quantity: 2 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: 8,
      tx,
      previousTotal: 10,
      kitSlices: [{ assetKitId: "ak-1", quantity: 2 }],
    });

    expect(result).toEqual({
      outcome: "reduced",
      locationId: "van",
      reducedBy: 1,
      assetKitId: "ak-1",
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: "van" },
      data: { quantity: 1 },
    });
  });

  it("reports every placement the kit step lowered for several kits", async () => {
    // Pool 10: Warehouse 6, Van 2 and Depot 2 by hand, 2-unit kits at Van and
    // Depot. One unit used up out of each kit: both kits' locations lose one.
    const { tx } = txWithRows([
      { id: "wh", locationId: "warehouse", assetKitId: null, quantity: 6 },
      { id: "van", locationId: "van", assetKitId: null, quantity: 2 },
      { id: "depot", locationId: "depot", assetKitId: null, quantity: 2 },
      { id: "kit-van", locationId: "van", assetKitId: "ak-van", quantity: 2 },
      {
        id: "kit-depot",
        locationId: "depot",
        assetKitId: "ak-depot",
        quantity: 2,
      },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: 8,
      tx,
      previousTotal: 10,
      kitSlices: [
        { assetKitId: "ak-van", quantity: 1 },
        { assetKitId: "ak-depot", quantity: 1 },
      ],
    });

    // The kits run in location id order: Depot's, then Van's.
    expect(result).toEqual({
      outcome: "reduced",
      locationId: "van",
      reducedBy: 1,
      assetKitId: "ak-van",
      alsoReduced: [
        { locationId: "depot", reducedBy: 1, assetKitId: "ak-depot" },
      ],
    });
  });

  it("stays ambiguous when no hand placement sits at the kit's location", async () => {
    // Pool 10: Warehouse 8 and Depot 2 by hand, a 2-unit kit at Van.
    const { tx, update } = txWithRows([
      { id: "wh", locationId: "warehouse", assetKitId: null, quantity: 8 },
      { id: "depot", locationId: "depot", assetKitId: null, quantity: 2 },
      { id: "kit-van", locationId: "van", assetKitId: "ak-1", quantity: 2 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      newTotal: 9,
      tx,
      previousTotal: 10,
      kitSlices: [{ assetKitId: "ak-1", quantity: 1 }],
    });

    expect(result).toEqual({
      outcome: "ambiguous",
      deficit: 1,
      locationIds: ["warehouse", "depot"],
    });
    expect(update).not.toHaveBeenCalled();
  });
});

describe("reconcileManualPlacementsForStockDecrease bounds on the kit step", () => {
  it("lowers the hand placement by no more than the kit's placement holds", async () => {
    // Pool 10: Warehouse 7 and Van 3 by hand, a kit at Van placed with 1
    // unit. 2 units used up through the kit: it gives up at most its 1.
    const { tx, update } = txWithRows([
      { id: "wh", locationId: "warehouse", assetKitId: null, quantity: 7 },
      { id: "van", locationId: "van", assetKitId: null, quantity: 3 },
      { id: "kit-van", locationId: "van", assetKitId: "ak-1", quantity: 1 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      previousTotal: 10,
      newTotal: 8,
      tx,
      kitSlices: [{ assetKitId: "ak-1", quantity: 2 }],
    });

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: "van" },
      data: { quantity: 2 },
    });
    expect(result).toEqual({
      outcome: "ambiguous",
      deficit: 1,
      locationIds: ["warehouse", "van"],
      alsoReduced: [{ locationId: "van", reducedBy: 1, assetKitId: "ak-1" }],
    });
  });

  it("reports the kit step's reduction alongside the single placement's", async () => {
    // Pool 10: Van 10 by hand, a kit at Van placed with 1 unit. 2 units used
    // up through the kit: Van loses 1 as the kit's, then 1 as the only
    // placement left over the total.
    const { tx, update } = txWithRows([
      { id: "van", locationId: "van", assetKitId: null, quantity: 10 },
      { id: "kit-van", locationId: "van", assetKitId: "ak-1", quantity: 1 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      previousTotal: 10,
      newTotal: 8,
      tx,
      kitSlices: [{ assetKitId: "ak-1", quantity: 2 }],
    });

    expect(update).toHaveBeenLastCalledWith({
      where: { id: "van" },
      data: { quantity: 8 },
    });
    expect(result).toEqual({
      outcome: "reduced",
      locationId: "van",
      reducedBy: 1,
      alsoReduced: [{ locationId: "van", reducedBy: 1, assetKitId: "ak-1" }],
    });
  });

  it("leaves hand placements that already exceeded the total to the ambiguous path", async () => {
    // Pool 10 with Warehouse 9 and Van 3 by hand (already 2 over), a 2-unit
    // kit at Van; 1 kit unit used up. Nothing says Van's hand units are the
    // kit's, so nothing is lowered and the whole excess is reported.
    const { tx, update, destroy } = txWithRows([
      { id: "wh", locationId: "warehouse", assetKitId: null, quantity: 9 },
      { id: "van", locationId: "van", assetKitId: null, quantity: 3 },
      { id: "kit-van", locationId: "van", assetKitId: "ak-1", quantity: 2 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      previousTotal: 10,
      newTotal: 9,
      tx,
      kitSlices: [{ assetKitId: "ak-1", quantity: 1 }],
    });

    expect(update).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(result).toEqual({
      outcome: "ambiguous",
      deficit: 3,
      locationIds: ["warehouse", "van"],
    });
  });

  it("leaves a loose loss with no recorded source to the ambiguous rule when the hand placements do not claim the kit's units", async () => {
    // Pool 10: Warehouse 5 and Van 2 by hand, a 2-unit kit at Van: 9 units
    // claimed, so no hand unit is the kit's. A loose slice loses 2 and the
    // kit slice uses up 2. The excess (7 by hand on 6) comes from the loose
    // loss, which nothing places, so Van keeps its 2.
    const { tx, update, destroy } = txWithRows([
      { id: "wh", locationId: "warehouse", assetKitId: null, quantity: 5 },
      { id: "van", locationId: "van", assetKitId: null, quantity: 2 },
      { id: "kit-van", locationId: "van", assetKitId: "ak-1", quantity: 2 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      previousTotal: 10,
      newTotal: 6,
      tx,
      kitSlices: [{ assetKitId: "ak-1", quantity: 2 }],
    });

    // No overlap means nothing the kits can explain: no membership is looked
    // up inside the asset lock.
    const membershipLookups = tx.assetLocation.findMany.mock.calls.filter(
      ([args]) => typeof args?.where?.assetKitId === "string"
    );
    expect(membershipLookups).toEqual([]);
    expect(update).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(result).toEqual({
      outcome: "ambiguous",
      deficit: 1,
      locationIds: ["warehouse", "van"],
    });
  });

  it("takes a kit's unit off its location only as far as that location shares units with the kit", async () => {
    // Pool 10: A holds 5 by hand and a 2-unit kit, B 4 by hand and a 1-unit
    // kit. 12 claims, 2 shared; the count gives both to A (first by id), so
    // B's hand units are not its kit's. Kit B uses up 1 and a loose unit is
    // lost with no source: B keeps its 4 and the excess is reported.
    const { tx, update, destroy } = txWithRows([
      { id: "a", locationId: "a", assetKitId: null, quantity: 5 },
      { id: "b", locationId: "b", assetKitId: null, quantity: 4 },
      { id: "kit-a", locationId: "a", assetKitId: "ak-a", quantity: 2 },
      { id: "kit-b", locationId: "b", assetKitId: "ak-b", quantity: 1 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      previousTotal: 10,
      newTotal: 8,
      tx,
      kitSlices: [{ assetKitId: "ak-b", quantity: 1 }],
    });

    expect(update).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(result).toEqual({
      outcome: "ambiguous",
      deficit: 1,
      locationIds: ["a", "b"],
    });
  });

  it("caps each kit's location by the overlap it held before the recorded-source step", async () => {
    // Pool 10: A 3 and Z 5 by hand (2 unplaced), 4-unit kits at A and Z. The
    // count shares 3 at A and 3 at Z. A loose unit from A is lost (A 3 to 2),
    // two loose units with no source are lost, and kit Z uses up 4. Z's hand
    // placement loses no more than the 3 the count tied to its kit.
    const { tx, update } = txWithRows([
      { id: "a", locationId: "a", assetKitId: null, quantity: 3 },
      { id: "z", locationId: "z", assetKitId: null, quantity: 5 },
      { id: "kit-a", locationId: "a", assetKitId: "ak-a", quantity: 4 },
      { id: "kit-z", locationId: "z", assetKitId: "ak-z", quantity: 4 },
    ]);

    await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      previousTotal: 10,
      newTotal: 3,
      tx,
      sources: [{ locationId: "a", quantity: 1 }],
      kitSlices: [{ assetKitId: "ak-z", quantity: 4 }],
    });

    expect(update).toHaveBeenCalledWith({
      where: { id: "z" },
      data: { quantity: 2 },
    });
    expect(update).not.toHaveBeenCalledWith({
      where: { id: "z" },
      data: { quantity: 1 },
    });
  });

  it("gives the same result whatever order the check-in names the kits in", async () => {
    // Pool 10: A 3 and B 6 by hand, 2-unit kits at A and B; the count shares
    // 2 at A and 1 at B. One unit is used up out of each kit, which leaves an
    // excess of 1 by hand: it comes off A, the first location by id, in
    // either order.
    const run = async (order: Array<"ak-a" | "ak-b">) => {
      const { tx, update } = txWithRows([
        { id: "a", locationId: "a", assetKitId: null, quantity: 3 },
        { id: "b", locationId: "b", assetKitId: null, quantity: 6 },
        { id: "kit-a", locationId: "a", assetKitId: "ak-a", quantity: 2 },
        { id: "kit-b", locationId: "b", assetKitId: "ak-b", quantity: 2 },
      ]);
      await reconcileManualPlacementsForStockDecrease({
        assetId: "asset-1",
        previousTotal: 10,
        newTotal: 8,
        tx,
        kitSlices: order.map((assetKitId) => ({ assetKitId, quantity: 1 })),
      });
      return update.mock.calls;
    };

    const expected = [[{ where: { id: "a" }, data: { quantity: 2 } }]];
    expect(await run(["ak-a", "ak-b"])).toEqual(expected);
    expect(await run(["ak-b", "ak-a"])).toEqual(expected);
  });

  it("caps a kit named twice once by its placement", async () => {
    // Pool 10: Warehouse 5, Van 3 and Depot 2 by hand, a 2-unit kit at Van
    // and one at Depot, both claimed by hand (overlap 4). One check-in names
    // the Van kit twice (a named and an untagged disposition), 2 units each.
    // Van loses no more than its kit's 2.
    const { tx, update, destroy } = txWithRows([
      { id: "wh", locationId: "warehouse", assetKitId: null, quantity: 5 },
      { id: "van", locationId: "van", assetKitId: null, quantity: 3 },
      { id: "depot", locationId: "depot", assetKitId: null, quantity: 2 },
      { id: "kit-van", locationId: "van", assetKitId: "ak-1", quantity: 2 },
      { id: "kit-depot", locationId: "depot", assetKitId: "ak-2", quantity: 2 },
    ]);

    await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      previousTotal: 10,
      newTotal: 6,
      tx,
      kitSlices: [
        { assetKitId: "ak-1", quantity: 2 },
        { assetKitId: "ak-1", quantity: 2 },
      ],
    });

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: "van" },
      data: { quantity: 1 },
    });
    expect(destroy).not.toHaveBeenCalled();
  });

  it("caps a kit named twice by its own placement beside another kit at its location", async () => {
    // Pool 10: Van 6 and Warehouse 4 by hand, a 2-unit and a 3-unit kit at
    // Van (overlap 5, all at Van). One check-in names the 2-unit kit twice,
    // 2 units each. Van's shared units would cover all 4, but the kit holds
    // only 2, so Van loses 2 and the rest is reported.
    const { tx, update, destroy } = txWithRows([
      { id: "wh", locationId: "warehouse", assetKitId: null, quantity: 4 },
      { id: "van", locationId: "van", assetKitId: null, quantity: 6 },
      { id: "kit-small", locationId: "van", assetKitId: "ak-1", quantity: 2 },
      { id: "kit-large", locationId: "van", assetKitId: "ak-2", quantity: 3 },
    ]);

    await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      previousTotal: 10,
      newTotal: 6,
      tx,
      kitSlices: [
        { assetKitId: "ak-1", quantity: 2 },
        { assetKitId: "ak-1", quantity: 2 },
      ],
    });

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: "van" },
      data: { quantity: 4 },
    });
    expect(destroy).not.toHaveBeenCalled();
  });

  it("credits the first membership by id when two kits share a location", async () => {
    // Pool 10: Van 5 and Warehouse 4 by hand, two 2-unit kits at Van. One
    // unit is used up out of each, named second kit first, which leaves an
    // excess of 1 by hand: it is credited to the first membership by id.
    const { tx, update } = txWithRows([
      { id: "wh", locationId: "warehouse", assetKitId: null, quantity: 4 },
      { id: "van", locationId: "van", assetKitId: null, quantity: 5 },
      { id: "kit-1", locationId: "van", assetKitId: "ak-1", quantity: 2 },
      { id: "kit-2", locationId: "van", assetKitId: "ak-2", quantity: 2 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      previousTotal: 10,
      newTotal: 8,
      tx,
      kitSlices: [
        { assetKitId: "ak-2", quantity: 1 },
        { assetKitId: "ak-1", quantity: 1 },
      ],
    });

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: "van" },
      data: { quantity: 4 },
    });
    expect(kitPlacementReductions(result)).toEqual(
      new Map([["ak-1", { locationId: "van", units: 1 }]])
    );
  });

  it("lowers the kit's location by no more than its hand placement holds", async () => {
    // Pool 10: Warehouse 9 and Van 1 by hand, a 2-unit kit at Van; both kit
    // units used up. Van's 1 hand unit is the most the kit step can take.
    const { tx, update, destroy } = txWithRows([
      { id: "wh", locationId: "warehouse", assetKitId: null, quantity: 9 },
      { id: "van", locationId: "van", assetKitId: null, quantity: 1 },
      { id: "kit-van", locationId: "van", assetKitId: "ak-1", quantity: 2 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      previousTotal: 10,
      newTotal: 8,
      tx,
      kitSlices: [{ assetKitId: "ak-1", quantity: 2 }],
    });

    // The kit step empties Van's hand row; the one placement left takes the
    // rest of the drop.
    expect(destroy).toHaveBeenCalledWith({ where: { id: "van" } });
    expect(update).toHaveBeenCalledWith({
      where: { id: "wh" },
      data: { quantity: 8 },
    });
    expect(result).toEqual({
      outcome: "reduced",
      locationId: "warehouse",
      reducedBy: 1,
      alsoReduced: [{ locationId: "van", reducedBy: 1, assetKitId: "ak-1" }],
    });
  });

  it("counts the units the recorded-source step took when judging whether the hand placements fitted", async () => {
    // Pool 10 with Warehouse 9 and Van 2 by hand (already 1 over), a 2-unit
    // kit at Van. A loose unit from Warehouse and a kit unit are used up.
    // The source step takes Warehouse to 8, which alone would make the hand
    // placements look as if they fitted; with that unit counted they did
    // not, so the kit step leaves Van alone.
    const { tx, update } = txWithRows([
      { id: "wh", locationId: "warehouse", assetKitId: null, quantity: 9 },
      { id: "van", locationId: "van", assetKitId: null, quantity: 2 },
      { id: "kit-van", locationId: "van", assetKitId: "ak-1", quantity: 2 },
    ]);

    const result = await reconcileManualPlacementsForStockDecrease({
      assetId: "asset-1",
      previousTotal: 10,
      newTotal: 8,
      tx,
      sources: [{ locationId: "warehouse", quantity: 1 }],
      kitSlices: [{ assetKitId: "ak-1", quantity: 1 }],
    });

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: "wh" },
      data: { quantity: 8 },
    });
    expect(result).toMatchObject({ outcome: "ambiguous", deficit: 2 });
  });
});

/**
 * Builds a tx double over the single read the guard performs.
 *
 * why: the guard is a pure decision over the manual placement rows — a
 * hand-rolled double keeps the placed total visible at each call site.
 */
function guardTxWith(
  placements: Array<{ id: string; locationId: string; quantity: number }>
) {
  const findMany = vi.fn().mockResolvedValue(placements);
  return { tx: { assetLocation: { findMany } }, findMany };
}

describe("kitPlacementReductions", () => {
  it("maps each kit membership the kit step reduced to its location and units", () => {
    expect(
      kitPlacementReductions({
        outcome: "reduced",
        locationId: "van",
        reducedBy: 1,
        assetKitId: "ak-van",
        alsoReduced: [
          { locationId: "depot", reducedBy: 3, assetKitId: "ak-depot" },
          { locationId: "warehouse", reducedBy: 2 },
        ],
      })
    ).toEqual(
      new Map([
        ["ak-depot", { locationId: "depot", units: 3 }],
        ["ak-van", { locationId: "van", units: 1 }],
      ])
    );
  });

  it("reads the kit step's reductions on an ambiguous result", () => {
    expect(
      kitPlacementReductions({
        outcome: "ambiguous",
        deficit: 1,
        locationIds: ["warehouse", "van"],
        alsoReduced: [{ locationId: "van", reducedBy: 1, assetKitId: "ak-1" }],
      })
    ).toEqual(new Map([["ak-1", { locationId: "van", units: 1 }]]));
  });

  it("returns nothing when no placement was lowered", () => {
    expect(kitPlacementReductions({ outcome: "within_total" })).toEqual(
      new Map()
    );
  });
});

describe("assertStockNotBelowManualPlacements", () => {
  const baseArgs = {
    assetId: "asset-1",
    organizationId: "org-1",
    assetTitle: "Nitrile Gloves",
    unitOfMeasure: "pcs",
  };

  it("allows a reduction the unplaced residual covers", async () => {
    const { tx } = guardTxWith([
      { id: "p1", locationId: "loc-gear", quantity: 50 },
    ]);

    await expect(
      assertStockNotBelowManualPlacements({ ...baseArgs, newTotal: 90, tx })
    ).resolves.toBeUndefined();
  });

  it("allows a reduction that lands exactly on the placed sum", async () => {
    // Boundary: fully placed is still a valid state, so it must not reject.
    const { tx } = guardTxWith([
      { id: "p1", locationId: "loc-gear", quantity: 87 },
    ]);

    await expect(
      assertStockNotBelowManualPlacements({ ...baseArgs, newTotal: 87, tx })
    ).resolves.toBeUndefined();
  });

  it("refuses a reduction that would strand placed units, naming both numbers", async () => {
    // Nothing has physically moved yet, so the operator is told to unplace
    // first rather than having a location silently trimmed for them.
    const { tx } = guardTxWith([
      { id: "p1", locationId: "loc-gear", quantity: 87 },
    ]);

    await expect(
      assertStockNotBelowManualPlacements({ ...baseArgs, newTotal: 82, tx })
    ).rejects.toThrow(
      'Cannot reduce "Nitrile Gloves" to 82 pcs — 87 pcs are assigned to locations. Lower the placements first, then reduce the total.'
    );
  });

  it("sums across several placements before deciding", async () => {
    // The multi-location shape the reconcile refuses to guess at. Here it is
    // decidable, because refusing needs no provenance.
    const { tx } = guardTxWith([
      { id: "p1", locationId: "loc-baghdad", quantity: 60 },
      { id: "p2", locationId: "loc-erbil", quantity: 40 },
    ]);

    await expect(
      assertStockNotBelowManualPlacements({ ...baseArgs, newTotal: 90, tx })
    ).rejects.toThrow("100 pcs are assigned to locations");
  });

  it("treats an asset with no placements as unconstrained", async () => {
    const { tx } = guardTxWith([]);

    await expect(
      assertStockNotBelowManualPlacements({ ...baseArgs, newTotal: 0, tx })
    ).resolves.toBeUndefined();
  });

  it("counts only manual rows, leaving the kit axis to its own constraint", async () => {
    const { tx, findMany } = guardTxWith([]);

    await assertStockNotBelowManualPlacements({
      ...baseArgs,
      newTotal: 10,
      tx,
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { assetId: "asset-1", assetKitId: null },
      })
    );
  });
});

/**
 * The `ambiguous` branch does exactly one thing — report — so the report IS
 * the behaviour. Without these, a refactor could drop the logging and every
 * other assertion in this file would still pass while the drift went silent.
 */
describe("reportAmbiguousPlacementReconcile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("logs the deficit and the contending locations", () => {
    // why: Logger is the observable output of this function; spying is the
    // only way to assert it without a real transport.
    const errorSpy = vi.spyOn(Logger, "error").mockImplementation(() => {});

    reportAmbiguousPlacementReconcile({
      result: {
        outcome: "ambiguous",
        deficit: 10,
        locationIds: ["loc-baghdad", "loc-erbil"],
      },
      context: "Check-in",
      additionalData: { assetId: "asset-1", bookingId: "booking-1" },
    });

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const reported = errorSpy.mock.calls[0][0] as ShelfError;
    expect(reported.message).toContain("Check-in");
    expect(reported.additionalData).toMatchObject({
      assetId: "asset-1",
      bookingId: "booking-1",
      deficit: 10,
      locationIds: ["loc-baghdad", "loc-erbil"],
    });
  });

  it("stays silent for outcomes that need no human", () => {
    const errorSpy = vi.spyOn(Logger, "error").mockImplementation(() => {});

    reportAmbiguousPlacementReconcile({
      result: { outcome: "within_total" },
      context: "Check-in",
      additionalData: { assetId: "asset-1" },
    });
    reportAmbiguousPlacementReconcile({
      result: { outcome: "reduced", locationId: "loc-1", reducedBy: 5 },
      context: "Check-in",
      additionalData: { assetId: "asset-1" },
    });

    expect(errorSpy).not.toHaveBeenCalled();
  });
});
