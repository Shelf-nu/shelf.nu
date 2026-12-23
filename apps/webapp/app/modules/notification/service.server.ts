/**
 * Notifications
 *
 * The general notification system: one `Notification` row per recipient is
 * the inbox entry, the read state and the email log in one. Mentions in
 * comments are its first kind; a later kind adds a `NotificationKind` value
 * and its own source link, not a second system.
 *
 * How a mention travels:
 * 1. The comment's transaction writes one `Mention` and one `Notification`
 *    per person named ({@link createMentionNotifications}) and one
 *    `RoleMention` per role mentioned ({@link createRoleMentions}). The inbox
 *    row needs no job: it is the row itself.
 * 2. After the commit, {@link announceMentions} tells the recipients' open
 *    tabs to refetch their count and sends one push to all of them, and
 *    {@link queueMentionJobs} queues the comment's delayed email job and one
 *    fan-out job per role mention, in one queue write.
 * 3. The fan-out job (`fan-out.server.ts`) writes the role's members' rows in
 *    batches and announces each batch the same way.
 * 4. The email job (`mention-email.server.ts`) emails, ten minutes later,
 *    whoever has not read their mention yet.
 *
 * A job that fails to queue is logged with the ids to fix it by hand; nothing
 * sweeps for it. For people named in a comment, a lost job costs at most one
 * email: their inbox rows, count and push never depend on a job. A role
 * mention's members are written only by its fan-out job, so a lost fan-out
 * job reaches nobody until it is queued again by hand from the log.
 *
 * Read state: {@link markNotificationsRead} and `markAllNotificationsRead`
 * (`inbox.server.ts`) are called from actions, never from a
 * loader, so loading a page does not write.
 *
 * @see {@link file://./mention-eligibility.server.ts} who can be mentioned
 * @see {@link file://./fan-out.server.ts} the role mention fan-out job
 * @see {@link file://./mention-email.server.ts} the delayed mention email
 * @see {@link file://./worker.server.ts} the queue worker
 * @see {@link file://./../../utils/mention-markdoc.ts} the mention tag
 */
import type { OrganizationRoles, Prisma } from "@prisma/client";
import type PgBoss from "pg-boss";
import { db } from "~/database/db.server";
import { BOOKING_ACTIVITY_ACCESS_SELECT } from "~/modules/booking-note/activity-access.server";
import { ShelfError } from "~/utils/error";
import type { ErrorLabel } from "~/utils/error";
import { Logger } from "~/utils/logger";
import {
  extractMentionedUserIds,
  mentionRoleLabel,
} from "~/utils/mention-markdoc";
import type { MentionRole } from "~/utils/mention-markdoc";
import { filterUsersInOrg } from "~/utils/org-validation.server";
import type { OrgValidationTxClient } from "~/utils/org-validation.server";
import {
  PermissionAction,
  PermissionEntity,
  roleHasPermission,
} from "~/utils/permissions/permission.data";
import {
  resolveRoleAccess,
  ROLE_LABELS,
} from "~/utils/permissions/role-access";
import type { OrganizationRole } from "~/utils/permissions/role-access";
import { QueueNames, scheduler } from "~/utils/scheduler.server";
import { resolveUserDisplayName } from "~/utils/user";
import {
  publishNotificationsChanged,
  publishNotificationsChangedToMany,
} from "./live-update.server";
import {
  canBeMentioned,
  hasMentionRule,
  listMentionableUserIds,
  listOfferedRoleGroups,
  mentionPickerScope,
} from "./mention-eligibility.server";
import type {
  MentionMember,
  MentionRecord,
  MentionWorkspace,
} from "./mention-eligibility.server";
import type {
  MentionEmailJob,
  MentionFanOutJob,
  MentionJob,
  NotificationDeliveryCheck,
  SupportedMentionNoteRef,
} from "./types";
import { PUSH_MESSAGES } from "../push/messages";
import { sendPush } from "../push/service.server";
import { USER_NAME_SELECT } from "../user/fields";

const label: ErrorLabel = "Notification";

/** The name shown for a mentioned user who is not a member of the workspace. */
export const FORMER_MEMBER_NAME = "Former member";

/** How long a mention waits before it is emailed. */
export const MENTION_EMAIL_DELAY_SECONDS = 10 * 60;

/**
 * Retries for a fan-out job: 3, starting 30 seconds apart and doubling. Each
 * job is safe to run again (see the job modules). When its last attempt fails
 * the worker logs it with its ids; an attempt that expires is retried or
 * dropped by pg-boss without reaching the worker's log.
 *
 * Expiry: a fan-out job writes a few batches of 500 rows, well inside five
 * minutes. An email job gets thirty ({@link MENTION_EMAIL_JOB_OPTIONS}). An
 * email that fails releases its rows, so the job's retry sends it again; the
 * ones already sent are not sent twice.
 */
const MENTION_JOB_OPTIONS = {
  retryLimit: 3,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: 5 * 60,
} as const;

/**
 * An email job sends at most `MAX_RECIPIENTS_PER_EMAIL_JOB` emails one after
 * another, about a minute when the mail server answers at once. The worker
 * fetches a few jobs at a time and runs them one by one, and a job's expiry
 * counts from its fetch, so the expiry covers the jobs ahead of it in the
 * batch and a slow mail server (several seconds an email) with room to spare.
 */
const MENTION_EMAIL_JOB_OPTIONS = {
  ...MENTION_JOB_OPTIONS,
  // Twelve retries five minutes apart: a mail server down for an hour still
  // gets the emails afterwards. The claim on each row keeps a retry from
  // sending an email that already went out.
  retryLimit: 12,
  retryDelay: 5 * 60,
  retryBackoff: false,
  expireInSeconds: 30 * 60,
} as const;

/** The workspace switches the mention rules read. */
export const MENTION_WORKSPACE_SELECT = {
  selfServiceCanSeeBookings: true,
  baseUserCanSeeBookings: true,
  selfServiceCanSeeCustody: true,
  baseUserCanSeeCustody: true,
  managersCanEditAssets: true,
} satisfies Prisma.OrganizationSelect;

/**
 * Minimal Prisma surface {@link createMentionNotifications} and
 * {@link createRoleMentions} need inside a transaction, on top of the
 * membership guard's. Typed structurally because the extended transaction
 * client is not assignable to the generated `Prisma.TransactionClient` (same
 * approach as `RecordEventTxClient`).
 */
export type NotificationTxClient = OrgValidationTxClient & {
  mention: {
    createManyAndReturn: (args: {
      data: Prisma.MentionCreateManyInput[];
      skipDuplicates: true;
      select: { id: true; mentionedUserId: true };
    }) => Promise<{ id: string; mentionedUserId: string }[]>;
  };
  notification: {
    createManyAndReturn: (args: {
      data: Prisma.NotificationCreateManyInput[];
      skipDuplicates: true;
      select: { recipientUserId: true };
    }) => Promise<{ recipientUserId: string }[]>;
  };
  roleMention: {
    createManyAndReturn: (args: {
      data: Prisma.RoleMentionCreateManyInput[];
      skipDuplicates: true;
      select: { id: true; role: true };
    }) => Promise<{ id: string; role: OrganizationRoles }[]>;
  };
};

/**
 * Checks that a note ref is on a kind of record with a mention rule.
 *
 * @throws {ShelfError} When it is not: a row for any other kind would never
 *   reach anyone
 */
function assertMentionRule(
  note: SupportedMentionNoteRef,
  context: Record<string, unknown>
): void {
  const kind = noteRefKind(note);
  if (!kind || !hasMentionRule(kind)) {
    throw new ShelfError({
      cause: null,
      message: "Mentions are not supported on this kind of comment.",
      additionalData: { ...context, note },
      label,
    });
  }
}

/**
 * Writes the `Mention` and `Notification` rows for people a comment
 * mentions, inside a transaction: the comment's own for people named in it,
 * or one fan-out batch's for the members of a role.
 *
 * `mentionedUserIds` must already be people who may be told: the author's
 * picker set for people named, or the role's members who pass
 * `canBeMentioned` for a fan-out batch. As a second line, the author and
 * anyone who is not a member of `organizationId` are dropped here.
 *
 * Safe to call again for the same comment and the same people: the unique
 * index on (comment, person) turns a repeat into no row, so a person already
 * mentioned in the comment (by name, or by an earlier run) keeps their one row
 * and one notification. Only the rows written by this call are returned.
 *
 * @param args.organizationId - The workspace the comment is in
 * @param args.authorUserId - Who wrote the comment
 * @param args.mentionedUserIds - Who it mentions
 * @param args.note - The comment and the record it is on
 * @param args.viaRole - The role group they were reached through; omit for
 *   people named in the comment
 * @param tx - The transaction
 * @returns The recipients this call wrote a notification for. Pass them to
 *   {@link announceMentions} after the transaction commits
 * @throws {ShelfError} If the note's kind of record has no mention rule, or a
 *   database write fails
 */
export async function createMentionNotifications(
  {
    organizationId,
    authorUserId,
    mentionedUserIds,
    note,
    viaRole,
  }: {
    organizationId: string;
    authorUserId: string;
    mentionedUserIds: readonly string[];
    note: SupportedMentionNoteRef;
    viaRole?: OrganizationRole;
  },
  tx: NotificationTxClient
): Promise<string[]> {
  assertMentionRule(note, { organizationId, authorUserId });

  try {
    const members = await filterUsersInOrg(
      {
        userIds: mentionedUserIds.filter((id) => id !== authorUserId),
        organizationId,
      },
      tx
    );
    if (members.length === 0) return [];

    const mentions = await tx.mention.createManyAndReturn({
      data: members.map((mentionedUserId) => ({
        organizationId,
        authorUserId,
        mentionedUserId,
        ...(viaRole && { viaRole }),
        ...note,
      })),
      skipDuplicates: true,
      select: { id: true, mentionedUserId: true },
    });
    if (mentions.length === 0) return [];

    const notifications = await tx.notification.createManyAndReturn({
      data: mentions.map((mention) => ({
        kind: "MENTION" as const,
        organizationId,
        recipientUserId: mention.mentionedUserId,
        actorUserId: authorUserId,
        mentionId: mention.id,
        dedupeKey: mentionDedupeKey(mention.id),
      })),
      skipDuplicates: true,
      select: { recipientUserId: true },
    });
    return notifications.map(({ recipientUserId }) => recipientUserId);
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while saving the mentions.",
      additionalData: { organizationId, authorUserId, note, viaRole },
      label,
    });
  }
}

/**
 * Writes one `RoleMention` row per role a comment mentions, inside the
 * comment's transaction. Each role at most once per comment: the partial
 * unique index on (comment, role) makes a repeat no row.
 *
 * @param args.organizationId - The workspace the comment is in
 * @param args.authorUserId - Who wrote the comment
 * @param args.roles - The roles mentioned
 * @param args.note - The comment and the record it is on
 * @param tx - The comment's transaction
 * @returns The rows written. Pass their ids to {@link queueMentionJobs}
 * @throws {ShelfError} If the note's kind of record has no mention rule, or a
 *   database write fails
 */
export async function createRoleMentions(
  {
    organizationId,
    authorUserId,
    roles,
    note,
  }: {
    organizationId: string;
    authorUserId: string;
    roles: readonly MentionRole[];
    note: SupportedMentionNoteRef;
  },
  tx: NotificationTxClient
): Promise<{ id: string; role: OrganizationRoles }[]> {
  if (roles.length === 0) return [];
  assertMentionRule(note, { organizationId, authorUserId });
  try {
    return await tx.roleMention.createManyAndReturn({
      data: [...new Set(roles)].map((role) => ({
        organizationId,
        authorUserId,
        role,
        ...note,
      })),
      skipDuplicates: true,
      select: { id: true, role: true },
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while saving the role mentions.",
      additionalData: { organizationId, authorUserId, note, roles },
      label,
    });
  }
}

/**
 * Tells the people a comment just mentioned, after the rows committed: their
 * open tabs refetch the unread count, and one push goes to all of them. The
 * push names the booking and the author (and the role, for a role mention),
 * never the comment. `sendPush` checks the workspace tier, membership and
 * each person's push switches when it sends.
 *
 * Never rejects: a failure is logged, and the inbox rows are already there.
 *
 * @param args.organizationId - The workspace the comment is in
 * @param args.authorUserId - Who wrote the comment
 * @param args.bookingId - The booking the comment is on
 * @param args.bookingNoteId - The comment, for the push's link
 * @param args.recipientUserIds - Who was just written a notification
 * @param args.viaRole - The role they were reached through, if any
 */
export async function announceMentions({
  organizationId,
  authorUserId,
  bookingId,
  bookingNoteId,
  recipientUserIds,
  viaRole,
}: {
  organizationId: string;
  authorUserId: string;
  bookingId: string;
  bookingNoteId: string;
  recipientUserIds: readonly string[];
  viaRole?: MentionRole;
}): Promise<void> {
  const userIds = [...new Set(recipientUserIds)];
  if (userIds.length === 0) return;
  publishNotificationsChangedToMany({
    userIds,
    organizationId,
    reason: "created",
  });
  try {
    const [booking, names] = await Promise.all([
      db.booking.findFirst({
        where: { id: bookingId, organizationId },
        select: { name: true },
      }),
      getMentionNames({ organizationId, userIds: [authorUserId] }),
    ]);
    // A booking deleted in the meantime took the notifications with it.
    if (!booking) return;
    await sendPush({
      ...PUSH_MESSAGES.BOOKING_MENTION({
        bookingId,
        organizationId,
        bookingName: booking.name,
        authorName: names[authorUserId],
        groupName: viaRole ? mentionRoleLabel(viaRole) : undefined,
        noteId: bookingNoteId,
      }),
      userIds,
    });
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Could not send the push for a mention.",
        additionalData: {
          organizationId,
          bookingId,
          bookingNoteId,
          viaRole,
          recipients: userIds.length,
        },
        label,
      })
    );
  }
}

/**
 * The delayed email job for a comment: runs {@link MENTION_EMAIL_DELAY_SECONDS}
 * after the comment was written (at once if that has passed). Keyed by the
 * comment, or by the role mention when its fan-out job queues it, so a second
 * queue write while one is waiting is a no-op. A follow-on job for the next
 * recipients (`afterRecipientUserId`) has a key of its own.
 *
 * @param job - The comment, and the role mention if the fan-out queues it
 * @param commentedAt - When the comment was written
 * @returns The job to insert
 */
export function mentionEmailJob(
  job: Omit<MentionEmailJob, "kind">,
  commentedAt: Date
): PgBoss.JobInsert<MentionEmailJob> {
  return {
    name: QueueNames.mentionEmailQueue,
    data: { kind: "email", ...job },
    startAfter: new Date(
      commentedAt.getTime() + MENTION_EMAIL_DELAY_SECONDS * 1000
    ),
    singletonKey: [
      "mention-email",
      job.roleMentionId ?? job.bookingNoteId,
      ...(job.afterRecipientUserId ? [job.afterRecipientUserId] : []),
    ].join(":"),
    ...MENTION_EMAIL_JOB_OPTIONS,
  };
}

/**
 * The fan-out job for one role mention, to run at once.
 *
 * @param job - The role mention and its workspace
 * @returns The job to insert
 */
export function mentionFanOutJob(
  job: Omit<MentionFanOutJob, "kind">
): PgBoss.JobInsert<MentionFanOutJob> {
  return {
    name: QueueNames.mentionQueue,
    data: { kind: "fanOut", ...job },
    singletonKey: `mention-fanout:${job.roleMentionId}`,
    ...MENTION_JOB_OPTIONS,
  };
}

/**
 * Queues mention jobs (each on its own queue) in one write. Call it after the
 * transaction that wrote their rows has committed.
 *
 * Never rejects: a failure to queue is logged with every job's ids so it can
 * be fixed by hand, and never fails the action that caused it. Nothing sweeps
 * for a lost job: a lost email job costs the emails it would have sent, and a
 * lost fan-out job reaches none of its role's members until it is queued
 * again from the log.
 *
 * @param jobs - The jobs, built by {@link mentionEmailJob} and
 *   {@link mentionFanOutJob}
 * @returns Whether the jobs were queued
 */
export async function queueMentionJobs(
  jobs: readonly PgBoss.JobInsert<MentionJob>[]
): Promise<boolean> {
  if (jobs.length === 0) return true;
  try {
    await scheduler.insert([...jobs]);
    return true;
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to queue mention jobs.",
        additionalData: { jobs: jobs.map(({ data }) => data) },
        label,
      })
    );
    return false;
  }
}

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
      select: BOOKING_ACTIVITY_ACCESS_SELECT,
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
 * The check the mention email job makes before it emails a recipient. Time
 * passes between a comment and its email, so what was true when the row was
 * written is asked again: the recipient is still a member, did not write the
 * comment, and may still read that record's activity.
 *
 * A row this cannot check (no mention, or a kind of record without a mention
 * rule) is a programming error, never a reason to skip: it throws, so the job
 * fails and is logged on its last attempt.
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
                select: { mentionEmails: true },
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
  return { deliver: true, email: preference?.mentionEmails ?? true };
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
 * The caller's unread count in one workspace and when their newest
 * notification there was created, read or not, with the membership read
 * once. The newest time lets a tab that was disconnected tell whether its
 * inbox list is older than what has arrived; one read on another device
 * meanwhile still counts. A workspace the person is no longer a member of
 * has neither.
 *
 * @param args.userId - The signed-in person
 * @param args.organizationId - The workspace to look in
 * @returns The unread count, and the newest creation time in ms or `null`
 * @throws {ShelfError} If the database read fails
 */
export async function getUnreadNotificationSummary({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string;
}): Promise<{ count: number; newestAt: number | null }> {
  try {
    const [membership, unread, newest] = await Promise.all([
      db.userOrganization.findFirst({
        where: { userId, organizationId },
        select: { id: true },
      }),
      db.notification.count({
        where: { recipientUserId: userId, organizationId, readAt: null },
      }),
      db.notification.findFirst({
        where: { recipientUserId: userId, organizationId },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      }),
    ]);
    if (!membership) return { count: 0, newestAt: null };
    return { count: unread, newestAt: newest?.createdAt.getTime() ?? null };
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
 * Loads what the booking mention rules read: the workspace switches, the
 * booking, the members (optionally only some) and the comment authors.
 *
 * @param args.organizationId - The workspace
 * @param args.bookingId - The booking the comment is on
 * @param args.authorUserId - Who writes, or wrote, the comment
 * @param args.candidateUserIds - Optional: only read these members
 * @param args.withCommentAuthors - Also read who commented on the booking
 * @param args.onlyRole - Optional: only read members holding this role
 * @param args.onlyRoles - Optional: only read members holding one of these
 *   roles (and the author)
 * @returns `null` when the booking or the author is not in the workspace
 * @throws {ShelfError} If a database read fails
 */
export async function loadBookingMentionContext({
  organizationId,
  bookingId,
  authorUserId,
  candidateUserIds,
  withCommentAuthors,
  onlyRole,
  onlyRoles,
}: {
  organizationId: string;
  bookingId: string;
  authorUserId: string;
  candidateUserIds?: readonly string[];
  withCommentAuthors: boolean;
  /**
   * Read only the author and the members holding this role, so a role
   * mention in a big workspace never loads the other members.
   */
  onlyRole?: OrganizationRole;
  /** Like `onlyRole`, for several roles at once. */
  onlyRoles?: readonly OrganizationRole[];
}) {
  try {
    const [workspace, booking, memberships, comments] = await Promise.all([
      db.organization.findUnique({
        where: { id: organizationId },
        select: MENTION_WORKSPACE_SELECT,
      }),
      db.booking.findFirst({
        where: { id: bookingId, organizationId },
        select: BOOKING_ACTIVITY_ACCESS_SELECT,
      }),
      db.userOrganization.findMany({
        where: {
          organizationId,
          ...(candidateUserIds && {
            userId: { in: [...candidateUserIds, authorUserId] },
          }),
          ...(onlyRole && {
            OR: [{ userId: authorUserId }, { roles: { has: onlyRole } }],
          }),
          ...(onlyRoles && {
            OR: [
              { userId: authorUserId },
              { roles: { hasSome: [...onlyRoles] } },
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
  /** Their display name, the only name the picker shows. */
  name: string;
  /**
   * The words the picker matches what the author types against, never shown.
   * Always the display name. For an author who may open team member pages
   * (`teamMemberProfile: read`), also the name the workspace knows them by
   * (`TeamMember.name`, which can hold the legal name), the first name, last
   * name, both together and the username, which those pages already show
   * them. Any other author gets only the display name, so the response never
   * reveals a legal name behind it.
   */
  terms: string[];
};

/** One role group an author's mention picker offers. */
export type MentionPickerRole = {
  /** What the editor submits for it: `role:BASE`. */
  id: string;
  /** The role's plural label, "Base users". */
  name: string;
  /** The words matched besides the name: the singular label. */
  terms: string[];
};

/** What an author's mention picker offers on a booking comment. */
export type BookingMentionPicker = {
  /** The people, sorted by name. */
  users: MentionPickerUser[];
  /** The role groups that reach at least one person on this record. */
  roles: MentionPickerRole[];
};

/**
 * What an author's picker offers on a booking comment: the people, with the
 * names to show and the words to match, sorted by name, and the role groups.
 * A person carries their id, display name and match words only: no role,
 * email or picture. A role carries its label, never who is in it.
 *
 * A role is offered only to an author who may mention roles, and only when
 * it reaches at least one person on this booking (see
 * `listOfferedRoleGroups`).
 *
 * @param args.organizationId - The author's (validated) workspace
 * @param args.bookingId - The booking the comment is on
 * @param args.authorUserId - Who writes the comment
 * @returns The offered people and roles; both empty when the author may not
 *   mention anyone on the booking
 * @throws {ShelfError} If a database read fails
 */
export async function getBookingMentionPicker(args: {
  organizationId: string;
  bookingId: string;
  authorUserId: string;
}): Promise<BookingMentionPicker> {
  // First the author's own membership and the booking's commenters only:
  // an author who may not see the member list is offered commenters alone,
  // so the workspace's other members are never read for them. Such an
  // author may not mention role groups either, so no role offer depends on
  // the members left out.
  const scoped = await loadBookingMentionContext({
    ...args,
    candidateUserIds: [],
    withCommentAuthors: true,
  });
  if (!scoped) return { users: [], roles: [] };
  const seesEveryone =
    mentionPickerScope(
      resolveRoleAccess({
        roles: scoped.author.roles,
        workspace: scoped.workspace,
      })
    ) === "everyone";
  const context = await loadBookingMentionContext({
    ...args,
    candidateUserIds: seesEveryone ? undefined : scoped.commentAuthorIds,
    withCommentAuthors: true,
  });
  if (!context) return { users: [], roles: [] };

  const userIds = listMentionableUserIds(context);
  // Every name but the display name (legal names, usernames, and the
  // workspace's team member name, which can hold the legal name) goes out
  // only to an author who may already read them on the team member pages.
  const mayReadProfiles = roleHasPermission({
    roles: context.author.roles,
    entity: PermissionEntity.teamMemberProfile,
    action: PermissionAction.read,
    workspace: context.workspace,
  });
  const roles: MentionPickerRole[] = listOfferedRoleGroups(context).map(
    (role) => ({
      id: `role:${role}`,
      name: mentionRoleLabel(role),
      terms: [ROLE_LABELS[role]],
    })
  );

  try {
    const members = await db.userOrganization.findMany({
      where: { organizationId: args.organizationId, userId: { in: userIds } },
      select: {
        userId: true,
        user: {
          select: {
            ...USER_NAME_SELECT,
            username: true,
            teamMembers: {
              where: {
                organizationId: args.organizationId,
                deletedAt: null,
              },
              select: { name: true },
            },
          },
        },
      },
    });
    const users = members.map(({ userId, user }) => {
      const name = resolveUserDisplayName(user) || FORMER_MEMBER_NAME;
      const fullName = [user.firstName, user.lastName]
        .map((part) => part?.trim())
        .filter(Boolean)
        .join(" ");
      return {
        id: userId,
        name,
        terms: [
          ...new Set(
            [
              name,
              ...(mayReadProfiles
                ? [
                    ...user.teamMembers.map((member) => member.name),
                    user.firstName,
                    user.lastName,
                    fullName,
                    user.username,
                  ]
                : []),
            ].flatMap((term) => {
              const trimmed = term?.trim();
              return trimmed ? [trimmed] : [];
            })
          ),
        ],
      };
    });
    return {
      users: users.sort((a, b) => a.name.localeCompare(b.name)),
      roles,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while loading who can be mentioned.",
      additionalData: args,
      label,
    });
  }
}
