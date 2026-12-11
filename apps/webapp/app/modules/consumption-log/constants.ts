/**
 * Consumption Log Constants
 *
 * Values shared between the code that writes `ConsumptionLog` rows and the
 * code that reads them back into sentences. Kept free of imports so any layer,
 * including the pure email copy builders, can depend on it.
 *
 * @see {@link file://../asset/service.server.ts} - writes the asset-edit note
 * @see {@link file://../../emails/low-stock-copy.ts} - reads it back
 */

/**
 * The note on the ADJUSTMENT row the asset edit form writes when a user changes
 * the quantity field. Readers match on it to say "on the asset edit page"
 * instead of quoting it, so writer and reader must use this one value.
 */
export const ASSET_EDIT_ADJUSTMENT_NOTE = "Quantity adjusted via asset edit";

/**
 * Where-clause fragment for every read that reconciles a booking: what it still
 * has out, still owes, still holds or has left to check in. Spread it into the
 * `where` of each such `ConsumptionLog` query.
 *
 * It skips the logs of a slice removed from its booking. Removing a slice takes
 * its units off the booking, so its returns, losses and check-outs are no
 * longer the booking's to count. Their `bookingAssetId` is cleared by the
 * delete, so without this filter a reader would spread them over the slices
 * still on the booking.
 *
 * History reads (the asset's activity, the stock ledger, reports of movements)
 * keep these logs and must not use it.
 */
export const COUNTS_ON_BOOKING = { removedFromBookingAt: null } as const;
