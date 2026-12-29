/**
 * A model's late units, for the book-by-model picker.
 *
 * A reservation is a plan, so a unit still out on a booking whose end has
 * passed counts as available for a later window. The server sends how many of
 * a model's available units are such units as `notReturned`; the picker says
 * so on the row, so "3 of 3 available" does not read as "3 on the shelf".
 *
 * The late bookings arrive named only for a member who sees every booking.
 * Everyone else gets the count, and this module shows whatever it is given.
 *
 * The wording and the "needed" rule come from `@shelf/labels`, which the web
 * note reads too. Display only: the server decides what can be reserved.
 *
 * This module must stay free of React Native, Expo and `@/` imports: its test
 * runs under Node's test runner.
 *
 * @see ./model-units-not-returned.test.ts
 * @see {@link file://./../app/(tabs)/bookings/add-assets.tsx} the consumer
 */
import {
  reservationNeedsLateUnits,
  unitsNotReturnedLabel,
  unitsNotReturnedSentence,
} from "@shelf/labels";

/** The fields of a picker model this module reads. */
type ModelWithLateUnits = {
  /** Units free for the booking's window, late ones included. */
  available: number;
  /** Units the booking holds by name outside custody. Missing counts as 0. */
  namedNotInCustody?: number;
  /**
   * The model's late units. Absent from a server that predates the field,
   * and then read as none.
   */
  notReturned?: {
    count: number;
    bookings: { id: string; name: string; units: number }[];
  };
};

/** The booking's own reservation of the model, when it has one. */
type OwnReservation = {
  quantity: number;
  fulfilledQuantity: number;
};

/** What the picker shows for a model with late units. */
export type ModelLateUnitsNote = {
  /** The short form for the row: "1 not returned yet". */
  label: string;
  /** The full explanation, naming the late bookings when they were sent. */
  sentence: string;
  /**
   * Whether the booking's reservation takes more of the pool than the units
   * that are back. The row turns amber when it does. Never true for a model
   * the booking does not reserve.
   */
  needed: boolean;
};

/**
 * Builds the late-units note for one picker row.
 *
 * @param model - The model as the picker endpoint sent it
 * @param reservation - This booking's reservation of the model, if any
 * @returns The note, or `null` when none of the available units is late
 */
export function modelLateUnitsNote(
  model: ModelWithLateUnits,
  reservation?: OwnReservation
): ModelLateUnitsNote | null {
  const late = model.notReturned;
  if (!late || late.count <= 0) return null;

  // A model the booking does not reserve depends on nothing yet. With a
  // reservation, the booking takes from the pool the units it holds by name
  // (assigned ones are among them) plus the reservation's unassigned ones.
  const needed =
    reservation !== undefined &&
    reservationNeedsLateUnits({
      available: model.available,
      lateUnits: late.count,
      footprint:
        Math.max(0, model.namedNotInCustody ?? 0) +
        Math.max(0, reservation.quantity - reservation.fulfilledQuantity),
    });

  return {
    label: unitsNotReturnedLabel(late.count),
    sentence: unitsNotReturnedSentence({
      count: late.count,
      bookingNames: late.bookings.map((booking) => booking.name),
      needed,
    }),
    needed,
  };
}
