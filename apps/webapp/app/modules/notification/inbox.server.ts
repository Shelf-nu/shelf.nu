/**
 * Notification inbox
 *
 * Reads one person's notifications in their current workspace for the
 * Notifications page, and marks all of them read. Rows are always scoped to
 * the signed-in recipient and the workspace, and joined to the recipient's
 * current membership: a workspace they left shows nothing.
 *
 * What a row shows is decided when the page is read, not when the row was
 * written: the comment's excerpt is shown only while the recipient may still
 * read that booking's activity, by the same rule the delivery check applies
 * (`canBeMentioned`).
 *
 * @see {@link file://./service.server.ts} writing, delivering and marking rows
 * @see {@link file://./../../routes/_layout+/notifications.tsx} the page
 */
import { db } from "~/database/db.server";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { ShelfError } from "~/utils/error";
import { MENTION_GROUPS, mentionedThroughGroup } from "~/utils/mention-markdoc";
import { sanitizeNoteContent } from "~/utils/note-sanitizer.server";
import { publishNotificationsChanged } from "./live-update.server";
import { canBeMentioned } from "./mention-eligibility.server";
import {
  BOOKING_MENTION_SELECT,
  getMentionNames,
  getMentionNamesForNotes,
  markNotificationsRead,
  MENTION_WORKSPACE_SELECT,
} from "./service.server";

/** The longest excerpt a row shows, in characters, before it is cut. */
export const NOTIFICATION_EXCERPT_MAX_LENGTH = 160;

/** The default and largest page size of the inbox. */
export const NOTIFICATION_INBOX_PER_PAGE = 20;
const NOTIFICATION_INBOX_MAX_PER_PAGE = 100;

/** One row of the inbox, as the page shows it. */
export type NotificationInboxItem = {
  id: string;
  /** Whether the recipient has not read it yet. */
  unread: boolean;
  createdAt: Date;
  /** Who mentioned them: a current member's name, or the former member text. */
  actorName: string;
  /**
   * The group the comment reached them through (such as "Admins"), when it
   * mentions a group and not them by name; else `null`. Read the same way as
   * the push and email text.
   */
  groupName: string | null;
  /** The booking the comment is on; `null` when the booking is gone. */
  booking: { id: string; name: string } | null;
  /**
   * The comment as short plain text, or `null` when the recipient may no
   * longer read that booking's activity, or the comment is gone.
   */
  excerpt: string | null;
};

/** One page of the inbox. */
export type NotificationInboxPage = {
  items: NotificationInboxItem[];
  totalItems: number;
  page: number;
  perPage: number;
  totalPages: number;
};

/**
 * Shortens a comment to one line of at most `max` characters, cut at a word
 * where one is close.
 *
 * @param text - The comment as plain text
 * @param max - The longest result, the ellipsis included
 * @returns The excerpt, or `null` when the comment has no text
 */
export function toNotificationExcerpt(
  text: string,
  max: number = NOTIFICATION_EXCERPT_MAX_LENGTH
): string | null {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (!oneLine) return null;
  if (oneLine.length <= max) return oneLine;
  const cut = oneLine.slice(0, max - 3);
  const lastSpace = cut.lastIndexOf(" ");
  const atWord = lastSpace > max / 2 ? cut.slice(0, lastSpace) : cut;
  return `${atWord.trimEnd()}...`;
}

/**
 * Reads one page of a person's notifications in their current workspace,
 * newest first. Rows with the same time are ordered by id, so a row never
 * shows on two pages or on none.
 *
 * @param args.userId - The signed-in person; only their own rows are read
 * @param args.organizationId - Their current workspace
 * @param args.page - The page, from 1
 * @param args.perPage - Rows per page; out-of-range values use the default
 * @returns The page; empty when the person is not a member of the workspace
 * @throws {ShelfError} If a database read fails
 */
export async function getNotificationInbox({
  userId,
  organizationId,
  page: requestedPage,
  perPage: requestedPerPage,
}: {
  userId: string;
  organizationId: string;
  page: number;
  perPage: number;
}): Promise<NotificationInboxPage> {
  const page =
    Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const perPage =
    Number.isInteger(requestedPerPage) &&
    requestedPerPage >= 1 &&
    requestedPerPage <= NOTIFICATION_INBOX_MAX_PER_PAGE
      ? requestedPerPage
      : NOTIFICATION_INBOX_PER_PAGE;
  const empty: NotificationInboxPage = {
    items: [],
    totalItems: 0,
    page,
    perPage,
    totalPages: 0,
  };

  try {
    const membership = await db.userOrganization.findFirst({
      where: { userId, organizationId },
      select: {
        roles: true,
        organization: { select: MENTION_WORKSPACE_SELECT },
      },
    });
    if (!membership) return empty;

    const where = { recipientUserId: userId, organizationId };
    const [rows, totalItems] = await Promise.all([
      db.notification.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * perPage,
        take: perPage,
        select: {
          id: true,
          readAt: true,
          createdAt: true,
          actorUserId: true,
          mention: {
            select: {
              authorUserId: true,
              bookingId: true,
              bookingNoteId: true,
            },
          },
        },
      }),
      db.notification.count({ where }),
    ]);
    const totalPages = Math.ceil(totalItems / perPage);
    if (rows.length === 0) return { ...empty, totalItems, totalPages };

    const bookingIds = unique(rows.map((row) => row.mention?.bookingId));
    const noteIds = unique(rows.map((row) => row.mention?.bookingNoteId));
    const [bookings, notes] = await Promise.all([
      db.booking.findMany({
        where: { id: { in: bookingIds }, organizationId },
        select: { id: true, name: true, ...BOOKING_MENTION_SELECT },
      }),
      db.bookingNote.findMany({
        where: {
          id: { in: noteIds },
          bookingId: { in: bookingIds },
          booking: { organizationId },
        },
        select: { id: true, content: true, type: true },
      }),
    ]);
    const bookingById = new Map(bookings.map((b) => [b.id, b]));
    const noteById = new Map(notes.map((n) => [n.id, n]));

    // Only the comments the recipient may still read are turned into text,
    // so no name or content from a hidden comment is even loaded for them.
    const readable = rows.flatMap((row) => {
      const mention = row.mention;
      const booking = mention?.bookingId && bookingById.get(mention.bookingId);
      const note =
        mention?.bookingNoteId && noteById.get(mention.bookingNoteId);
      if (!mention || !booking || !note) return [];
      const mayRead = canBeMentioned({
        member: { userId, roles: membership.roles },
        authorUserId: mention.authorUserId,
        record: { ...booking, kind: "booking" },
        workspace: membership.organization,
      });
      return mayRead ? [{ notificationId: row.id, note }] : [];
    });

    const [actorNames, mentionNames, prefs] = await Promise.all([
      getMentionNames({
        organizationId,
        userIds: unique(
          rows.map((row) => row.mention?.authorUserId ?? row.actorUserId)
        ),
      }),
      getMentionNamesForNotes({
        organizationId,
        notes: readable.map(({ note }) => note),
      }),
      readable.length > 0
        ? resolveUserFormatPrefsById(userId, null)
        : Promise.resolve(null),
    ]);
    const excerptById = new Map(
      readable.map(({ notificationId, note }) => [
        notificationId,
        prefs
          ? toNotificationExcerpt(
              sanitizeNoteContent(note.content, prefs, { mentionNames })
            )
          : null,
      ])
    );

    const items = rows.map((row): NotificationInboxItem => {
      const actorId = row.mention?.authorUserId ?? row.actorUserId;
      const booking = row.mention?.bookingId
        ? bookingById.get(row.mention.bookingId)
        : undefined;
      const note = row.mention?.bookingNoteId
        ? noteById.get(row.mention.bookingNoteId)
        : undefined;
      // Only the group's name leaves the comment here, as in the push text.
      const group = note
        ? mentionedThroughGroup({
            content: note.content,
            recipientUserId: userId,
          })
        : null;
      return {
        id: row.id,
        unread: row.readAt === null,
        createdAt: row.createdAt,
        actorName: actorId ? actorNames[actorId] : "Shelf",
        groupName: group ? MENTION_GROUPS[group].name : null,
        booking: booking ? { id: booking.id, name: booking.name } : null,
        excerpt: excerptById.get(row.id) ?? null,
      };
    });

    return { items, totalItems, page, perPage, totalPages };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while loading your notifications.",
      additionalData: { userId, organizationId },
      label: "Notification",
    });
  }
}

/**
 * Marks every unread notification the person has in a workspace as read.
 * When any row changes, their open tabs are told to fetch their count.
 *
 * @param args.userId - The signed-in person; only their own rows change
 * @param args.organizationId - Their current workspace
 * @returns How many rows became read
 * @throws {ShelfError} If the database write fails
 */
export async function markAllNotificationsRead({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string;
}): Promise<number> {
  try {
    const { count } = await db.notification.updateMany({
      where: { recipientUserId: userId, organizationId, readAt: null },
      data: { readAt: new Date() },
    });
    if (count > 0) publishNotificationsChanged({ userId, organizationId });
    return count;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while marking notifications as read.",
      additionalData: { userId, organizationId },
      label: "Notification",
    });
  }
}

/**
 * Opens one of the caller's notifications: marks it read and answers which
 * booking's activity it leads to. The booking is read from the stored row,
 * never from the request, so the answer can only be a booking of this
 * workspace that the row is about.
 *
 * @param args.userId - The signed-in person; only their own row matches
 * @param args.organizationId - Their current workspace
 * @param args.notificationId - The row they opened, from request input
 * @returns The booking id to open, or `null` when the row is not theirs or
 *   its booking is gone
 * @throws {ShelfError} If a database call fails
 */
export async function openNotification({
  userId,
  organizationId,
  notificationId,
}: {
  userId: string;
  organizationId: string;
  notificationId: string;
}): Promise<{ bookingId: string | null }> {
  let bookingId: string | null = null;
  try {
    const row = await db.notification.findFirst({
      where: { id: notificationId, recipientUserId: userId, organizationId },
      select: { mention: { select: { bookingId: true } } },
    });
    const mentionBookingId = row?.mention?.bookingId;
    if (mentionBookingId) {
      const booking = await db.booking.findFirst({
        where: { id: mentionBookingId, organizationId },
        select: { id: true },
      });
      bookingId = booking?.id ?? null;
    }
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while opening the notification.",
      additionalData: { userId, organizationId, notificationId },
      label: "Notification",
    });
  }
  // Scoped to the caller's own rows, like the read above.
  await markNotificationsRead({
    userId,
    organizationId,
    notificationIds: [notificationId],
  });
  return { bookingId };
}

/** The distinct non-empty values of a list. */
function unique(values: readonly (string | null | undefined)[]): string[] {
  return [...new Set(values.filter((v): v is string => Boolean(v)))];
}
