import type { AuditForEmail } from "~/emails/audit-updates-template";
import { auditUpdatesTemplateString } from "~/emails/audit-updates-template";
import { sendEmail, sendEmailAndWait } from "~/emails/mail.server";
import { auditEmailSubject, PUSH_MESSAGES } from "~/modules/push/messages";
import { sendPush } from "~/modules/push/service.server";
import type { ClientHint } from "~/utils/client-hints";
import {
  formatDate,
  resolveFormatPrefs,
  type RawFormatPrefs,
  type ResolvedFormatPrefs,
} from "~/utils/date-format";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { SERVER_URL } from "~/utils/env";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import type { UserNameFields } from "~/utils/user";
import { resolveUserDisplayName } from "~/utils/user";
import { AUDIT_REMINDER_TIMEFRAMES } from "./constants";
import type { AuditReminder } from "./constants";
import { auditResultEmailLines } from "./quantity";
import type { AuditResult } from "./quantity";

type BasicAuditEmailContentArgs = {
  auditName: string;
  assetsCount: number;
  creatorName: string;
  description?: string | null;
  dueDate?: Date | null;
  /**
   * Fully-resolved formatting preferences of the RECIPIENT of this email —
   * used to render the due/completed dates in their locale/timezone.
   */
  prefs: ResolvedFormatPrefs;
  auditId: string;
  organizationId?: string;
  customEmailFooter?: string | null;
};

/**
 * Base content for audit-related emails (plain text version).
 * Provides general info in a standardized format.
 */
export const baseAuditTextEmailContent = ({
  auditName,
  creatorName,
  assetsCount,
  description,
  dueDate,
  prefs,
  auditId,
  organizationId,
  customEmailFooter,
  emailContent,
}: BasicAuditEmailContentArgs & { emailContent: string }) => {
  const dueDateText = dueDate
    ? `Due date: ${formatDate(dueDate, prefs, { includeTime: true })}\n`
    : "";
  const orgQuery = organizationId ? `?orgId=${organizationId}` : "";

  return `Howdy,

${emailContent}

${auditName} | ${assetsCount} ${assetsCount === 1 ? "asset" : "assets"}

Created by: ${creatorName}
${dueDateText}${description ? `Description: ${description}\n` : ""}
To view the audit, follow the link below:
${SERVER_URL}/audits/${auditId}/overview${orgQuery}
${customEmailFooter ? `\n---\n${customEmailFooter}\n` : ""}
Thanks,
The Shelf Team
`;
};

/**
 * Email content when an audit is assigned to a user
 */
export const auditAssignedEmailContent = (args: BasicAuditEmailContentArgs) =>
  baseAuditTextEmailContent({
    ...args,
    emailContent: `You've been assigned to audit: "${args.auditName}".`,
  });

/**
 * Builds the plain-text body for the audit-cancelled email.
 *
 * `cancelledByName` is the user who actually performed the cancellation —
 * may differ from `creatorName` (the audit's original creator) when an
 * admin/owner cancels an audit a team member created.
 *
 * @param args - Standard audit email args plus the resolved canceller name.
 * @param args.cancelledByName - Display name of the acting canceller, used
 *   in the body sentence ("cancelled by {cancelledByName}").
 * @returns The full plain-text email body produced by
 *   {@link baseAuditTextEmailContent}.
 */
export const auditCancelledEmailContent = (
  args: BasicAuditEmailContentArgs & { cancelledByName: string }
) =>
  baseAuditTextEmailContent({
    ...args,
    emailContent: `The audit "${args.auditName}" has been cancelled by ${args.cancelledByName}. This audit is no longer active.`,
  });

/**
 * Email content when an audit is completed
 */
export const auditCompletedEmailContent = (
  args: BasicAuditEmailContentArgs & {
    completedAt: Date;
    wasOverdue: boolean;
    /** What the audit found, printed as a "Result:" block. */
    result: AuditResult;
  }
) => {
  const orgQuery = args.organizationId ? `?orgId=${args.organizationId}` : "";
  const receiptQuery = orgQuery ? `${orgQuery}&receipt=1` : "?receipt=1";
  const completedDateText = formatDate(args.completedAt, args.prefs, {
    includeTime: true,
  });

  const dueDateText = args.dueDate
    ? formatDate(args.dueDate, args.prefs, { includeTime: true })
    : null;

  let statusMessage = `The audit "${args.auditName}" has been completed on ${completedDateText}.`;

  if (dueDateText) {
    if (args.wasOverdue) {
      statusMessage += `\n\nThis audit was completed after the due date (${dueDateText}). ⚠️`;
    } else {
      statusMessage += `\n\nThis audit was completed before the due date (${dueDateText}). ✅`;
    }
  }

  statusMessage += `\n\nResult:\n${auditResultEmailLines(args.result).join(
    "\n"
  )}`;

  // Include a direct receipt link for the completion email.
  statusMessage += `\n\nDownload receipt:\n${SERVER_URL}/audits/${args.auditId}/overview${receiptQuery}`;

  return baseAuditTextEmailContent({
    ...args,
    emailContent: statusMessage,
  });
};

/**
 * Generic email content for audit reminders
 * @param timeframe - Human-readable timeframe (e.g., "24 hours", "4 hours", "1 hour")
 */
export const auditReminderEmailContent = (
  args: BasicAuditEmailContentArgs & { timeframe: string }
) =>
  baseAuditTextEmailContent({
    ...args,
    emailContent: `Reminder: The audit "${args.auditName}" is due in ${args.timeframe}.`,
  });

/**
 * Email content for overdue audits
 */
export const auditOverdueEmailContent = (args: BasicAuditEmailContentArgs) =>
  baseAuditTextEmailContent({
    ...args,
    emailContent: `The audit "${args.auditName}" is now overdue. Make sure it's finished as soon as possible.`,
  });

/**
 * Pushes "You've been assigned to audit" to one assignee's devices, with the
 * due date in their own format. Fire-and-forget: it only queues the push.
 *
 * @param params.audit - The audit the person was assigned to
 * @param params.assigneeUserId - The recipient
 * @param params.prefs - The recipient's resolved date and time preferences
 */
export function sendAuditAssignedPush({
  audit,
  assigneeUserId,
  prefs,
}: {
  audit: AuditForEmail;
  assigneeUserId: string;
  prefs: ResolvedFormatPrefs;
}) {
  void sendPush({
    userIds: [assigneeUserId],
    ...PUSH_MESSAGES.AUDIT_ASSIGNED({
      auditId: audit.id,
      organizationId: audit.organizationId,
      auditName: audit.name,
      dueDate: audit.dueDate
        ? formatDate(audit.dueDate, prefs, { includeTime: true })
        : undefined,
    }),
  });
}

/**
 * Emails a user assigned to an audit, with dates in their own format. The
 * push is sent separately by {@link sendAuditAssignedPush}, so a slow mail
 * server never holds it back.
 */
export async function sendAuditAssignedEmail({
  audit,
  assigneeEmail,
  assigneeName,
  assigneeUserId,
  hints,
}: {
  audit: AuditForEmail;
  assigneeEmail: string;
  assigneeName: string;
  /** The assignee (recipient) user id — used to resolve their format prefs. */
  assigneeUserId: string;
  hints: ClientHint;
}) {
  const creatorName = resolveUserDisplayName(audit.createdBy);
  const assetCount = audit._count.assets;

  try {
    // Recipient-specific prefs. Only a userId is available here (no assignee row
    // is passed to this singular sender), so a single fetch is acceptable — one
    // email, one lookup. hints is the null-field fallback. Resolved INSIDE the
    // try so a DB rejection is caught and logged here rather than surfacing as
    // an unhandled rejection in the fire-and-forget caller.
    const prefs = await resolveUserFormatPrefsById(assigneeUserId, hints);

    const html = await auditUpdatesTemplateString({
      audit,
      heading: `🔍 You've been assigned to audit: "${audit.name}"`,
      prefs,
      assetCount,
    });

    // Awaited so the caller's loop only moves on once this email is sent or
    // its queue fallback has been tried. sendEmailAndWait logs its own send
    // and enqueue failures and does not reject; it resolves false when both
    // failed, and then nothing was handed off.
    const handedOff = await sendEmailAndWait({
      to: assigneeEmail,
      subject: auditEmailSubject("ASSIGNED", audit.name),
      text: auditAssignedEmailContent({
        auditName: audit.name,
        assetsCount: assetCount,
        creatorName,
        description: audit.description,
        dueDate: audit.dueDate,
        prefs,
        auditId: audit.id,
        customEmailFooter: audit.organization.customEmailFooter,
      }),
      html,
    });

    if (handedOff) {
      Logger.info(
        `Audit assignment email handed off for ${assigneeName} (${assigneeEmail}) for audit: ${audit.name}`
      );
    }
  } catch (emailError) {
    Logger.error(
      new ShelfError({
        cause: emailError,
        message: "Failed to send audit assignment email",
        additionalData: {
          auditId: audit.id,
          assigneeEmail,
          assigneeName,
        },
        label: "Audit",
      })
    );
  }
}

/**
 * Sends an "audit cancelled" email to each provided recipient.
 *
 * Recipient construction (assigneesToNotify) is the caller's responsibility —
 * the service decides who to notify. This function only handles delivery and
 * fan-out: per recipient it builds the plain-text + HTML versions, calls
 * {@link sendEmail}, and logs success or wraps any per-send failure in a
 * {@link ShelfError} via {@link Logger.error}. Failures for one recipient do
 * not stop sends to the others.
 *
 * @param args
 * @param args.audit - Audit record with the metadata embedded in the email
 *   (name, dueDate, organization, asset count, etc.).
 * @param args.assigneesToNotify - Recipients with email + display fields.
 *   Pass an empty array to skip sending entirely.
 * @param args.cancelledByName - Display name of the acting canceller. May
 *   differ from `audit.createdBy` when an admin/owner cancels someone
 *   else's audit; recipients see this name in the body, not the creator's.
 * @param args.hints - Client hints used as the null-field fallback when a
 *   recipient row is missing one of the four raw format-preference columns.
 * @returns void. Per-recipient send errors are logged, not thrown.
 */
export function sendAuditCancelledEmails({
  audit,
  assigneesToNotify,
  cancelledByName,
  hints,
}: {
  audit: AuditForEmail;
  assigneesToNotify: Array<{
    userId: string;
    // The four raw format-preference columns (via RawFormatPrefs) travel on
    // each recipient row so per-recipient prefs resolve from the loaded row —
    // no per-recipient DB fetch (avoids an N+1 in the bulk fan-out).
    user: UserNameFields & { email: string } & RawFormatPrefs;
  }>;
  /**
   * Display name of the user who actually cancelled the audit. May differ
   * from the original creator when an admin/owner cancels someone else's
   * audit — recipients see the real canceller, not the creator.
   */
  cancelledByName: string;
  hints: ClientHint;
}) {
  const creatorName = resolveUserDisplayName(audit.createdBy);
  const assetCount = audit._count.assets;

  if (assigneesToNotify.length === 0) {
    return;
  }

  assigneesToNotify.forEach(async (assignment) => {
    try {
      // Pure resolve from the already-loaded assignee row; hints is the
      // null-field fallback only. resolveFormatPrefs reads the four raw pref
      // fields off user.
      const prefs = resolveFormatPrefs(assignment.user, hints);

      const html = await auditUpdatesTemplateString({
        audit,
        heading: `❌ Audit cancelled: "${audit.name}"`,
        prefs,
        assetCount,
      });

      sendEmail({
        to: assignment.user.email,
        subject: `❌ Audit cancelled: "${audit.name}" - shelf.nu`,
        text: auditCancelledEmailContent({
          auditName: audit.name,
          assetsCount: assetCount,
          creatorName,
          cancelledByName,
          description: audit.description,
          dueDate: audit.dueDate,
          prefs,
          auditId: audit.id,
          customEmailFooter: audit.organization.customEmailFooter,
        }),
        html,
      });

      const assigneeName =
        resolveUserDisplayName(assignment.user) || "Unknown User";
      Logger.info(
        `Audit cancellation email sent to ${assigneeName} (${assignment.user.email})`
      );
    } catch (emailError) {
      Logger.error(
        new ShelfError({
          cause: emailError,
          message: "Failed to send audit cancellation email",
          additionalData: {
            auditId: audit.id,
            userId: assignment.userId,
            email: assignment.user.email,
          },
          label: "Audit",
        })
      );
    }
  });
}

/**
 * Send email notification to assignees when audit is completed.
 *
 * @param result - What the audit found, from `summarizeAudit`; the email
 *   states it so a pool counted short does not read as found
 */
export function sendAuditCompletedEmail({
  audit,
  assigneesToNotify,
  hints,
  completedAt,
  wasOverdue,
  result,
}: {
  audit: AuditForEmail;
  assigneesToNotify: Array<{
    userId: string;
    // Raw format-preference columns travel on each recipient row so prefs
    // resolve from the loaded row — no per-recipient DB fetch (no N+1).
    user: UserNameFields & { email: string } & RawFormatPrefs;
  }>;
  hints: ClientHint;
  completedAt: Date;
  wasOverdue: boolean;
  result: AuditResult;
}): void {
  const creatorName = resolveUserDisplayName(audit.createdBy) || "Unknown User";
  const assetCount = audit._count.assets;

  if (assigneesToNotify.length === 0) {
    return;
  }

  assigneesToNotify.forEach(async (assignment) => {
    try {
      // Pure resolve from the already-loaded assignee row; hints is the
      // null-field fallback only.
      const prefs = resolveFormatPrefs(assignment.user, hints);

      const html = await auditUpdatesTemplateString({
        audit,
        heading: `✅ Audit completed: "${audit.name}"`,
        prefs,
        assetCount,
        completedAt,
        wasOverdue,
        resultLines: auditResultEmailLines(result),
      });

      sendEmail({
        to: assignment.user.email,
        subject: `✅ Audit completed: "${audit.name}" - shelf.nu`,
        text: auditCompletedEmailContent({
          auditName: audit.name,
          assetsCount: assetCount,
          creatorName,
          description: audit.description,
          dueDate: audit.dueDate,
          prefs,
          auditId: audit.id,
          organizationId: audit.organizationId,
          customEmailFooter: audit.organization.customEmailFooter,
          completedAt,
          wasOverdue,
          result,
        }),
        html,
      });

      const assigneeName =
        resolveUserDisplayName(assignment.user) || "Unknown User";
      Logger.info(
        `Audit completion email sent to ${assigneeName} (${assignment.user.email})`
      );
    } catch (emailError) {
      Logger.error(
        new ShelfError({
          cause: emailError,
          message: "Failed to send audit completion email",
          additionalData: {
            auditId: audit.id,
            userId: assignment.userId,
            email: assignment.user.email,
          },
          label: "Audit",
        })
      );
    }
  });
}

/**
 * Sends an audit reminder to its assignees: an email to each, and one push to
 * them all.
 *
 * @param reminder - Which reminder this is; sets the time left that the email
 *   and the push name
 */
export function sendAuditReminderEmail({
  audit,
  assignees,
  hints,
  reminder,
}: {
  audit: AuditForEmail;
  assignees: Array<{
    userId: string;
    user: UserNameFields & { email: string } & RawFormatPrefs;
  }>;
  hints: ClientHint;
  reminder: AuditReminder;
}): void {
  const timeframe = AUDIT_REMINDER_TIMEFRAMES[reminder];
  const heading = `🔔 Audit due in ${timeframe}`;
  const creatorName = resolveUserDisplayName(audit.createdBy) || "Unknown User";
  const assetCount = audit._count.assets;

  assignees.forEach(async (assignment) => {
    try {
      // Resolve THIS recipient's stored formatting prefs (their own
      // dateFormat/timeFormat/timeZone), not the scheduler-captured creator
      // hints, so each recipient sees their own format and time zone.
      // AUDIT_INCLUDE_FOR_EMAIL carries the raw preference columns on each
      // assignee, so prefs resolve from the loaded row (no per-recipient
      // DB fetch); `hints` is the null-field fallback only.
      const prefs = resolveFormatPrefs(assignment.user, hints);

      const html = await auditUpdatesTemplateString({
        audit,
        heading,
        prefs,
        assetCount,
      });

      sendEmail({
        to: assignment.user.email,
        subject: auditEmailSubject(reminder, audit.name),
        text: auditReminderEmailContent({
          auditName: audit.name,
          assetsCount: assetCount,
          creatorName,
          description: audit.description,
          dueDate: audit.dueDate,
          prefs,
          auditId: audit.id,
          customEmailFooter: audit.organization.customEmailFooter,
          timeframe,
        }),
        html,
      });

      const assigneeName =
        resolveUserDisplayName(assignment.user) || "Unknown User";
      Logger.info(
        `${timeframe} reminder email sent to ${assigneeName} (${assignment.user.email})`
      );
    } catch (emailError) {
      Logger.error(
        new ShelfError({
          cause: emailError,
          message: `Failed to send ${timeframe} reminder email`,
          additionalData: {
            auditId: audit.id,
            userId: assignment.userId,
            email: assignment.user.email,
          },
          label: "Audit",
        })
      );
    }
  });

  void sendPush({
    userIds: assignees.map(({ userId }) => userId),
    ...PUSH_MESSAGES[`AUDIT_${reminder}`]({
      auditId: audit.id,
      organizationId: audit.organizationId,
      auditName: audit.name,
    }),
  });
}

/**
 * Sends the overdue notice to the audit's creator and assignees: an email to
 * each, and one push to them all.
 *
 * Each recipient's dates are rendered in THEIR OWN stored formatting prefs
 * (dateFormat/timeFormat/timeZone), read from the columns on their row; the
 * scheduler-captured request `hints` fill any preference they have not set.
 */
export function sendAuditOverdueEmail({
  audit,
  recipients,
  hints,
}: {
  audit: AuditForEmail;
  recipients: Array<
    {
      /** The recipient's user id, which their push goes to. */
      userId: string;
      email: string;
    } & UserNameFields &
      RawFormatPrefs
  >;
  hints: ClientHint;
}): void {
  const creatorName = resolveUserDisplayName(audit.createdBy) || "Unknown User";
  const assetCount = audit._count.assets;

  recipients.forEach(async (recipient) => {
    try {
      // Resolve THIS recipient's stored formatting prefs from the loaded row
      // (AUDIT_INCLUDE_FOR_EMAIL carries the raw pref columns), not the
      // scheduler-captured creator hints — no per-recipient DB fetch. `hints` is
      // the null-field fallback.
      const prefs = resolveFormatPrefs(recipient, hints);

      const html = await auditUpdatesTemplateString({
        audit,
        heading: `⚠️ Audit overdue: "${audit.name}"`,
        prefs,
        assetCount,
      });

      sendEmail({
        to: recipient.email,
        subject: auditEmailSubject("OVERDUE", audit.name),
        text: auditOverdueEmailContent({
          auditName: audit.name,
          assetsCount: assetCount,
          creatorName,
          description: audit.description,
          dueDate: audit.dueDate,
          prefs,
          auditId: audit.id,
          customEmailFooter: audit.organization.customEmailFooter,
        }),
        html,
      });

      const recipientName = resolveUserDisplayName(recipient) || "Unknown User";
      Logger.info(
        `Overdue notice email sent to ${recipientName} (${recipient.email})`
      );
    } catch (emailError) {
      Logger.error(
        new ShelfError({
          cause: emailError,
          message: "Failed to send overdue notice email",
          additionalData: {
            auditId: audit.id,
            email: recipient.email,
          },
          label: "Audit",
        })
      );
    }
  });

  void sendPush({
    userIds: recipients.map(({ userId }) => userId),
    ...PUSH_MESSAGES.AUDIT_OVERDUE({
      auditId: audit.id,
      organizationId: audit.organizationId,
      auditName: audit.name,
    }),
  });
}
