/**
 * Booking description length rule on the phone: the limit, when a description
 * stops a save, and the message for one that is too long.
 *
 * MIRROR of `BOOKING_DESCRIPTION_MAX_LENGTH` in
 * `apps/webapp/app/utils/constants.ts` and of
 * `BOOKING_DESCRIPTION_TOO_LONG_MESSAGE` and `bookingDescriptionSchema` in
 * `apps/webapp/app/utils/booking-description.ts`. Cosmetic only: the mobile API
 * (`/api/mobile/bookings/create` and `/api/mobile/bookings/update`) enforces
 * the limit on a server that has the rule, and answers a longer description
 * with HTTP 400 and this same message. A server without the rule stores any
 * length, so a stored description over the limit does not block a save that
 * leaves it alone.
 * Extraction target: a pure `packages/*` limits module (none yet).
 *
 * This module must stay free of React Native, Expo and `@/` imports: its test
 * runs under Node's test runner.
 *
 * @see ./booking-description.test.ts
 */
import { countCharacters } from "./asset-description";

/** Max number of characters a booking description can contain. */
export const BOOKING_DESCRIPTION_MAX_LENGTH = 5000;

/** The validation message shown when a description is over the limit. */
export const BOOKING_DESCRIPTION_TOO_LONG_MESSAGE = `Description must be ${BOOKING_DESCRIPTION_MAX_LENGTH.toLocaleString(
  "en-US"
)} characters or fewer`;

/**
 * Whether a description must stop the save for being longer than
 * {@link BOOKING_DESCRIPTION_MAX_LENGTH}. A line break counts once.
 *
 * @param text - The description text, before any trimming
 * @param stored - The description the booking already has, when editing one
 * @returns True when the text is over the limit and differs from `stored`
 */
export function isBookingDescriptionTooLong(
  text: string,
  stored = ""
): boolean {
  return (
    text !== stored && countCharacters(text) > BOOKING_DESCRIPTION_MAX_LENGTH
  );
}
