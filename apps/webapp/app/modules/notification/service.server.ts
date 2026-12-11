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
 *    {@link queueNotifications}, which inserts one delivery job for them in a
 *    single queue write.
 * 3. The worker runs {@link deliverNotifications}: for each row it checks the
 *    recipient again ({@link checkNotificationDelivery}), queues that row's
 *    delayed email job ({@link mentionEmailJob}), and stamps `deliveryCheckedAt`,
 *    which means "a delivery job handled this row, delivered or not". Pushes
 *    go out after the stamps, one per distinct message with every recipient
 *    in it, and only for rows this run stamped, so a repeated job never
 *    pushes twice. The inbox row needs no sending: it is the row itself.
 * 4. {@link reconcileUnqueuedNotifications} queues again every row that was
 *    never stamped: once at boot, and every few minutes from the sweep job
 *    (`worker.server.ts`) for rows older than that. It covers a crash between
 *    steps 1 and 2, a failed queue write and a job that used up its retries.
 *
 * Read state: {@link markNotificationsRead} and
 * {@link markRecordNotificationsRead} are called from actions, never from a
 * loader, so loading a page does not write.
 *
 * Limits: a comment mentions at most `MAX_MENTIONS_PER_NOTE` people and
 * groups, and one author reaches one recipient with at most
 * {@link MENTION_RATE_LIMIT_PER_HOUR} delivered mentions an hour
 * ({@link recordDeliveredMention}). Past that the mention still shows in the
 * comment and in the inbox, with no push and no email.
 *
 * @see {@link file://./mention-eligibility.server.ts} who can be mentioned
 * @see {@link file://./mention-email.server.ts} the delayed mention email
 * @see {@link file://./worker.server.ts} the queue worker
 * @see {@link file://./../../utils/mention-markdoc.ts} the mention tag
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type PgBoss from "pg-boss";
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
import { rolesWhere } from "~/utils/permissions/role-access";
import { QueueNames, scheduler } from "~/utils/scheduler.server";
import { resolveUserDisplayName } from "~/utils/user";
import type { NotificationsChangeReason } from "./live-update";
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
  NotificationBatchJob,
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
 * A delivery job is retried 6 times with pg-boss backoff: the delay doubles
 * on every retry, from 30 to 60 seconds before the first up to 16 to 32
 * minutes before the last (pg-boss adds random jitter). Every run checks the
 * recipient again and stamps only an unstamped row, so running it again is
 * always safe. A row whose job still fails is queued again by the next sweep.
 */
const DELIVERY_JOB_OPTIONS = {
  retryLimit: 6,
  retryDelay: 30,
  retryBackoff: true,
  expireInMinutes: 5,
};

/**
 * A mention email job is retried longer, with backoff (about an hour in all):
 * a mail server can be away for a while, and the job checks the rows again
 * on every run.
 */
const MENTION_EMAIL_JOB_OPTIONS = {
  retryLimit: 8,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: 5 * 60,
};

/** The most notification ids one delivery job carries. */
const DELIVERY_BATCH_SIZE = 50;

/**
 * The most mention notifications one author can push and email to one
 * recipient within {@link MENTION_RATE_LIMIT_WINDOW_MS}.
 */
export const MENTION_RATE_LIMIT_PER_HOUR = 20;

/** The window {@link MENTION_RATE_LIMIT_PER_HOUR} is counted over. */
const MENTION_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

/**
 * How long a mention waits before it is emailed (see `mention-email.server.ts`
 * for how the wait, the batching and the claims work).
 */
export const MENTION_EMAIL_DELAY_SECONDS = 10 * 60;

/**
 * How many never-stamped rows the reconcile reads per round, at boot and from
 * the sweep.
 */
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
      where: { dedupeKey: { in: string[] }; deliveryCheckedAt: null };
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
        deliveryCheckedAt: null,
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
 * Queues the delivery of notifications in one queue write: one job per batch
 * of up to {@link DELIVERY_BATCH_SIZE} ids, so a comment that reaches many
 * people (`@Admins` in a big workspace) costs the request one insert. Call it
 * after the transaction that wrote the rows has committed.
 *
 * Never rejects: a queue failure is logged and the rows are left for
 * {@link reconcileUnqueuedNotifications}, so a notification can never break
 * the action that caused it. Delivering a row twice is harmless: a stamped
 * row is skipped.
 *
 * Each job carries a `singletonKey` made from every id in its batch, and the
 * queue silently drops a job whose key a live job already holds. The key must
 * name the whole batch, never one of its ids: a dropped job is then always a
 * repeat of a live job for exactly the same rows, so every row counted here
 * has a job, and a batch that shares only some rows with a live job still
 * gets its own.
 *
 * The recipients' open tabs are told at once, so their unread count shows a
 * new row without waiting for the job; the job tells them again once it has
 * decided whether the row is delivered.
 *
 * @param notificationIds - Ids returned by the function that wrote the rows
 * @param options.announce - `created` for rows just written by their action
 *   (the inbox may show them as new); `updated` for rows that were already in
 *   the inbox and are only being queued again by reconciliation
 * @returns How many rows have a delivery job: queued now, or already live for
 *   the same batch
 */
export async function queueNotifications(
  notificationIds: readonly string[],
  { announce = "created" }: { announce?: NotificationsChangeReason } = {}
): Promise<number> {
  const ids = [...new Set(notificationIds)];
  if (ids.length === 0) return 0;

  const jobs: PgBoss.JobInsert<NotificationBatchJob>[] = [];
  for (let start = 0; start < ids.length; start += DELIVERY_BATCH_SIZE) {
    const batch = ids.slice(start, start + DELIVERY_BATCH_SIZE);
    jobs.push({
      name: QueueNames.notificationQueue,
      data: { kind: "notificationBatch", notificationIds: batch },
      retryLimit: DELIVERY_JOB_OPTIONS.retryLimit,
      retryDelay: DELIVERY_JOB_OPTIONS.retryDelay,
      retryBackoff: DELIVERY_JOB_OPTIONS.retryBackoff,
      expireInSeconds: DELIVERY_JOB_OPTIONS.expireInMinutes * 60,
      singletonKey: deliveryBatchKey(batch),
    });
  }
  // The rows are committed whether or not the queue write works, so their
  // recipients' counts change now either way.
  await announceNotifications(ids, announce);
  try {
    await scheduler.insert(jobs);
    return ids.length;
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to queue notifications for delivery.",
        additionalData: { notificationIds: ids },
        label,
      })
    );
    return 0;
  }
}

/**
 * Tells each recipient of the given notifications that their count changed,
 * once per person and workspace. Never rejects: a missed update only leaves a
 * tab's count stale until its next page load.
 *
 * @param notificationIds - Rows that were just written
 * @param reason - `created` for a new arrival; `updated` for a reconciled row
 */
async function announceNotifications(
  notificationIds: readonly string[],
  reason: NotificationsChangeReason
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
        reason,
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
 * The `singletonKey` of the delivery job for one batch: a digest of all its
 * ids, in any order, so only a job for the same rows has the same key.
 *
 * @param batch - The notification ids of one delivery job
 * @returns The key
 */
function deliveryBatchKey(batch: readonly string[]): string {
  const digest = createHash("sha256")
    .update([...batch].sort().join(","))
    .digest("hex");
  return `notifications:${digest}`;
}

/**
 * Queues every notification whose delivery job never stamped it. Runs at boot
 * after the workers are registered, for every waiting row, and from the sweep
 * job with `createdBefore`, for rows old enough that their own job should
 * have run. It picks up rows committed right before a crash, rows whose queue
 * write failed and rows whose job used up its retries. A row whose job is
 * still queued or retrying may get a second job; that is harmless, because a
 * delivery job skips a row that is already stamped and only the run that
 * stamps a row pushes for it.
 *
 * @param options.createdBefore - Only rows created before this moment
 * @returns How many rows were found and how many of them have a delivery job
 *   after this run
 * @throws {ShelfError} If reading the rows fails
 */
export async function reconcileUnqueuedNotifications({
  createdBefore,
}: { createdBefore?: Date } = {}): Promise<{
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
        where: {
          deliveryCheckedAt: null,
          ...(createdBefore && { createdAt: { lt: createdBefore } }),
          ...(cursor && { id: { gt: cursor } }),
        },
        select: { id: true },
        orderBy: { id: "asc" },
        take: RECONCILE_BATCH_SIZE,
      });
      if (rows.length === 0) break;

      scanned += rows.length;
      // The rows were written earlier and may already be in the inbox, so
      // their recipients are told of an update, not of a new arrival.
      queued += await queueNotifications(
        rows.map(({ id }) => id),
        { announce: "updated" }
      );
      cursor = rows[rows.length - 1].id;
      if (rows.length < RECONCILE_BATCH_SIZE) break;
    }
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while reconciling notifications.",
      additionalData: { scanned, queued, createdBefore },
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

/** The client an interactive transaction on the extended `db` hands out. */
type MentionTxClient = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/**
 * Loads the record a mention is on, in the shape its rule reads.
 *
 * @returns The record, or `null` when it is gone
 * @throws {ShelfError} When the mention's kind of record has no mention rule
 */
async function loadMentionRecord({
  client,
  organizationId,
  mention,
}: {
  /** The transaction the caller reads inside, so the read shares its snapshot. */
  client: Pick<MentionTxClient, "booking">;
  organizationId: string;
  mention: NonNullable<NotificationToCheck["mention"]>;
}): Promise<MentionRecord | null> {
  if (mention.bookingId) {
    const booking = await client.booking.findFirst({
      where: { id: mention.bookingId, organizationId },
      select: BOOKING_MENTION_SELECT,
    });
    return booking ? { kind: "booking", ...booking } : null;
  }
  throw new ShelfError({
    cause: null,
    message: "A mention is on a kind of record that has no mention rule.",
    additionalData: { organizationId, mention },
    label,
  });
}

/**
 * The check made right before a notification is delivered. Time passes
 * between a comment and its delivery, so what was true when the row was
 * written is asked again: the recipient is
 * still a member, did not write the comment, and may still read that
 * record's activity.
 *
 * A row this cannot check (no mention, or a kind of record without a mention
 * rule) is a programming error, never a reason to skip: it throws, so the job
 * fails, is logged on its last attempt and the row stays waiting, instead of
 * being stamped and marked read without anyone noticing.
 *
 * @param notification - The row to check, with its mention
 * @returns Whether to deliver, why not, and whether push is switched on
 * @throws {ShelfError} When the row cannot be checked
 */
export async function checkNotificationDelivery(
  notification: NotificationToCheck
): Promise<NotificationDeliveryCheck> {
  const { organizationId, recipientUserId, mention } = notification;
  if (!mention) {
    throw new ShelfError({
      cause: null,
      message: "A notification has no source to check before delivery.",
      additionalData: { organizationId, recipientUserId },
      label,
    });
  }

  // One snapshot for the membership and the record, so the roles and the
  // record checked below were read at the same moment.
  const snapshot = await db.$transaction(
    async (tx) => {
      const membership = await tx.userOrganization.findFirst({
        where: { userId: recipientUserId, organizationId },
        select: {
          roles: true,
          organization: { select: MENTION_WORKSPACE_SELECT },
          user: {
            select: {
              notificationPreference: {
                select: {
                  pushEnabled: true,
                  mentions: true,
                  mentionEmails: true,
                },
              },
            },
          },
        },
      });
      if (!membership) return null;

      const record = await loadMentionRecord({
        client: tx,
        organizationId,
        mention,
      });
      return { membership, record };
    },
    { isolationLevel: "RepeatableRead" }
  );
  if (!snapshot) return { deliver: false, reason: "notAMember" };

  const { membership, record } = snapshot;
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
 * The delayed email job for one mention notification: keyed by its id, so no
 * job is ever refused as a repeat of another's, and starting
 * {@link MENTION_EMAIL_DELAY_SECONDS} from now. What it sends is described in
 * `mention-email.server.ts`.
 *
 * @param notificationId - The notification the job is for
 * @param job - Who to email, about which booking
 * @param now - The time it is queued
 * @param options.startAfter - When to run instead; the overdue sweep runs it
 *   at once
 * @returns The job to insert
 */
export function mentionEmailJob(
  notificationId: string,
  job: Omit<MentionEmailJob, "kind">,
  now: Date,
  options: { startAfter?: Date } = {}
): PgBoss.JobInsert<MentionEmailJob> {
  return {
    name: QueueNames.notificationQueue,
    data: { kind: "mentionEmail", ...job },
    startAfter:
      options.startAfter ??
      new Date(now.getTime() + MENTION_EMAIL_DELAY_SECONDS * 1000),
    singletonKey: `mention-email:${notificationId}`,
    ...MENTION_EMAIL_JOB_OPTIONS,
  };
}

/** What every push about one comment shares, read once per delivery job. */
type MentionPushSource = {
  bookingName: string;
  authorName: string;
  content: string | null;
} | null;

/**
 * Reads what the push for a mention on a booking comment is built from. The
 * text names the booking and the author, never the comment.
 *
 * @returns The source, or null when the booking is gone
 * @throws When a database read fails
 */
async function loadMentionPushSource({
  organizationId,
  authorUserId,
  bookingId,
  bookingNoteId,
}: {
  organizationId: string;
  authorUserId: string;
  bookingId: string;
  bookingNoteId: string | null;
}): Promise<MentionPushSource> {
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
  return {
    bookingName: booking.name,
    authorName: names[authorUserId],
    content: note?.content ?? null,
  };
}

/** A row read for delivery, with what the run decided for it. */
type PreparedDelivery = {
  notificationId: string;
  recipientUserId: string;
  organizationId: string;
  deliver: boolean;
  /** Read before the job ran: stamped, never marked read again. */
  alreadyRead: boolean;
  /** Push or email may go out: the hourly count applies. */
  sends: boolean;
  /** Delivered, but the mention email switch is off: no email will follow. */
  closeEmail: boolean;
  authorUserId: string | null;
  push: PushMessage | null;
};

/**
 * Delivers notifications: the body of a delivery job.
 *
 * For each row: checks the recipient again and stamps `deliveryCheckedAt`,
 * whatever the answer; a row the recipient already read is stamped without
 * being checked or sent. The stamp means "the job handled this row", so a
 * recipient who is no longer told is not looked at again by every reconcile
 * (at boot and from each sweep). A row that is not delivered is marked read
 * in the same write: its recipient will never be shown it, so it must not sit
 * in their unread count with no way to clear it. A row already stamped, or
 * gone (its comment was deleted), is left alone.
 *
 * Order:
 * 1. Every row is read and checked, and its push built, before anything is
 *    written.
 * 2. The delivered rows' email jobs are queued in one insert. A failure here
 *    rejects with nothing stamped, so the retry starts over; a queued email
 *    job sends nothing for a row that turns out to be over the limit.
 * 3. Each row's stamp and hourly count ({@link recordDeliveredMention})
 *    commit together, so a mention is counted once. The time of both is read
 *    when the row is stamped, never when the job started: preparing a large
 *    batch takes a while, and the hourly window must be judged at the moment
 *    the mention counts. A row past the limit keeps its inbox entry and has
 *    its email step closed (`emailSentAt`). A row its recipient read while
 *    the batch was prepared is stamped without being counted or pushed.
 * 4. Pushes go out, one per distinct message with all its recipients, only
 *    for rows this run claimed for sending, so a repeated or concurrent job
 *    never pushes twice. `sendPush` never rejects and applies the plan gate, the
 *    membership check and each recipient's push switches when it sends.
 *
 * A row whose stamp fails does not stop the others: their pushes still go,
 * and the job then rejects so pg-boss retries the rest.
 *
 * @param notificationIds - The rows to deliver
 * @throws When a database or queue call fails, so pg-boss retries
 */
export async function deliverNotifications(
  notificationIds: readonly string[]
): Promise<void> {
  const now = new Date();
  const prepared: PreparedDelivery[] = [];
  const emailJobs: PgBoss.JobInsert<MentionEmailJob>[] = [];
  // One read of the booking, author and comment per comment, not per row.
  const sources = new Map<string, Promise<MentionPushSource>>();

  for (const notificationId of new Set(notificationIds)) {
    const notification = await db.notification.findUnique({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: the id comes from a job this module queued, never from request input
      where: { id: notificationId },
      select: {
        id: true,
        organizationId: true,
        recipientUserId: true,
        actorUserId: true,
        createdAt: true,
        deliveryCheckedAt: true,
        readAt: true,
        mention: {
          select: { authorUserId: true, bookingId: true, bookingNoteId: true },
        },
      },
    });
    if (!notification || notification.deliveryCheckedAt) continue;

    // Read before its job ran: the person has seen it, so nothing is sent.
    const alreadyRead = notification.readAt !== null;
    const check: NotificationDeliveryCheck = alreadyRead
      ? { deliver: false, reason: "alreadyRead" }
      : await checkNotificationDelivery(notification);
    if (!check.deliver) {
      Logger.info("notification.deliver skipped", {
        notificationId,
        reason: check.reason,
      });
    }

    const { mention, organizationId, recipientUserId } = notification;
    const sends = Boolean(
      check.deliver && mention?.bookingId && (check.push || check.email)
    );
    let push: PushMessage | null = null;
    if (check.deliver && sends && mention?.bookingId) {
      const target = {
        organizationId,
        recipientUserId,
        bookingId: mention.bookingId,
      };
      if (check.email) {
        emailJobs.push(mentionEmailJob(notificationId, target, now));
      }
      if (check.push) {
        const key = `${organizationId}:${mention.bookingId}:${mention.authorUserId}:${mention.bookingNoteId}`;
        if (!sources.has(key)) {
          sources.set(
            key,
            loadMentionPushSource({
              organizationId,
              authorUserId: mention.authorUserId,
              bookingId: mention.bookingId,
              bookingNoteId: mention.bookingNoteId,
            })
          );
        }
        const source = await sources.get(key);
        if (source) {
          const group = source.content
            ? mentionedThroughGroup({
                content: source.content,
                recipientUserId,
              })
            : null;
          push = {
            ...PUSH_MESSAGES.BOOKING_MENTION({
              bookingId: mention.bookingId,
              organizationId,
              bookingName: source.bookingName,
              authorName: source.authorName,
              groupName: group ? MENTION_GROUPS[group].name : undefined,
              noteId: source.content ? mention.bookingNoteId : null,
            }),
            userIds: [recipientUserId],
          };
        }
      }
    }

    prepared.push({
      notificationId,
      recipientUserId,
      organizationId,
      deliver: check.deliver,
      alreadyRead,
      closeEmail: check.deliver && !check.email,
      sends,
      authorUserId: mention?.authorUserId ?? null,
      push,
    });
  }

  if (emailJobs.length > 0) await scheduler.insert(emailJobs);

  // Pushes with the same text and link go out as one, with every recipient.
  const pushes = new Map<string, PushMessage>();
  let failure: unknown = null;
  const stampedFor = new Map<
    string,
    { userId: string; organizationId: string }
  >();
  for (const row of prepared) {
    try {
      const { claimed, withinLimit } = await stampDelivery(row);
      if (claimed) {
        stampedFor.set(`${row.recipientUserId}:${row.organizationId}`, {
          userId: row.recipientUserId,
          organizationId: row.organizationId,
        });
      }
      if (!withinLimit) {
        Logger.info("notification.deliver over the hourly limit: inbox only", {
          notificationId: row.notificationId,
        });
      }
      if (row.push && claimed && withinLimit) {
        const { userIds, ...message } = row.push;
        const key = JSON.stringify(message);
        const existing = pushes.get(key);
        if (existing) existing.userIds.push(...userIds);
        else pushes.set(key, { ...message, userIds: [...userIds] });
      }
    } catch (cause) {
      failure ??= cause;
    }
  }

  // Each stamped row is now final for its recipient's count (delivered and
  // unread, or read when it is not delivered): their open tabs refetch it.
  for (const told of stampedFor.values()) {
    publishNotificationsChanged({ ...told, reason: "updated" });
  }
  for (const push of pushes.values()) await sendPush(push);
  if (failure) throw failure;
}

/**
 * Stamps one row and, for a row that sends, counts it toward the hourly
 * limit, in one transaction. The time written and counted is the time of the
 * stamp.
 *
 * A row that sends is claimed only while it is still unread. One its recipient
 * read after it was prepared is stamped as handled, like a row read before the
 * job ran: nothing is counted or pushed for it, and its queued email job sends
 * nothing for a read row.
 *
 * @param row - The prepared row
 * @returns `claimed`: whether this run stamped the row and may send for it.
 *   `withinLimit`: whether the mention is within the hourly limit
 */
async function stampDelivery(
  row: PreparedDelivery
): Promise<{ claimed: boolean; withinLimit: boolean }> {
  const { notificationId } = row;
  return db.$transaction(async (tx) => {
    const now = new Date();
    // Scoped to unstamped rows so two runs of the same job cannot both stamp.
    const { count } = await tx.notification.updateMany({
      where: {
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: the id comes from a job this module queued
        id: notificationId,
        deliveryCheckedAt: null,
        ...(row.sends && { readAt: null }),
      },
      data: { deliveryCheckedAt: now },
    });
    if (count !== 1 && row.sends) {
      // Stamped by another run, or read since it was prepared. The second is
      // stamped here so the sweep leaves it; the first matches nothing.
      await tx.notification.updateMany({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: the id comes from a job this module queued
        where: { id: notificationId, deliveryCheckedAt: null },
        data: { deliveryCheckedAt: now },
      });
      return { claimed: false, withinLimit: true };
    }
    if (count === 1 && !row.deliver && !row.alreadyRead) {
      // Its recipient will never be shown it, so it must not sit in their
      // unread count. Scoped to unread rows: a read that happened during the
      // check keeps its own time.
      await tx.notification.updateMany({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: the id comes from a job this module queued
        where: { id: notificationId, readAt: null },
        data: { readAt: now },
      });
    }
    if (count === 1 && row.closeEmail) {
      // No email will follow: close the step so the sweep leaves the row.
      await tx.notification.updateMany({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: the id comes from a job this module queued
        where: { id: notificationId, emailSentAt: null },
        data: { emailSentAt: now },
      });
    }
    if (count !== 1 || !row.sends || !row.authorUserId) {
      return { claimed: count === 1, withinLimit: true };
    }
    const within = await recordDeliveredMention(tx, {
      actorUserId: row.authorUserId,
      recipientUserId: row.recipientUserId,
      now,
    });
    if (!within) {
      await tx.notification.updateMany({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: the id comes from a job this module queued
        where: { id: notificationId, emailSentAt: null },
        data: { emailSentAt: now },
      });
    }
    return { claimed: true, withinLimit: within };
  });
}

/**
 * Delivers one notification: the body of a single-row delivery job. See
 * {@link deliverNotifications}.
 *
 * @param job - The delivery job
 * @throws When a database or queue call fails, so pg-boss retries
 */
export function deliverNotification({
  notificationId,
}: NotificationDeliveryJob): Promise<void> {
  return deliverNotifications([notificationId]);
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
 * The most notifications one call of
 * {@link getUnreadNotificationIdsForNotes} returns, and so the most a page
 * acknowledges in one mark-read call. The rest follow when the page loads
 * again after that call.
 */
export const MAX_ACKNOWLEDGED_NOTIFICATIONS = 200;

/**
 * Lists the caller's unread notifications about the given comments, oldest
 * first: the ones a page showing exactly those comments may mark read.
 *
 * A page acknowledges by notification id, never by record. A mention can
 * commit after the page read its comments, and marking everything about the
 * record read would clear a notification whose comment the reader was never
 * shown.
 *
 * @param args.userId - The signed-in person
 * @param args.organizationId - Their current workspace
 * @param args.bookingNoteIds - The booking comments the page shows
 * @returns Up to {@link MAX_ACKNOWLEDGED_NOTIFICATIONS} notification ids
 * @throws {ShelfError} If the database read fails
 */
export async function getUnreadNotificationIdsForNotes({
  userId,
  organizationId,
  bookingNoteIds,
}: {
  userId: string;
  organizationId: string;
  bookingNoteIds: readonly string[];
}): Promise<string[]> {
  if (bookingNoteIds.length === 0) return [];
  try {
    const rows = await db.notification.findMany({
      where: {
        recipientUserId: userId,
        organizationId,
        readAt: null,
        mention: { bookingNoteId: { in: [...bookingNoteIds] } },
      },
      select: { id: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: MAX_ACKNOWLEDGED_NOTIFICATIONS,
    });
    return rows.map(({ id }) => id);
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while reading unread notifications.",
      additionalData: { userId, organizationId },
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
 *   the workspace or the author is not a member. It applies the comment gate
 *   (`canMention`) itself, so it is also empty for an author who may not
 *   comment on the booking.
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
    // Only the group's roles are read from the database (and the author),
    // so a big workspace's other members are never loaded.
    onlyAdminsGroup: true,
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
  onlyAdminsGroup = false,
}: {
  organizationId: string;
  bookingId: string;
  authorUserId: string;
  candidateUserIds?: readonly string[];
  withCommentAuthors: boolean;
  /** Read only the author and the members in the `@Admins` group. */
  onlyAdminsGroup?: boolean;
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
          ...(onlyAdminsGroup && {
            OR: [
              { userId: authorUserId },
              {
                roles: {
                  hasSome: rolesWhere(
                    (policy) => policy.notifications.inAdminsMention
                  ),
                },
              },
            ],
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
  /** The groups that reach at least one person on this record. */
  groups: MentionPickerGroup[];
};

/**
 * What an author's picker offers on a booking comment: the people, with the
 * names to show and sorted by name, and the groups. Only the id and the
 * display name of a person leave the server: no role, email or picture. A
 * group carries its name and a description, never who is in it.
 *
 * A group is offered only when it reaches at least one person on this
 * booking. On someone else's draft, or where the author is the only member of
 * the group, it reaches nobody, and a chip that notifies no one must not be
 * on offer.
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
  // `null` (the author may not mention here) and an empty list (the group
  // reaches nobody on this booking) both mean the group is not offered.
  const adminsReached = listAdminsGroupUserIds(context) ?? [];
  const groups: MentionPickerGroup[] =
    adminsReached.length === 0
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
