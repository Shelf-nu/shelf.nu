/**
 * Creation times for assets written in one statement.
 *
 * The background import and "Create assets from stock" both write many assets
 * with one `createMany`, and both want them listed in the order they made
 * them.
 *
 * @see {@link file://../asset-import/chunk-writer.server.ts}
 * @see {@link file://./create-from-stock.server.ts}
 */

import type { ExtendedPrismaClient } from "~/database/db.server";

/**
 * One `createdAt` per asset of a batch, one millisecond apart in batch order.
 *
 * The asset index sorts by `createdAt`, and a single `createMany` would give
 * every asset of the batch the same `now()`, leaving the `id` tiebreaker
 * (random) to decide their order. Distinct stamps keep the assets in batch
 * order, so they line up with their sequential ids. The index lists the newest
 * first, so the last asset of a batch is on top. The first stamp is after the
 * newest asset of the workspace, which keeps each batch after the one before
 * it however fast they are written.
 *
 * @param organizationId - Workspace the assets are written to
 * @param count - Number of assets in the batch
 * @param tx - The transaction that writes them
 * @returns `count` ascending dates
 */
export async function getCreatedAtStamps(
  organizationId: string,
  count: number,
  tx: Pick<ExtendedPrismaClient, "asset">
): Promise<Date[]> {
  const { _max } = await tx.asset.aggregate({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: archived assets keep their createdAt and still sort in the archived view, so the newest stamp counts across both sides
    where: { organizationId },
    _max: { createdAt: true },
  });
  const newest = _max.createdAt?.getTime() ?? 0;
  const start = Math.max(Date.now(), newest + 1);
  return Array.from({ length: count }, (_, index) => new Date(start + index));
}
