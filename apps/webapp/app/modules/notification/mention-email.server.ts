/**
 * Mention emails
 *
 * The body of a delayed mention email job: one email to one person about one
 * booking, listing the comments on it that mention them and that they have
 * not read for at least {@link MENTION_EMAIL_DELAY_SECONDS}, as the settings
 * page promises. Nothing is decided when the job is queued. When it runs it
 * reads the rows as they are then, so a mention read in the meantime is left
 * out, and when all are read no email goes out at all.
 *
 * Timing: every mention has its own job, which starts once that mention is
 * old enough (`mentionEmailJob`). A job sends every mention of the person on
 * the booking that is old enough by then, so an email can carry several; a
 * mention younger than the delay is left for its own job. None is emailed
 * early, and none is left without a job.
 *
 * Each row is checked again before it is listed: the recipient is still a
 * member, may still read the booking's activity, and has the mention email
 * switch on. Only rows the delivery job already handled are read: that job
 * decides the hourly limit and closes the email step of a row past it.
 *
 * Sending: the email is rendered first. Then the rows are claimed with a
 * lease (`emailClaimedAt`), so two jobs never send the same mention; a claim
 * older than {@link EMAIL_CLAIM_LEASE_MS} belongs to a job that died and can
 * be taken again. The email goes straight to the mail server, and
 * `emailSentAt` is stamped only once it was accepted. There is no fallback to
 * the general email queue, which would send the rendered comments later with
 * no check. When the send fails the claim is released and the job throws, so
 * its own retry checks the rows again and sends them.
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
import { MENTION_GROUPS, mentionedThroughGroup } from "~/utils/mention-markdoc";
import { sanitizeNoteContent } from "~/utils/note-sanitizer.server";
import { scheduler } from "~/utils/scheduler.server";
import { resolveUserGreetingName } from "~/utils/user";
import {
  checkNotificationDelivery,
  getMentionNames,
  getMentionNamesForNotes,
  MENTION_EMAIL_DELAY_SECONDS,
  mentionEmailJob,
} from "./service.server";
import type { MentionEmailJob } from "./types";
import { USER_NAME_SELECT } from "../user/fields";

const MENTION_EMAIL_DELAY_MS = MENTION_EMAIL_DELAY_SECONDS * 1000;

/**
 * How long a claim holds. Longer than a job may run (it expires after five
 * minutes), so a live job never loses its rows to another.
 */
export const EMAIL_CLAIM_LEASE_MS = 10 * 60 * 1000;

/**
 * Sends one person the mentions they have left unread for at least the delay
 * on one booking, or nothing when there are none.
 *
 * @param job - Who to email, about which booking
 * @param now - The time the job runs; for tests
 * @throws When a database call fails or the email could not be sent, so
 *   pg-boss retries
 */
export async function deliverMentionEmail(
  { organizationId, recipientUserId, bookingId }: MentionEmailJob,
  now: Date = new Date()
): Promise<void> {
  const unread = await db.notification.findMany({
    where: {
      kind: "MENTION",
      organizationId,
      recipientUserId,
      readAt: null,
      emailSentAt: null,
      // Handled by the delivery job, which decides the hourly limit.
      deliveryCheckedAt: { not: null },
      // Old enough; a younger mention waits for its own job.
      createdAt: { lte: new Date(now.getTime() - MENTION_EMAIL_DELAY_MS) },
      mention: { bookingId },
      // Not claimed by another job that is still within its lease.
      OR: [
        { emailClaimedAt: null },
        {
          emailClaimedAt: {
            lt: new Date(now.getTime() - EMAIL_CLAIM_LEASE_MS),
          },
        },
      ],
    },
    select: {
      id: true,
      organizationId: true,
      recipientUserId: true,
      actorUserId: true,
      createdAt: true,
      mention: {
        select: { authorUserId: true, bookingId: true, bookingNoteId: true },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  const sendable: typeof unread = [];
  const closed: string[] = [];
  for (const notification of unread) {
    const check = await checkNotificationDelivery(notification);
    if (check.deliver && check.email) sendable.push(notification);
    else closed.push(notification.id);
  }
  // A row that will never be emailed (the switch is off, or the person may
  // no longer read the booking) has its email step closed, so the sweep does
  // not queue it again and again.
  if (closed.length > 0) {
    await db.notification.updateMany({
      where: { id: { in: closed }, organizationId, emailSentAt: null },
      data: { emailSentAt: now },
    });
  }
  if (sendable.length === 0) return;

  const noteIds = sendable.flatMap(({ mention }) =>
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
  if (!recipient || !booking) return;

  const contentByNoteId = new Map(
    notes.map(({ id, content }) => [id, content])
  );
  const [prefs, mentionNames, authorNames] = await Promise.all([
    resolveUserFormatPrefsById(recipientUserId, null),
    getMentionNamesForNotes({ organizationId, notes }),
    getMentionNames({
      organizationId,
      userIds: sendable.flatMap(({ mention }) =>
        mention ? [mention.authorUserId] : []
      ),
    }),
  ]);

  // A row whose comment is gone has nothing to show; it leaves with the
  // comment's cascade and is not listed.
  const listed = sendable.flatMap((notification) => {
    const mention = notification.mention;
    const noteId = mention?.bookingNoteId;
    const content = noteId && contentByNoteId.get(noteId);
    if (!mention || !noteId || !content) return [];
    const group = mentionedThroughGroup({ content, recipientUserId });
    return [
      {
        id: notification.id,
        noteId,
        authorName: authorNames[mention.authorUserId],
        text: sanitizeNoteContent(content, prefs, { mentionNames }),
        groupName: group ? MENTION_GROUPS[group].name : null,
      },
    ];
  });
  if (listed.length === 0) return;

  /** The email for some of the listed comments. */
  const render = async (comments: typeof listed) => {
    const props: MentionEmailProps = {
      greetingName: resolveUserGreetingName(recipient) || null,
      recipientEmail: recipient.email,
      workspaceName: booking.organization.name,
      organizationId,
      bookingId,
      bookingName: booking.name,
      comments: comments.map(({ authorName, text, groupName, noteId }) => ({
        authorName,
        text,
        groupName,
        noteId,
      })),
      customEmailFooter: booking.organization.customEmailFooter,
    };
    return {
      to: recipient.email,
      subject: mentionEmailSubject(booking.name),
      text: mentionEmailText(props),
      html: await mentionEmailHtml(props),
    };
  };

  // Rendered before any row is claimed, so a render failure loses nothing.
  let email = await render(listed);

  // Claim the rows: only rows still unread, unsent and free (or held past
  // the lease) are taken, and only the rows this run took go in the email,
  // so two runs can never send the same mention.
  const claimedAt = new Date();
  const ids = listed.map(({ id }) => id);
  const { count } = await db.notification.updateMany({
    where: {
      id: { in: ids },
      organizationId,
      readAt: null,
      emailSentAt: null,
      OR: [
        { emailClaimedAt: null },
        {
          emailClaimedAt: {
            lt: new Date(claimedAt.getTime() - EMAIL_CLAIM_LEASE_MS),
          },
        },
      ],
    },
    data: { emailClaimedAt: claimedAt },
  });
  if (count === 0) return;

  let claimed = listed;
  try {
    if (count < ids.length) {
      const rows = await db.notification.findMany({
        where: { id: { in: ids }, organizationId, emailClaimedAt: claimedAt },
        select: { id: true },
      });
      const claimedIds = new Set(rows.map(({ id }) => id));
      claimed = listed.filter(({ id }) => claimedIds.has(id));
      email = await render(claimed);
    }
    await triggerEmail(email);
  } catch (cause) {
    // Not sent: release the rows so the job's retry checks and sends them.
    await db.notification.updateMany({
      where: {
        id: { in: claimed.map(({ id }) => id) },
        organizationId,
        emailClaimedAt: claimedAt,
      },
      data: { emailClaimedAt: null },
    });
    throw new ShelfError({
      cause,
      message: "A mention email could not be sent.",
      additionalData: { organizationId, recipientUserId, bookingId },
      label: "Notification",
    });
  }

  // Sent: stamp the rows this run claimed.
  await db.notification.updateMany({
    where: {
      id: { in: claimed.map(({ id }) => id) },
      organizationId,
      emailClaimedAt: claimedAt,
    },
    data: { emailSentAt: new Date() },
  });

  Logger.info("notification.mention-email sent", {
    organizationId,
    bookingId,
    mentions: claimed.length,
  });
}

/**
 * How late a mention email may be before the sweep queues it again: the
 * delay, plus the time its own job may take to run and retry.
 */
const MENTION_EMAIL_OVERDUE_MS = MENTION_EMAIL_DELAY_MS + 20 * 60 * 1000;

/** How many overdue rows one sweep queues again. */
const OVERDUE_BATCH_SIZE = 500;

/**
 * Queues the email job again for every mention whose email is overdue: still
 * unread and unsent, delivered, older than {@link MENTION_EMAIL_OVERDUE_MS},
 * and not held by a live claim. Covers a job that used up its retries or was
 * lost. Run from the notification sweep.
 *
 * A row whose own job is still queued or retrying is not queued twice: the
 * job key is the notification's id. The job runs at once.
 *
 * @param now - The time the sweep runs; for tests
 * @returns How many rows were queued again
 * @throws When the database read or the queue write fails (the sweep logs it)
 */
export async function requeueOverdueMentionEmails(
  now: Date = new Date()
): Promise<number> {
  const rows = await db.notification.findMany({
    where: {
      kind: "MENTION",
      readAt: null,
      emailSentAt: null,
      deliveryCheckedAt: { not: null },
      createdAt: { lt: new Date(now.getTime() - MENTION_EMAIL_OVERDUE_MS) },
      OR: [
        { emailClaimedAt: null },
        {
          emailClaimedAt: {
            lt: new Date(now.getTime() - EMAIL_CLAIM_LEASE_MS),
          },
        },
      ],
      mention: { bookingId: { not: null } },
    },
    select: {
      id: true,
      organizationId: true,
      recipientUserId: true,
      mention: { select: { bookingId: true } },
    },
    orderBy: { createdAt: "asc" },
    take: OVERDUE_BATCH_SIZE,
  });

  const jobs = rows.flatMap(
    ({ id, organizationId, recipientUserId, mention }) =>
      mention?.bookingId
        ? [
            mentionEmailJob(
              id,
              { organizationId, recipientUserId, bookingId: mention.bookingId },
              now,
              { startAfter: now }
            ),
          ]
        : []
  );
  if (jobs.length > 0) await scheduler.insert(jobs);
  return jobs.length;
}
