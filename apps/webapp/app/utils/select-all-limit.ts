/**
 * Select-all limit
 *
 * "Select all" resolves a list's filter to every matching row, and the bulk
 * action then works on all of them in one transaction. A hand-picked list is
 * already capped at {@link MAX_LIST_ITEMS} by the request schemas; select-all
 * gets the same cap here, so one request never holds a database connection
 * and the locks it took for an unbounded number of rows.
 *
 * Resolve the rows with `take: SELECT_ALL_TAKE` (one more than the cap, so an
 * oversized selection is detectable without counting), then call
 * {@link assertWithinSelectAllLimit} on the result.
 *
 * Actions that are expected to cover a whole workspace skip the cap: starting
 * an audit writes its rows as bulk inserts, and adding assets to one writes
 * them in bounded chunks.
 *
 * @see {@link file://./../modules/asset/bulk-operations-helper.server.ts}
 */
import type { AdditionalData } from "./error";
import { ShelfError } from "./error";
import { MAX_LIST_ITEMS } from "./zod";

/** The most rows one select-all bulk action may resolve. */
export const MAX_SELECT_ALL_ITEMS = MAX_LIST_ITEMS;

/** `take` for a select-all query: one past the cap, so overflow shows. */
export const SELECT_ALL_TAKE = MAX_SELECT_ALL_ITEMS + 1;

/**
 * Refuses a selection larger than {@link MAX_SELECT_ALL_ITEMS}.
 *
 * @param count - How many rows the selection resolved to
 * @param additionalData - Context for the error (organization, action)
 * @throws {ShelfError} 400 when `count` exceeds the cap
 */
export function assertWithinSelectAllLimit(
  count: number,
  additionalData?: AdditionalData
): void {
  if (count <= MAX_SELECT_ALL_ITEMS) return;

  throw new ShelfError({
    cause: null,
    title: "Selection too large",
    message: `This action works on up to ${MAX_SELECT_ALL_ITEMS.toLocaleString(
      "en-US"
    )} items at a time. Narrow the filter so fewer items match, then try again.`,
    additionalData,
    label: "Request validation",
    status: 400,
    shouldBeCaptured: false,
  });
}
