/**
 * Custody given to an asset as it is created
 *
 * Creating an asset with a custodian (the asset form, `createAsset`, and the
 * CSV import's chunk writer) writes the `Custody` row in the same statement as
 * the asset. Assigning custody later writes two more records, and a created
 * custody needs them too, or a later release logs units coming back that the
 * records never saw leave:
 *
 * - one `CUSTODY_ASSIGNED` activity event per asset, the shape
 *   `bulkCheckOutAssets` (individual) and `checkOutQuantity` (quantity-tracked)
 *   write;
 * - for a quantity-tracked asset, one `CHECKOUT` consumption log for the units
 *   handed out, as `checkOutQuantity` writes. Individual assets have no log.
 *
 * Both writers build these records here, so they stay alike. The logs are
 * rows for `consumptionLog.createMany`, the batch form of
 * `createConsumptionLog`: a hand-out with `stockChange` 0, so the stock ledger
 * is unchanged.
 *
 * @see {@link file://./../asset/service.server.ts} `createAsset`
 * @see {@link file://./../asset-import/chunk-writer.server.ts} the import writer
 */
import { AssetType } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import type { CustodyEventInput } from "~/modules/activity-event/types";

/** One asset created straight into a custodian's custody. */
export type CustodyGivenOnCreate = {
  assetId: string;
  type: AssetType;
  /** The custodian's team member id. */
  teamMemberId: string;
  /** The custodian's user id, when the team member is a registered user. */
  targetUserId?: string | null;
  /**
   * Units the custody row holds (`Custody.quantity`). Read only for a
   * quantity-tracked asset; an individual asset's custody is its one unit.
   */
  quantity: number;
  /**
   * Where a quantity-tracked custody's units come from (`Custody.locationId`),
   * or null when they come from the unplaced units.
   */
  locationId: string | null;
};

/**
 * The activity events and consumption logs for assets created in custody.
 *
 * @param args.organizationId - The workspace the assets were created in
 * @param args.userId - The user who created them, the actor of every record
 * @param args.custodies - One entry per asset created in custody
 * @returns `events` for `recordEvents`, and `checkoutLogs` for
 *   `consumptionLog.createMany`, one per quantity-tracked asset
 */
export function custodyOnCreateRecords({
  organizationId,
  userId,
  custodies,
}: {
  organizationId: string;
  userId: string;
  custodies: CustodyGivenOnCreate[];
}): {
  events: CustodyEventInput[];
  checkoutLogs: Prisma.ConsumptionLogCreateManyInput[];
} {
  const events = custodies.map((custody): CustodyEventInput => {
    const isPool = custody.type === AssetType.QUANTITY_TRACKED;
    return {
      organizationId,
      actorUserId: userId,
      action: "CUSTODY_ASSIGNED",
      entityType: "ASSET",
      entityId: custody.assetId,
      assetId: custody.assetId,
      teamMemberId: custody.teamMemberId,
      targetUserId: custody.targetUserId ?? undefined,
      // Quantity-tracked: the units handed out and where they came from,
      // flagged `viaQuantity` like a custody assigned by quantity.
      ...(isPool && custody.locationId
        ? { locationId: custody.locationId }
        : {}),
      ...(isPool
        ? { meta: { quantity: custody.quantity, viaQuantity: true } }
        : {}),
    };
  });

  const checkoutLogs = custodies
    // `createConsumptionLog` refuses a log of no units; a custody of none
    // hands nothing out, so it gets no log.
    .filter(
      (custody) =>
        custody.type === AssetType.QUANTITY_TRACKED && custody.quantity > 0
    )
    .map(
      (custody): Prisma.ConsumptionLogCreateManyInput => ({
        assetId: custody.assetId,
        category: "CHECKOUT",
        quantity: custody.quantity,
        userId,
        custodianId: custody.teamMemberId,
        locationId: custody.locationId,
        // A hand-out moves no stock: the units stay where they were counted.
        stockChange: 0,
      })
    );

  return { events, checkoutLogs };
}
