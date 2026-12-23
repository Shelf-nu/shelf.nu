import type { Booking, BookingNote, Prisma, User } from "@prisma/client";
import { db } from "~/database/db.server";
import { prepareNotificationsRemovedAnnouncement } from "~/modules/notification/live-update.server";
import {
  canMentionRoles,
  listOfferedRoleGroups,
} from "~/modules/notification/mention-eligibility.server";
import {
  announceMentions,
  createMentionNotifications,
  createRoleMentions,
  getBookingMentionPickerUserIds,
  getMentionNames,
  loadBookingMentionContext,
  mentionEmailJob,
  mentionFanOutJob,
  queueMentionJobs,
} from "~/modules/notification/service.server";
import { ShelfError, VALIDATION_ERROR } from "~/utils/error";
import {
  buildNoteContentWithMentions,
  isMentionUserId,
  mentionRoleFromPick,
  mentionRoleLabel,
  TOO_MANY_MENTIONS_MESSAGE,
} from "~/utils/mention-markdoc";
import type { MentionRole } from "~/utils/mention-markdoc";
import {
  PermissionAction,
  PermissionEntity,
  roleHasPermission,
} from "~/utils/permissions/permission.data";
import { mentionableRoleGroups } from "~/utils/permissions/role-access";

const label = "Booking";

/**
 * Names in a sentence: "Sam", "Sam and Zoe", "Sam, Zoe and Kim".
 *
 * @param names - The names, in order
 * @returns The names joined for a sentence
 */
function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Minimal Prisma surface the booking-note CREATE helpers need when run inside a
 * transaction. Covers the booking existence/ownership read used by
 * `assertBookingInOrganization` and the `bookingNote.create` write. Typed
 * structurally because the extended transaction client is not directly
 * assignable to the generated `Prisma.TransactionClient` (same approach as
 * `RecordEventTxClient` / `OrgValidationTxClient`).
 */
export type BookingNoteTxClient = {
  booking: {
    findFirst: (args: {
      where: { id: string; organizationId: string };
      select: { id: true };
    }) => Promise<{ id: string } | null>;
    /** Batched ownership check used by {@link createSystemBookingNotes} */
    findMany: (args: {
      where: { id: { in: string[] }; organizationId: string };
      select: { id: true };
    }) => Promise<{ id: string }[]>;
  };
  bookingNote: {
    create: (args: {
      data: Prisma.BookingNoteCreateInput;
    }) => Promise<BookingNote>;
    /** Batched insert used by {@link createSystemBookingNotes} */
    createMany: (args: {
      data: Prisma.BookingNoteCreateManyInput[];
    }) => Promise<{ count: number }>;
  };
};

/**
 * BOOKING ACTIVITY LOG SERVICE
 *
 * This service manages booking activity logs similar to the asset notes system.
 *
 * ARCHITECTURE:
 * - BookingNote model mirrors the existing Note model structure
 * - Supports two note types: COMMENT (manual user notes) and UPDATE (system-generated activity)
 * - Organization isolation is enforced INSIDE this service (see `assertBookingInOrganization`)
 *   — every create/delete requires `organizationId` and verifies the booking belongs to it
 *   before touching the note table. This is the defense-in-depth layer that protects against
 *   cross-organization note injection even if a route handler forgets to scope the booking.
 * - Indexed on bookingId and userId for efficient queries
 *
 * SECURITY:
 * - Notes are scoped to organization via booking relationship
 * - Only note creators can delete their manual notes (filter also requires `organizationId`)
 * - System-generated notes cannot be deleted (userId is null)
 * - All operations require proper permissions (bookingNote.read/create) at the route layer
 *
 * ACTIVITY TRACKING:
 * - Status changes (DRAFT→RESERVED, cancellation, archival)
 * - Detail updates (name, description, dates, custodian changes)
 * - Asset management (additions, removals)
 * - Check-in/check-out operations (full and partial)
 *
 * MESSAGE FORMAT:
 * - System messages use markdown formatting for consistency
 * - Links to related entities: **[Booking Name](/bookings/id)**
 * - Bold text for emphasis: **User Name**, **Asset Count**
 */

/**
 * Asserts that the given booking exists and belongs to the supplied organization.
 *
 * This is the service-layer defense-in-depth guard used by the booking-note
 * CREATE helpers (`createBookingNote`, `createSystemBookingNote`) to prevent
 * cross-organization note writes before touching the notes table.
 *
 * Delete operations enforce organization (and booking) scope through the
 * relational `where` filter on `db.bookingNote.deleteMany` rather than by
 * calling this helper directly — see {@link deleteBookingNote}.
 *
 * @param tx - Optional Prisma transaction client; defaults to the global `db`.
 *   Pass it so the ownership check runs in the same transaction as the note
 *   write it guards.
 * @throws {ShelfError} 404 if the booking does not exist in `organizationId`
 */
async function assertBookingInOrganization(
  {
    bookingId,
    organizationId,
  }: {
    bookingId: Booking["id"];
    organizationId: string;
  },
  tx?: BookingNoteTxClient
): Promise<void> {
  const client = tx ?? db;
  const booking = await client.booking.findFirst({
    where: { id: bookingId, organizationId },
    select: { id: true },
  });

  if (!booking) {
    throw new ShelfError({
      cause: null,
      message: "Booking not found or access denied",
      additionalData: { bookingId, organizationId },
      label,
      status: 404,
      shouldBeCaptured: false,
    });
  }
}

/**
 * Creates a singular booking note (manual or system-generated).
 *
 * @param content - The note content (supports markdown)
 * @param type - "COMMENT" for manual notes, "UPDATE" for system activity
 * @param userId - User ID for manual notes, undefined for system notes
 * @param bookingId - Booking ID to associate the note with
 * @param organizationId - Organization ID the booking MUST belong to. Verified before write.
 * @param tx - Optional Prisma transaction client. When the caller already runs
 *   inside a `db.$transaction`, pass it so the ownership check and the note
 *   write commit atomically with the surrounding mutation. Defaults to `db`.
 * @throws {ShelfError} 404 if the booking is not in `organizationId`
 */
export async function createBookingNote(
  {
    content,
    type,
    userId,
    bookingId,
    organizationId,
  }: Pick<BookingNote, "content"> & {
    type?: BookingNote["type"];
    userId?: User["id"];
    bookingId: Booking["id"];
    organizationId: string;
  },
  tx?: BookingNoteTxClient
) {
  try {
    const client = tx ?? db;

    await assertBookingInOrganization({ bookingId, organizationId }, tx);

    const data = {
      content,
      type: type || "COMMENT",
      booking: {
        connect: {
          id: bookingId,
        },
      },
      ...(userId && {
        user: {
          connect: {
            id: userId,
          },
        },
      }),
    };

    return await client.bookingNote.create({
      data,
    });
  } catch (cause) {
    if (cause instanceof ShelfError) {
      throw cause;
    }
    throw new ShelfError({
      cause,
      message: "Something went wrong while creating a booking note",
      additionalData: { type, userId, bookingId, organizationId },
      label,
    });
  }
}

/**
 * The most ids one comment submission may name. Far above the number of
 * people a comment can mention; it only bounds the lookup.
 */
const MAX_SUBMITTED_MENTION_IDS = 50;

/**
 * Creates a member's comment on a booking, with the people and roles it
 * mentions.
 *
 * The editor sends the text with numbered placeholders (`@[0]`, `@[1]`) and
 * what each number stands for: a user id, or `role:<role>` for a role group.
 * Every id is checked against what this author's picker offers on this
 * booking, so an id sent by hand mentions someone only if the picker would
 * have offered them. A chip for someone the picker no longer offers is
 * refused with a 400 that names them, and nothing is written.
 *
 * A role is accepted only from an author whose role may mention roles
 * (`canMentionRoles`); anyone else's role chip is refused as a field error.
 * The members holding a picked role are read here only to check that the role
 * still reaches someone on this booking (`offeredRolesFor`); their mentions
 * and notifications are written after the commit, by one fan-out job per
 * role (see `fan-out.server.ts`).
 *
 * More than ten people, or the same role twice, is refused with a field error
 * and nothing is written, so a placeholder the editor produced is never stored
 * as text.
 *
 * The comment, its `Mention`, `Notification` and `RoleMention` rows commit in
 * one transaction. After it: the people named are told (live count and one
 * push), and the comment's email job and the roles' fan-out jobs are queued in
 * one write. A failure after the commit is logged and never fails the comment.
 *
 * @param args.content - The comment text, with placeholders
 * @param args.mentionUserIds - What each placeholder number stands for, from
 *   request input
 * @param args.userId - Who writes the comment
 * @param args.bookingId - The booking the comment is on
 * @param args.organizationId - The author's (validated) workspace
 * @returns The created note
 * @throws {ShelfError} 400 naming who can no longer be mentioned, when a
 *   submitted chip is for someone the picker no longer offers
 * @throws {ShelfError} 400 with a field error on `content`, for more than ten
 *   people, a role twice, or a role the author may not mention
 * @throws {ShelfError} 404 if the booking is not in `organizationId`
 */
export async function createBookingComment({
  content,
  mentionUserIds = [],
  userId,
  bookingId,
  organizationId,
}: {
  content: string;
  mentionUserIds?: readonly unknown[];
  userId: User["id"];
  bookingId: Booking["id"];
  organizationId: string;
}) {
  const candidateUserIds = [...new Set(mentionUserIds.filter(isMentionUserId))];
  if (candidateUserIds.length > MAX_SUBMITTED_MENTION_IDS) {
    throw mentionFieldError(TOO_MANY_MENTIONS_MESSAGE, {
      userId,
      bookingId,
      organizationId,
    });
  }
  const pickedRoles = [
    ...new Set(
      mentionUserIds.flatMap((entry) => {
        const role = mentionRoleFromPick(entry);
        return role ? [role] : [];
      })
    ),
  ];

  const [allowedUserIds, roleAnswer] = await Promise.all([
    candidateUserIds.length > 0
      ? getBookingMentionPickerUserIds({
          organizationId,
          bookingId,
          authorUserId: userId,
          candidateUserIds,
        })
      : Promise.resolve([]),
    pickedRoles.length > 0
      ? offeredRolesFor({ organizationId, bookingId, userId, pickedRoles })
      : Promise.resolve(null),
  ]);

  if (pickedRoles.length > 0 && !roleAnswer?.mayMentionRoles) {
    throw mentionFieldError(ROLE_MENTION_NOT_ALLOWED_MESSAGE, {
      userId,
      bookingId,
      organizationId,
    });
  }
  // A role chip the picker no longer offers (its group reaches nobody here
  // any more) is refused like a stale person chip, rather than stored as a
  // mention that notifies nobody. A role that is never a group (the owner)
  // is left to the build below, which keeps it as text.
  const offeredRoles = roleAnswer?.offered ?? [];
  const groupRoles = mentionableRoleGroups();
  const refusedRoles = pickedRoles.filter(
    (role) => groupRoles.includes(role) && !offeredRoles.includes(role)
  );
  if (refusedRoles.length > 0) {
    throw mentionFieldError(
      `${joinNames(
        refusedRoles.map(mentionRoleLabel)
      )} can no longer be mentioned here. Remove the mention and send again.`,
      { userId, bookingId, organizationId, refusedRoles }
    );
  }

  // A chip for someone the picker no longer offers (the list was loaded a
  // while ago, a role changed, a member left) is refused with a message,
  // rather than stored as its `@[0]` placeholder text. Nothing is written.
  const refusedUserIds = candidateUserIds.filter(
    (id) => !allowedUserIds.includes(id)
  );
  if (refusedUserIds.length > 0) {
    throw await staleChipError({
      organizationId,
      bookingId,
      userId,
      refusedUserIds,
    });
  }

  const built = buildNoteContentWithMentions({
    content,
    mentionUserIds,
    allowedUserIds,
    allowedRoles: offeredRoles,
  });
  if (!built.ok) {
    throw mentionFieldError(built.message, {
      userId,
      bookingId,
      organizationId,
      reason: built.reason,
    });
  }

  try {
    const { note, recipientUserIds, roleMentions } = await db.$transaction(
      async (tx) => {
        const note = await createBookingNote(
          { content: built.content, userId, bookingId, organizationId },
          tx
        );
        const ref = { bookingNoteId: note.id, bookingId };
        const recipientUserIds =
          built.mentionedUserIds.length > 0
            ? await createMentionNotifications(
                {
                  organizationId,
                  authorUserId: userId,
                  mentionedUserIds: built.mentionedUserIds,
                  note: ref,
                },
                tx
              )
            : [];
        // Someone who left the workspace between the check above and this
        // write gets no row; the comment is refused (and rolled back) rather
        // than stored with a chip that notified nobody.
        const missedUserIds = built.mentionedUserIds.filter(
          (id) => !recipientUserIds.includes(id)
        );
        if (missedUserIds.length > 0) {
          throw new MissedMentionsError(missedUserIds);
        }
        const roleMentions = await createRoleMentions(
          {
            organizationId,
            authorUserId: userId,
            roles: built.mentionedRoles,
            note: ref,
          },
          tx
        );
        return { note, recipientUserIds, roleMentions };
      }
    );

    await announceMentions({
      organizationId,
      authorUserId: userId,
      bookingId,
      bookingNoteId: note.id,
      recipientUserIds,
    });
    await queueMentionJobs([
      ...(recipientUserIds.length > 0
        ? [
            mentionEmailJob(
              { organizationId, bookingNoteId: note.id },
              note.createdAt
            ),
          ]
        : []),
      ...roleMentions.map(({ id }) =>
        mentionFanOutJob({
          roleMentionId: id,
          organizationId,
          bookingNoteId: note.id,
        })
      ),
    ]);
    return note;
  } catch (cause) {
    // The refusal names people, which reads outside the transaction: it is
    // built only once the transaction has rolled back and let go of its
    // connection.
    if (cause instanceof MissedMentionsError) {
      throw await staleChipError({
        organizationId,
        bookingId,
        userId,
        refusedUserIds: cause.userIds,
      });
    }
    if (cause instanceof ShelfError) {
      throw cause;
    }
    throw new ShelfError({
      cause,
      message: "Something went wrong while creating a booking note",
      additionalData: { userId, bookingId, organizationId },
      label,
    });
  }
}

/**
 * Thrown inside the comment's transaction when a mentioned person got no row
 * (they left the workspace after the check), so the transaction rolls back.
 * The caller turns it into the field error once the transaction has ended.
 */
class MissedMentionsError extends Error {
  /** The people the comment named who got no row. */
  readonly userIds: string[];

  constructor(userIds: string[]) {
    super("A mentioned person got no row.");
    this.userIds = userIds;
  }
}

/** The words an author sees when they may not mention a role. */
const ROLE_MENTION_NOT_ALLOWED_MESSAGE =
  "Only owners, administrators and managers can mention a role.";

/**
 * A refused comment, as a field error on its `content`, so the form shows the
 * words under the editor and keeps the author's text.
 *
 * @param message - What the author is told
 * @param additionalData - Ids for the log
 * @returns The error to throw
 */
function mentionFieldError(
  message: string,
  additionalData: Record<string, unknown>
): ShelfError {
  return new ShelfError({
    cause: null,
    message,
    additionalData: {
      ...additionalData,
      [VALIDATION_ERROR]: { content: { message } },
    },
    label,
    status: 400,
    shouldBeCaptured: false,
  });
}

/**
 * Whether the author may open team member pages (`teamMemberProfile: read`),
 * which show every member's name.
 *
 * @returns `false` when the booking or the author is not in the workspace
 * @throws {ShelfError} If a database read fails
 */
async function authorMayReadProfiles({
  organizationId,
  bookingId,
  userId,
}: {
  organizationId: string;
  bookingId: string;
  userId: string;
}): Promise<boolean> {
  const context = await loadBookingMentionContext({
    organizationId,
    bookingId,
    authorUserId: userId,
    candidateUserIds: [],
    withCommentAuthors: false,
  });
  return context
    ? roleHasPermission({
        roles: context.author.roles,
        entity: PermissionEntity.teamMemberProfile,
        action: PermissionAction.read,
        workspace: context.workspace,
      })
    : false;
}

/**
 * What the author may do with the role chips they picked on this booking:
 * whether they may mention roles at all (`canMentionRoles`), and which of the
 * picked roles the picker still offers (`listOfferedRoleGroups`). Only the
 * author and the members holding a picked role are read.
 *
 * @param args.pickedRoles - The roles the submitted chips name
 * @returns `null` when the booking or the author is not in the workspace
 * @throws {ShelfError} If a database read fails
 */
async function offeredRolesFor({
  organizationId,
  bookingId,
  userId,
  pickedRoles,
}: {
  organizationId: string;
  bookingId: string;
  userId: string;
  pickedRoles: readonly MentionRole[];
}): Promise<{ mayMentionRoles: boolean; offered: MentionRole[] } | null> {
  const context = await loadBookingMentionContext({
    organizationId,
    bookingId,
    authorUserId: userId,
    withCommentAuthors: false,
    onlyRoles: pickedRoles,
  });
  if (!context) return null;
  const offered = listOfferedRoleGroups(context);
  return {
    mayMentionRoles: canMentionRoles(context),
    offered: pickedRoles.filter((role) => offered.includes(role)),
  };
}

/**
 * The refusal for chips naming people who can no longer be mentioned. Names
 * go only to an author who may already read them on the team member pages;
 * anyone else could otherwise learn a member's name from an id sent by hand.
 *
 * @param args.refusedUserIds - The people who can no longer be mentioned
 * @returns The 400 error to throw
 * @throws {ShelfError} If a database read fails
 */
async function staleChipError({
  organizationId,
  bookingId,
  userId,
  refusedUserIds,
}: {
  organizationId: string;
  bookingId: string;
  userId: string;
  refusedUserIds: readonly string[];
}): Promise<ShelfError> {
  const named = await authorMayReadProfiles({
    organizationId,
    bookingId,
    userId,
  });
  const names = named
    ? await getMentionNames({ organizationId, userIds: [...refusedUserIds] })
    : null;
  return new ShelfError({
    cause: null,
    message: names
      ? `${joinNames(
          refusedUserIds.map((id) => names[id])
        )} can no longer be mentioned here. Remove the mention and send again.`
      : "Someone in this comment can no longer be mentioned here. Remove the mention and send again.",
    additionalData: { userId, bookingId, organizationId, refusedUserIds },
    label,
    status: 400,
    shouldBeCaptured: false,
  });
}

/**
 * Creates a system-generated booking note for automatic activity tracking.
 *
 * Convenience wrapper around {@link createBookingNote} that:
 * - Sets type to "UPDATE" for system activities
 * - Omits userId (system notes are not attributed to users)
 * - Requires `organizationId` so the invariant still holds for system writes
 *
 * @param content - Activity description with markdown formatting
 * @param bookingId - Booking ID to log activity for
 * @param organizationId - Organization ID the booking MUST belong to
 * @param tx - Optional Prisma transaction client, forwarded to
 *   {@link createBookingNote} so the note commits atomically with the caller's
 *   surrounding mutation. Defaults to `db`.
 */
export function createSystemBookingNote(
  {
    content,
    bookingId,
    organizationId,
  }: Pick<BookingNote, "content"> & {
    bookingId: Booking["id"];
    organizationId: string;
  },
  tx?: BookingNoteTxClient
) {
  return createBookingNote(
    {
      content,
      type: "UPDATE",
      bookingId,
      organizationId,
    },
    tx
  );
}

/**
 * Bulk variant of {@link createSystemBookingNote} — writes many system notes,
 * possibly spanning several bookings, in a fixed TWO statements regardless of
 * how many notes are passed.
 *
 * The singular helper costs two statements PER note (ownership check + insert),
 * which is fine one-off but adds up inside a transaction: a caller writing
 * notes for N bookings issues 2N serial round-trips against the 15s
 * transaction budget. This validates every distinct booking in ONE query, then
 * inserts with a single `createMany`.
 *
 * @param notes - Note content paired with its target booking id
 * @param organizationId - Organization ALL target bookings must belong to
 * @param tx - Optional transaction client so the check + insert commit with the
 *   caller's mutation
 * @throws {ShelfError} 404 if any target booking is not in `organizationId`
 */
export async function createSystemBookingNotes(
  {
    notes,
    organizationId,
  }: {
    notes: Array<Pick<BookingNote, "content"> & { bookingId: Booking["id"] }>;
    organizationId: string;
  },
  tx?: BookingNoteTxClient
) {
  if (notes.length === 0) {
    return;
  }

  try {
    const client = tx ?? db;
    const bookingIds = [...new Set(notes.map((note) => note.bookingId))];

    // Single ownership check covering every target booking. Same invariant the
    // singular helper enforces per note — a missing id means it either doesn't
    // exist or belongs to another organization; both are a hard 404.
    const found = await client.booking.findMany({
      where: { id: { in: bookingIds }, organizationId },
      select: { id: true },
    });

    if (found.length !== bookingIds.length) {
      throw new ShelfError({
        cause: null,
        message: "Booking not found or access denied",
        additionalData: { bookingIds, organizationId },
        label,
        status: 404,
        shouldBeCaptured: false,
      });
    }

    await client.bookingNote.createMany({
      data: notes.map((note) => ({
        content: note.content,
        type: "UPDATE" as const,
        bookingId: note.bookingId,
      })),
    });
  } catch (cause) {
    if (cause instanceof ShelfError) {
      throw cause;
    }
    throw new ShelfError({
      cause,
      message: "Something went wrong while creating booking notes",
      additionalData: { organizationId },
      label,
    });
  }
}

/**
 * Gets booking notes for a specific booking with security validation.
 *
 * SECURITY CHECKS:
 * - Validates booking exists in the specified organization
 * - Returns notes ordered by creation date (desc) for recent-first display
 * - Includes user information for manual notes (excludes system notes)
 *
 * PERFORMANCE:
 * - Uses indexed query on bookingId for efficiency
 * - Selective loading (called only when activity tab is accessed)
 *
 * @param bookingId - Booking ID to get notes for
 * @param organizationId - Organization ID for security validation
 * @returns Array of booking notes with user information
 */
export async function getBookingNotes({
  bookingId,
  organizationId,
}: {
  bookingId: Booking["id"];
  organizationId: string;
}) {
  try {
    // First verify the booking belongs to the organization
    const booking = await db.booking.findFirst({
      where: {
        id: bookingId,
        organizationId,
      },
      select: {
        id: true,
      },
    });

    if (!booking) {
      throw new ShelfError({
        cause: null,
        message: "Booking not found or access denied",
        additionalData: { bookingId, organizationId },
        label,
        shouldBeCaptured: false,
      });
    }

    return await db.bookingNote.findMany({
      where: {
        bookingId,
      },
      orderBy: {
        createdAt: "desc",
      },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            displayName: true,
          },
        },
      },
    });
  } catch (cause) {
    if (cause instanceof ShelfError) {
      throw cause;
    }
    throw new ShelfError({
      cause,
      message: "Something went wrong while fetching booking notes",
      additionalData: { bookingId, organizationId },
      label,
    });
  }
}

/**
 * Deletes a booking note with user + booking + organization authorization.
 *
 * SECURITY:
 * - Users can only delete their own manual notes (matches on `userId`)
 * - Deletion is scoped to the specific booking referenced in the URL
 *   (`bookingId`) AND that booking's organization, so a compromised `noteId`
 *   from a different booking — even in the same workspace — cannot be deleted
 *   through a route handler bound to another booking.
 * - System-generated notes cannot be deleted (userId is null ⇒ cannot match)
 *
 * @param id - Note ID to delete
 * @param bookingId - Booking the note must belong to (typically the route's `:bookingId` param)
 * @param userId - User ID (must match note creator)
 * @param organizationId - Organization the note's booking must belong to
 * @returns The delete result; its `count` is always 1
 * @throws {ShelfError} 403 when no note matched — not the caller's, not on this
 *   booking, or not in this organization
 * @throws {ShelfError} 500 when the database operation fails
 */
export async function deleteBookingNote({
  id,
  bookingId,
  userId,
  organizationId,
}: Pick<BookingNote, "id"> & {
  bookingId: Booking["id"];
  userId: User["id"];
  organizationId: string;
}) {
  try {
    // Deleting the comment deletes its notifications too: read who had
    // unread ones, and tell them once the delete has committed. The comment's
    // row is locked first, so a role fan-out cannot add a mention between the
    // read and the delete: its insert waits for this transaction, then fails
    // on the deleted comment. The lock names the same conditions as the
    // delete, so it only ever holds a row this caller may delete.
    const { result, announceRemoved } = await db.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT n.id FROM "BookingNote" n
        JOIN "Booking" b ON b.id = n."bookingId"
        WHERE n.id = ${id} AND n."userId" = ${userId}
          AND n."bookingId" = ${bookingId} AND b."organizationId" = ${organizationId}
        FOR UPDATE OF n`;
      // A failed read aborts the transaction in Postgres. Rolling back to
      // this savepoint afterwards clears that, so the delete still runs
      // (the read writes nothing, so the rollback undoes nothing else).
      await tx.$executeRaw`SAVEPOINT announce_read`;
      const announce = await prepareNotificationsRemovedAnnouncement({
        organizationId,
        records: { bookingNoteId: id },
        client: tx,
      });
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT announce_read`;
      const deleted = await tx.bookingNote.deleteMany({
        where: {
          id,
          userId,
          booking: { id: bookingId, organizationId },
        },
      });
      return { result: deleted, announceRemoved: announce };
    });

    /**
     * The predicate carries the authorization: a note that is not the caller's,
     * or not on a booking in their organization, simply does not match. Zero
     * rows is therefore a refusal, not a quiet success — and the caller has no
     * other way to tell, so reporting it here is what stops a non-author being
     * told their delete worked. Mirrors `deleteNote`, `deleteTeamMemberNote`
     * and `deleteLocationNote`.
     */
    if (result.count === 0) {
      throw new ShelfError({
        cause: null,
        message: "Note not found or you don't have permission to delete it.",
        additionalData: { id, bookingId, userId, organizationId },
        label,
        status: 403,
        shouldBeCaptured: false,
      });
    }

    announceRemoved();
    return result;
  } catch (cause) {
    // The refusal above is a deliberate 4xx; re-wrapping it would replace a
    // message written for the user with "something went wrong".
    if (cause instanceof ShelfError) {
      throw cause;
    }

    throw new ShelfError({
      cause,
      message: "Something went wrong while deleting the booking note",
      additionalData: { id, bookingId, userId, organizationId },
      label,
    });
  }
}
