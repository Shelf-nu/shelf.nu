/**
 * What a row of the Custody tab says about a quantity-tracked asset: the
 * units the signed-in user holds, out of the pool ("3 of 14 pcs"), and the
 * row's accessibility label that reads it out.
 *
 * Pure, so it runs under Node's test runner: no React Native, Expo or
 * `@/`-aliased imports here.
 *
 * @see {@link file://../app/(tabs)/custody.tsx} the screen that renders this
 */
import {
  formatCountOfTotal,
  unitsHeldByUser,
  type HeldUnitsRow,
} from "@shelf/quantity-control";

/** The fields of a list row the held-units text reads. */
type HeldUnitsItem = {
  /** Absent on a server that predates quantity tracking. */
  type?: string;
  quantity?: number | null;
  unitOfMeasure?: string | null;
  /** Every holder and their units. Absent on an older server. */
  custodyList?: readonly HeldUnitsRow[];
};

/**
 * The units a user holds of a quantity-tracked asset, out of its pool.
 *
 * @param item - The list row
 * @param userId - The signed-in user's id, matched on `custodian.userId`
 * @returns "3 of 14 pcs", or `null` for an individual asset, for a row the
 *   user holds no units of, and when the server sent no holders list
 */
export function heldUnitsText(
  item: HeldUnitsItem,
  userId: string | null | undefined
): string | null {
  if (item.type !== "QUANTITY_TRACKED") return null;
  const held = unitsHeldByUser(item.custodyList, userId);
  if (held <= 0) return null;
  return formatCountOfTotal({
    count: held,
    total: item.quantity,
    unitOfMeasure: item.unitOfMeasure,
  });
}

/**
 * The accessibility label of a Custody tab row: the title, its status, the
 * units held when there are any, then the category and the location.
 *
 * @param args.title - The asset's title
 * @param args.statusText - The status as the row's badge words it
 * @param args.heldText - From {@link heldUnitsText}
 * @param args.categoryName - The asset's category, when it has one
 * @param args.locationName - The asset's location, when it has one
 * @returns For example "Gloves, In custody, you hold 3 of 14 pcs, Safety, Store"
 */
export function custodyRowLabel({
  title,
  statusText,
  heldText,
  categoryName,
  locationName,
}: {
  title: string;
  statusText: string;
  heldText: string | null;
  categoryName?: string | null;
  locationName?: string | null;
}): string {
  return [
    title,
    statusText,
    heldText ? `you hold ${heldText}` : null,
    categoryName,
    locationName,
  ]
    .filter(Boolean)
    .join(", ");
}
