/**
 * Notifications
 *
 * The general notification system: one `Notification` row per recipient is
 * the inbox entry, the read state and the send log in one. Mentions in
 * comments are its first kind; a later kind adds a `NotificationKind` value
 * and its own source link, not a second system.
 *
 * How a notification travels:
 * 1. Whatever causes it writes the rows inside its own transaction
 *    ({@link createMentionNotifications}), so the notification commits with
 *    the comment and exists even if the server stops right after.
 * 2. After the commit the caller hands the returned ids to
 *    {@link queueNotifications}, which queues one delivery job per row with a
 *    `singletonKey`, so a row never has two live jobs.
 * 3. The worker runs {@link deliverNotification}: it checks the recipient
 *    again ({@link checkNotificationDelivery}), queues the delayed email job
 *    ({@link queueMentionEmail}), stamps `pushQueuedAt`, and hands the push
 *    to `sendPush` only when this run set the stamp, so a repeated job never
 *    pushes twice. The inbox row needs no sending: it is the row itself.
 * 4. At boot {@link reconcileUnqueuedNotifications} queues every row that was
 *    never stamped, which covers a crash between steps 1 and 2 and a failed
 *    queue write.
 *
 * Read state: {@link markNotificationsRead} and
 * {@link markRecordNotificationsRead} are called from actions, never from a
 * loader, so loading a page does not write.
 *
 * Limits: a comment mentions at most `MAX_MENTIONS_PER_NOTE` people, and one
 * author reaches one recipient with at most
 * {@link MENTION_RATE_LIMIT_PER_HOUR} delivered mentions an hour, counted in
 * `MentionRateLimit` ({@link recordDeliveredMention}). Past that the mention
 * still shows in the comment and in the inbox, with no push and no email.
 *
 * @see {@link file://./mention-eligibility.server.ts} who can be mentioned
 * @see {@link file://./mention-email.server.ts} the delayed mention email
 * @see {@link file://./worker.server.ts} the queue worker
 * @see {@link file://./../../utils/mention-markdoc.ts} the mention tag
 */
import type { Prisma } from "@prisma/client";
import { db } from "~/database/db.server";
import { ShelfError } from "~/utils/error";
import type { ErrorLabel } from "~/utils/error";
import { Logger } from "~/utils/logger";
import {
  extractMentionedUserIds,
  MENTION_GROUP_PICK_PREFIX,
  MENTION_GROUPS,
  mentionedThroughGroup,
} from "~/utils/mention-markdoc";
import type { MentionGroup } from "~/utils/mention-markdoc";
import { filterUsersInOrg } from "~/utils/org-validation.server";
import type { OrgValidationTxClient } from "~/utils/org-validation.server";
import { QueueNames, scheduler } from "~/utils/scheduler.server";
import { resolveUserDisplayName } from "~/utils/user";
import { publishNotificationsChanged } from "./live-update.server";
import {
  canBeMentioned,
  hasMentionRule,
  listAdminsGroupUserIds,
  listMentionableUserIds,
} from "./mention-eligibility.server";
import type {
  MentionMember,
  MentionRecord,
  MentionWorkspace,
} from "./mention-eligibility.server";
import type {
  MentionEmailJob,
  NotificationDeliveryCheck,
  NotificationDeliveryJob,
  NotificationRecordRef,
  SupportedMentionNoteRef,
} from "./types";
import { PUSH_MESSAGES } from "../push/messages";
import { sendPush } from "../push/service.server";
import type { PushMessage } from "../push/types";
import { USER_NAME_SELECT } from "../user/fields";

const label: ErrorLabel = "Notification";

/** The name shown for a mentioned user who is not a member of the workspace. */
export const FORMER_MEMBER_NAME = "Former member";

/**
 * A delivery job is retried a few times over a couple of minutes: it only
 * reads and stamps, so a failure is a database hiccup that clears quickly.
 * A row whose job still fails is queued again at the next boot.
 */
const DELIVERY_JOB_OPTIONS = {
  retryLimit: 3,
  retryDelay: 30,
  expireInMinutes: 5,
};

/**
 * The most mention notifications one author can push and email to one
 * recipient within {@link MENTION_RATE_LIMIT_WINDOW_MS}.
 */
export const MENTION_RATE_LIMIT_PER_HOUR = 20;

/** The window {@link MENTION_RATE_LIMIT_PER_HOUR} is counted over. */
const MENTION_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

/**
 * How long a mention waits before it is emailed. Someone who opens the
 * booking's activity within this time gets no email at all, and several
 * mentions on one booking within it arrive as one email.
 */
export const MENTION_EMAIL_DELAY_SECONDS = 10 * 60;

/** How many never-queued rows the boot reconcile reads per round. */
const RECONCILE_BATCH_SIZE = 500;

/** The workspace switches the mention rules read. */
export const MENTION_WORKSPACE_SELECT = {
  selfServiceCanSeeBookings: true,
  baseUserCanSeeBookings: true,
  selfServiceCanSeeCustody: true,
  baseUserCanSeeCustody: true,
  managersCanEditAssets: true,
} satisfies Prisma.OrganizationSelect;

/** The booking fields the mention rules read. */
export const BOOKING_MENTION_SELECT = {
  status: true,
  creatorId: true,
  custodianUserId: true,
  // Custody can be recorded on the team-member link alone.
  custodianTeamMember: { select: { userId: true } },
} satisfies Prisma.BookingSelect;

/**
 * Minimal Prisma surface {@link createMentionNotifications} needs inside a
 * transaction, on top of the membership guard's. Typed structurally because
 * the extended transaction client is not assignable to the generated
 * `Prisma.TransactionClient` (same approach as `RecordEventTxClient`).
 */
export type NotificationTxClient = OrgValidationTxClient & {
  mention: {
    createMany: (args: {
      data: Prisma.MentionCreateManyInput[];
      skipDuplicates: true;
    }) => Promise<{ count: number }>;
    findMany: (args: {
      where: Prisma.MentionWhereInput;
      select: { id: true; mentionedUserId: true };
    }) => Promise<{ id: string; mentionedUserId: string }[]>;
  };
  notification: {
    createMany: (args: {
      data: Prisma.NotificationCreateManyInput[];
      skipDuplicates: true;
    }) => Promise<{ count: number }>;
    findMany: (args: {
      where: { dedupeKey: { in: string[] }; pushQueuedAt: null };
      select: { id: true };
    }) => Promise<{ id: string }[]>;
  };
};

/** The kind of record each note link belongs to. */
const NOTE_LINK_KINDS = {
  bookingNoteId: "booking",
  noteId: "asset",
  auditNoteId: "audit",
  locationNoteId: "location",
} as const;

/**
 * The kind of record a note ref is on, read from the data, not the type: a
 * ref that reached here through a cast still gets the honest answer.
 *
 * @returns The kind, or `null` when the ref names no note link or several
 */
function noteRefKind(note: object): string | null {
  const kinds = Object.entries(NOTE_LINK_KINDS).flatMap(([link, kind]) =>
    Object.hasOwn(note, link) ? [kind] : []
  );
  return kinds.length === 1 ? kinds[0] : null;
}

/** The `dedupeKey` of the notification a mention produces. */
function mentionDedupeKey(mentionId: string): string {
  return `mention:${mentionId}`;
}

/**
 * Writes the `Mention` and `Notification` rows for the people a comment
 * mentions, inside the transaction that writes the comment.
 *
 * `mentionedUserIds` must already be the ids the author's picker offers on
 * this record (see {@link getBookingMentionPickerUserIds} and
 * `buildNoteContentWithMentions`). As a second line, the author and anyone who
 * is not a member of `organizationId` are dropped here.
 *
 * Safe to call again for the same comment: a person already mentioned in it
 * keeps their one row and is not notified twice, because the unique index on
 * (comment, person) decides, not a comparison with earlier content.
 *
 * @param args.organizationId - The workspace the comment is in
 * @param args.authorUserId - Who wrote the comment
 * @param args.mentionedUserIds - Who it mentions
 * @param args.note - The comment and the record it is on. Only a kind of
 *   record with a mention rule is accepted: a row for any other kind would be
 *   answered "unsupported" at delivery and never reach anyone
 * @param tx - The transaction writing the comment
 * @returns The ids of the notifications still to deliver. Pass them to
 *   {@link queueNotifications} after the transaction commits
 * @throws {ShelfError} If the note's kind of record has no mention rule, or a
 *   database write fails
 */
export async function createMentionNotifications(
  {
    organizationId,
    authorUserId,
    mentionedUserIds,
    note,
  }: {
    organizationId: string;
    authorUserId: string;
    mentionedUserIds: readonly string[];
    note: SupportedMentionNoteRef;
  },
  tx: NotificationTxClient
): Promise<string[]> {
  const kind = noteRefKind(note);
  if (!kind || !hasMentionRule(kind)) {
    throw new ShelfError({
      cause: null,
      message: "Mentions are not supported on this kind of comment.",
      additionalData: { organizationId, authorUserId, note },
      label,
    });
  }

  try {
    const members = await filterUsersInOrg(
      {
        userIds: mentionedUserIds.filter((id) => id !== authorUserId),
        organizationId,
      },
      tx
    );
    if (members.length === 0) return [];

    await tx.mention.createMany({
      data: members.map((mentionedUserId) => ({
        organizationId,
        authorUserId,
        mentionedUserId,
        ...note,
      })),
      skipDuplicates: true,
    });

    const mentions = await tx.mention.findMany({
      where: { ...note, mentionedUserId: { in: members } },
      select: { id: true, mentionedUserId: true },
    });

    await tx.notification.createMany({
      data: mentions.map((mention) => ({
        kind: "MENTION" as const,
        organizationId,
        recipientUserId: mention.mentionedUserId,
        actorUserId: authorUserId,
        mentionId: mention.id,
        dedupeKey: mentionDedupeKey(mention.id),
      })),
      skipDuplicates: true,
    });

    const pending = await tx.notification.findMany({
      where: {
        dedupeKey: { in: mentions.map(({ id }) => mentionDedupeKey(id)) },
        pushQueuedAt: null,
      },
      select: { id: true },
    });
    return pending.map(({ id }) => id);
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while saving the mentions.",
      additionalData: { organizationId, authorUserId, note },
      label,
    });
  }
}

/**
 * Queues one delivery job per notification. Call it after the transaction
 * that wrote the rows has committed.
 *
 * Never rejects: a queue failure is logged and the row is left for
 * {@link reconcileUnqueuedNotifications}, so a notification can never break
 * the action that caused it. The `singletonKey` keeps a row to one live job,
 * so queueing an id twice is harmless.
 *
 * The recipients' open tabs are told at once, so their unread count shows a
 * new row without waiting for the job; the job tells them again once it has
 * decided whether the row is delivered.
 *
 * @param notificationIds - Ids returned by the function that wrote the rows
 * @returns How many jobs were queued (a row with a live job is not counted)
 */
export async function queueNotifications(
  notificationIds: readonly string[]
): Promise<number> {
  let queued = 0;
  for (const notificationId of new Set(notificationIds)) {
    try {
      const job: NotificationDeliveryJob = { notificationId };
      const jobId = await scheduler.send(QueueNames.notificationQueue, job, {
        ...DELIVERY_JOB_OPTIONS,
        singletonKey: `notification:${notificationId}`,
      });
      if (jobId) queued += 1;
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          message: "Failed to queue a notification for delivery.",
          additionalData: { notificationId },
          label,
        })
      );
    }
  }
  await announceNotifications(notificationIds);
  return queued;
}

/**
 * Tells each recipient of the given notifications that their count changed,
 * once per person and workspace. Never rejects: a missed update only leaves a
 * tab's count stale until its next page load.
 *
 * @param notificationIds - Rows that were just written
 */
async function announceNotifications(
  notificationIds: readonly string[]
): Promise<void> {
  if (notificationIds.length === 0) return;
  try {
    const rows = await db.notification.findMany({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: ids returned by the write in this module, never request input
      where: { id: { in: [...new Set(notificationIds)] } },
      select: { recipientUserId: true, organizationId: true },
    });
    const told = new Set<string>();
    for (const { recipientUserId, organizationId } of rows) {
      const key = `${recipientUserId}:${organizationId}`;
      if (told.has(key)) continue;
      told.add(key);
      publishNotificationsChanged({
        userId: recipientUserId,
        organizationId,
        reason: "created",
      });
    }
  } catch (cause) {
    Logger.warn(
      new ShelfError({
        cause,
        message: "Could not tell recipients about new notifications.",
        additionalData: { notificationIds },
        label,
      })
    );
  }
}

/**
 * Queues every notification whose delivery job never ran. Runs at boot, after
 * the workers are registered: it picks up rows committed right before a crash
 * or whose queue write failed.
 *
 * @returns How many rows were found and how many jobs were queued for them
 * @throws {ShelfError} If reading the rows fails
 */
export async function reconcileUnqueuedNotifications(): Promise<{
  scanned: number;
  queued: number;
}> {
  let scanned = 0;
  let queued = 0;
  let cursor: string | undefined;

  try {
    for (;;) {
      // Keyset paging on the id. The workers are already running, so a row
      // read in one round may be stamped before the next: the next round must
      // not depend on that row still matching, which a Prisma `cursor` would.
      const rows = await db.notification.findMany({
        where: { pushQueuedAt: null, ...(cursor && { id: { gt: cursor } }) },
        select: { id: true },
        orderBy: { id: "asc" },
        take: RECONCILE_BATCH_SIZE,
      });
      if (rows.length === 0) break;

      scanned += rows.length;
      queued += await queueNotifications(rows.map(({ id }) => id));
      cursor = rows[rows.length - 1].id;
      if (rows.length < RECONCILE_BATCH_SIZE) break;
    }
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while reconciling notifications.",
      additionalData: { scanned, queued },
      label,
    });
  }

  return { scanned, queued };
}

/** A notification row, as far as the delivery check reads it. */
type NotificationToCheck = {
  organizationId: string;
  recipientUserId: string;
  mention: {
    authorUserId: string;
    bookingId: string | null;
  } | null;
};

/**
 * Loads the record a mention is on, in the shape its rule reads.
 *
 * @returns The record; `null` when it is gone; `undefined` when this kind of
 *   record has no mention rule yet
 */
async function loadMentionRecord({
  organizationId,
  mention,
}: {
  organizationId: string;
  mention: NonNullable<NotificationToCheck["mention"]>;
}): Promise<MentionRecord | null | undefined> {
  if (mention.bookingId) {
    const booking = await db.booking.findFirst({
      where: { id: mention.bookingId, organizationId },
      select: BOOKING_MENTION_SELECT,
    });
    return booking ? { kind: "booking", ...booking } : null;
  }
  return undefined;
}

/**
 * The check made right before a notification is delivered. Time passes
 * between a comment and its delivery, and an email goes out later still, so
 * what was true when the row was written is asked again: the recipient is
 * still a member, did not write the comment, and may still read that
 * record's activity.
 *
 * @param notification - The row to check, with its mention
 * @returns Whether to deliver, why not, and whether push is switched on
 */
export async function checkNotificationDelivery(
  notification: NotificationToCheck
): Promise<NotificationDeliveryCheck> {
  const { organizationId, recipientUserId, mention } = notification;
  if (!mention) return { deliver: false, reason: "unsupported" };

  const membership = await db.userOrganization.findFirst({
    where: { userId: recipientUserId, organizationId },
    select: {
      roles: true,
      organization: { select: MENTION_WORKSPACE_SELECT },
      user: {
        select: {
          notificationPreference: {
            select: { pushEnabled: true, mentions: true, mentionEmails: true },
          },
        },
      },
    },
  });
  if (!membership) return { deliver: false, reason: "notAMember" };

  const record = await loadMentionRecord({ organizationId, mention });
  if (record === undefined) return { deliver: false, reason: "unsupported" };
  if (record === null) return { deliver: false, reason: "recordGone" };

  const eligible = canBeMentioned({
    member: { userId: recipientUserId, roles: membership.roles },
    authorUserId: mention.authorUserId,
    record,
    workspace: membership.organization,
  });
  if (!eligible) return { deliver: false, reason: "notEligible" };

  // No preference row means every switch is on.
  const preference = membership.user.notificationPreference;
  return {
    deliver: true,
    push: (preference?.pushEnabled ?? true) && (preference?.mentions ?? true),
    email: preference?.mentionEmails ?? true,
  };
}

/**
 * Counts one delivered mention from `actorUserId` to `recipientUserId` and
 * answers whether it is within the hourly limit.
 *
 * The count lives in its own table, one row per author and recipient, not in
 * the notifications: deleting a comment deletes its notifications, and that
 * must not reset the count. The window is fixed: it starts with the first
 * mention counted after the previous window ran out, and lasts
 * `MENTION_RATE_LIMIT_WINDOW_MS`. One statement reads, resets and counts, so
 * two deliveries at the same moment both count.
 *
 * Call it once per notification, in the transaction that stamps the row, so a
 * repeated delivery job never counts the same mention twice.
 *
 * @param tx - The transaction stamping the notification
 * @param args.actorUserId - Who wrote the mention
 * @param args.recipientUserId - Who it mentions
 * @param args.now - The delivery time
 * @returns `true` while the mention is within the limit
 * @throws When the database write fails
 */
export async function recordDeliveredMention(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  {
    actorUserId,
    recipientUserId,
    now,
  }: { actorUserId: string; recipientUserId: string; now: Date }
): Promise<boolean> {
  // `windowStart` is a timestamp without time zone holding UTC, as Prisma
  // writes it; an ISO string cast to `timestamp` keeps the UTC value.
  const at = now.toISOString();
  const windowExpired = new Date(
    now.getTime() - MENTION_RATE_LIMIT_WINDOW_MS
  ).toISOString();
  const rows = await tx.$queryRaw<{ count: number }[]>`
    INSERT INTO "MentionRateLimit" ("actorUserId", "recipientUserId", "windowStart", "count")
    VALUES (${actorUserId}, ${recipientUserId}, CAST(${at} AS timestamp), 1)
    ON CONFLICT ("actorUserId", "recipientUserId") DO UPDATE SET
      "windowStart" = CASE
        WHEN "MentionRateLimit"."windowStart" <= CAST(${windowExpired} AS timestamp)
        THEN EXCLUDED."windowStart"
        ELSE "MentionRateLimit"."windowStart"
      END,
      "count" = CASE
        WHEN "MentionRateLimit"."windowStart" <= CAST(${windowExpired} AS timestamp)
        THEN 1
        ELSE "MentionRateLimit"."count" + 1
      END
    RETURNING "count"
  `;
  return Number(rows[0]?.count ?? 0) <= MENTION_RATE_LIMIT_PER_HOUR;
}

/**
 * Queues the delayed email for one person's mentions on one booking.
 *
 * At most one job is queued per person and booking within each
 * {@link MENTION_EMAIL_DELAY_SECONDS} slot of the clock. A job sends only the
 * mentions that are at least that old and still unread, and queues a
 * follow-up for the rest (see `deliverMentionEmail`), so a mention is never
 * emailed before the delay and none is left behind. A job runs in a later
 * slot than the one it was queued in, so its own follow-up is never refused
 * as a repeat of itself.
 *
 * @param job - Who to email, about which booking
 * @param options.startAfter - When to run; one delay from now when left out
 * @throws When the queue write fails, so the calling job is retried
 */
export async function queueMentionEmail(
  job: Omit<MentionEmailJob, "kind">,
  options: { startAfter?: Date } = {}
): Promise<void> {
  const data: MentionEmailJob = { kind: "mentionEmail", ...job };
  await scheduler.send(QueueNames.notificationQueue, data, {
    ...DELIVERY_JOB_OPTIONS,
    startAfter: options.startAfter ?? MENTION_EMAIL_DELAY_SECONDS,
    singletonSeconds: MENTION_EMAIL_DELAY_SECONDS,
    singletonKey: `mention-email:${job.recipientUserId}:${job.bookingId}`,
  });
}

/**
 * Builds the push for a mention on a booking comment. The text names the
 * booking and the author, never the comment.
 *
 * @returns The message, or null when the booking is gone
 * @throws When a database read fails
 */
async function buildBookingMentionPush({
  organizationId,
  recipientUserId,
  authorUserId,
  bookingId,
  bookingNoteId,
}: {
  organizationId: string;
  recipientUserId: string;
  authorUserId: string;
  bookingId: string;
  bookingNoteId: string | null;
}): Promise<PushMessage | null> {
  const [booking, names, note] = await Promise.all([
    db.booking.findFirst({
      where: { id: bookingId, organizationId },
      select: { name: true },
    }),
    getMentionNames({ organizationId, userIds: [authorUserId] }),
    bookingNoteId
      ? db.bookingNote.findFirst({
          where: { id: bookingNoteId, bookingId, booking: { organizationId } },
          select: { content: true },
        })
      : Promise.resolve(null),
  ]);
  if (!booking) return null;

  const group = note
    ? mentionedThroughGroup({ content: note.content, recipientUserId })
    : null;
  return {
    ...PUSH_MESSAGES.BOOKING_MENTION({
      bookingId,
      organizationId,
      bookingName: booking.name,
      authorName: names[authorUserId],
      groupName: group ? MENTION_GROUPS[group].name : undefined,
      noteId: note ? bookingNoteId : null,
    }),
    userIds: [recipientUserId],
  };
}

/**
 * Delivers one notification: the body of a delivery job.
 *
 * Checks the recipient again and stamps `pushQueuedAt`, whatever the answer:
 * the stamp means "the job handled this row", so a recipient who is no longer
 * told is not looked at again at every boot. A row that is not delivered is
 * marked read in the same write: its recipient will never be shown it, so it
 * must not sit in their unread count with no way to clear it. A row already
 * stamped, or gone (its comment was deleted), is left alone.
 *
 * A delivered row gets an email job and a push. Everything that can fail
 * before anything is sent (the email job, the reads the push text needs) runs
 * before the stamp, so a failure is retried with nothing sent; a queued email
 * job sends nothing for a row that turns out to be over the limit. The stamp
 * and the hourly count ({@link recordDeliveredMention}) commit together, so a
 * mention is counted once. A row past the limit keeps its inbox entry and has
 * its email step closed (`emailSentAt`) with nothing sent. The push goes out
 * after the commit, only from the run that stamped the row, so a repeated or
 * concurrent job never pushes twice. `sendPush` never rejects and applies the
 * plan gate, the membership check and the push switches again when it sends.
 *
 * @param job - The delivery job
 * @throws When a database or queue call fails, so pg-boss retries
 */
export async function deliverNotification({
  notificationId,
}: NotificationDeliveryJob): Promise<void> {
  const notification = await db.notification.findUnique({
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: the id comes from a job this module queued, never from request input
    where: { id: notificationId },
    select: {
      id: true,
      organizationId: true,
      recipientUserId: true,
      actorUserId: true,
      createdAt: true,
      pushQueuedAt: true,
      mention: {
        select: { authorUserId: true, bookingId: true, bookingNoteId: true },
      },
    },
  });
  if (!notification || notification.pushQueuedAt) return;

  const check = await checkNotificationDelivery(notification);
  if (!check.deliver) {
    Logger.info("notification.deliver skipped", {
      notificationId,
      reason: check.reason,
    });
  }

  const { mention } = notification;
  const sends = Boolean(
    check.deliver && mention?.bookingId && (check.push || check.email)
  );
  let push: PushMessage | null = null;
  if (check.deliver && sends && mention?.bookingId) {
    const target = {
      organizationId: notification.organizationId,
      recipientUserId: notification.recipientUserId,
      bookingId: mention.bookingId,
    };
    if (check.email) await queueMentionEmail(target);
    if (check.push) {
      push = await buildBookingMentionPush({
        ...target,
        authorUserId: mention.authorUserId,
        bookingNoteId: mention.bookingNoteId,
      });
    }
  }

  const now = new Date();
  const { stamped, withinLimit } = await db.$transaction(async (tx) => {
    // Scoped to unstamped rows so two runs of the same job cannot both stamp.
    const { count } = await tx.notification.updateMany({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: same job-supplied id as the read above
      where: { id: notificationId, pushQueuedAt: null },
      data: { pushQueuedAt: now, ...(!check.deliver && { readAt: now }) },
    });
    if (count !== 1 || !sends || !mention) {
      return { stamped: count === 1, withinLimit: true };
    }
    const within = await recordDeliveredMention(tx, {
      actorUserId: mention.authorUserId,
      recipientUserId: notification.recipientUserId,
      now,
    });
    if (!within) {
      await tx.notification.updateMany({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: same job-supplied id as the read above
        where: { id: notificationId, emailSentAt: null },
        data: { emailSentAt: now },
      });
    }
    return { stamped: true, withinLimit: within };
  });

  // The row is now final for the count (delivered unread, or read when it is
  // not delivered), so the recipient's open tabs fetch the count again.
  if (stamped) {
    publishNotificationsChanged({
      userId: notification.recipientUserId,
      organizationId: notification.organizationId,
      reason: "updated",
    });
  }
  if (!withinLimit) {
    Logger.info("notification.deliver over the hourly limit: inbox only", {
      notificationId,
    });
  }
  if (push && stamped && withinLimit) await sendPush(push);
}

/**
 * Marks notifications read, by id. Only the caller's own rows in the given
 * workspace match, so an id from someone else's inbox changes nothing.
 * When a row changes, the caller's open tabs are told to fetch their count.
 *
 * @param args.userId - The signed-in person
 * @param args.organizationId - Their current workspace
 * @param args.notificationIds - The rows to mark, from request input
 * @returns How many rows became read
 * @throws {ShelfError} If the database write fails
 */
export async function markNotificationsRead({
  userId,
  organizationId,
  notificationIds,
}: {
  userId: string;
  organizationId: string;
  notificationIds: readonly string[];
}): Promise<number> {
  if (notificationIds.length === 0) return 0;
  try {
    const { count } = await db.notification.updateMany({
      where: {
        id: { in: [...notificationIds] },
        recipientUserId: userId,
        organizationId,
        readAt: null,
      },
      data: { readAt: new Date() },
    });
    if (count > 0) {
      publishNotificationsChanged({ userId, organizationId, reason: "read" });
    }
    return count;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while marking notifications as read.",
      additionalData: { userId, organizationId },
      label,
    });
  }
}

/**
 * Marks read every notification the caller has about one record, for when
 * they open that record's activity.
 * When a row changes, the caller's open tabs are told to fetch their count.
 *
 * @param args.userId - The signed-in person
 * @param args.organizationId - Their current workspace
 * @param args.record - The record whose activity they opened
 * @returns How many rows became read
 * @throws {ShelfError} If the database write fails
 */
export async function markRecordNotificationsRead({
  userId,
  organizationId,
  record,
}: {
  userId: string;
  organizationId: string;
  record: NotificationRecordRef;
}): Promise<number> {
  try {
    const { count } = await db.notification.updateMany({
      where: {
        recipientUserId: userId,
        organizationId,
        readAt: null,
        mention: record,
      },
      data: { readAt: new Date() },
    });
    if (count > 0) {
      publishNotificationsChanged({ userId, organizationId, reason: "read" });
    }
    return count;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while marking notifications as read.",
      additionalData: { userId, organizationId, record },
      label,
    });
  }
}

/**
 * Counts the caller's unread notifications about one record, so the record's
 * page knows whether there is anything to mark read.
 *
 * @param args.userId - The signed-in person
 * @param args.organizationId - Their current workspace
 * @param args.record - The record whose activity they are opening
 * @returns The number of unread notifications about that record
 * @throws {ShelfError} If the database read fails
 */
export async function getUnreadRecordNotificationCount({
  userId,
  organizationId,
  record,
}: {
  userId: string;
  organizationId: string;
  record: NotificationRecordRef;
}): Promise<number> {
  try {
    return await db.notification.count({
      where: {
        recipientUserId: userId,
        organizationId,
        readAt: null,
        mention: record,
      },
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while counting unread notifications.",
      additionalData: { userId, organizationId, record },
      label,
    });
  }
}

/**
 * Counts the caller's unread notifications in one workspace. A workspace the
 * person is no longer a member of counts as zero, whatever rows remain.
 *
 * @param args.userId - The signed-in person
 * @param args.organizationId - The workspace to count in
 * @returns The number of unread notifications
 * @throws {ShelfError} If the database read fails
 */
export async function getUnreadNotificationCount({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string;
}): Promise<number> {
  try {
    const [membership, unread] = await Promise.all([
      db.userOrganization.findFirst({
        where: { userId, organizationId },
        select: { id: true },
      }),
      db.notification.count({
        where: { recipientUserId: userId, organizationId, readAt: null },
      }),
    ]);
    return membership ? unread : 0;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while counting unread notifications.",
      additionalData: { userId, organizationId },
      label,
    });
  }
}

/** Who a set of mentions names: the names to show, and who is a member. */
export type MentionedPeople = {
  /** A name for every given id. */
  names: Record<string, string>;
  /** The ids that belong to a current member of the workspace. */
  memberIds: string[];
};

/**
 * Resolves mentioned user ids to the names to show and to who is still a
 * member, for one workspace.
 *
 * A current member resolves to their display name. Every other id, whether a
 * member who left or an id that never belonged to the workspace, resolves to
 * {@link FORMER_MEMBER_NAME} and is left out of `memberIds`, so a name never
 * crosses a workspace boundary and a former member is never linked.
 *
 * @param args.organizationId - The workspace the notes belong to
 * @param args.userIds - The mentioned user ids
 * @returns The names and the member ids
 * @throws {ShelfError} If the database read fails
 */
export async function getMentionedPeople({
  organizationId,
  userIds,
}: {
  organizationId: string;
  userIds: readonly string[];
}): Promise<MentionedPeople> {
  const uniqueIds = [...new Set(userIds)];
  if (uniqueIds.length === 0) return { names: {}, memberIds: [] };

  try {
    const members = await db.userOrganization.findMany({
      where: { organizationId, userId: { in: uniqueIds } },
      select: { userId: true, user: { select: USER_NAME_SELECT } },
    });
    const nameById = new Map(
      members.map(({ userId, user }) => [userId, resolveUserDisplayName(user)])
    );
    return {
      names: Object.fromEntries(
        uniqueIds.map((id) => [id, nameById.get(id) || FORMER_MEMBER_NAME])
      ),
      memberIds: uniqueIds.filter((id) => nameById.has(id)),
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while loading mentioned names.",
      additionalData: { organizationId },
      label,
    });
  }
}

/**
 * Resolves mentioned user ids to the names to show, for one workspace. See
 * {@link getMentionedPeople}.
 *
 * @param args.organizationId - The workspace the notes belong to
 * @param args.userIds - The mentioned user ids
 * @returns A name for every given id
 * @throws {ShelfError} If the database read fails
 */
export async function getMentionNames(args: {
  organizationId: string;
  userIds: readonly string[];
}): Promise<Record<string, string>> {
  return (await getMentionedPeople(args)).names;
}

/** The ids mentioned in the comments among some notes, in order. */
function mentionedIdsInComments(
  notes: readonly { content: string; type: string }[]
): string[] {
  // Only comments: a mention tag is only ever written into a comment, and
  // system notes are many and long, so they are not parsed for one.
  return notes.flatMap(({ content, type }) =>
    type === "COMMENT" ? extractMentionedUserIds(content) : []
  );
}

/**
 * Resolves the names of everyone mentioned in a list of notes, for the
 * exports and emails that print them.
 *
 * @param args.organizationId - The workspace the notes belong to
 * @param args.notes - The notes about to be shown, with their type
 * @returns A name for every user id mentioned in the comments
 * @throws {ShelfError} If the database read fails
 */
export function getMentionNamesForNotes({
  organizationId,
  notes,
}: {
  organizationId: string;
  notes: readonly { content: string; type: string }[];
}): Promise<Record<string, string>> {
  return getMentionNames({
    organizationId,
    userIds: mentionedIdsInComments(notes),
  });
}

/**
 * Who the comments in a list of notes mention, for a page that shows them:
 * their names, and which of them are still members (a member's chip can link
 * to their team member page).
 *
 * @param args.organizationId - The workspace the notes belong to
 * @param args.notes - The notes about to be shown, with their type
 * @returns The names and the member ids
 * @throws {ShelfError} If the database read fails
 */
export function getMentionedPeopleForNotes({
  organizationId,
  notes,
}: {
  organizationId: string;
  notes: readonly { content: string; type: string }[];
}): Promise<MentionedPeople> {
  return getMentionedPeople({
    organizationId,
    userIds: mentionedIdsInComments(notes),
  });
}

/**
 * The people an author's picker offers on a booking comment: the server-side
 * source for both the picker and the check on submitted ids.
 *
 * @param args.organizationId - The author's (validated) workspace
 * @param args.bookingId - The booking the comment is on
 * @param args.authorUserId - Who writes the comment
 * @param args.candidateUserIds - Optional: only consider these users, for
 *   checking submitted ids without loading every member
 * @returns The user ids the picker offers. Empty when the booking is not in
 *   the workspace, the author is not a member, or the author may not write a
 *   comment on that booking (`canMention`): a caller needs no gate of its own
 * @throws {ShelfError} If a database read fails
 */
export async function getBookingMentionPickerUserIds({
  organizationId,
  bookingId,
  authorUserId,
  candidateUserIds,
}: {
  organizationId: string;
  bookingId: string;
  authorUserId: string;
  candidateUserIds?: readonly string[];
}): Promise<string[]> {
  const context = await loadBookingMentionContext({
    organizationId,
    bookingId,
    authorUserId,
    candidateUserIds,
    withCommentAuthors: true,
  });
  if (!context) return [];
  return listMentionableUserIds(context);
}

/**
 * Who the `@Admins` group mention reaches on a booking comment, by the same
 * rule as a named mention, whatever the author's picker shows.
 *
 * @param args.organizationId - The author's (validated) workspace
 * @param args.bookingId - The booking the comment is on
 * @param args.authorUserId - Who writes the comment
 * @returns `null` when the author may not mention anyone on the booking (or
 *   the booking or author is not in the workspace), else the user ids it
 *   reaches, possibly none
 * @throws {ShelfError} If a database read fails
 */
export async function getBookingAdminsGroupUserIds(args: {
  organizationId: string;
  bookingId: string;
  authorUserId: string;
}): Promise<string[] | null> {
  const context = await loadBookingMentionContext({
    ...args,
    withCommentAuthors: false,
  });
  return context ? listAdminsGroupUserIds(context) : null;
}

/**
 * Loads what the booking mention rules read: the workspace switches, the
 * booking, the members (optionally only some) and the comment authors.
 *
 * @returns `null` when the booking or the author is not in the workspace
 * @throws {ShelfError} If a database read fails
 */
async function loadBookingMentionContext({
  organizationId,
  bookingId,
  authorUserId,
  candidateUserIds,
  withCommentAuthors,
}: {
  organizationId: string;
  bookingId: string;
  authorUserId: string;
  candidateUserIds?: readonly string[];
  withCommentAuthors: boolean;
}) {
  try {
    const [workspace, booking, memberships, comments] = await Promise.all([
      db.organization.findUnique({
        where: { id: organizationId },
        select: MENTION_WORKSPACE_SELECT,
      }),
      db.booking.findFirst({
        where: { id: bookingId, organizationId },
        select: BOOKING_MENTION_SELECT,
      }),
      db.userOrganization.findMany({
        where: {
          organizationId,
          ...(candidateUserIds && {
            userId: { in: [...candidateUserIds, authorUserId] },
          }),
        },
        select: { userId: true, roles: true },
      }),
      withCommentAuthors
        ? db.bookingNote.findMany({
            where: {
              bookingId,
              booking: { organizationId },
              type: "COMMENT",
              userId: { not: null },
            },
            select: { userId: true },
            distinct: ["userId"],
          })
        : Promise.resolve([]),
    ]);

    const members: MentionMember[] = memberships;
    const author = members.find((member) => member.userId === authorUserId);
    if (!workspace || !booking || !author) return null;

    const settings: MentionWorkspace = workspace;
    return {
      author,
      members,
      record: { kind: "booking" as const, ...booking },
      workspace: settings,
      commentAuthorIds: comments.flatMap(({ userId }) =>
        userId ? [userId] : []
      ),
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while loading who can be mentioned.",
      additionalData: { organizationId, bookingId, authorUserId },
      label,
    });
  }
}

/** One person an author's mention picker offers. */
export type MentionPickerUser = {
  id: string;
  /** Their display name. */
  name: string;
};

/** One group an author's mention picker offers. */
export type MentionPickerGroup = {
  /** What the editor submits for it: `group:admins`. */
  id: string;
  /** The group's name, "Admins". */
  name: string;
  /** Who the group is, in words; never a list of its members. */
  description: string;
};

/** What an author's mention picker offers on a booking comment. */
export type BookingMentionPicker = {
  /** The people, sorted by name. */
  users: MentionPickerUser[];
  /** The groups, offered whenever the author may mention anyone here. */
  groups: MentionPickerGroup[];
};

/**
 * What an author's picker offers on a booking comment: the people, with the
 * names to show and sorted by name, and the groups. Only the id and the
 * display name of a person leave the server: no role, email or picture. A
 * group carries its name and a description, never who is in it.
 *
 * @param args.organizationId - The author's (validated) workspace
 * @param args.bookingId - The booking the comment is on
 * @param args.authorUserId - Who writes the comment
 * @returns The offered people and groups; both empty when the author may not
 *   mention anyone on the booking
 * @throws {ShelfError} If a database read fails
 */
export async function getBookingMentionPicker(args: {
  organizationId: string;
  bookingId: string;
  authorUserId: string;
}): Promise<BookingMentionPicker> {
  const context = await loadBookingMentionContext({
    ...args,
    withCommentAuthors: true,
  });
  if (!context) return { users: [], groups: [] };

  const userIds = listMentionableUserIds(context);
  // The group is offered whenever the author may mention anyone, even when
  // it reaches nobody: who is in it is never shown.
  const groups: MentionPickerGroup[] =
    listAdminsGroupUserIds(context) === null
      ? []
      : (Object.keys(MENTION_GROUPS) as MentionGroup[]).map((group) => ({
          id: `${MENTION_GROUP_PICK_PREFIX}${group}`,
          name: MENTION_GROUPS[group].name,
          description: MENTION_GROUPS[group].description,
        }));
  const names = await getMentionNames({
    organizationId: args.organizationId,
    userIds,
  });
  return {
    users: userIds
      .map((id) => ({ id, name: names[id] }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    groups,
  };
}
