import type { Prisma } from "@prisma/client";

/**
 * The user columns every audit-email recipient (creator + assignees) needs:
 * identity for the greeting/logs, plus the four format-preference columns so the
 * email fan-out resolves each recipient's date/time formatting from the loaded
 * row (no per-recipient DB fetch). Shared so the creator and assignee recipient
 * shapes never drift apart.
 */
const AUDIT_EMAIL_USER_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  displayName: true,
  email: true,
  dateFormat: true,
  timeFormat: true,
  weekStart: true,
  timeZone: true,
} satisfies Prisma.UserSelect;

/** Includes needed for audit to have all data required for emails */
export const AUDIT_INCLUDE_FOR_EMAIL = {
  createdBy: {
    select: AUDIT_EMAIL_USER_SELECT,
  },
  assignments: {
    include: {
      user: {
        select: AUDIT_EMAIL_USER_SELECT,
      },
    },
  },
  organization: {
    include: {
      owner: {
        select: { email: true },
      },
    },
  },
  _count: {
    select: { assets: true },
  },
} satisfies Prisma.AuditSessionInclude;

/**
 * This enum represents the types of different events that can be scheduled for an audit using PgBoss
 */
export enum AUDIT_SCHEDULER_EVENTS_ENUM {
  reminder24h = `audit-reminder-24h`,
  reminder4h = `audit-reminder-4h`,
  reminder1h = `audit-reminder-1h`,
  overdueNotice = `audit-overdue-notice`,
}

/**
 * The reminders sent to assignees before an audit's due date, each with the
 * time left as the reminder email words it.
 */
export const AUDIT_REMINDER_TIMEFRAMES = {
  REMINDER_24H: "24 hours",
  REMINDER_4H: "4 hours",
  REMINDER_1H: "1 hour",
} as const;

/** One of the reminders sent before an audit is due. */
export type AuditReminder = keyof typeof AUDIT_REMINDER_TIMEFRAMES;

/**
 * The columns the audits list can be sorted by, with their labels. The list
 * service sorts only by these keys; anything else falls back to `createdAt`.
 */
export const AUDIT_SORTING_OPTIONS = {
  name: "Name",
  createdAt: "Creation Date",
  dueDate: "Due date",
} as const;
