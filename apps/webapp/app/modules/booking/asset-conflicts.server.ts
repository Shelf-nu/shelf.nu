/**
 * Asset-level booking conflicts, read under the asset row locks.
 *
 * An individually tracked asset is one unit, so only one booking can hold it
 * over a window. This module finds which assets another booking holds: for the
 * booking writes that take assets, and for the kit edit that puts a new member
 * on the kit's bookings.
 *
 * @see {@link file://./kit-conflicts.server.ts} the same question for whole kits
 * @see {@link file://./helpers.ts} `hasAssetBookingConflicts`, the decision rule
 * @see {@link file://./utils.server.ts} `createBookingConflictConditions`, the window
 */
import type { Asset, Booking } from "@prisma/client";
import { ACTIVE_BOOKING_STATUSES } from "@shelf/quantity-control";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { hasAssetBookingConflicts } from "./helpers";
import { createBookingConflictConditions } from "./utils.server";

/** An asset another booking holds, named for the error the caller shows. */
export type HeldAsset = { id: string; title: string };

/**
 * The individually tracked assets among `assetIds` that another booking holds
 * over the window, read inside the caller's transaction.
 *
 * Call it once the transaction has locked those asset rows. A conflict read
 * taken before the lock is not enough on its own: two bookings taking the
 * same asset both pass it, then wait for the same row. Read under the lock,
 * the second sees what the first one committed.
 *
 * Quantity-tracked assets never count as held here: their units are judged by
 * the pool guard, and a kit made of them by the kit conflict rule. Archived
 * assets are left out: each caller has its own rule for them.
 *
 * @param tx - The caller's transaction, holding the asset row locks
 * @param args.assetIds - The assets to judge
 * @param args.bookingId - The booking taking them; its own slices never conflict
 * @param args.organizationId - Its workspace
 * @param args.from - The window's start
 * @param args.to - The window's end
 * @returns The held assets, by title
 */
export async function findAssetsBookedElsewhere(
  tx: Pick<ExtendedPrismaClient, "asset">,
  {
    assetIds,
    bookingId,
    organizationId,
    from,
    to,
  }: {
    assetIds: Asset["id"][];
    bookingId: Booking["id"];
    organizationId: Booking["organizationId"];
    from: Date;
    to: Date;
  }
): Promise<HeldAsset[]> {
  const assets = await tx.asset.findMany({
    where: { id: { in: assetIds }, organizationId, archivedAt: null },
    select: {
      id: true,
      title: true,
      status: true,
      // why: `hasAssetBookingConflicts` exempts QUANTITY_TRACKED assets only
      // when it can see the type. Without it, a pool another booking holds a
      // few units of reads as booked.
      type: true,
      bookingAssets: {
        ...createBookingConflictConditions({
          currentBookingId: bookingId,
          fromDate: from,
          toDate: to,
        }),
        select: { booking: { select: { id: true, status: true } } },
      },
    },
    orderBy: { title: "asc" },
  });

  return assets.filter((asset) => hasAssetBookingConflicts(asset, bookingId));
}

/**
 * The same question for assets joining several bookings at once, as a new kit
 * member joins every booking that holds the kit.
 *
 * Only bookings that hold their items (Reserved, Ongoing, Overdue) are judged,
 * each over its own dates. A draft holds nothing yet: reserving it is what
 * gets refused.
 *
 * @param tx - The caller's transaction, holding the asset row locks
 * @param args.assetIds - The assets joining the bookings
 * @param args.bookingIds - The bookings they would join, drafts included
 * @param args.organizationId - The workspace of both
 * @returns The held assets by the id of the booking that cannot take them. A
 *   booking that can take them all is not in the map.
 */
export async function findAssetsHeldAgainstBookings(
  tx: Pick<ExtendedPrismaClient, "asset" | "booking">,
  {
    assetIds,
    bookingIds,
    organizationId,
  }: {
    assetIds: Asset["id"][];
    bookingIds: Booking["id"][];
    organizationId: Booking["organizationId"];
  }
): Promise<Map<Booking["id"], HeldAsset[]>> {
  const heldByBookingId = new Map<Booking["id"], HeldAsset[]>();
  if (assetIds.length === 0 || bookingIds.length === 0) return heldByBookingId;

  const bookings = await tx.booking.findMany({
    where: {
      id: { in: bookingIds },
      organizationId,
      status: { in: [...ACTIVE_BOOKING_STATUSES] },
    },
    select: { id: true, from: true, to: true },
  });
  // Sequential: an interactive transaction runs on a single connection.
  for (const { id, from, to } of bookings) {
    if (!from || !to) continue;
    const held = await findAssetsBookedElsewhere(tx, {
      assetIds,
      bookingId: id,
      organizationId,
      from,
      to,
    });
    if (held.length > 0) heldByBookingId.set(id, held);
  }
  return heldByBookingId;
}
