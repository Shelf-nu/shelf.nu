/**
 * Role mention fan-out
 *
 * The `fanOut` job on the mention queue. A comment that mentions a role
 * (`@Base users`) stores one tag and one `RoleMention` row; this job turns
 * that row into a `Mention` and a `Notification` for every member of the role
 * who may be told, so the person saving the comment never waits on it.
 *
 * Safe to run twice: every insert skips rows that exist (the unique index on
 * comment and person), and only rows this run inserted are announced and
 * pushed. A person already named in the comment keeps their named mention.
 *
 * @see {@link file://./service.server.ts} the rows and the announcement
 * @see {@link file://./worker.server.ts} the worker that runs it
 */
import { db } from "~/database/db.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { isMentionRole } from "~/utils/mention-markdoc";
import { listRoleGroupUserIds } from "./mention-eligibility.server";
import {
  announceMentions,
  createMentionNotifications,
  loadBookingMentionContext,
  mentionEmailJob,
  queueMentionJobs,
} from "./service.server";
import type { MentionFanOutJob } from "./types";

/**
 * How many people one transaction writes. A push job sends to at most this
 * many people, which keeps even the slowest send inside its expiry (see the
 * push throughput section of the mentions design).
 */
export const FAN_OUT_BATCH_SIZE = 500;

/**
 * Fans out one role mention: the body of a `fanOut` job.
 *
 * 1. Reads the `RoleMention`. Gone means the comment was deleted: done.
 * 2. Reads the booking, the workspace switches and the members holding the
 *    role, and keeps those the role reaches (`listRoleGroupUserIds`).
 * 3. Writes them in batches of {@link FAN_OUT_BATCH_SIZE}, each in its own
 *    transaction, and after each batch commits tells the people it added
 *    (live count and one push).
 * 4. Queues the email job for the role mention, ten minutes after the
 *    comment, on every run that finds the role mention.
 *
 * A comment deleted while this runs makes the next insert fail on its foreign
 * key; the retry then finds no `RoleMention` and stops.
 *
 * @param job - The role mention and its workspace
 * @returns How many people this run wrote a notification for
 * @throws When a database read or write fails, or its email job cannot be
 *   queued, so pg-boss retries
 */
export async function fanOutRoleMention({
  roleMentionId,
  organizationId,
}: Omit<MentionFanOutJob, "kind">): Promise<number> {
  const roleMention = await db.roleMention.findFirst({
    where: { id: roleMentionId, organizationId },
    select: {
      role: true,
      authorUserId: true,
      bookingNoteId: true,
      bookingId: true,
      createdAt: true,
    },
  });
  if (!roleMention) return 0;

  const { role, authorUserId, bookingNoteId, bookingId, createdAt } =
    roleMention;
  if (!bookingNoteId || !bookingId || !isMentionRole(role)) {
    throw new ShelfError({
      cause: null,
      message: "A role mention is on a kind of comment it cannot fan out.",
      additionalData: { roleMentionId, organizationId },
      label: "Notification",
    });
  }

  const context = await loadBookingMentionContext({
    organizationId,
    bookingId,
    authorUserId,
    withCommentAuthors: false,
    onlyRole: role,
  });
  // No context: the author left the workspace or the booking is gone, so
  // there is nobody new to tell.
  const userIds = context
    ? listRoleGroupUserIds({
        role,
        authorUserId,
        members: context.members,
        record: context.record,
        workspace: context.workspace,
      })
    : [];

  const note = { bookingNoteId, bookingId };
  let written = 0;
  for (let start = 0; start < userIds.length; start += FAN_OUT_BATCH_SIZE) {
    const batch = userIds.slice(start, start + FAN_OUT_BATCH_SIZE);
    const recipientUserIds = await db.$transaction((tx) =>
      createMentionNotifications(
        {
          organizationId,
          authorUserId,
          mentionedUserIds: batch,
          note,
          viaRole: role,
        },
        tx
      )
    );
    written += recipientUserIds.length;
    await announceMentions({
      organizationId,
      authorUserId,
      bookingId,
      bookingNoteId,
      recipientUserIds,
      viaRole: role,
    });
  }

  // Queued on every run, also one that reaches nobody: an earlier attempt may
  // have written rows and failed before their email was queued. The email job
  // sends nothing when no row waits.
  // A failure to queue it fails the job, so the retry queues it again.
  const queuedEmail = await queueMentionJobs([
    mentionEmailJob(
      { organizationId, bookingNoteId, roleMentionId },
      createdAt
    ),
  ]);
  if (!queuedEmail) {
    throw new ShelfError({
      cause: null,
      message: "The email for a role mention could not be queued.",
      additionalData: { organizationId, roleMentionId },
      label: "Notification",
    });
  }
  Logger.info("notification.fan-out done", {
    organizationId,
    roleMentionId,
    members: userIds.length,
    written,
  });
  return written;
}
