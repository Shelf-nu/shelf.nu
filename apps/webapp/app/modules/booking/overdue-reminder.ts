/**
 * Overdue Reminder Timing
 *
 * Pure date math for the daily reminder an OVERDUE booking gets until it is
 * resolved. Every reminder is anchored to the booking's live end (`to`), not
 * to when the previous reminder ran, so reminders land at whole 24-hour steps
 * from the missed deadline (an hour off its wall-clock time across a daylight
 * saving change) and a late-running job never pushes the rest of the chain
 * later.
 *
 * @see {@link file://./worker.server.ts} the overdue handler and the reminder
 * job that schedule from these helpers
 */

/** The gap between two overdue reminders: one day. */
export const OVERDUE_REMINDER_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * The next time an overdue reminder is due: the earliest `to + k days`
 * (k >= 1) that is strictly after `now`. After an outage it skips the slots
 * already passed, so a delayed job queues one future reminder, never a burst.
 *
 * @param to - The booking's live end date (the missed deadline)
 * @param now - The current time
 * @returns When the next reminder should fire
 */
export function nextOverdueReminderAt(to: Date, now: Date): Date {
  const elapsed = now.getTime() - to.getTime();
  const slotsPassed = Math.max(
    0,
    Math.floor(elapsed / OVERDUE_REMINDER_INTERVAL_MS)
  );
  return new Date(
    to.getTime() + (slotsPassed + 1) * OVERDUE_REMINDER_INTERVAL_MS
  );
}

/**
 * Whole days a booking has been overdue, for the reminder's wording. Never
 * below 1: a reminder only goes out once a day has passed, and a job that
 * fires a moment early still reads as one day.
 *
 * @param to - The booking's live end date (the missed deadline)
 * @param now - The current time
 * @returns Whole days since `to`, at least 1
 */
export function daysOverdue(to: Date, now: Date): number {
  return Math.max(
    1,
    Math.floor((now.getTime() - to.getTime()) / OVERDUE_REMINDER_INTERVAL_MS)
  );
}
