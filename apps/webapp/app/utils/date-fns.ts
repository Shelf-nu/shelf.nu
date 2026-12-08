import { format, formatISO, parseISO } from "date-fns";
import { fromZonedTime, toZonedTime } from "date-fns-tz";
import { DateTime } from "luxon";
import { formatDate, type ResolvedFormatPrefs } from "~/utils/date-format";

export function getDifferenceInSeconds(
  dateLeft: Date,
  dateRight: Date
): number {
  const millisecondsDifference = Math.abs(
    dateLeft.getTime() - dateRight.getTime()
  );
  const secondsDifference = millisecondsDifference / 1000;
  return secondsDifference;
}

/**
 * Renders an instant as the wall-clock wire string a datetime-local input takes.
 *
 * `timeZone` is REQUIRED and must be the acting user's RESOLVED preference zone
 * — the same zone the field displays in and the server parses submissions in.
 * This previously converted with `getTimezoneOffset()`, i.e. the DEVICE zone, so
 * any user whose preference differed from their device got a seed offset by the
 * difference between the two. Making the parameter required turns that mistake
 * into a compile error rather than a silently wrong default.
 *
 * @param date - The instant to render.
 * @param timeZone - IANA zone the wall clock should be read in.
 * @returns `YYYY-MM-DDTHH:mm:ss` in `timeZone`. The shared `DateTimePicker`
 *   normalises this to the minute-precision `DATE_TIME_FORMAT` on submit.
 */
export const dateForDateTimeInputValue = (date: Date, timeZone: string) =>
  DateTime.fromJSDate(date).setZone(timeZone).toFormat("yyyy-MM-dd'T'HH:mm:ss");

/**
 * Splits the time left until `target` into whole hours and leftover minutes.
 *
 * A leftover of 58 or 59 minutes carries into the next hour, so a reminder
 * that runs a minute or two late still reads "1 hour". A `target` already
 * passed has no time left and returns zero for both.
 *
 * Display only: decide scheduling on the raw milliseconds, never on these
 * rounded values.
 *
 * @param target - The instant being counted down to.
 * @param now - The instant counted from.
 * @returns Whole hours and the minutes (0 to 57) left over.
 */
export function calcTimeDifference(
  target: Date,
  now: Date
): { hours: number; minutes: number } {
  const msLeft = Math.max(0, target.getTime() - now.getTime());
  const totalMinutes = Math.floor(msLeft / (1000 * 60));

  let hours = Math.floor(totalMinutes / 60);
  let minutes = totalMinutes % 60;

  if (minutes >= 58) {
    hours++;
    minutes = 0;
  }

  return { hours, minutes };
}

/**
 * When `target` is due, for reminder emails and pushes: "in 2 hours",
 * "in 30 minutes", or "now" once less than a minute is left or the time has
 * passed. Reads as the end of "Your booking is due for checkout ...".
 *
 * @param target - The instant being counted down to.
 * @param now - The instant counted from.
 */
export function formatTimeUntil(target: Date, now: Date): string {
  const { hours, minutes } = calcTimeDifference(target, now);

  if (hours > 0) {
    return `in ${hours} hour${hours > 1 ? "s" : ""}`;
  }
  if (minutes > 0) {
    return `in ${minutes} minute${minutes > 1 ? "s" : ""}`;
  }
  return "now";
}

/**
 * Formats a Date as a UTC iCalendar datetime string with Z suffix.
 * Output: YYYYMMDDTHHmmssZ (e.g. 20260305T191200Z)
 */
export function formatDateForICal(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const year = date.getUTCFullYear();
  const month = pad(date.getUTCMonth() + 1);
  const day = pad(date.getUTCDate());
  const hour = pad(date.getUTCHours());
  const minute = pad(date.getUTCMinutes());
  const second = pad(date.getUTCSeconds());
  return `${year}${month}${day}T${hour}${minute}${second}Z`;
}

export function getWeekNumber(currentDate: Date) {
  const start = new Date(currentDate.getFullYear(), 0, 1);
  const diff = currentDate.getTime() - start.getTime();
  const oneDay = 1000 * 60 * 60 * 24;
  const day = Math.floor(diff / oneDay);
  const week = Math.ceil((day - currentDate.getDay() + 1) / 7);
  return week;
}

/**
 * Compute the 7-day range that contains `currentDate` and return the two
 * endpoints formatted (day + long month) in the user's configured order. The
 * week's first day is driven by `prefs.weekStartsOn` (0 = Sunday, 1 = Monday,
 * 6 = Saturday) so the range matches the calendar's configured week start.
 *
 * @param currentDate - Any date within the target week
 * @param prefs - Resolved user format prefs (drives week start + endpoint formatting)
 * @returns `[startLabel, endLabel]`
 */
export function getWeekStartingAndEndingDates(
  currentDate: Date,
  prefs: ResolvedFormatPrefs
) {
  // Get the day of the week as a number (0 for Sunday, 1 for Monday, etc.)
  const day = currentDate.getDay();
  // Days elapsed since the configured week start (weekStartsOn: 0|1|6).
  const diffToStart = (day - prefs.weekStartsOn + 7) % 7;

  // Calculate the start of the week
  const start = new Date(currentDate);
  start.setDate(currentDate.getDate() - diffToStart);

  // Calculate the end of the week
  const end = new Date(currentDate);
  end.setDate(start.getDate() + 6);

  // Format the endpoints per the user's prefs (absolute, no tz conversion)
  const options = { day: "numeric", month: "long" } as const;
  const startStr = formatDate(start, prefs, { ...options, localeOnly: true });
  const endStr = formatDate(end, prefs, { ...options, localeOnly: true });

  return [startStr, endStr];
}

/**
 * Type guard that checks if a value is a valid date string.
 * Used to validate and narrow types in TypeScript for date-related operations.
 *
 * @param value - Any value that needs to be checked for date string validity
 * @returns {boolean} True if the value is both a string and can be parsed into a valid date,
 *                    False if either the value is not a string or cannot be parsed into a valid date
 *
 * @example
 * isDateString("2024-01-01") // returns true
 * isDateString("invalid-date") // returns false
 * isDateString(123) // returns false
 *
 * @remarks
 * - Uses date-fns parseISO for date parsing which expects ISO 8601 format
 * - The function serves as a TypeScript type guard, helping narrow types in conditional blocks
 * - Returns false for any non-string input, even if it could theoretically represent a date
 * - Checks both string type and date validity to ensure complete validation
 */
export function isDateString(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const date = parseISO(value);
  return !isNaN(date.getTime());
}

/**
 * Converts a date string to UTC while preserving the local date components.
 * Handles timezone conversions to ensure consistent date storage and display.
 *
 * @param dateString - The date string to be converted (expected in ISO 8601 format)
 * @param timeZone - The source timezone for the conversion (e.g., "America/New_York")
 * @returns {string} A date string in 'yyyy-MM-dd' format, adjusted to UTC
 *
 * @example
 * adjustDateToUTC("2024-01-01", "America/New_York") // returns the UTC equivalent
 *
 * @remarks
 * - Uses date-fns-tz for timezone operations ensuring accurate conversions
 * - The returned date maintains the same calendar date in the local timezone
 * - Returns formatted string without time components to maintain date-only precision
 * - Assumes input dateString is valid - should be validated before calling this function
 *
 * @throws
 * - May throw if dateString is invalid and cannot be parsed
 * - May throw if timeZone string is invalid
 *
 * @see
 * - isDateString() for input validation
 * - date-fns-tz documentation for timezone handling details
 */
export function adjustDateToUTC(dateString: string, timeZone: string): string {
  const zonedDate = toZonedTime(parseISO(dateString), timeZone);
  const utcDate = fromZonedTime(zonedDate, timeZone);
  return format(utcDate, "yyyy-MM-dd");
}

/**
 * Converts a UTC date string to the user's local timezone for display.
 * This ensures dates are shown correctly in the user's local context.
 *
 * @param dateString - The UTC date string from the database
 * @param timeZone - The user's timezone (e.g., "America/New_York")
 * @returns {string} A date string in 'yyyy-MM-dd' format, adjusted to user timezone
 *
 * @example
 * adjustDateToUserTimezone("2024-01-01", "America/New_York") // returns local equivalent
 */
export function adjustDateToUserTimezone(
  dateString: string,
  timeZone: string
): string {
  // If the date string is empty or not a valid date format, return empty string
  if (!dateString || !isDateString(dateString)) {
    return "";
  }

  try {
    const date = toZonedTime(parseISO(dateString), timeZone);
    return format(date, "yyyy-MM-dd");
  } catch {
    return "";
  }
}

/**
 * Converts a UTC date (string or Date) to the user's local timezone as an ISO 8601 string.
 *
 * @param dateInput - The UTC date string or Date object
 * @param timeZone - The user's timezone (e.g., "America/New_York")
 * @returns {string} ISO 8601 string adjusted to the user's timezone (e.g. "2025-06-16T03:41:00-04:00")
 */
export function toIsoDateTimeToUserTimezone(
  dateInput: string | Date,
  timeZone: string
): string {
  if (!dateInput) return "";

  try {
    const date =
      typeof dateInput === "string" ? parseISO(dateInput) : dateInput;

    const zonedDate = toZonedTime(date, timeZone);

    // Return ISO 8601 string with timezone offset
    return formatISO(zonedDate, { representation: "complete" });
  } catch {
    return "";
  }
}

/**
 * Gets today's date in the user's timezone, formatted as YYYY-MM-DD.
 * Useful for setting minimum dates and default values.
 *
 * @param timeZone - The user's timezone
 * @returns {string} Today's date in YYYY-MM-DD format
 */
export function getTodayInUserTimezone(timeZone: string): string {
  try {
    const now = new Date();
    const zonedDate = toZonedTime(now, timeZone);
    return format(zonedDate, "yyyy-MM-dd");
  } catch {
    // Fallback to local date if timezone conversion fails
    return format(new Date(), "yyyy-MM-dd");
  }
}

/**
 * Converts a UTC time string to the user's local timezone for display.
 * This ensures time strings are shown correctly in the user's local context.
 *
 * @param utcTimeString - The UTC time string from the database (e.g., "07:15")
 * @param timeZone - The user's timezone (e.g., "America/New_York")
 * @returns {string} A time string in 'HH:mm' format, adjusted to user timezone
 *
 * @example
 * adjustTimeToUserTimezone("07:15", "America/New_York") // returns local equivalent like "03:15"
 */
export function adjustTimeToUserTimezone(
  utcTimeString: string,
  timeZone: string
): string {
  if (!utcTimeString || !utcTimeString.includes(":")) {
    return "";
  }

  try {
    const [hours, minutes] = utcTimeString.split(":").map(Number);

    // Create a UTC date for today with the specified time
    const today = new Date();
    const utcDate = new Date(
      Date.UTC(
        today.getUTCFullYear(),
        today.getUTCMonth(),
        today.getUTCDate(),
        hours,
        minutes
      )
    );

    // Convert to user's timezone
    const localDate = toZonedTime(utcDate, timeZone);
    return format(localDate, "HH:mm");
  } catch {
    return "";
  }
}
