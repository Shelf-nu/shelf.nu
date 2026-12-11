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
 *    again ({@link checkNotificationDelivery}) and stamps `deliveryCheckedAt`,
 *    which means "a delivery job handled this row, delivered or not". The
 *    inbox row is the only channel this module sends; a push or email sender
 *    is called from there, before the stamp.
 * 4. {@link reconcileUnqueuedNotifications} queues again every row that was
 *    never stamped: once at boot, and every few minutes from the sweep job
 *    (`worker.server.ts`) for rows older than that. It covers a crash between
 *    steps 1 and 2, a failed queue write and a job that used up its retries.
 *
 * Read state: {@link markNotificationsRead} and
 * {@link markRecordNotificationsRead} are called from actions, never from a
 * loader, so loading a page does not write.
 *
 * @see {@link file://./mention-eligibility.server.ts} who can be mentioned
 * @see {@link file://./worker.server.ts} the queue worker
 * @see {@link file://./../../utils/mention-markdoc.ts} the mention tag
 */
import type { Prisma } from "@prisma/client";
import { db } from "~/database/db.server";
import { ShelfError } from "~/utils/error";
import type { ErrorLabel } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { extractMentionedUserIds } from "~/utils/mention-markdoc";
import { filterUsersInOrg } from "~/utils/org-validation.server";
import type { OrgValidationTxClient } from "~/utils/org-validation.server";
import { QueueNames, scheduler } from "~/utils/scheduler.server";
import { resolveUserDisplayName } from "~/utils/user";
import {
  canBeMentioned,
  hasMentionRule,
  listMentionableUserIds,
} from "./mention-eligibility.server";
import type {
  MentionMember,
  MentionRecord,
  MentionWorkspace,
} from "./mention-eligibility.server";
import type {
  NotificationDeliveryCheck,
  NotificationJob,
  NotificationRecordRef,
  SupportedMentionNoteRef,
} from "./types";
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
 * How many never-stamped rows the reconcile reads per round, at boot and from
 * the sweep.
 */
const RECONCILE_BATCH_SIZE = 500;

/** The workspace switches the mention rules read. */
const MENTION_WORKSPACE_SELECT = {
  selfServiceCanSeeBookings: true,
  baseUserCanSeeBookings: true,
  selfServiceCanSeeCustody: true,
  baseUserCanSeeCustody: true,
  managersCanEditAssets: true,
} satisfies Prisma.OrganizationSelect;

/** The booking fields the mention rules read. */
const BOOKING_MENTION_SELECT = {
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
 * Queues one delivery job per notification. Call it after the transaction
 * that wrote the rows has committed.
 *
 * Never rejects: a queue failure is logged and the row is left for
 * {@link reconcileUnqueuedNotifications}, so a notification can never break
 * the action that caused it. The `singletonKey` keeps a row to one live job,
 * so queueing an id twice is harmless.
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
      const job: NotificationJob = { notificationId };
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
  return queued;
}

/**
 * Queues every notification whose delivery job never stamped it. Runs at boot
 * after the workers are registered, for every waiting row, and from the sweep
 * job with `createdBefore`, for rows old enough that their own job should
 * have run. It picks up rows committed right before a crash, rows whose queue
 * write failed and rows whose job used up its retries. A row whose job is
 * still queued or retrying is not queued twice: the `singletonKey` refuses it.
 *
 * @param options.createdBefore - Only rows created before this moment
 * @returns How many rows were found and how many jobs were queued for them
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
      queued += await queueNotifications(rows.map(({ id }) => id));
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
              notificationPreference: { select: { pushEnabled: true } },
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
  return {
    deliver: true,
    push: membership.user.notificationPreference?.pushEnabled ?? true,
  };
}

/**
 * Delivers one notification: the body of a delivery job.
 *
 * Checks the recipient again and stamps `deliveryCheckedAt`, whatever the
 * answer: the stamp means "the job handled this row", so a recipient who is
 * no longer told is not looked at again by every reconcile (at boot and from
 * each sweep). A row that is not
 * delivered is marked read in the same write: its recipient will never be
 * shown it, so it must not sit in their unread count with no way to clear it
 * (both writes run in one transaction). A row the recipient already read is
 * stamped without being checked or sent. A row already stamped, or gone (its
 * comment was deleted), is left alone, which makes a repeated job harmless.
 *
 * @param job - The delivery job
 * @throws When a database call fails, so pg-boss retries; and when the row's
 *   kind of record has no mention rule (see {@link checkNotificationDelivery})
 */
export async function deliverNotification({
  notificationId,
}: NotificationJob): Promise<void> {
  const notification = await db.notification.findUnique({
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: the id comes from a job this module queued, never from request input
    where: { id: notificationId },
    select: {
      organizationId: true,
      recipientUserId: true,
      deliveryCheckedAt: true,
      readAt: true,
      mention: { select: { authorUserId: true, bookingId: true } },
    },
  });
  if (!notification || notification.deliveryCheckedAt) return;

  // Read before its job ran: the person has seen it, so nothing is sent.
  const check: NotificationDeliveryCheck = notification.readAt
    ? { deliver: false, reason: "alreadyRead" }
    : await checkNotificationDelivery(notification);
  if (!check.deliver) {
    Logger.info("notification.deliver skipped", {
      notificationId,
      reason: check.reason,
    });
  }

  const now = new Date();
  // Scoped to unstamped rows so two runs of the same job cannot both stamp.
  const stamp = db.notification.updateMany({
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: same job-supplied id as the read above
    where: { id: notificationId, deliveryCheckedAt: null },
    data: { deliveryCheckedAt: now },
  });
  // Scoped to unread rows: a read that happened during the check keeps its own
  // time. Both writes commit together, so a row is never stamped without its
  // read mark.
  const markRead =
    !check.deliver && !notification.readAt
      ? db.notification.updateMany({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: same job-supplied id as the read above
          where: { id: notificationId, readAt: null },
          data: { readAt: now },
        })
      : null;
  if (markRead) {
    await db.$transaction([stamp, markRead]);
  } else {
    await stamp;
  }
}

/**
 * Marks notifications read, by id. Only the caller's own rows in the given
 * workspace match, so an id from someone else's inbox changes nothing.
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

/**
 * Resolves mentioned user ids to the names to show, for one workspace.
 *
 * A current member resolves to their display name. Every other id, whether a
 * member who left or an id that never belonged to the workspace, resolves to
 * {@link FORMER_MEMBER_NAME}, so a name never crosses a workspace boundary.
 *
 * @param args.organizationId - The workspace the notes belong to
 * @param args.userIds - The mentioned user ids
 * @returns A name for every given id
 * @throws {ShelfError} If the database read fails
 */
export async function getMentionNames({
  organizationId,
  userIds,
}: {
  organizationId: string;
  userIds: readonly string[];
}): Promise<Record<string, string>> {
  const uniqueIds = [...new Set(userIds)];
  if (uniqueIds.length === 0) return {};

  try {
    const members = await db.userOrganization.findMany({
      where: { organizationId, userId: { in: uniqueIds } },
      select: { userId: true, user: { select: USER_NAME_SELECT } },
    });
    const nameById = new Map(
      members.map(({ userId, user }) => [userId, resolveUserDisplayName(user)])
    );
    return Object.fromEntries(
      uniqueIds.map((id) => [id, nameById.get(id) || FORMER_MEMBER_NAME])
    );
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
 * Resolves the names of everyone mentioned in a list of notes, for the
 * loaders and exports that show them.
 *
 * @param args.organizationId - The workspace the notes belong to
 * @param args.notes - The notes about to be shown
 * @returns A name for every user id mentioned in the notes
 * @throws {ShelfError} If the database read fails
 */
export function getMentionNamesForNotes({
  organizationId,
  notes,
}: {
  organizationId: string;
  notes: readonly { content: string }[];
}): Promise<Record<string, string>> {
  return getMentionNames({
    organizationId,
    userIds: notes.flatMap(({ content }) => extractMentionedUserIds(content)),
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
      db.bookingNote.findMany({
        where: {
          bookingId,
          booking: { organizationId },
          type: "COMMENT",
          userId: { not: null },
        },
        select: { userId: true },
        distinct: ["userId"],
      }),
    ]);

    const members: MentionMember[] = memberships;
    const author = members.find((member) => member.userId === authorUserId);
    if (!workspace || !booking || !author) return [];

    const settings: MentionWorkspace = workspace;
    return listMentionableUserIds({
      author,
      members,
      record: { kind: "booking", ...booking },
      workspace: settings,
      commentAuthorIds: comments.flatMap(({ userId }) =>
        userId ? [userId] : []
      ),
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while loading who can be mentioned.",
      additionalData: { organizationId, bookingId, authorUserId },
      label,
    });
  }
}
