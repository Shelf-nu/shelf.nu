/**
 * `@shelf/quantity-control`: the units one person holds of a pool.
 *
 * A custody list names a person and the assets they hold. For a
 * quantity-tracked asset the figure that list owes its reader is the units
 * THAT person holds (`Custody.quantity`, summed over their rows), never the
 * pool's total (`Asset.quantity`). Both apps read it here so the web tabs and
 * the phone's Custody tab agree.
 *
 * @see {@link file://./format.ts} `formatCountOfTotal`, the "3 of 14 pcs" text
 *   the lists pair this count with.
 */

/**
 * One custody row as either app receives it. The web list carries the
 * holder's account under `custodian.user.id`, the mobile API under
 * `custodian.userId`; both are read.
 */
export type HeldUnitsRow = {
  /** Units this row holds. A row without a count holds none that can be shown. */
  quantity?: number | null;
  custodian?: {
    userId?: string | null;
    user?: { id?: string | null } | null;
  } | null;
};

/**
 * Sums the units a user holds of one asset, over every custody row that is
 * theirs: the ones assigned to them directly and the ones they hold through a
 * kit.
 *
 * @param rows - The asset's custody rows
 * @param userId - The holder's account id
 * @returns The units held, 0 when none of the rows are theirs
 */
export function unitsHeldByUser(
  rows: readonly HeldUnitsRow[] | null | undefined,
  userId: string | null | undefined
): number {
  // `Array.isArray`, not a truthiness check: a list item can carry a single
  // holder object where the rows should be (the web index's booking-derived
  // custody), and iterating that throws. No rows means no custody units.
  if (!Array.isArray(rows) || !userId) return 0;
  let held = 0;
  for (const row of rows) {
    const holderId = row.custodian?.user?.id ?? row.custodian?.userId;
    if (holderId === userId) held += row.quantity ?? 0;
  }
  return held;
}
