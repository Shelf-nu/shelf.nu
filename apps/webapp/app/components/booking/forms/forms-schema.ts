import type { BookingSettings } from "@prisma/client";
import { BookingStatus } from "@prisma/client";
import { BOOKING_RESERVE_BLOCKED_LABELS } from "@shelf/labels";
import { addHours, differenceInHours } from "date-fns";
import { DateTime } from "luxon";
import { z } from "zod";
import type { WorkingHoursData } from "~/modules/working-hours/types";
import {
  calculateBusinessHoursDuration,
  getOverrideDateKey,
  normalizeWorkingHoursForValidation,
} from "~/modules/working-hours/utils";
import { bookingDescriptionSchema } from "~/utils/booking-description";
import type { ResolvedFormatPrefs } from "~/utils/date-format";
import { MAX_LIST_ITEMS } from "~/utils/zod";

/**
 * Parses a `datetime-local` wire string (e.g. `"2026-05-01T16:10"`) in the
 * user's timezone using Luxon. The HTML `datetime-local` input emits values
 * without an offset, so `new Date(value)` interprets them in the server's
 * local zone (UTC in production), which silently corrupts validation.
 *
 * Returns a Zod string schema whose `.transform()` yields a correct Date.
 *
 * @param timeZone - IANA zone, always the acting user's RESOLVED preference
 *   zone (`ResolvedFormatPrefs.timeZone`, which is non-optional). The `?? "UTC"`
 *   is a defensive backstop for a hand-built prefs object, not a supported path
 *   — see the docblock on {@link BookingFormSchemaParams} for why an implicit
 *   UTC here is dangerous.
 */
function coerceLocalDate(timeZone?: string) {
  const zone = timeZone ?? "UTC";
  // Accept a `datetime-local` wire string (production), a full ISO string
  // (existing call sites), or a Date object (existing unit tests). `fromISO`
  // with a `zone` hint applies the zone only when the string has no offset.
  return z
    .union([z.string().min(1, "Date is required"), z.date()])
    .transform((val, ctx) => {
      if (val instanceof Date) return val;
      const dt = DateTime.fromISO(val, { zone });
      if (!dt.isValid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Invalid date format",
        });
        return z.NEVER;
      }
      return dt.toJSDate();
    });
}

type ValidationResult = { isValid: true } | { isValid: false; message: string };

/**
 * Validates if a datetime falls within working hours.
 *
 * `dateTime` is an absolute instant. To read weekday / time-of-day / calendar
 * date the way the user intended, we must extract components in the user's
 * timezone — otherwise NY 16:00 becomes UTC 20:00 on the server and a valid
 * afternoon booking fails the 9–17 working-hours check.
 *
 * @param dateTime - The booking instant (typically produced by `coerceLocalDate`).
 * @param workingHours - The org's working-hours config.
 * @param timeZone - IANA zone for the booking user. Falls back to server-local
 *   when omitted, preserving the legacy code path for callers that have no zone.
 */
function validateWorkingHours(
  dateTime: Date,
  workingHours: WorkingHoursData,
  timeZone?: string
): ValidationResult {
  // If working hours are disabled, all times are valid
  if (!workingHours.enabled) {
    return { isValid: true };
  }

  // Extract weekday/time/date in the user's zone when known. Luxon's `weekday`
  // is 1=Mon..7=Sun; `% 7` maps it back to JS `getDay()` semantics (0=Sun..6=Sat)
  // which match the `weeklySchedule` keys produced elsewhere in the codebase.
  const local = timeZone
    ? DateTime.fromJSDate(dateTime).setZone(timeZone)
    : DateTime.fromJSDate(dateTime);
  const dayOfWeek = (local.weekday % 7).toString();
  const timeString = local.toFormat("HH:mm");
  const dateString = local.toFormat("yyyy-MM-dd");

  // Check for date-specific overrides first. Overrides are stored as
  // UTC-midnight timestamps that represent an absolute calendar date, so we
  // read their date key from UTC instead of formatting in the runtime's local
  // timezone — otherwise a "4/24 closed" override ends up matching a 4/23
  // booking for any user west of UTC (America/* timezones).
  const override = workingHours.overrides.find(
    (override) => getOverrideDateKey(override.date) === dateString
  );

  if (override) {
    if (!override.isOpen) {
      return {
        isValid: false,
        message: `This date is closed${
          override.reason ? ` (${override.reason})` : ""
        }`,
      };
    }

    // Validate time against override hours (absolute comparison)
    if (override.openTime && override.closeTime) {
      if (timeString < override.openTime || timeString > override.closeTime) {
        return {
          isValid: false,
          message: `Time must be between ${override.openTime} and ${override.closeTime}`,
        };
      }
    }

    return { isValid: true };
  }

  // Check regular weekly schedule
  const daySchedule = workingHours.weeklySchedule[dayOfWeek];

  if (!daySchedule || !daySchedule.isOpen) {
    const dayNames = [
      "Sunday",
      "Monday",
      "Tuesday",
      "Wednesday",
      "Thursday",
      "Friday",
      "Saturday",
    ] as const;
    return {
      isValid: false,
      message: `${dayNames[parseInt(dayOfWeek)]} is not a working day`,
    };
  }

  // Validate time against regular working hours (absolute comparison)
  if (daySchedule.openTime && daySchedule.closeTime) {
    if (
      timeString < daySchedule.openTime ||
      timeString > daySchedule.closeTime
    ) {
      return {
        isValid: false,
        message: `Time must be between ${daySchedule.openTime} and ${daySchedule.closeTime}`,
      };
    }
  }

  return { isValid: true };
}

/**
 * Validates if a date is in the future with buffer time
 */
function validateFutureDate(
  date: Date,
  bufferStartTime: number,
  _timeZone?: string
): ValidationResult {
  // why: `date` is an absolute instant produced by `coerceLocalDate` in the
  // user's zone, so a plain `new Date()` is the correct comparand. Converting
  // `now` through a locale string first would compute it in a different zone
  // and report near-future starts as being in the past.
  const now = new Date();

  // Only apply buffer if bufferStartTime is greater than 0
  const hasBuffer = bufferStartTime > 0;
  const minimumTime = hasBuffer ? addHours(now, bufferStartTime) : now;

  if (date <= minimumTime) {
    if (hasBuffer) {
      return {
        isValid: false,
        message: `Start date must be at least ${bufferStartTime} hour${
          bufferStartTime !== 1 ? "s" : ""
        } from now`,
      };
    } else {
      return { isValid: false, message: "Start date must be in the future" };
    }
  }

  return { isValid: true };
}

/**
 * Why a draft's start date blocks Reserve, or `null` when it does not.
 *
 * Applies the same future-date rule as the start-date field of
 * {@link BookingFormSchema}, so the disabled Reserve button and the server's
 * refusal always agree. A start that has already passed gets the shared
 * {@link BOOKING_RESERVE_BLOCKED_LABELS.START_PASSED} wording; a start still
 * ahead but inside the buffer gets the buffer message.
 *
 * @param params.startDate - The start instant the form would submit
 * @param params.bufferStartTime - The workspace's buffer, in hours
 * @param params.bypassTimeLimits - The caller's `bookings.bypassTimeLimits`;
 *   when true only a start in the past blocks
 * @returns The reason to show on the button, or `null` when the start is fine
 */
export function getReserveStartBlockedReason({
  startDate,
  bufferStartTime,
  bypassTimeLimits = false,
}: {
  startDate: Date;
  bufferStartTime: number;
  bypassTimeLimits?: boolean;
}): string | null {
  // An unparseable date is the field's error to report, not the button's
  if (Number.isNaN(startDate.getTime())) return null;

  const result = validateFutureDate(
    startDate,
    bypassTimeLimits ? 0 : bufferStartTime
  );
  if (result.isValid) return null;

  return startDate <= new Date()
    ? BOOKING_RESERVE_BLOCKED_LABELS.START_PASSED
    : `${result.message}. Move it later to reserve.`;
}

/**
 * The next instant at which {@link getReserveStartBlockedReason} changes its
 * answer for this start, or `null` once nothing is left to change.
 *
 * While the start is clear of the buffer that is the buffer's edge; inside the
 * buffer (or with no buffer, or limits bypassed) it is the start itself, where
 * the reason becomes {@link BOOKING_RESERVE_BLOCKED_LABELS.START_PASSED}. Lets
 * a page that stays open re-render exactly when the Reserve button must
 * change, without polling.
 *
 * @param params - Same inputs as {@link getReserveStartBlockedReason}
 * @returns The next boundary, or `null` when the start has passed or is invalid
 */
export function getReserveStartBoundary({
  startDate,
  bufferStartTime,
  bypassTimeLimits = false,
}: {
  startDate: Date;
  bufferStartTime: number;
  bypassTimeLimits?: boolean;
}): Date | null {
  const now = new Date();
  if (Number.isNaN(startDate.getTime()) || startDate <= now) return null;

  const buffer = bypassTimeLimits ? 0 : bufferStartTime;
  const bufferEdge = addHours(startDate, -buffer);
  return buffer > 0 && bufferEdge > now ? bufferEdge : startDate;
}

interface BookingFormSchemaParams {
  /**
   * The acting user's fully-resolved formatting preferences. Only `timeZone` is
   * read, but the whole object is taken deliberately — see below.
   *
   * REQUIRED, and typed as `ResolvedFormatPrefs` rather than a bare zone string
   * or a browser-hints object, because both weaker shapes give wrong answers:
   *
   * 1. OMITTING the zone. `coerceLocalDate` falls back to UTC, so every typed
   *    wall-clock time is read as UTC. For a user west of UTC that makes
   *    near-future starts look like the past, and "Start date must be in the
   *    future" blocks them for the length of their UTC offset (5 hours in US
   *    Central, 7 in US Pacific). Keep this parameter required.
   *
   * 2. Passing the BROWSER hint zone instead of the preference zone. Date
   *    DISPLAY resolves through `resolveFormatPrefs`, where a stored user
   *    preference WINS over the browser hint. Validating in the hint zone while
   *    displaying and storing in the preference zone makes the form reject
   *    times the server would accept (and vice-versa) for any user who set an
   *    explicit timezone.
   *
   * `ResolvedFormatPrefs` closes (2) structurally: a `ClientHint` is only
   * `{ locale, timeZone }`, so it does not satisfy this type and passing raw
   * hints is a compile error rather than a silent wrong answer.
   *
   * Build it from `useFormatPrefs()` on the client, or
   * `resolveUserFormatPrefsById(userId, getClientHint(request))` on the server.
   */
  prefs: ResolvedFormatPrefs;
  action: "new" | "save" | "reserve";
  status?: BookingStatus;
  workingHours: any; // Accept any type, normalize internally
  bookingSettings: {
    bufferStartTime: number; // Required buffer parameter
    tagsRequired: boolean; // Whether tags are required for bookings
    maxBookingLength: number | null; // Maximum booking length in hours
    maxBookingLengthSkipClosedDays: boolean; // Whether to skip closed days in max booking length calculation
  };
  /**
   * When true, buffer-start and maximum-length restrictions are skipped:
   * `bookings.bypassTimeLimits` of the caller's policy. Working-hours
   * restrictions still apply.
   */
  bypassTimeLimits?: boolean;
}

/**
 * Parameters for the date-only booking validators.
 *
 * Reuses the exact field types from {@link BookingFormSchemaParams} (via
 * `Pick`) so every caller that validates booking dates — the new-booking form
 * and the duplicate dialog — shares identical inputs and therefore identical
 * rules. `bookingSettings.tagsRequired` rides along but is irrelevant to the
 * date logic, which only reads buffer/max-length settings.
 */
export type BookingDateSchemaParams = Pick<
  BookingFormSchemaParams,
  "prefs" | "workingHours" | "bookingSettings" | "bypassTimeLimits"
>;

/**
 * Builds the three Zod pieces that validate a booking's start/end dates:
 * the per-field start schema, the per-field end schema, and the cross-field
 * `superRefine` that compares the two and enforces max booking length.
 *
 * This is the single source of truth for booking date validation. Both
 * {@link BookingFormSchema} and {@link DuplicateBookingSchema} consume it so
 * the duplicate dialog validates dates with exactly the same rules — same Zod
 * issue codes, messages, and error paths — as the new-booking form.
 *
 * When `bypassTimeLimits` is set, the buffer-start and max-length
 * restrictions are bypassed; working-hours restrictions still apply when
 * enabled.
 *
 * @param params - The resolved format prefs, raw working hours, booking
 *   settings, and time-limit bypass flag. See {@link BookingDateSchemaParams}.
 * @returns The `startDateSchema`, `endDateSchema`, and `crossFieldDateValidation`
 *   refinement, ready to compose into a `z.object(...).superRefine(...)`.
 */
function buildBookingDateSchemas({
  prefs,
  workingHours: rawWorkingHours,
  bookingSettings,
  bypassTimeLimits = false,
}: BookingDateSchemaParams) {
  const { bufferStartTime, maxBookingLength, maxBookingLengthSkipClosedDays } =
    bookingSettings;

  // When `bypassTimeLimits` is set, the buffer and max length are skipped.
  // Working hours still restrict the dates when enabled.
  const effectiveBufferStartTime = bypassTimeLimits ? 0 : bufferStartTime;
  const effectiveMaxBookingLength = bypassTimeLimits ? null : maxBookingLength;

  // Transform and validate working hours data
  const workingHours = normalizeWorkingHoursForValidation(rawWorkingHours);

  // Create enhanced date schemas with working hours and buffer validation
  const startDateSchema = coerceLocalDate(prefs.timeZone).superRefine(
    (data, ctx) => {
      // 1. Validate future date with buffer (skipped under `bypassTimeLimits`, where effectiveBufferStartTime is 0)
      const futureValidation = validateFutureDate(
        data,
        effectiveBufferStartTime,
        prefs.timeZone
      );
      if (!futureValidation.isValid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: futureValidation.message,
        });
        return;
      }

      // 2. Validate working hours if available. `prefs.timeZone` is a
      // non-optional resolved zone, so only the working-hours data can be absent.
      if (workingHours) {
        const workingHoursValidation = validateWorkingHours(
          data,
          workingHours,
          prefs.timeZone
        );
        if (!workingHoursValidation.isValid) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: workingHoursValidation.message,
          });
        }
      }
    }
  );

  const endDateSchema = coerceLocalDate(prefs.timeZone).superRefine(
    (data, ctx) => {
      // Only validate working hours for end date (no future date requirement)
      if (workingHours) {
        const validation = validateWorkingHours(
          data,
          workingHours,
          prefs.timeZone
        );
        if (!validation.isValid) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: validation.message,
          });
        }
      }
    }
  );

  const crossFieldDateValidation = (data: any, ctx: z.RefinementCtx) => {
    if (data.endDate && data.startDate && data.endDate <= data.startDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "End date cannot be earlier than start date",
        path: ["endDate"],
      });
    }

    // Validate maximum booking length if configured (skipped under `bypassTimeLimits`, where effectiveMaxBookingLength is null)
    if (effectiveMaxBookingLength && data.endDate && data.startDate) {
      const startDate = new Date(data.startDate);
      const endDate = new Date(data.endDate);

      let durationInHours: number;

      if (maxBookingLengthSkipClosedDays && workingHours?.enabled) {
        // When skipping closed days, calculate only the business hours duration
        durationInHours = calculateBusinessHoursDuration(
          startDate,
          endDate,
          workingHours,
          prefs.timeZone
        );
      } else {
        // Standard calendar hours calculation
        durationInHours = differenceInHours(endDate, startDate);
      }

      if (durationInHours > effectiveMaxBookingLength) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Booking duration cannot exceed ${effectiveMaxBookingLength} hours`,
          path: ["endDate"],
        });
      }
    }
  };

  return { startDateSchema, endDateSchema, crossFieldDateValidation };
}

/**
 * Returns a Zod validation schema for the booking form based on the action and booking status.
 *
 * Validation logic depends on two factors: the booking `status` and the `action` being performed.
 *
 * - Action: "new"
 *   - All fields are updated.
 *
 * - Action: "save"
 *   - If status is "DRAFT":
 *     - All fields are updated.
 *   - If status is "RESERVED", "ONGOING", or "OVERDUE":
 *     - Only `name` and `description` are updated.
 *
 * - Action: "reserve"
 *   - All fields are updated.
 *
 * - Other actions:
 *   - No relevant fields are updated.
 *   - Only base-level validation applies.
 *
 * @param params - The form schema inputs. See {@link BookingFormSchemaParams}.
 * @param params.prefs - The acting user's resolved format prefs; its `timeZone`
 *   is the zone every typed wall-clock date is coerced and validated in.
 * @param params.action - The form action ("new" | "save" | "reserve"); selects
 *   which field set and refinements apply.
 * @param params.status - The current booking status (drives the "save" branch).
 * @param params.workingHours - The org's working-hours config (normalized
 *   internally) used to validate start/end dates.
 * @param params.bookingSettings - Buffer, tag-required, and max-length settings.
 * @param params.bypassTimeLimits - When true, buffer/max-length restrictions
 *   are bypassed (working-hours restrictions still apply).
 * @returns A Zod schema (with cross-field date refinement) for the booking form,
 *   shaped per the given `action`/`status`.
 */
export function BookingFormSchema({
  prefs,
  action,
  status,
  workingHours: rawWorkingHours,
  bookingSettings,
  bypassTimeLimits = false,
}: BookingFormSchemaParams) {
  const { tagsRequired } = bookingSettings;

  // Build the shared start/end date validators so the form validates dates with
  // exactly the same rules as the duplicate dialog (single source of truth).
  const { startDateSchema, endDateSchema, crossFieldDateValidation } =
    buildBookingDateSchemas({
      prefs,
      workingHours: rawWorkingHours,
      bookingSettings,
      bypassTimeLimits,
    });

  // Base schema - let TypeScript infer the complex Zod types
  const baseSchema = z.object({
    name: z.string().min(2, "Name is required"),
    assetIds: z.array(z.string()).max(MAX_LIST_ITEMS).optional(),
    description: bookingDescriptionSchema.optional(),
    custodian: z
      .string()
      .transform((val, ctx) => {
        // The field carries the picker's selection as JSON. An unreadable value
        // is a selection the form cannot use, so it is reported like a missing
        // one; `JSON.parse` would otherwise throw out of the schema and turn a
        // bad submission into a 500.
        try {
          if (val) {
            return JSON.parse(val);
          }
        } catch {
          // Falls through to the issue below.
        }
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Please select a custodian",
        });
        return z.NEVER;
      })
      .pipe(
        z.object({
          id: z.string(),
          name: z.string(),
          userId: z.string().optional().nullable(),
        })
      ),
    startDate: coerceLocalDate(prefs.timeZone).optional(),
    endDate: coerceLocalDate(prefs.timeZone).optional(),
    tags: tagsRequired
      ? z.string().min(1, "At least one tag is required")
      : z.string().optional(),
  });

  // Enhanced schema with date validation
  const fullSchema = baseSchema.extend({
    startDate: startDateSchema,
    endDate: endDateSchema,
  });

  // Schema with ID field for existing bookings
  const fullSchemaWithId = fullSchema.extend({ id: z.string() });

  // Return appropriate schema based on action
  switch (action) {
    case "new": {
      return fullSchema.superRefine(crossFieldDateValidation);
    }

    case "reserve": {
      return fullSchemaWithId.superRefine(crossFieldDateValidation);
    }

    case "save": {
      if (!status) {
        throw new Error("Status is required for save action.");
      }

      switch (status) {
        case BookingStatus.DRAFT: {
          return fullSchemaWithId.superRefine(crossFieldDateValidation);
        }

        case BookingStatus.RESERVED:
        case BookingStatus.ONGOING:
        case BookingStatus.OVERDUE: {
          // Only basic fields can be updated for active bookings
          return baseSchema;
        }

        default: {
          return baseSchema;
        }
      }
    }

    default: {
      return baseSchema;
    }
  }
}

export type BookingFormSchemaType = ReturnType<typeof BookingFormSchema>;

/**
 * Returns a Zod validation schema for the booking "duplicate" dialog.
 *
 * The duplicate dialog renders ONLY the start/end date fields (name, custodian
 * and tags are carried over from the source booking), so this schema validates
 * just those two dates — it does NOT require `name`, `custodian`, or `tags`.
 *
 * Dates are validated with exactly the same rules as the new-booking form: it
 * reuses {@link buildBookingDateSchemas}, so the future-date/buffer check,
 * working-hours check, end-after-start check, and max-booking-length check all
 * produce identical messages and error paths (`startDate` / `endDate`).
 *
 * @param params - The resolved format prefs, raw working hours, booking
 *   settings, and time-limit bypass flag. See {@link BookingDateSchemaParams}.
 * @returns A `z.object({ startDate, endDate })` schema with the cross-field
 *   refinement applied via `superRefine`.
 */
export function DuplicateBookingSchema({
  prefs,
  workingHours,
  bookingSettings,
  bypassTimeLimits = false,
}: BookingDateSchemaParams) {
  const { startDateSchema, endDateSchema, crossFieldDateValidation } =
    buildBookingDateSchemas({
      prefs,
      workingHours,
      bookingSettings,
      bypassTimeLimits,
    });

  return z
    .object({
      startDate: startDateSchema,
      endDate: endDateSchema,
    })
    .superRefine(crossFieldDateValidation);
}

/** Inferred Zod schema type returned by {@link DuplicateBookingSchema}. */
export type DuplicateBookingSchemaType = ReturnType<
  typeof DuplicateBookingSchema
>;

interface ExtendBookingSchemaParams {
  workingHours?: any;
  /**
   * The acting user's fully-resolved formatting preferences. Same contract, and
   * the same reasoning, as {@link BookingFormSchemaParams.prefs}: read that
   * docblock before changing this type. The dialog and the server action must
   * validate in the same preference zone, never the browser's.
   */
  prefs: ResolvedFormatPrefs;
  bookingSettings: Pick<
    BookingSettings,
    "bufferStartTime" | "maxBookingLength" | "maxBookingLengthSkipClosedDays"
  >;
  /**
   * When true, buffer-start and maximum-length restrictions are skipped:
   * `bookings.bypassTimeLimits` of the caller's policy. Working-hours
   * restrictions still apply.
   */
  bypassTimeLimits?: boolean;
}

export function ExtendBookingSchema({
  workingHours: rawWorkingHours,
  prefs,
  bookingSettings,
  bypassTimeLimits = false,
}: ExtendBookingSchemaParams) {
  const { timeZone } = prefs;
  const { bufferStartTime, maxBookingLength, maxBookingLengthSkipClosedDays } =
    bookingSettings;

  // When `bypassTimeLimits` is set, the buffer and max length are skipped.
  // Working hours still restrict the dates when enabled.
  const effectiveBufferStartTime = bypassTimeLimits ? 0 : bufferStartTime;
  const effectiveMaxBookingLength = bypassTimeLimits ? null : maxBookingLength;

  // Transform and validate working hours data (same as BookingFormSchema)
  const workingHours = normalizeWorkingHoursForValidation(rawWorkingHours);

  return z
    .object({
      // Hidden field carrying the booking's existing start date. Parse with
      // the user's zone so the cross-field max-length check below operates on
      // an absolute instant rather than reinterpreting a bare datetime-local
      // string in the server zone.
      startDate: coerceLocalDate(timeZone),
      endDate: coerceLocalDate(timeZone).superRefine((dateTime, ctx) => {
        // 1. Validate future date with buffer using existing function (skipped under `bypassTimeLimits`)
        const futureValidation = validateFutureDate(
          dateTime,
          effectiveBufferStartTime,
          timeZone
        );
        if (!futureValidation.isValid) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: futureValidation.message,
          });
          return;
        }

        // 2. Validate working hours using existing function
        if (workingHours) {
          const workingHoursValidation = validateWorkingHours(
            dateTime,
            workingHours,
            timeZone
          );
          if (!workingHoursValidation.isValid) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: workingHoursValidation.message,
            });
          }
        }
      }),
    })
    .superRefine((data, ctx) => {
      // Cross-field validation for maximum booking length (skipped under `bypassTimeLimits`)
      if (effectiveMaxBookingLength && data.startDate && data.endDate) {
        const { startDate, endDate } = data;

        let durationInHours: number;

        if (maxBookingLengthSkipClosedDays && workingHours?.enabled) {
          // When skipping closed days, calculate only the business hours duration
          durationInHours = calculateBusinessHoursDuration(
            startDate,
            endDate,
            workingHours,
            timeZone
          );
        } else {
          // Standard calendar hours calculation
          durationInHours = differenceInHours(endDate, startDate);
        }

        if (durationInHours > effectiveMaxBookingLength) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Booking duration cannot exceed ${effectiveMaxBookingLength} hours`,
            path: ["endDate"],
          });
        }
      }
    });
}

export type ExtendBookingSchemaType = ReturnType<typeof ExtendBookingSchema>;

export const CancelBookingSchema = z.object({
  cancellationReason: z
    .string()
    .max(500, "Cancellation reason must be 500 characters or less")
    .optional(),
});
