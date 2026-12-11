import { BOOKING_RESERVE_BLOCKED_LABELS } from "@shelf/labels";
import { addHours, addDays, subDays, addMinutes } from "date-fns";
import { describe, it, expect, afterAll, beforeAll, vi } from "vitest";
import { BOOKING_DESCRIPTION_MAX_LENGTH } from "~/utils/constants";
import { toIsoDateTimeToUserTimezone } from "~/utils/date-fns";
import type { ResolvedFormatPrefs } from "~/utils/date-format";
import { HARDCODED_DEFAULT_PREFS } from "~/utils/date-format";
import {
  BookingFormSchema,
  DuplicateBookingSchema,
  ExtendBookingSchema,
  getReserveStartBlockedReason,
  getReserveStartBoundary,
} from "./forms-schema";

/**
 * These tests verify that booking time restrictions (bufferStartTime and maxBookingLength)
 * are correctly bypassed for ADMIN/OWNER users while still being enforced for BASE/SELF_SERVICE users.
 *
 * See issue: Bug: Booking time restrictions affect OWNER and ADMIN users and they shouldn't
 */

/**
 * Resolved prefs carrying a specific zone. The schemas read only `timeZone`,
 * but they take the whole `ResolvedFormatPrefs` on purpose — that is what makes
 * a browser-hints object (`{ locale, timeZone }`) a compile error at every call
 * site, so validation can never silently run in the hint zone while display and
 * storage use the preference zone.
 */
function prefsFor(timeZone: string): ResolvedFormatPrefs {
  return { ...HARDCODED_DEFAULT_PREFS, timeZone };
}

/**
 * Prefs for the cases below that are not about timezones. These suites build
 * their dates with `date-fns` relative to `new Date()`, i.e. in the RUNTIME
 * zone, so they need the schema to read the wire string back in that same zone
 * or every assertion shifts by the machine's offset.
 */
const RUNTIME_ZONE_PREFS = prefsFor(
  Intl.DateTimeFormat().resolvedOptions().timeZone
);

describe("BookingFormSchema - time restrictions", () => {
  const baseBookingSettings = {
    bufferStartTime: 24, // 24 hours minimum advance notice
    tagsRequired: false,
    maxBookingLength: 48, // Maximum 48 hours
    maxBookingLengthSkipClosedDays: false,
  };

  const disabledWorkingHours = {
    enabled: false,
    weeklySchedule: {},
    overrides: [],
  };

  describe("bufferStartTime restriction", () => {
    it("should enforce buffer time for BASE/SELF_SERVICE users", () => {
      const schema = BookingFormSchema({
        prefs: RUNTIME_ZONE_PREFS,
        action: "new",
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        bypassTimeLimits: false, // role without the bypass
      });

      // Try to book starting in 1 hour (less than 24 hour buffer)
      const startDate = addHours(new Date(), 1);
      const endDate = addHours(startDate, 4);

      const result = schema.safeParse({
        name: "Test Booking",
        startDate,
        endDate,
        custodian: JSON.stringify({
          id: "tm-1",
          name: "Test User",
          userId: "user-1",
        }),
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        const errorMessages = result.error.issues.map((e) => e.message);
        expect(
          errorMessages.some((msg) => msg.includes("at least 24 hour"))
        ).toBe(true);
      }
    });

    it("should bypass buffer time for ADMIN/OWNER users", () => {
      const schema = BookingFormSchema({
        prefs: RUNTIME_ZONE_PREFS,
        action: "new",
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        bypassTimeLimits: true, // role with the bypass
      });

      // Try to book starting in 1 hour (less than 24 hour buffer) - should be allowed for admin
      const startDate = addMinutes(new Date(), 30); // 30 minutes from now
      const endDate = addHours(startDate, 4);

      const result = schema.safeParse({
        name: "Test Booking",
        startDate,
        endDate,
        custodian: JSON.stringify({
          id: "tm-1",
          name: "Test User",
          userId: "user-1",
        }),
      });

      expect(result.success).toBe(true);
    });
  });

  describe("maxBookingLength restriction", () => {
    it("should enforce max booking length for BASE/SELF_SERVICE users", () => {
      const schema = BookingFormSchema({
        prefs: RUNTIME_ZONE_PREFS,
        action: "new",
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        bypassTimeLimits: false, // role without the bypass
      });

      // Try to create a 72-hour booking (exceeds 48 hour max)
      const startDate = addDays(new Date(), 2); // Start in 2 days to pass buffer check
      const endDate = addHours(startDate, 72);

      const result = schema.safeParse({
        name: "Test Booking",
        startDate,
        endDate,
        custodian: JSON.stringify({
          id: "tm-1",
          name: "Test User",
          userId: "user-1",
        }),
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        const errorMessages = result.error.issues.map((e) => e.message);
        expect(
          errorMessages.some((msg) =>
            msg.includes("Booking duration cannot exceed 48 hours")
          )
        ).toBe(true);
      }
    });

    it("should bypass max booking length for ADMIN/OWNER users", () => {
      const schema = BookingFormSchema({
        prefs: RUNTIME_ZONE_PREFS,
        action: "new",
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        bypassTimeLimits: true, // role with the bypass
      });

      // Try to create a 72-hour booking (exceeds 48 hour max) - should be allowed for admin
      const startDate = addHours(new Date(), 1);
      const endDate = addHours(startDate, 72);

      const result = schema.safeParse({
        name: "Test Booking",
        startDate,
        endDate,
        custodian: JSON.stringify({
          id: "tm-1",
          name: "Test User",
          userId: "user-1",
        }),
      });

      expect(result.success).toBe(true);
    });
  });

  describe("end date before start date validation", () => {
    it("should still enforce end date after start date for all users", () => {
      // This validation should apply to everyone
      const schema = BookingFormSchema({
        prefs: RUNTIME_ZONE_PREFS,
        action: "new",
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        bypassTimeLimits: true, // The bypass still respects this
      });

      const startDate = addDays(new Date(), 1);
      const endDate = subDays(startDate, 1); // End before start

      const result = schema.safeParse({
        name: "Test Booking",
        startDate,
        endDate,
        custodian: JSON.stringify({
          id: "tm-1",
          name: "Test User",
          userId: "user-1",
        }),
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        const errorMessages = result.error.issues.map((e) => e.message);
        expect(
          errorMessages.some((msg) =>
            msg.includes("End date cannot be earlier than start date")
          )
        ).toBe(true);
      }
    });
  });

  describe("default bypassTimeLimits behavior", () => {
    it("should default to false (enforce restrictions) when bypassTimeLimits is not provided", () => {
      const schema = BookingFormSchema({
        prefs: RUNTIME_ZONE_PREFS,
        action: "new",
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        // bypassTimeLimits not provided - should default to false
      });

      // Try to book starting in 1 hour (less than 24 hour buffer)
      const startDate = addHours(new Date(), 1);
      const endDate = addHours(startDate, 4);

      const result = schema.safeParse({
        name: "Test Booking",
        startDate,
        endDate,
        custodian: JSON.stringify({
          id: "tm-1",
          name: "Test User",
          userId: "user-1",
        }),
      });

      // Should fail because restrictions should be enforced by default
      expect(result.success).toBe(false);
    });
  });
});

describe("ExtendBookingSchema - time restrictions", () => {
  const baseBookingSettings = {
    bufferStartTime: 24, // 24 hours minimum advance notice
    maxBookingLength: 48, // Maximum 48 hours
    maxBookingLengthSkipClosedDays: false,
  };

  const disabledWorkingHours = {
    enabled: false,
    weeklySchedule: {},
    overrides: [],
  };

  describe("maxBookingLength restriction", () => {
    it("should enforce max booking length for BASE/SELF_SERVICE users", () => {
      const schema = ExtendBookingSchema({
        prefs: RUNTIME_ZONE_PREFS,
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        bypassTimeLimits: false, // role without the bypass
      });

      // Original booking start date
      const startDate = new Date().toISOString();
      // Try to extend to 72 hours total (exceeds 48 hour max)
      const endDate = addHours(new Date(startDate), 72).toISOString();

      const result = schema.safeParse({
        startDate,
        endDate,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        const errorMessages = result.error.issues.map((e) => e.message);
        expect(
          errorMessages.some((msg) =>
            msg.includes("Booking duration cannot exceed 48 hours")
          )
        ).toBe(true);
      }
    });

    it("should bypass max booking length for ADMIN/OWNER users", () => {
      const schema = ExtendBookingSchema({
        prefs: RUNTIME_ZONE_PREFS,
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        bypassTimeLimits: true, // role with the bypass
      });

      // Original booking start date
      const startDate = new Date().toISOString();
      // Try to extend to 72 hours total (exceeds 48 hour max) - should be allowed for admin
      const endDate = addHours(new Date(startDate), 72).toISOString();

      const result = schema.safeParse({
        startDate,
        endDate,
      });

      expect(result.success).toBe(true);
    });
  });

  describe("default bypassTimeLimits behavior", () => {
    it("should default to false (enforce restrictions) when bypassTimeLimits is not provided", () => {
      const schema = ExtendBookingSchema({
        prefs: RUNTIME_ZONE_PREFS,
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        // bypassTimeLimits not provided - should default to false
      });

      // Original booking start date
      const startDate = new Date().toISOString();
      // Try to extend to 72 hours total (exceeds 48 hour max)
      const endDate = addHours(new Date(startDate), 72).toISOString();

      const result = schema.safeParse({
        startDate,
        endDate,
      });

      // Should fail because restrictions should be enforced by default
      expect(result.success).toBe(false);
    });
  });
});

/**
 * Regression tests for working hours override comparison across timezones.
 *
 * Working hours overrides are stored as UTC-midnight Date values representing
 * an absolute calendar date. Previously, validation formatted the override
 * date with the runtime's local timezone, which shifted the date backwards one
 * day for users west of UTC. A user in America/Chicago that set a closed-day
 * override for 4/24 was blocked from booking on 4/23, because the override
 * Date (UTC midnight 4/24 = 7 PM CDT on 4/23) formatted in local time read as
 * "2026-04-23" and falsely matched the booking's calendar day.
 */
describe("BookingFormSchema - override timezone handling", () => {
  const ORIGINAL_TZ = process.env.TZ;

  // Force America/Chicago so the test exercises the exact condition the user
  // reported (CDT, UTC-5 in April). Node honors process.env.TZ dynamically.
  beforeAll(() => {
    process.env.TZ = "America/Chicago";
  });

  afterAll(() => {
    // Assigning `process.env.TZ = undefined` would write the literal string
    // "undefined" and leak into other tests in the same vitest worker, so
    // delete the var when it was originally unset.
    if (ORIGINAL_TZ === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = ORIGINAL_TZ;
    }
  });

  const baseBookingSettings = {
    bufferStartTime: 0,
    tagsRequired: false,
    maxBookingLength: null,
    maxBookingLengthSkipClosedDays: false,
  };

  // Dates are pinned in 2099 so the "must be in the future" guard never trips
  // — the TZ boundary scenario (UTC-midnight override on day D matching a
  // day-D-1 booking in CDT) is year-independent.
  const workingHoursWith424Closed = {
    enabled: true,
    weeklySchedule: {
      "0": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "1": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "2": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "3": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "4": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "5": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "6": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
    },
    // Override stored the way createWorkingHoursOverride does: new Date("2099-04-24")
    // which yields UTC midnight on April 24.
    overrides: [
      {
        id: "override-1",
        date: new Date("2099-04-24").toISOString(),
        isOpen: false,
        openTime: null,
        closeTime: null,
        reason: "Closed",
      },
    ],
  };

  it("does not flag a 4/23 booking as closed when the override is for 4/24", () => {
    const schema = BookingFormSchema({
      prefs: prefsFor("America/Chicago"),
      action: "new",
      workingHours: workingHoursWith424Closed,
      bookingSettings: baseBookingSettings,
      bypassTimeLimits: true, // Bypass buffer check so we isolate the override logic
    });

    // Booking on 4/23 in the user's local time.
    const startDate = new Date("2099-04-23T17:00:00-05:00"); // 4/23 5 PM CDT
    const endDate = new Date("2099-04-23T18:00:00-05:00");

    const result = schema.safeParse({
      name: "Test Booking",
      startDate,
      endDate,
      custodian: JSON.stringify({
        id: "tm-1",
        name: "Test User",
        userId: "user-1",
      }),
    });

    // With bypassTimeLimits=true + 24/7 schedule + no matching override, the
    // booking must parse cleanly. Asserting .success directly guards against
    // unrelated validation regressions beyond the "closed" message.
    expect(result.success).toBe(true);
  });

  it("still flags a 4/24 booking as closed when the override is for 4/24", () => {
    const schema = BookingFormSchema({
      prefs: prefsFor("America/Chicago"),
      action: "new",
      workingHours: workingHoursWith424Closed,
      bookingSettings: baseBookingSettings,
      bypassTimeLimits: true,
    });

    const startDate = new Date("2099-04-24T10:00:00-05:00");
    const endDate = new Date("2099-04-24T11:00:00-05:00");

    const result = schema.safeParse({
      name: "Test Booking",
      startDate,
      endDate,
      custodian: JSON.stringify({
        id: "tm-1",
        name: "Test User",
        userId: "user-1",
      }),
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      const errorMessages = result.error.issues.map((e) => e.message);
      expect(
        errorMessages.some((msg) => msg.toLowerCase().includes("closed"))
      ).toBe(true);
    }
  });
});

/**
 * Regression coverage for SHELF-WEBAPP-1HC.
 *
 * The HTML `<input type="datetime-local">` emits values like `"2026-05-01T16:10"`
 * with no offset. Previously the schema fed that wire string into
 * `z.coerce.date()`, which is interpreted in the server's local zone (UTC in
 * production). For users west of UTC, valid future bookings were rejected as
 * "Start date must be in the future". The fix parses the wire string with
 * Luxon using `prefs.timeZone`.
 */
describe("BookingFormSchema - datetime-local wire string (1HC regression)", () => {
  const baseBookingSettings = {
    bufferStartTime: 0,
    tagsRequired: false,
    maxBookingLength: null,
    maxBookingLengthSkipClosedDays: false,
  };

  const disabledWorkingHours = {
    enabled: false,
    weeklySchedule: {},
    overrides: [],
  };

  /**
   * Helper: build a `yyyy-MM-dd'T'HH:mm` wire string a few hours ahead of
   * the user's wall clock in the given zone.
   */
  function buildLocalWireString(
    timeZone: string,
    offsetHoursFromNow: number
  ): string {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const parts = fmt.formatToParts(
      new Date(Date.now() + offsetHoursFromNow * 60 * 60 * 1000)
    );
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((p) => p.type === type)?.value ?? "00";
    // Intl `hour: "2-digit"` can emit `24:00` for midnight; normalize.
    const hour = get("hour") === "24" ? "00" : get("hour");
    return `${get("year")}-${get("month")}-${get("day")}T${hour}:${get(
      "minute"
    )}`;
  }

  it("accepts a future-but-soon booking when the user is west of UTC (NY)", () => {
    const prefs = prefsFor("America/New_York");
    const schema = BookingFormSchema({
      prefs,
      action: "new",
      workingHours: disabledWorkingHours,
      bookingSettings: baseBookingSettings,
      bypassTimeLimits: true,
    });

    const startDate = buildLocalWireString("America/New_York", 3);
    const endDate = buildLocalWireString("America/New_York", 6);

    const result = schema.safeParse({
      name: "TZ Booking",
      startDate,
      endDate,
      custodian: JSON.stringify({
        id: "tm-1",
        name: "Test User",
        userId: "user-1",
      }),
    });

    if (!result.success) {
      // Surface the actual messages so a regression is debuggable.
      // eslint-disable-next-line no-console
      console.error("Unexpected validation failure", result.error.issues);
    }
    expect(result.success).toBe(true);
  });

  it("still rejects a past wire-string startDate", () => {
    const prefs = prefsFor("America/New_York");
    const schema = BookingFormSchema({
      prefs,
      action: "new",
      workingHours: disabledWorkingHours,
      bookingSettings: baseBookingSettings,
      bypassTimeLimits: true,
    });

    const startDate = buildLocalWireString("America/New_York", -3);
    const endDate = buildLocalWireString("America/New_York", -1);

    const result = schema.safeParse({
      name: "TZ Booking",
      startDate,
      endDate,
      custodian: JSON.stringify({
        id: "tm-1",
        name: "Test User",
        userId: "user-1",
      }),
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      const errorMessages = result.error.issues.map((e) => e.message);
      expect(
        errorMessages.some((msg) =>
          msg.toLowerCase().includes("must be in the future")
        )
      ).toBe(true);
    }
  });

  it("rejects an invalid wire-string format", () => {
    const prefs = prefsFor("America/New_York");
    const schema = BookingFormSchema({
      prefs,
      action: "new",
      workingHours: disabledWorkingHours,
      bookingSettings: baseBookingSettings,
      bypassTimeLimits: true,
    });

    const result = schema.safeParse({
      name: "TZ Booking",
      startDate: "not-a-date",
      endDate: "2099-12-31T10:00",
      custodian: JSON.stringify({
        id: "tm-1",
        name: "Test User",
        userId: "user-1",
      }),
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      const errorMessages = result.error.issues.map((e) => e.message);
      expect(
        errorMessages.some((msg) =>
          msg.toLowerCase().includes("invalid date format")
        )
      ).toBe(true);
    }
  });

  /**
   * Codex/CodeRabbit P1: when working hours are enabled, `validateWorkingHours`
   * must read weekday / HH:mm / yyyy-MM-dd in the user's timezone, not the
   * server's. Otherwise an LA user's 10:00 booking becomes 17:00 (or 18:00)
   * UTC on the server and gets rejected by a 9–17 working-hours window.
   */
  it("accepts a working-hours-window booking from a non-UTC user (LA)", () => {
    const prefs = prefsFor("America/Los_Angeles");
    // 9–17 every day so the test exercises a narrow window — pre-fix, the
    // server would format the parsed instant as 19:00 PDT-equivalent and
    // reject. Post-fix, components are read in the user's zone.
    const enabledWorkingHours = {
      enabled: true,
      weeklySchedule: {
        "0": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
        "1": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
        "2": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
        "3": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
        "4": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
        "5": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
        "6": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
      },
      overrides: [],
    };
    const schema = BookingFormSchema({
      prefs,
      action: "new",
      workingHours: enabledWorkingHours,
      bookingSettings: baseBookingSettings,
      bypassTimeLimits: true,
    });

    // Fixed wire strings well inside the 9–17 window in LA local. Avoiding
    // `buildLocalWireString` here keeps the test deterministic regardless of
    // when CI runs — otherwise an actual LA wall-clock outside 09:00–14:00
    // would push the synthetic future booking outside the window.
    const result = schema.safeParse({
      name: "WH Booking",
      startDate: "2099-04-24T10:00",
      endDate: "2099-04-24T15:00",
      custodian: JSON.stringify({
        id: "tm-1",
        name: "Test User",
        userId: "user-1",
      }),
    });

    if (!result.success) {
      // eslint-disable-next-line no-console
      console.error("Working-hours rejection", result.error.issues);
    }
    expect(result.success).toBe(true);
  });

  it("rejects a working-hours-window booking outside the LA local window", () => {
    const prefs = prefsFor("America/Los_Angeles");
    const enabledWorkingHours = {
      enabled: true,
      weeklySchedule: {
        "0": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
        "1": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
        "2": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
        "3": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
        "4": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
        "5": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
        "6": { isOpen: true, openTime: "09:00", closeTime: "17:00" },
      },
      overrides: [],
    };
    const schema = BookingFormSchema({
      prefs,
      action: "new",
      workingHours: enabledWorkingHours,
      bookingSettings: baseBookingSettings,
      bypassTimeLimits: true,
    });

    // 22:00 LA local is outside 09–17. The same wire string parsed in UTC
    // would also be outside the window, but for the WRONG reason — this
    // assertion proves the zone is being honored: if we accidentally fell
    // back to server-local interpretation, the rejection message would
    // still appear but for a different time.
    const result = schema.safeParse({
      name: "WH Booking",
      startDate: "2099-04-24T22:00",
      endDate: "2099-04-25T01:00",
      custodian: JSON.stringify({
        id: "tm-1",
        name: "Test User",
        userId: "user-1",
      }),
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      const errorMessages = result.error.issues.map((e) => e.message);
      expect(
        errorMessages.some((msg) =>
          msg.toLowerCase().includes("must be between")
        )
      ).toBe(true);
    }
  });
});

/**
 * Tests for the booking "duplicate" dialog schema.
 *
 * `DuplicateBookingSchema` validates ONLY `startDate`/`endDate` (name, custodian
 * and tags are carried over from the source booking) but it reuses the same
 * shared date builder (`buildBookingDateSchemas`) as `BookingFormSchema`. These
 * tests assert that every date rule the new-booking form enforces — buffer,
 * working-hours/closed-day/non-working-day, end-after-start, and max-length —
 * also fires in the duplicate dialog, and that ADMIN/OWNER callers bypass the
 * time restrictions exactly as they do on the new-booking form. The final
 * PARITY test pins the two schemas to the same accept/reject verdict so the
 * shared builder can't drift between the two surfaces.
 */
describe("DuplicateBookingSchema - date validation", () => {
  const baseBookingSettings = {
    bufferStartTime: 24, // 24 hours minimum advance notice
    tagsRequired: false,
    maxBookingLength: 48, // Maximum 48 hours
    maxBookingLengthSkipClosedDays: false,
  };

  const disabledWorkingHours = {
    enabled: false,
    weeklySchedule: {},
    overrides: [],
  };

  // 24/7 open schedule with a single closed-day override on 2099-04-24. Stored
  // the way createWorkingHoursOverride does: new Date("2099-04-24") => UTC
  // midnight on April 24.
  const workingHoursWith424Closed = {
    enabled: true,
    weeklySchedule: {
      "0": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "1": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "2": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "3": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "4": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "5": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "6": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
    },
    overrides: [
      {
        id: "override-1",
        date: new Date("2099-04-24").toISOString(),
        isOpen: false,
        openTime: null,
        closeTime: null,
        reason: "Closed",
      },
    ],
  };

  // Weekdays (Mon–Fri) open round the clock; weekend (Sat/Sun) closed. In
  // America/Chicago, 2099-04-25 is a Saturday — a non-working day.
  const weekdaysOnlyWorkingHours = {
    enabled: true,
    weeklySchedule: {
      "0": { isOpen: false, openTime: null, closeTime: null }, // Sunday
      "1": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "2": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "3": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "4": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "5": { isOpen: true, openTime: "00:00", closeTime: "23:59" },
      "6": { isOpen: false, openTime: null, closeTime: null }, // Saturday
    },
    overrides: [],
  };

  describe("bufferStartTime restriction", () => {
    it("enforces buffer time for BASE/SELF_SERVICE users", () => {
      const schema = DuplicateBookingSchema({
        prefs: RUNTIME_ZONE_PREFS,
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        bypassTimeLimits: false, // role without the bypass
      });

      // Start in 1 hour — well inside the 24 hour buffer.
      const startDate = addHours(new Date(), 1);
      const endDate = addHours(startDate, 4);

      const result = schema.safeParse({ startDate, endDate });

      expect(result.success).toBe(false);
      if (!result.success) {
        const errorMessages = result.error.issues.map((e) => e.message);
        expect(
          errorMessages.some((msg) => msg.includes("at least 24 hour"))
        ).toBe(true);
      }
    });

    it("bypasses buffer time for ADMIN/OWNER users", () => {
      const schema = DuplicateBookingSchema({
        prefs: RUNTIME_ZONE_PREFS,
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        bypassTimeLimits: true, // role with the bypass
      });

      // 30 minutes from now — inside the buffer, but admins bypass it.
      const startDate = addMinutes(new Date(), 30);
      const endDate = addHours(startDate, 4);

      const result = schema.safeParse({ startDate, endDate });

      expect(result.success).toBe(true);
    });
  });

  describe("working hours restrictions", () => {
    it("rejects a closed-day override with the real closed message", () => {
      const schema = DuplicateBookingSchema({
        prefs: prefsFor("America/Chicago"),
        workingHours: workingHoursWith424Closed,
        bookingSettings: {
          ...baseBookingSettings,
          bufferStartTime: 0,
          maxBookingLength: null,
        },
        bypassTimeLimits: true, // Bypass buffer so we isolate the override logic
      });

      // Booking squarely on the closed 4/24 in the user's local time.
      const startDate = new Date("2099-04-24T10:00:00-05:00");
      const endDate = new Date("2099-04-24T11:00:00-05:00");

      const result = schema.safeParse({ startDate, endDate });

      expect(result.success).toBe(false);
      if (!result.success) {
        const errorMessages = result.error.issues.map((e) => e.message);
        expect(
          errorMessages.some((msg) => msg.toLowerCase().includes("closed"))
        ).toBe(true);
      }
    });

    it("rejects a non-working weekday", () => {
      const schema = DuplicateBookingSchema({
        prefs: prefsFor("America/Chicago"),
        workingHours: weekdaysOnlyWorkingHours,
        bookingSettings: {
          ...baseBookingSettings,
          bufferStartTime: 0,
          maxBookingLength: null,
        },
        bypassTimeLimits: true, // Isolate the weekday rule from the buffer
      });

      // 2099-04-25 is a Saturday in America/Chicago — a closed weekday.
      const startDate = new Date("2099-04-25T10:00:00-05:00");
      const endDate = new Date("2099-04-25T11:00:00-05:00");

      const result = schema.safeParse({ startDate, endDate });

      expect(result.success).toBe(false);
      if (!result.success) {
        const errorMessages = result.error.issues.map((e) => e.message);
        expect(
          errorMessages.some((msg) => msg.includes("not a working day"))
        ).toBe(true);
      }
    });

    it("accepts any future date when working hours are disabled", () => {
      const schema = DuplicateBookingSchema({
        prefs: prefsFor("America/Chicago"),
        workingHours: disabledWorkingHours,
        bookingSettings: {
          ...baseBookingSettings,
          bufferStartTime: 0,
          maxBookingLength: null,
        },
        bypassTimeLimits: false, // Unrestricted by hours even without the bypass
      });

      // A weekend, late-night future date that any enabled schedule would
      // reject — disabled working hours must let it through.
      const startDate = new Date("2099-04-25T22:00:00-05:00");
      const endDate = new Date("2099-04-26T02:00:00-05:00");

      const result = schema.safeParse({ startDate, endDate });

      expect(result.success).toBe(true);
    });
  });

  describe("cross-field date validation", () => {
    it("rejects endDate <= startDate with the exact cross-field message on the endDate path", () => {
      const schema = DuplicateBookingSchema({
        prefs: RUNTIME_ZONE_PREFS,
        workingHours: disabledWorkingHours,
        bookingSettings: {
          ...baseBookingSettings,
          bufferStartTime: 0,
          maxBookingLength: null,
        },
        bypassTimeLimits: true,
      });

      const startDate = addDays(new Date(), 1);
      const endDate = subDays(startDate, 1); // End before start

      const result = schema.safeParse({ startDate, endDate });

      expect(result.success).toBe(false);
      if (!result.success) {
        // The cross-field issue must land on the endDate path with the exact
        // message the form uses — guarding the shared `crossFieldDateValidation`.
        const endDateIssue = result.error.issues.find(
          (e) => e.path.join(".") === "endDate"
        );
        expect(endDateIssue?.message).toBe(
          "End date cannot be earlier than start date"
        );
      }
    });

    it("rejects bookings exceeding max length for BASE users but bypasses for ADMIN/OWNER", () => {
      const baseSchema = DuplicateBookingSchema({
        prefs: RUNTIME_ZONE_PREFS,
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        bypassTimeLimits: false,
      });

      // Start in 2 days to clear the 24h buffer, then run 72h (over the 48h max).
      const startDate = addDays(new Date(), 2);
      const endDate = addHours(startDate, 72);

      const baseResult = baseSchema.safeParse({ startDate, endDate });

      expect(baseResult.success).toBe(false);
      if (!baseResult.success) {
        const errorMessages = baseResult.error.issues.map((e) => e.message);
        expect(
          errorMessages.some((msg) =>
            msg.includes("Booking duration cannot exceed 48 hours")
          )
        ).toBe(true);
      }

      // Same 72h window passes for an admin (buffer + max-length bypassed).
      const adminSchema = DuplicateBookingSchema({
        prefs: RUNTIME_ZONE_PREFS,
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        bypassTimeLimits: true,
      });
      const adminStart = addHours(new Date(), 1);
      const adminEnd = addHours(adminStart, 72);

      const adminResult = adminSchema.safeParse({
        startDate: adminStart,
        endDate: adminEnd,
      });

      expect(adminResult.success).toBe(true);
    });
  });

  /**
   * Parity guard: the duplicate dialog and the new-booking form consume the
   * SAME shared date builder, so for any given start/end pair they must reach
   * the same accept/reject verdict. If the builder ever drifts (or one surface
   * stops calling it), one of these assertions fails.
   */
  describe("parity with BookingFormSchema (action: new)", () => {
    const sharedSettings = baseBookingSettings;
    const dupSchema = DuplicateBookingSchema({
      prefs: RUNTIME_ZONE_PREFS,
      workingHours: disabledWorkingHours,
      bookingSettings: sharedSettings,
      bypassTimeLimits: true,
    });
    const formSchema = BookingFormSchema({
      prefs: RUNTIME_ZONE_PREFS,
      action: "new",
      workingHours: disabledWorkingHours,
      bookingSettings: sharedSettings,
      bypassTimeLimits: true,
    });

    // BookingFormSchema validates more than dates (name/custodian), so supply
    // valid values for those — the dates are the only variable under test.
    const validCustodian = JSON.stringify({
      id: "tm-1",
      name: "Test User",
      userId: "user-1",
    });

    it("both accept the same valid start/end pair", () => {
      const startDate = addHours(new Date(), 1);
      const endDate = addHours(startDate, 5);

      const dupResult = dupSchema.safeParse({ startDate, endDate });
      const formResult = formSchema.safeParse({
        name: "Parity Booking",
        startDate,
        endDate,
        custodian: validCustodian,
      });

      expect(dupResult.success).toBe(true);
      expect(formResult.success).toBe(dupResult.success);
    });

    it("both reject the same invalid (end-before-start) pair", () => {
      const startDate = addDays(new Date(), 1);
      const endDate = subDays(startDate, 1); // End before start

      const dupResult = dupSchema.safeParse({ startDate, endDate });
      const formResult = formSchema.safeParse({
        name: "Parity Booking",
        startDate,
        endDate,
        custodian: validCustodian,
      });

      expect(dupResult.success).toBe(false);
      expect(formResult.success).toBe(dupResult.success);
    });
  });
});

/**
 * Timezone-source regression (configurable date format).
 *
 * ROOT CAUSE: date DISPLAY uses the user's stored `timeZone` preference, but
 * date INPUT parsing / edit-form seeding used the BROWSER's timezone hint. When
 * the two differ, the wall-clock the user types is interpreted in the wrong
 * zone and the stored UTC instant is offset wrong.
 *
 * FIX: every booking action feeds `BookingFormSchema`/`coerceLocalDate` the
 * acting user's RESOLVED pref timezone (the `prefs` param, which only a
 * `ResolvedFormatPrefs` satisfies), and the edit form seeds its datetime-local inputs
 * with `toIsoDateTimeToUserTimezone(utc, prefTimeZone).slice(0, 16)` — the SAME
 * zone display uses — instead of the browser-zone `dateForDateTimeInputValue`.
 *
 * Scenario: user pref = Europe/London (BST = UTC+1 in July); browser = UTC+3.
 * Typed wall-clock 15:48 must store as 14:48Z (London), NOT 12:48Z (browser).
 */
describe("BookingFormSchema - pref timezone drives the stored UTC (config date format)", () => {
  const baseBookingSettings = {
    bufferStartTime: 0,
    tagsRequired: false,
    maxBookingLength: null,
    maxBookingLengthSkipClosedDays: false,
  };

  const disabledWorkingHours = {
    enabled: false,
    weeklySchedule: {},
    overrides: [],
  };

  const validCustodian = JSON.stringify({
    id: "tm-1",
    name: "Test User",
    userId: "user-1",
  });

  // A far-future July wall-clock so validateFutureDate always passes and July
  // is unambiguously BST (UTC+1) for Europe/London.
  const WALL_CLOCK_START = "2099-07-15T15:48";
  const WALL_CLOCK_END = "2099-07-15T17:48";

  // The pref zone the FIX must use.
  const PREF_ZONE = "Europe/London";
  // A different browser-hint zone (UTC+3, no DST) — what the OLD code used.
  const BROWSER_ZONE = "Europe/Moscow";

  function parseStart(timeZone: string): Date {
    const schema = BookingFormSchema({
      prefs: prefsFor(timeZone),
      action: "new",
      workingHours: disabledWorkingHours,
      bookingSettings: baseBookingSettings,
      bypassTimeLimits: true,
    });
    const result = schema.safeParse({
      name: "TZ Booking",
      startDate: WALL_CLOCK_START,
      endDate: WALL_CLOCK_END,
      custodian: validCustodian,
    });
    if (!result.success) {
      throw new Error(
        `Unexpected validation failure: ${JSON.stringify(
          result.error.issues.map((e) => e.message)
        )}`
      );
    }
    return result.data.startDate as Date;
  }

  it("parses the typed wall-clock in the PREF zone (Europe/London → 14:48Z)", () => {
    // With the fix the action feeds the schema the pref zone, so 15:48 BST
    // stores as 14:48Z. Under the old behavior it fed the browser zone (UTC+3)
    // and stored 12:48Z — the assertion below pins the correct instant.
    expect(parseStart(PREF_ZONE).toISOString()).toBe(
      "2099-07-15T14:48:00.000Z"
    );
  });

  it("browser-zone parse yields the WRONG instant (12:48Z) — proving the source matters", () => {
    // This is the OLD, buggy result. It must differ from the pref-zone result;
    // if a future change reverts the wiring back to the browser hint, the
    // stored UTC regresses to this value.
    const browserInstant = parseStart(BROWSER_ZONE).toISOString();
    expect(browserInstant).toBe("2099-07-15T12:48:00.000Z");
    expect(browserInstant).not.toBe(parseStart(PREF_ZONE).toISOString());
  });

  it("round-trips: stored UTC → pref-zone seed → parse back to the same UTC", () => {
    const storedUtc = "2099-07-15T14:48:00.000Z";

    // 1. Seed the edit form's datetime-local input the way edit-booking-form now
    //    does: convert the stored UTC to the pref-zone wall-clock.
    const seeded = toIsoDateTimeToUserTimezone(storedUtc, PREF_ZONE).slice(
      0,
      16
    );
    expect(seeded).toBe("2099-07-15T15:48"); // BST wall-clock the user sees

    // 2. Submit that wall-clock and parse it back with the pref zone.
    const schema = BookingFormSchema({
      prefs: prefsFor(PREF_ZONE),
      action: "new",
      workingHours: disabledWorkingHours,
      bookingSettings: baseBookingSettings,
      bypassTimeLimits: true,
    });
    const result = schema.safeParse({
      name: "TZ Booking",
      startDate: seeded,
      endDate: WALL_CLOCK_END,
      custodian: validCustodian,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      // Round-trip is lossless: back to the exact stored instant.
      expect((result.data.startDate as Date).toISOString()).toBe(storedUtc);
    }
  });
});

/**
 * Regression: a booking that starts SOON, for a user WEST of UTC.
 *
 * A caller that omitted the zone used to fall through to `coerceLocalDate`'s UTC
 * default, so the typed wall-clock was read as UTC. For America/Chicago (UTC-5
 * in summer) that shifts the instant 5 hours into the past, and the plain
 * future-date check rejects it with "Start date must be in the future". The
 * user therefore could not book anything less than their UTC offset ahead —
 * reported from the field as "unable to create a booking unless the time is
 * 5 hours in advance".
 *
 * `prefs` is now required AND typed as `ResolvedFormatPrefs`, so both omitting
 * the zone and passing the browser hint are compile errors. These cases pin the
 * runtime behaviour that made a wrong zone harmful, so the guarantee survives
 * any future refactor of the parse.
 */
describe("BookingFormSchema - near-future start, user west of UTC", () => {
  const disabledWorkingHours = {
    enabled: false,
    weeklySchedule: {},
    overrides: [],
  };

  /** No advance-notice requirement, so only the plain future check applies. */
  const noBufferSettings = {
    bufferStartTime: 0,
    tagsRequired: false,
    maxBookingLength: null,
    maxBookingLengthSkipClosedDays: false,
  };

  const validCustodian = JSON.stringify({
    id: "tm-1",
    name: "Test User",
    userId: "user-1",
  });

  /** 2026-08-18 13:00 in America/Chicago (CDT, UTC-5) is 18:00Z. */
  const NOW = new Date("2026-08-18T18:00:00.000Z");
  const CHICAGO = "America/Chicago";

  // why: `validateFutureDate` compares the parsed start against the real clock.
  // Pinning "now" to a known instant is what makes the offset-sized rejection
  // cliff below assertable at all — against a live clock the boundary cases
  // would drift and flake.
  beforeAll(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  /** Builds the form payload for a start/end typed as local wall-clock. */
  function parseWith(timeZone: string, startDate: string, endDate: string) {
    return BookingFormSchema({
      prefs: prefsFor(timeZone),
      action: "new",
      workingHours: disabledWorkingHours,
      bookingSettings: noBufferSettings,
      bypassTimeLimits: false,
    }).safeParse({
      name: "Book a printer this afternoon",
      startDate,
      endDate,
      custodian: validCustodian,
    });
  }

  /** Messages for a failed parse, or [] when it succeeded. */
  function messages(result: ReturnType<typeof parseWith>) {
    return result.success ? [] : result.error.issues.map((e) => e.message);
  }

  it("accepts a start 2 hours ahead when the user's own zone is used", () => {
    // 13:00 Chicago now, booking 15:00-17:00 Chicago the same afternoon.
    const result = parseWith(CHICAGO, "2026-08-18T15:00", "2026-08-18T17:00");
    expect(messages(result)).toEqual([]);
    expect(result.success).toBe(true);
  });

  it("reads that start as the correct absolute instant", () => {
    const result = parseWith(CHICAGO, "2026-08-18T15:00", "2026-08-18T17:00");
    expect(result.success).toBe(true);
    if (result.success) {
      // 15:00 CDT is 20:00Z, not 15:00Z.
      expect((result.data.startDate as Date).toISOString()).toBe(
        "2026-08-18T20:00:00.000Z"
      );
    }
  });

  it("rejects that same start when the zone is lost to UTC", () => {
    // This is the shipped bug, reproduced by passing the fallback zone that an
    // omitted zone used to produce. 15:00 read as UTC is 10:00 Chicago,
    // three hours BEFORE the current 13:00, so it looks like the past.
    const result = parseWith("UTC", "2026-08-18T15:00", "2026-08-18T17:00");
    expect(result.success).toBe(false);
    expect(messages(result)).toContain("Start date must be in the future");
  });

  it("shows the rejection window equals the user's UTC offset", () => {
    // Under the bug the cliff sits exactly 5 hours out for UTC-5: everything
    // earlier reads as past, 18:01 onwards reads as future.
    const verdicts = ["14:00", "17:00", "18:00", "19:00"].map((time) => ({
      time,
      accepted: parseWith("UTC", `2026-08-18T${time}`, "2026-08-19T09:00")
        .success,
    }));

    expect(verdicts).toEqual([
      { time: "14:00", accepted: false }, // 1h ahead locally
      { time: "17:00", accepted: false }, // 4h ahead locally
      { time: "18:00", accepted: false }, // 5h ahead locally, still the cliff
      { time: "19:00", accepted: true }, // 6h ahead locally, finally allowed
    ]);
  });
});

/**
 * Pins the type-level guarantee that motivated the `prefs: ResolvedFormatPrefs`
 * param.
 *
 * The runtime cases above prove that the WRONG zone rejects valid bookings, but
 * nothing at runtime can stop a future caller from handing the schema a browser
 * hint instead of the user's preference — the two are both "a timezone", and a
 * bare `timeZone: string` param accepts either. `ResolvedFormatPrefs` makes that
 * mistake a compile error, because a `ClientHint` (`{ locale, timeZone }`) is
 * missing `dateFormat`, `timeFormat` and `weekStartsOn`.
 *
 * `@ts-expect-error` is the assertion here: this suite FAILS TO COMPILE — and so
 * fails `typecheck` — if the param is ever loosened back to something a hints
 * object satisfies. There is no runtime expectation to make; reaching the
 * `expect` below at all means the guard still holds.
 */
describe("BookingFormSchema - prefs param rejects a browser-hints object", () => {
  const disabledWorkingHours = {
    enabled: false,
    weeklySchedule: {},
    overrides: [],
  };

  const baseBookingSettings = {
    bufferStartTime: 0,
    tagsRequired: false,
    maxBookingLength: null,
    maxBookingLengthSkipClosedDays: false,
  };

  it("does not accept ClientHint where ResolvedFormatPrefs is required", () => {
    /** Exactly the shape `useHints()` / `getClientHint()` return. */
    const browserHints = { locale: "en-US", timeZone: "America/Chicago" };

    const build = () =>
      BookingFormSchema({
        // @ts-expect-error - a browser hint must NOT satisfy `prefs`; if this
        // stops erroring, the compile-time guard is gone and the hint zone can
        // silently diverge from the preference zone again.
        prefs: browserHints,
        action: "new",
        workingHours: disabledWorkingHours,
        bookingSettings: baseBookingSettings,
        bypassTimeLimits: true,
      });

    expect(build).toBeTypeOf("function");
  });
});

describe("BookingFormSchema - custodian field", () => {
  /**
   * The custodian arrives as the picker's selection serialised to JSON. What
   * matters is that a value the form cannot use is a validation issue on the
   * field — never an exception out of `safeParse`, which the action would turn
   * into a 500.
   */
  const schema = () =>
    BookingFormSchema({
      prefs: RUNTIME_ZONE_PREFS,
      action: "new",
      workingHours: { enabled: false, weeklySchedule: {}, overrides: [] },
      bookingSettings: {
        bufferStartTime: 0,
        tagsRequired: false,
        maxBookingLength: null,
        maxBookingLengthSkipClosedDays: false,
      },
      bypassTimeLimits: true,
    });

  it.each([
    { label: "unreadable JSON", custodian: "{not json" },
    { label: "an empty value", custodian: "" },
  ])("reports $label as a custodian issue", ({ custodian }) => {
    const result = schema().safeParse({ name: "Test Booking", custodian });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.find((issue) => issue.path[0] === "custodian")
          ?.message
      ).toBe("Please select a custodian");
    }
  });

  it("accepts a readable selection", () => {
    const result = schema().safeParse({
      name: "Test Booking",
      custodian: JSON.stringify({ id: "tm-1", name: "Test User" }),
    });

    expect(
      result.success ||
        !result.error.issues.some((issue) => issue.path[0] === "custodian")
    ).toBe(true);
  });
});

describe("BookingFormSchema - description field", () => {
  /**
   * Parses a booking that is valid except, possibly, for its description, and
   * returns the description's validation message (undefined when accepted).
   * Uses the active-booking "save" schema, the one the overview page's edit
   * form submits against, so only the basic fields are in play.
   */
  const descriptionIssue = (description: string) => {
    const result = BookingFormSchema({
      prefs: RUNTIME_ZONE_PREFS,
      action: "save",
      status: "RESERVED",
      workingHours: { enabled: false, weeklySchedule: {}, overrides: [] },
      bookingSettings: {
        bufferStartTime: 0,
        tagsRequired: false,
        maxBookingLength: null,
        maxBookingLengthSkipClosedDays: false,
      },
    }).safeParse({
      name: "ZZ Test Booking",
      custodian: JSON.stringify({ id: "tm-1", name: "Test User" }),
      description,
    });
    return result.success
      ? undefined
      : result.error.issues.find((issue) => issue.path[0] === "description")
          ?.message;
  };

  it("accepts a description longer than 250 characters", () => {
    expect(descriptionIssue("x".repeat(251))).toBeUndefined();
  });

  it("accepts a description at the limit", () => {
    expect(
      descriptionIssue("x".repeat(BOOKING_DESCRIPTION_MAX_LENGTH))
    ).toBeUndefined();
  });

  it("refuses a description over the limit with a readable message", () => {
    expect(
      descriptionIssue("x".repeat(BOOKING_DESCRIPTION_MAX_LENGTH + 1))
    ).toBe("Description must be 5,000 characters or fewer");
  });

  it("counts a browser line break once, as the counter under the field does", () => {
    // A browser submits each line break as "\r\n". A list with one item per
    // line is at the limit when the user sees it at the limit.
    const lines = "x\r\n".repeat(BOOKING_DESCRIPTION_MAX_LENGTH / 2);
    expect(descriptionIssue(lines)).toBeUndefined();
  });
});

describe("getReserveStartBlockedReason", () => {
  const NOW = new Date("2026-10-20T12:00:00Z");

  beforeAll(() => {
    // why: the rule compares against the current time, so pin it
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  it("blocks a start that has already passed with the shared wording", () => {
    expect(
      getReserveStartBlockedReason({
        startDate: addHours(NOW, -1),
        bufferStartTime: 0,
      })
    ).toBe(BOOKING_RESERVE_BLOCKED_LABELS.START_PASSED);
  });

  it("blocks a passed start even when time limits are bypassed", () => {
    expect(
      getReserveStartBlockedReason({
        startDate: addMinutes(NOW, -5),
        bufferStartTime: 4,
        bypassTimeLimits: true,
      })
    ).toBe(BOOKING_RESERVE_BLOCKED_LABELS.START_PASSED);
  });

  it("allows a future start", () => {
    expect(
      getReserveStartBlockedReason({
        startDate: addHours(NOW, 1),
        bufferStartTime: 0,
      })
    ).toBeNull();
  });

  it("blocks a future start inside the buffer with the buffer message", () => {
    expect(
      getReserveStartBlockedReason({
        startDate: addHours(NOW, 1),
        bufferStartTime: 2,
      })
    ).toBe(
      "Start date must be at least 2 hours from now. Move it later to reserve."
    );
  });

  it("ignores the buffer when time limits are bypassed", () => {
    expect(
      getReserveStartBlockedReason({
        startDate: addHours(NOW, 1),
        bufferStartTime: 2,
        bypassTimeLimits: true,
      })
    ).toBeNull();
  });

  it("agrees with the form schema the server reserves with", () => {
    const settings = {
      bufferStartTime: 0,
      tagsRequired: false,
      maxBookingLength: null,
      maxBookingLengthSkipClosedDays: false,
    };
    const startDate = addMinutes(NOW, -30);
    const result = BookingFormSchema({
      prefs: prefsFor("UTC"),
      action: "reserve",
      workingHours: null,
      bookingSettings: settings,
    }).safeParse({
      name: "Camera kit",
      custodian: JSON.stringify({ id: "tm-1", name: "Sam" }),
      startDate: toIsoDateTimeToUserTimezone(startDate, "UTC").slice(0, 16),
      endDate: toIsoDateTimeToUserTimezone(addDays(NOW, 1), "UTC").slice(0, 16),
    });

    expect(
      !result.success &&
        result.error.issues.some((issue) => issue.path[0] === "startDate")
    ).toBe(true);
    expect(
      getReserveStartBlockedReason({ startDate, bufferStartTime: 0 })
    ).not.toBeNull();
  });

  it("leaves an unparseable date to the field's own error", () => {
    expect(
      getReserveStartBlockedReason({
        startDate: new Date("not a date"),
        bufferStartTime: 0,
      })
    ).toBeNull();
  });
});

describe("getReserveStartBoundary", () => {
  const NOW = new Date("2026-10-20T12:00:00Z");

  beforeAll(() => {
    // why: the boundary is relative to the current time, so pin it
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  it("is the buffer edge while the start is still clear of the buffer", () => {
    expect(
      getReserveStartBoundary({
        startDate: addHours(NOW, 5),
        bufferStartTime: 2,
      })
    ).toEqual(addHours(NOW, 3));
  });

  it("is the start itself once inside the buffer", () => {
    expect(
      getReserveStartBoundary({
        startDate: addHours(NOW, 1),
        bufferStartTime: 2,
      })
    ).toEqual(addHours(NOW, 1));
  });

  it("is the start itself without a buffer or when limits are bypassed", () => {
    expect(
      getReserveStartBoundary({
        startDate: addHours(NOW, 5),
        bufferStartTime: 0,
      })
    ).toEqual(addHours(NOW, 5));
    expect(
      getReserveStartBoundary({
        startDate: addHours(NOW, 5),
        bufferStartTime: 2,
        bypassTimeLimits: true,
      })
    ).toEqual(addHours(NOW, 5));
  });

  it("is null once the start has passed or cannot be read", () => {
    expect(
      getReserveStartBoundary({
        startDate: addMinutes(NOW, -1),
        bufferStartTime: 0,
      })
    ).toBeNull();
    expect(
      getReserveStartBoundary({
        startDate: new Date("not a date"),
        bufferStartTime: 0,
      })
    ).toBeNull();
  });
});
