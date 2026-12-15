/**
 * Booking description length rule
 *
 * The one place that decides how long a booking description may be and how its
 * length is counted. Every write path (the booking forms on the web and the
 * mobile API) and the on-screen counter read from here.
 *
 * Dependency-light (zod only) so both the server and the browser can import it.
 *
 * @see {@link file://./../components/booking/forms/fields/description.tsx}
 * @see {@link file://./../components/booking/forms/forms-schema.ts}
 */
import { z } from "zod";
import { BOOKING_DESCRIPTION_MAX_LENGTH } from "./constants";
import { countCharacters } from "./count-characters";

/** The validation message shown when a booking description is over the limit. */
export const BOOKING_DESCRIPTION_TOO_LONG_MESSAGE = `Description must be ${BOOKING_DESCRIPTION_MAX_LENGTH.toLocaleString(
  "en-US"
)} characters or fewer`;

/**
 * Zod rule for a booking description. A line break counts as one character
 * (see `countCharacters`), so the rule agrees with the counter under the field
 * whether the text arrives with "\n" or with a browser's "\r\n".
 */
export const bookingDescriptionSchema = z
  .string()
  .refine((value) => countCharacters(value) <= BOOKING_DESCRIPTION_MAX_LENGTH, {
    message: BOOKING_DESCRIPTION_TOO_LONG_MESSAGE,
  });
