/**
 * Create assets from stock: the rules both the dialog and the service read.
 *
 * Kept free of server imports so the route's dialog can use them.
 *
 * @see {@link file://./create-from-stock.server.ts}
 */

import { formatUnitCount } from "@shelf/quantity-control";
import type { CustodySourceOption } from "./custody-source";

/** The most assets one "Create assets from stock" request may create. */
export const MAX_ASSETS_FROM_STOCK = 25;

/** The shortest name a new asset may have, as in the asset form. */
export const MIN_ASSET_NAME_LENGTH = 2;

/** The number the first of several assets gets when none is typed. */
export const DEFAULT_START_NUMBER = 1;

/** The highest number the first of several assets may start at. */
export const MAX_START_NUMBER = 999_999;

/** A place the units can come from, with what bookings plan to take there. */
export type AssetsFromStockSource = CustodySourceOption & {
  /**
   * The most units bookings plan from there at any one time from now on,
   * units already out included. The sum over all bookings can be higher.
   */
  planned: number;
};

/**
 * The names of `count` new assets: the typed name for one, the name with
 * consecutive numbers appended for several. The first number is the caller's:
 * nothing looks up which names are in use, so a second batch continues the
 * first one's names only when it passes the next number itself.
 *
 * @param title - The name typed in the dialog
 * @param count - How many assets are made
 * @param startNumber - The number after the first name when there are several
 * @returns One name per asset, in order
 */
export function assetsFromStockTitles(
  title: string,
  count: number,
  startNumber: number = DEFAULT_START_NUMBER
) {
  const name = title.trim();
  if (count === 1) return [name];
  return Array.from({ length: count }, (_, i) => `${name} ${startNumber + i}`);
}

/**
 * The most assets the dialog offers: the smaller of the pool's free units,
 * what the chosen source has left, and {@link MAX_ASSETS_FROM_STOCK}. Zero
 * when nothing can be taken. The submit checks the same holds under the lock.
 *
 * @param free - Units no custody, kit or reservation holds
 * @param sourceLeft - Units the chosen source has left, 0 with no source
 */
export function assetsFromStockMax(free: number, sourceLeft: number) {
  return Math.max(0, Math.min(free, sourceLeft, MAX_ASSETS_FROM_STOCK));
}

/**
 * Why no asset can be created from this stock right now, or null when at
 * least one can.
 *
 * @param args.total - The pool's units
 * @param args.free - Units no custody, kit or reservation holds
 * @param args.source - The chosen source, null when the pool has none or the
 *   chosen one is no longer a source of this pool
 * @param args.lostSource - The name of a chosen source the pool no longer has
 * @param args.unitLabel - The pool's unit ("pcs", "units")
 * @returns The sentence the dialog shows, or null
 */
export function assetsFromStockBlockedReason({
  total,
  free,
  source,
  lostSource,
  unitLabel,
}: {
  total: number;
  free: number;
  source: Pick<CustodySourceOption, "label" | "left"> | null;
  lostSource?: string | null;
  unitLabel: string;
}): string | null {
  if (assetsFromStockMax(free, source?.left ?? 0) > 0) return null;
  if (total < 1) {
    return `This stock has no ${unitLabel}. Add some with Adjust quantity first.`;
  }
  if (free < 1) {
    return `No ${unitLabel} are free: every unit is in custody, in a kit or reserved by a booking.`;
  }
  if (!source) {
    const choose = "Choose where the units come from.";
    return lostSource
      ? `${lostSource} has no ${unitLabel} of this stock left. ${choose}`
      : choose;
  }
  return `${source.label} has no free ${unitLabel} left.`;
}

/**
 * The warning shown before taking units that bookings plan to take from the
 * same place. It never blocks the submit: bookings hold units of the pool as a
 * whole, which the free units account for, and a booking left with too few at
 * one place is flagged "Short at".
 *
 * @param args.source - The chosen source
 * @param args.count - How many units are about to be taken from it
 * @param args.unitLabel - The pool's unit ("pcs", "units")
 * @returns The warning, or null when what stays covers every booking's plan
 */
export function plannedUnitsWarning({
  source,
  count,
  unitLabel,
}: {
  source: Pick<
    AssetsFromStockSource,
    "label" | "placed" | "inCustody" | "left" | "planned"
  >;
  count: number;
  unitLabel: string;
}): string | null {
  // A count the submit refuses has its own message.
  if (!Number.isInteger(count) || count < 1 || count > source.left) return null;
  // Units out on a booking still count as placed, and `planned` counts them.
  const remaining = source.placed - source.inCustody - count;
  if (remaining >= source.planned) return null;
  return (
    `Bookings plan up to ${formatUnitCount(source.planned, unitLabel)} from ` +
    `${source.label} at one time. Taking ${count} leaves ${Math.max(
      0,
      remaining
    )} for them, so a booking may show "Short at ${source.label}".`
  );
}
