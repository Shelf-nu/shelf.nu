/**
 * Mention emails
 *
 * The `email` job on the mention email queue. One job per comment (and one per
 * role mention, queued by its fan-out job) runs
 * {@link MENTION_EMAIL_DELAY_SECONDS} after the comment. For each person the
 * comment mentions, it sends ONE email listing every mention of theirs on
 * that booking they have not read and have not been emailed about, whichever
 * comment it is on, and nothing when there is none. So a burst of comments on
 * one booking is one email, and the jobs of the later comments find those
 * rows already emailed and send nothing. It starts from everyone the comment
 * mentions, read or not: another comment's email may have claimed this
 * comment's row and released it again after a failed send, and only the
 * person's own unread rows decide whether anything is left to send.
 *
 * Each recipient with something to send is checked again first: still a member, may still read the
 * booking's activity (`canBeMentioned`), and has the mention email switch on.
 *
 * "Send" means: this job renders the email and hands it to the mail server
 * itself ({@link triggerEmail}), right after that person's checks, so the
 * checks hold at the moment the email leaves. It never goes through the
 * shared `email-queue`, where booking and invite emails wait for their
 * retries. Emails go one after another with a pause between them
 * ({@link MENTION_EMAIL_SEND_INTERVAL_MS}), and the worker runs one email job
 * at a time per machine. 300 people take 300 times (the mail server's reply
 * time + the pause): about a minute and a half when the server answers at
 * once, about six minutes when it takes a second per email.
 *
 * The rows are claimed by stamping `emailQueuedAt` (the moment the email was
 * sent) before sending, in one update that only matches rows still unread
 * and not yet emailed, so two jobs running at once never list the same row.
 * If rendering or sending fails, the claim is released and the job throws at
 * the end, so its retry emails them.
 *
 * @see {@link file://./service.server.ts} where the job is queued
 * @see {@link file://../../emails/mention-digest.tsx} the email
 */
import { db } from "~/database/db.server";
import { triggerEmail } from "~/emails/email.worker.server";
import {
  mentionEmailHtml,
  mentionEmailSubject,
  mentionEmailText,
} from "~/emails/mention-digest";
import type { MentionEmailProps } from "~/emails/mention-digest";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { isMentionRole, mentionRoleLabel } from "~/utils/mention-markdoc";
import { sanitizeNoteContent } from "~/utils/note-sanitizer.server";
import { resolveUserGreetingName } from "~/utils/user";
import {
  checkNotificationDelivery,
  getMentionNames,
  getMentionNamesForNotes,
  MENTION_EMAIL_DELAY_SECONDS,
  mentionEmailJob,
  queueMentionJobs,
} from "./service.server";
import type { MentionEmailJob } from "./types";
import { USER_NAME_SELECT } from "../user/fields";

/**
 * The most people one run of an email job handles. Each takes a handful of
 * reads, one send and a pause, so a run takes about a minute, well inside the
 * job's expiry; the rest go to a follow-on job.
 */
export const MAX_RECIPIENTS_PER_EMAIL_JOB = 50;

/**
 * The pause after each mention email, so one machine sends at most four mention emails a second
 * and a large role mention reaches the mail server at a steady rate.
 */
export const MENTION_EMAIL_SEND_INTERVAL_MS = 250;

/** One unread, not yet emailed mention, as the job reads it. */
type PendingMention = {
  id: string;
  createdAt: Date;
  mention: {
    authorUserId: string;
    bookingNoteId: string | null;
    viaRole: string | null;
  } | null;
};

/**
 * Sends the delayed mention emails for one comment: the body of an `email`
 * job. See the module comment for what goes in each email.
 *
 * @param job - The comment, its workspace, and the role mention if any
 * @param now - The time of the run
 * @returns How many emails were sent
 * @throws {ShelfError} When an email could not be rendered or sent, or the
 *   next run could not be queued, after
 *   the other recipients were handled, so pg-boss retries
 */
export async function deliverMentionEmail(
  job: Omit<MentionEmailJob, "kind">,
  now: Date = new Date()
): Promise<number> {
  const { organizationId, bookingNoteId, afterRecipientUserId } = job;
  const note = await db.bookingNote.findFirst({
    where: { id: bookingNoteId, booking: { organizationId } },
    select: { bookingId: true },
  });
  // The comment was deleted, and its notifications with it.
  if (!note) return 0;
  const { bookingId } = note;

  // Everyone this comment mentions, read or not: an email for another
  // comment can have claimed this comment's row, failed and released it, and
  // the person may since have read only that other comment. Each person's
  // unread, unclaimed rows on the booking are what decide below.
  const waiting = await db.notification.findMany({
    where: {
      organizationId,
      kind: "MENTION",
      mention: { bookingNoteId },
      ...(afterRecipientUserId && {
        recipientUserId: { gt: afterRecipientUserId },
      }),
    },
    select: {
      recipientUserId: true,
      mention: { select: { authorUserId: true } },
    },
    // A person has one notification per comment, so one row is one
    // recipient. One more than a run handles, to know whether more wait.
    orderBy: { recipientUserId: "asc" },
    take: MAX_RECIPIENTS_PER_EMAIL_JOB + 1,
  });
  const thisRun = waiting.slice(0, MAX_RECIPIENTS_PER_EMAIL_JOB);
  const recipients = new Map<string, string>();
  for (const { recipientUserId, mention } of thisRun) {
    if (mention) recipients.set(recipientUserId, mention.authorUserId);
  }
  // More recipients than one run handles: queue the next run for them now,
  // so a role of any size is emailed in bounded steps.
  // A next run that could not be queued fails this one (after it has done
  // its own recipients), so the job is retried and queues it again.
  let failure: unknown = null;
  const last = thisRun[thisRun.length - 1];
  if (waiting.length > MAX_RECIPIENTS_PER_EMAIL_JOB && last) {
    const queuedNext = await queueMentionJobs([
      mentionEmailJob(
        { ...job, afterRecipientUserId: last.recipientUserId },
        new Date(now.getTime() - MENTION_EMAIL_DELAY_SECONDS * 1000)
      ),
    ]);
    if (!queuedNext) failure = new Error("The next email run was not queued.");
  }

  let sent = 0;
  for (const [recipientUserId, authorUserId] of recipients) {
    try {
      if (
        await emailRecipient({
          organizationId,
          bookingId,
          recipientUserId,
          authorUserId,
          now,
        })
      ) {
        sent += 1;
        await pause(MENTION_EMAIL_SEND_INTERVAL_MS);
      }
    } catch (cause) {
      failure ??= cause;
      // A refused send pauses too: a mail server failing fast must not be
      // sent the rest of the run at once.
      await pause(MENTION_EMAIL_SEND_INTERVAL_MS);
    }
  }

  if (failure) {
    throw new ShelfError({
      cause: failure,
      // An email that could not be sent, or a next run that could not be
      // queued: either way the retry finishes the job.
      message: "The mention email job did not finish.",
      additionalData: { organizationId, bookingNoteId, bookingId },
      label: "Notification",
    });
  }
  Logger.info("notification.mention-email done", {
    organizationId,
    bookingNoteId,
    recipients: recipients.size,
    sent,
  });
  return sent;
}

/** Waits `ms` milliseconds. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Emails one person every unread, not yet emailed mention of theirs on one
 * booking, after checking they may still be told.
 *
 * @returns Whether an email was sent
 * @throws When rendering or sending fails; the claimed rows are released
 *   first
 */
async function emailRecipient({
  organizationId,
  bookingId,
  recipientUserId,
  authorUserId,
  now,
}: {
  organizationId: string;
  bookingId: string;
  recipientUserId: string;
  /** The author of the comment that triggered the job, for the check. */
  authorUserId: string;
  now: Date;
}): Promise<boolean> {
  const pending: PendingMention[] = await db.notification.findMany({
    where: {
      organizationId,
      recipientUserId,
      kind: "MENTION",
      readAt: null,
      emailQueuedAt: null,
      mention: { bookingId },
    },
    select: {
      id: true,
      createdAt: true,
      mention: {
        select: { authorUserId: true, bookingNoteId: true, viaRole: true },
      },
    },
    orderBy: { createdAt: "asc" },
  });
  if (pending.length === 0) return false;

  const check = await checkNotificationDelivery({
    organizationId,
    recipientUserId,
    mention: { authorUserId, bookingId },
  });
  if (!check.deliver || !check.email) {
    Logger.info("notification.mention-email skipped", {
      organizationId,
      bookingId,
      reason: check.deliver ? "emailsOff" : check.reason,
    });
    return false;
  }

  // The claim: only rows still unread and not yet emailed match, so a row
  // another run claimed first is not listed here.
  const claimed = await db.notification.updateManyAndReturn({
    where: {
      id: { in: pending.map(({ id }) => id) },
      organizationId,
      readAt: null,
      emailQueuedAt: null,
    },
    data: { emailQueuedAt: now },
    select: { id: true },
  });
  const claimedIds = new Set(claimed.map(({ id }) => id));
  const rows = pending.filter(({ id }) => claimedIds.has(id));
  if (rows.length === 0) return false;

  try {
    const email = await renderMentionEmail({
      organizationId,
      bookingId,
      recipientUserId,
      rows,
    });
    if (!email) return false;
    await triggerEmail(email);
    return true;
  } catch (cause) {
    // Not sent: release the rows so the job's retry emails them.
    await db.notification.updateMany({
      where: {
        id: { in: rows.map(({ id }) => id) },
        organizationId,
        emailQueuedAt: now,
      },
      data: { emailQueuedAt: null },
    });
    throw cause;
  }
}

/**
 * Renders the email for one recipient's claimed rows.
 *
 * @returns The email, or `null` when there is nothing to show (the person or
 *   the booking is gone, or every listed comment was deleted)
 * @throws When a read or the render fails
 */
async function renderMentionEmail({
  organizationId,
  bookingId,
  recipientUserId,
  rows,
}: {
  organizationId: string;
  bookingId: string;
  recipientUserId: string;
  rows: PendingMention[];
}) {
  const noteIds = rows.flatMap(({ mention }) =>
    mention?.bookingNoteId ? [mention.bookingNoteId] : []
  );
  const [recipient, booking, notes] = await Promise.all([
    db.user.findUnique({
      where: { id: recipientUserId },
      select: { email: true, ...USER_NAME_SELECT },
    }),
    db.booking.findFirst({
      where: { id: bookingId, organizationId },
      select: {
        name: true,
        organization: { select: { name: true, customEmailFooter: true } },
      },
    }),
    db.bookingNote.findMany({
      where: { id: { in: noteIds }, bookingId, booking: { organizationId } },
      select: { id: true, content: true, type: true },
    }),
  ]);
  if (!recipient || !booking) return null;

  const contentByNoteId = new Map(
    notes.map(({ id, content }) => [id, content])
  );
  const [prefs, mentionNames, authorNames] = await Promise.all([
    resolveUserFormatPrefsById(recipientUserId, null),
    getMentionNamesForNotes({ organizationId, notes }),
    getMentionNames({
      organizationId,
      userIds: rows.flatMap(({ mention }) =>
        mention ? [mention.authorUserId] : []
      ),
    }),
  ]);

  const comments = rows.flatMap(({ mention }) => {
    const noteId = mention?.bookingNoteId;
    const content = noteId && contentByNoteId.get(noteId);
    if (!mention || !noteId || !content) return [];
    return [
      {
        noteId,
        authorName: authorNames[mention.authorUserId],
        text: sanitizeNoteContent(content, prefs, { mentionNames }),
        groupName: isMentionRole(mention.viaRole)
          ? mentionRoleLabel(mention.viaRole)
          : null,
      },
    ];
  });
  if (comments.length === 0) return null;

  const props: MentionEmailProps = {
    greetingName: resolveUserGreetingName(recipient) || null,
    recipientEmail: recipient.email,
    workspaceName: booking.organization.name,
    organizationId,
    bookingId,
    bookingName: booking.name,
    comments,
    customEmailFooter: booking.organization.customEmailFooter,
  };
  return {
    to: recipient.email,
    subject: mentionEmailSubject(booking.name),
    text: mentionEmailText(props),
    html: await mentionEmailHtml(props),
  };
}
