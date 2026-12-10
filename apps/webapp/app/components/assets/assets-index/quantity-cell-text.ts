/**
 * Quantity cell text for the simple asset list.
 *
 * The same list serves two readers. On the asset index a row is an asset, so
 * the cell shows the workspace stock (`Asset.quantity`). On a person's Assets
 * tab (`/me/assets`, a team member's profile) a row is something that person
 * holds, so the cell shows the units they hold out of the pool: "3 of 14 pcs".
 *
 * @see {@link file://./assets-list.tsx} the cell that renders this
 * @see {@link file://../../../hooks/use-is-user-assets-page.ts} which pages
 *   name a holder
 */
import {
  formatCountOfTotal,
  unitsHeldByUser,
  type HeldUnitsRow,
} from "@shelf/quantity-control";

/**
 * Text for a quantity-tracked asset's Quantity cell.
 *
 * @param args.quantity - The pool's total (`Asset.quantity`)
 * @param args.unitOfMeasure - The pool's unit, when it has one
 * @param args.custody - The asset's custody rows
 * @param args.holderUserId - The person whose Assets tab this is; absent on
 *   the asset index
 * @returns "3 of 14 pcs" when the holder has units of the pool, otherwise the
 *   total, "14 pcs"
 */
export function resolveQuantityCellText({
  quantity,
  unitOfMeasure,
  custody,
  holderUserId,
}: {
  quantity: number;
  unitOfMeasure: string | null | undefined;
  custody: readonly HeldUnitsRow[] | null | undefined;
  holderUserId?: string | null;
}): string {
  const held = unitsHeldByUser(custody, holderUserId);
  if (held > 0) {
    return formatCountOfTotal({ count: held, total: quantity, unitOfMeasure });
  }
  const unit = unitOfMeasure?.trim();
  return unit ? `${quantity} ${unit}` : `${quantity}`;
}
