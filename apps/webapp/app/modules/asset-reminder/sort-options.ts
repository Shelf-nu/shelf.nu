/**
 * Reminder list sort options
 *
 * The columns the reminders list can be sorted by, with their labels. The
 * sort control shows them, and the list service sorts only by these keys.
 *
 * @see {@link file://./service.server.ts} getPaginatedAndFilterableReminders
 */
export const REMINDERS_SORTING_OPTIONS = {
  name: "Name",
  alertDateTime: "Alert Time",
  createdAt: "Date Created",
  updatedAt: "Date Updated",
} as const;
