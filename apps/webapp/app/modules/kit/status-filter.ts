/**
 * The kit status filter, under the display rule.
 *
 * A kit's status slot follows `kitDisplayState` (`@shelf/labels`): an
 * AVAILABLE kit with an out-of-service member reads "Out of service", while a
 * kit in custody or checked out keeps its status. The filter follows the same
 * rule, as the asset one does:
 *
 * - the filter value AVAILABLE leaves out kits with an out-of-service member;
 * - the pseudo value {@link KIT_OUT_OF_SERVICE_STATUS_FILTER} matches every
 *   kit with an out-of-service member, whatever its status.
 *
 * Client-safe, so the status dropdowns and server code read the same list.
 *
 * @see {@link file://./utils.server.ts} `buildKitStatusWhere`
 * @see {@link file://./../asset/status-filter.ts} the asset twin
 */
import { KitStatus } from "@prisma/client";
import { ASSET_DISPLAY_STATE_LABELS, KIT_STATUS_LABELS } from "@shelf/labels";

/**
 * The status filter value that lists every kit with an out-of-service member.
 * Not a `KitStatus`: it names a state of the kit's members, so it must never
 * reach a `status` comparison.
 */
export const KIT_OUT_OF_SERVICE_STATUS_FILTER = "OUT_OF_SERVICE" as const;

/** A value the kit status filter accepts. */
export type KitStatusFilterValue =
  | KitStatus
  | typeof KIT_OUT_OF_SERVICE_STATUS_FILTER;

/**
 * Every kit status filter value, keyed by itself (the shape `StatusFilter`
 * takes), in the order a dropdown lists them.
 */
export const KIT_STATUS_FILTER_ITEMS: Record<
  KitStatusFilterValue,
  KitStatusFilterValue
> = { ...KitStatus, OUT_OF_SERVICE: KIT_OUT_OF_SERVICE_STATUS_FILTER };

/** The words a kit status filter shows for each value, as the badge says them. */
export const KIT_STATUS_FILTER_LABELS: Record<KitStatusFilterValue, string> = {
  AVAILABLE: KIT_STATUS_LABELS.AVAILABLE,
  IN_CUSTODY: KIT_STATUS_LABELS.IN_CUSTODY,
  CHECKED_OUT: KIT_STATUS_LABELS.CHECKED_OUT,
  OUT_OF_SERVICE: ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE,
};

/**
 * Reads a kit status filter param. Anything that is not a status filter value
 * (`ALL`, an empty param, a value from a stale URL) narrows nothing.
 *
 * @param raw - The `status` param as it arrived
 * @returns The value, or null when the param does not narrow the list
 */
export function parseKitStatusFilterValue(
  raw: string | null | undefined
): KitStatusFilterValue | null {
  return (
    Object.values(KIT_STATUS_FILTER_ITEMS).find((value) => value === raw) ??
    null
  );
}
