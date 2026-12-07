/**
 * Tests for the overdue reminder timing helpers: when the next daily reminder
 * is due and how many days overdue a booking is.
 *
 * @see {@link file://./overdue-reminder.ts}
 */
import { describe, expect, it } from "vitest";
import { daysOverdue, nextOverdueReminderAt } from "./overdue-reminder";

/** The booking's end; every reminder lands on this time of day. */
const TO = new Date("2030-06-01T15:00:00Z");

describe("nextOverdueReminderAt", () => {
  it("is one day after the end when the booking just turned overdue", () => {
    expect(nextOverdueReminderAt(TO, new Date("2030-06-01T15:00:05Z"))).toEqual(
      new Date("2030-06-02T15:00:00Z")
    );
  });

  it("keeps the end's time of day when a reminder fires a little late", () => {
    expect(nextOverdueReminderAt(TO, new Date("2030-06-03T15:02:00Z"))).toEqual(
      new Date("2030-06-04T15:00:00Z")
    );
  });

  it("skips to the next future slot after a long outage, never queuing a past time", () => {
    expect(nextOverdueReminderAt(TO, new Date("2030-06-10T20:00:00Z"))).toEqual(
      new Date("2030-06-11T15:00:00Z")
    );
  });

  it("moves a full day on when now is exactly on a slot", () => {
    expect(nextOverdueReminderAt(TO, new Date("2030-06-02T15:00:00Z"))).toEqual(
      new Date("2030-06-03T15:00:00Z")
    );
  });
});

describe("daysOverdue", () => {
  it("counts whole days past the end", () => {
    expect(daysOverdue(TO, new Date("2030-06-03T15:01:00Z"))).toBe(2);
  });

  it("is at least 1", () => {
    expect(daysOverdue(TO, new Date("2030-06-02T14:59:00Z"))).toBe(1);
  });
});
