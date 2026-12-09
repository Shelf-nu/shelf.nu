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
 * Timing: a mention younger than the delay is not sent yet. When some are
 * left, the job queues one follow-up for the moment the oldest of them turns
 * old enough, so none is emailed early and none is left behind.
 *
 * Each row is checked again before it is listed: the recipient is still a
 * member, may still read the booking's activity, and has the mention email
 * switch on. Only rows the delivery job already handled are read: that job
 * decides the hourly limit and closes the email step of a row past it.
 *
 * Sending: the email is rendered first, then the rows are claimed by
 * stamping `emailSentAt`, then it is handed straight to the mail server.
 * There is no fallback to the general email queue, which would send the
 * rendered comments later with no check. When the send fails the claim is
 * released and the job throws, so its own retry checks the rows again and
 * sends them.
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
import { resolveUserGreetingName } from "~/utils/user";
import {
  checkNotificationDelivery,
  getMentionNames,
  getMentionNamesForNotes,
  MENTION_EMAIL_DELAY_SECONDS,
  queueMentionEmail,
} from "./service.server";
import type { MentionEmailJob } from "./types";
import { USER_NAME_SELECT } from "../user/fields";

const MENTION_EMAIL_DELAY_MS = MENTION_EMAIL_DELAY_SECONDS * 1000;

/**
 * Sends one person the mentions they have left unread for at least the delay
 * on one booking, or nothing when there are none.
 *
 * @param job - Who to email, about which booking
 * @param now - The time the job runs; for tests
 * @throws When a database call or the queue fails, or the email could not be
 *   sent, so pg-boss retries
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
      pushQueuedAt: { not: null },
      mention: { bookingId },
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

  const dueBy = now.getTime() - MENTION_EMAIL_DELAY_MS;
  const due = unread.filter(({ createdAt }) => createdAt.getTime() <= dueBy);
  // Oldest first, so the first one left is the next to come due.
  const waiting = unread.find(({ createdAt }) => createdAt.getTime() > dueBy);
  if (waiting) {
    await queueMentionEmail(
      { organizationId, recipientUserId, bookingId },
      {
        startAfter: new Date(
          waiting.createdAt.getTime() + MENTION_EMAIL_DELAY_MS
        ),
      }
    );
  }

  const sendable: typeof due = [];
  for (const notification of due) {
    const check = await checkNotificationDelivery(notification);
    if (check.deliver && check.email) sendable.push(notification);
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

  // Claim the rows: only rows still unread and unsent are stamped, and only
  // an email whose rows were all claimed here goes out, so two runs can never
  // both send.
  const sentAt = new Date();
  const ids = listed.map(({ id }) => id);
  const { count } = await db.notification.updateMany({
    where: { id: { in: ids }, organizationId, readAt: null, emailSentAt: null },
    data: { emailSentAt: sentAt },
  });
  if (count === 0) return;

  let claimed = listed;
  try {
    if (count < ids.length) {
      const rows = await db.notification.findMany({
        where: { id: { in: ids }, organizationId, emailSentAt: sentAt },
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
        emailSentAt: sentAt,
      },
      data: { emailSentAt: null },
    });
    throw new ShelfError({
      cause,
      message: "A mention email could not be sent.",
      additionalData: { organizationId, recipientUserId, bookingId },
      label: "Notification",
    });
  }

  Logger.info("notification.mention-email sent", {
    organizationId,
    bookingId,
    mentions: claimed.length,
  });
}
