/**
 * Mention emails
 *
 * The body of a delayed mention email job: one email to one person about one
 * booking, listing every comment on it that mentions them and that they have
 * not read yet. Nothing is decided when the job is queued. When it runs it
 * reads the rows as they are then, so a mention read in the meantime is left
 * out, and when all are read no email goes out at all.
 *
 * Each row is checked again before it is listed: the recipient is still a
 * member, may still read the booking's activity, has the mention email switch
 * on, and the row is within the author's hourly limit.
 *
 * `emailSentAt` is stamped on the rows an email covers, before the email is
 * handed to the mailer, so a repeated job finds nothing left to send.
 *
 * @see {@link file://./service.server.ts} where the job is queued
 * @see {@link file://../../emails/mention-digest.tsx} the email
 */
import { db } from "~/database/db.server";
import { sendEmailAndWait } from "~/emails/mail.server";
import {
  mentionEmailHtml,
  mentionEmailSubject,
  mentionEmailText,
} from "~/emails/mention-digest";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { sanitizeNoteContent } from "~/utils/note-sanitizer.server";
import { resolveUserGreetingName } from "~/utils/user";
import {
  checkNotificationDelivery,
  getMentionNames,
  getMentionNamesForNotes,
  isOverMentionRateLimit,
} from "./service.server";
import type { MentionEmailJob } from "./types";
import { USER_NAME_SELECT } from "../user/fields";

/**
 * Sends one person the mentions they have not read yet on one booking, or
 * nothing when there are none left to send.
 *
 * @param job - Who to email, about which booking
 * @throws When a database call fails or the email could be neither sent nor
 *   queued, so pg-boss retries
 */
export async function deliverMentionEmail({
  organizationId,
  recipientUserId,
  bookingId,
}: MentionEmailJob): Promise<void> {
  const unread = await db.notification.findMany({
    where: {
      kind: "MENTION",
      organizationId,
      recipientUserId,
      readAt: null,
      emailSentAt: null,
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

  const sendable: typeof unread = [];
  for (const notification of unread) {
    const check = await checkNotificationDelivery(notification);
    if (!check.deliver || !check.email) continue;
    if (await isOverMentionRateLimit(notification)) continue;
    sendable.push(notification);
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
      select: { id: true, content: true },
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
    const content =
      mention?.bookingNoteId && contentByNoteId.get(mention.bookingNoteId);
    if (!mention || !content) return [];
    return [
      {
        id: notification.id,
        authorName: authorNames[mention.authorUserId],
        text: sanitizeNoteContent(content, prefs, { mentionNames }),
      },
    ];
  });
  if (listed.length === 0) return;

  // Claim the rows before sending: only rows still unread and unsent are
  // stamped, and only an email whose rows were all claimed here goes out, so
  // two runs can never both send.
  const sentAt = new Date();
  const ids = listed.map(({ id }) => id);
  const { count } = await db.notification.updateMany({
    where: { id: { in: ids }, organizationId, readAt: null, emailSentAt: null },
    data: { emailSentAt: sentAt },
  });
  if (count === 0) return;

  const claimed =
    count === ids.length
      ? listed
      : await db.notification
          .findMany({
            where: { id: { in: ids }, organizationId, emailSentAt: sentAt },
            select: { id: true },
          })
          .then((rows) => {
            const claimedIds = new Set(rows.map(({ id }) => id));
            return listed.filter(({ id }) => claimedIds.has(id));
          });

  const props = {
    greetingName: resolveUserGreetingName(recipient) || null,
    recipientEmail: recipient.email,
    workspaceName: booking.organization.name,
    organizationId,
    bookingId,
    bookingName: booking.name,
    comments: claimed.map(({ authorName, text }) => ({ authorName, text })),
    customEmailFooter: booking.organization.customEmailFooter,
  };

  const accepted = await sendEmailAndWait({
    to: recipient.email,
    subject: mentionEmailSubject(booking.name),
    text: mentionEmailText(props),
    html: await mentionEmailHtml(props),
  });

  if (!accepted) {
    // Neither sent nor queued for retry: release the rows so the retried job
    // sends them.
    await db.notification.updateMany({
      where: { id: { in: claimed.map(({ id }) => id) }, organizationId },
      data: { emailSentAt: null },
    });
    throw new ShelfError({
      cause: null,
      message: "A mention email could be neither sent nor queued.",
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
