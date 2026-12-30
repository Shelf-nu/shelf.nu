/**
 * Notification inbox
 *
 * Reads one person's notifications in their current workspace for the
 * Notifications page, opens one, and marks all of them read. Rows are always
 * scoped to the signed-in recipient and the workspace, and joined to the
 * recipient's current membership: a workspace they left shows nothing.
 *
 * What a row shows is decided when the page is read, not when the row was
 * written: the booking's name, its link and the comment's excerpt are shown
 * only while the recipient may read that booking's activity, by the gate the
 * activity log applies (`mayReadBookingActivity`). Otherwise the row only
 * says that the booking can no longer be opened.
 *
 * Pages are read by keyset, newest first on (createdAt, id): a row that
 * arrives or is deleted between two pages neither repeats nor skips a row.
 *
 * @see {@link file://./service.server.ts} writing, delivering and marking rows
 * @see {@link file://./../../routes/_layout+/notifications.tsx} the page
 */
import type { Prisma } from "@prisma/client";
import { db } from "~/database/db.server";
import {
  BOOKING_ACTIVITY_ACCESS_SELECT,
  mayReadBookingActivity,
} from "~/modules/booking-note/activity-access.server";
import { bookingCommentPath } from "~/modules/booking-note/comment-link";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { ShelfError } from "~/utils/error";
import { isMentionRole, mentionRoleLabel } from "~/utils/mention-markdoc";
import { sanitizeNoteContent } from "~/utils/note-sanitizer.server";
import { publishNotificationsChanged } from "./live-update.server";
import {
  getMentionNames,
  getMentionNamesForNotes,
  markNotificationsRead,
  MENTION_WORKSPACE_SELECT,
} from "./service.server";

/** The longest excerpt a row shows, in characters, before it is cut. */
export const NOTIFICATION_EXCERPT_MAX_LENGTH = 160;

/** Rows per page when the request asks for none, or for a size out of range. */
export const NOTIFICATION_INBOX_PER_PAGE = 20;

/** The most rows one page may hold, whatever the request asks for. */
export const NOTIFICATION_INBOX_MAX_PER_PAGE = 100;

/** One row of the inbox, as the page shows it. */
export type NotificationInboxItem = {
  id: string;
  /** Whether the recipient has not read it yet. */
  unread: boolean;
  createdAt: Date;
  /** Who mentioned them: a current member's name, or the former member text. */
  actorName: string;
  /**
   * The role group the comment reached them through (such as "Base users"),
   * when it reached them by a role mention and not by name; else `null`. Read
   * from the mention's `viaRole`, as the push and email text are. Only set
   * while `booking` is.
   */
  groupName: string | null;
  /**
   * The booking the comment is on, and the in-app path that opens the
   * comment itself on its activity page, while the recipient may read that
   * activity; `null` when they may not (or it can no longer be found).
   */
  booking: { id: string; name: string; path: string } | null;
  /** The comment as short plain text; only set while `booking` is. */
  excerpt: string | null;
};

/** One page of the inbox. */
export type NotificationInboxPage = {
  items: NotificationInboxItem[];
  perPage: number;
  /** Where the next, older page starts; `null` on the last page. */
  nextCursor: string | null;
  /** Whether this is the newest page (no cursor was given). */
  isFirstPage: boolean;
  /**
   * When the newest page of this list was read. Every older page keeps it, so
   * a notification that arrives while the reader pages back is new to the
   * whole list.
   */
  listedAt: Date;
};

/**
 * A position in the inbox: the last row of a page, and when the newest page
 * of the list was read.
 */
type InboxCursor = { createdAt: Date; id: string; listedAt: Date };

/**
 * Encodes the last row of a page as an opaque cursor for the next one.
 *
 * @param cursor - The last row shown, with the list's time
 * @returns A URL-safe string
 */
export function encodeInboxCursor(cursor: InboxCursor): string {
  return Buffer.from(
    [
      cursor.createdAt.toISOString(),
      cursor.id,
      cursor.listedAt.toISOString(),
    ].join("|")
  ).toString("base64url");
}

/** The time an ISO string {@link encodeInboxCursor} wrote names, or `null`. */
function readIsoTime(iso: string | undefined): Date | null {
  const time = new Date(iso ?? "");
  return !Number.isNaN(time.getTime()) && time.toISOString() === iso
    ? time
    : null;
}

/**
 * Reads a cursor from the request. Anything that is not one this module
 * wrote is ignored, which shows the newest page.
 *
 * @param value - The `cursor` search param
 * @returns The position, or `null`
 */
export function decodeInboxCursor(
  value: string | null | undefined
): InboxCursor | null {
  if (!value || value.length > 200) return null;
  const [createdIso, id, listedIso, extra] = Buffer.from(value, "base64url")
    .toString("utf8")
    .split("|");
  if (extra !== undefined || !id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    return null;
  }
  const createdAt = readIsoTime(createdIso);
  const listedAt = readIsoTime(listedIso);
  return createdAt && listedAt ? { createdAt, id, listedAt } : null;
}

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

/** The booking fields the read rule needs, plus what a row shows. */
const INBOX_BOOKING_SELECT = {
  id: true,
  name: true,
  ...BOOKING_ACTIVITY_ACCESS_SELECT,
} satisfies Prisma.BookingSelect;

/**
 * Reads one page of a person's notifications in their current workspace,
 * newest first, ordered on (createdAt, id). The next page starts strictly
 * after the last row of this one, so a row that arrives or is deleted in
 * between neither repeats a row nor skips one.
 *
 * @param args.userId - The signed-in person; only their own rows are read
 * @param args.organizationId - Their current workspace
 * @param args.cursor - The `cursor` search param, or nothing for the newest
 *   page. It only narrows the caller's own rows, so any value is safe.
 * @param args.perPage - Rows per page; out-of-range values use the default
 * @returns The page; empty when the person is not a member of the workspace
 * @throws {ShelfError} If a database read fails
 */
export async function getNotificationInbox({
  userId,
  organizationId,
  cursor: cursorParam,
  perPage: requestedPerPage,
}: {
  userId: string;
  organizationId: string;
  cursor?: string | null;
  perPage: number;
}): Promise<NotificationInboxPage> {
  const perPage =
    Number.isInteger(requestedPerPage) &&
    requestedPerPage >= 1 &&
    requestedPerPage <= NOTIFICATION_INBOX_MAX_PER_PAGE
      ? requestedPerPage
      : NOTIFICATION_INBOX_PER_PAGE;
  const cursor = decodeInboxCursor(cursorParam);
  // Only rows created by this time are listed. "Mark all as read" sends it
  // back, so every row the list shows is one it marks, and a later arrival
  // waits for the "New notifications" button.
  const listedAt = cursor?.listedAt ?? new Date();
  const empty: NotificationInboxPage = {
    items: [],
    perPage,
    nextCursor: null,
    isFirstPage: !cursor,
    listedAt,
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

    const own = {
      recipientUserId: userId,
      organizationId,
      createdAt: { lte: listedAt },
    };
    const found = await db.notification.findMany({
      where: cursor
        ? {
            ...own,
            OR: [
              { createdAt: { lt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { lt: cursor.id } },
            ],
          }
        : own,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      // One more than a page, to know whether an older page exists.
      take: perPage + 1,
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
            viaRole: true,
          },
        },
      },
    });
    const rows = found.slice(0, perPage);
    const last = rows[rows.length - 1];
    const nextCursor =
      found.length > perPage && last
        ? encodeInboxCursor({ ...last, listedAt })
        : null;
    if (rows.length === 0) return empty;

    const bookingIds = unique(rows.map((row) => row.mention?.bookingId));
    const noteIds = unique(rows.map((row) => row.mention?.bookingNoteId));
    const [bookings, notes] = await Promise.all([
      db.booking.findMany({
        where: { id: { in: bookingIds }, organizationId },
        select: INBOX_BOOKING_SELECT,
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

    // The rows whose booking the recipient may read now. Only these show the
    // booking, its link, the role group and the excerpt. Every comment on the page
    // is loaded, but only these are read for a name or turned into text.
    const readable = rows.flatMap((row) => {
      const mention = row.mention;
      const booking = mention?.bookingId && bookingById.get(mention.bookingId);
      if (!mention || !booking) return [];
      const mayRead = mayReadBookingActivity({
        userId,
        roles: membership.roles,
        workspace: membership.organization,
        booking,
      });
      if (!mayRead) return [];
      const note = mention.bookingNoteId
        ? noteById.get(mention.bookingNoteId)
        : undefined;
      return [
        {
          notificationId: row.id,
          booking,
          note,
          viaRole: mention.viaRole,
          path: inboxRowPath({
            bookingId: booking.id,
            noteId: mention.bookingNoteId,
          }),
        },
      ];
    });
    const readableNotes = readable.flatMap(({ note }) => (note ? [note] : []));

    const [actorNames, mentionNames, prefs] = await Promise.all([
      getMentionNames({
        organizationId,
        userIds: unique(
          rows.map((row) => row.mention?.authorUserId ?? row.actorUserId)
        ),
      }),
      getMentionNamesForNotes({ organizationId, notes: readableNotes }),
      readableNotes.length > 0
        ? resolveUserFormatPrefsById(userId, null)
        : Promise.resolve(null),
    ]);
    const shownById = new Map(
      readable.map(
        ({ notificationId, booking, note, viaRole, path }) =>
          [
            notificationId,
            {
              booking: { id: booking.id, name: booking.name, path },
              groupName: isMentionRole(viaRole)
                ? mentionRoleLabel(viaRole)
                : null,
              excerpt:
                note && prefs
                  ? toNotificationExcerpt(
                      sanitizeNoteContent(note.content, prefs, { mentionNames })
                    )
                  : null,
            },
          ] as const
      )
    );

    const items = rows.map((row): NotificationInboxItem => {
      const actorId = row.mention?.authorUserId ?? row.actorUserId;
      const shown = shownById.get(row.id);
      return {
        id: row.id,
        unread: row.readAt === null,
        createdAt: row.createdAt,
        actorName: actorId ? actorNames[actorId] : "Shelf",
        groupName: shown?.groupName ?? null,
        booking: shown?.booking ?? null,
        excerpt: shown?.excerpt ?? null,
      };
    });

    return {
      items,
      perPage,
      nextCursor,
      isFirstPage: !cursor,
      listedAt,
    };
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
 * How long a transaction that writes notifications can stay open: Prisma's
 * default interactive transaction timeout, which the comment save and the
 * fan-out both use. A row's `createdAt` is its transaction's start, and the
 * row is visible only once that transaction commits, so a row stamped up to
 * this long before a list was read can still have been missing from it.
 */
export const NOTIFICATION_WRITE_MAX_MS = 5_000;

/**
 * Marks read every unread notification the person has in a workspace that
 * was committed when they last read their list, and every row that list
 * showed them. A row created after `listedAt`, or within
 * {@link NOTIFICATION_WRITE_MAX_MS} before it, may not have been shown, so it
 * stays unread (and keeps its email) unless its id is among `shownIds`:
 * marking an unseen row read loses it. When any row changes, their open tabs
 * are told to fetch their count.
 *
 * @param args.userId - The signed-in person; only their own rows change
 * @param args.organizationId - Their current workspace
 * @param args.listedAt - When the list they acted on was read (server time)
 * @param args.shownIds - The unread rows that list showed; any id that is
 *   not theirs in this workspace matches nothing
 * @returns How many rows became read
 * @throws {ShelfError} If the database write fails
 */
export async function markAllNotificationsRead({
  userId,
  organizationId,
  listedAt,
  shownIds = [],
}: {
  userId: string;
  organizationId: string;
  listedAt: Date;
  shownIds?: readonly string[];
}): Promise<number> {
  try {
    const { count } = await db.notification.updateMany({
      where: {
        recipientUserId: userId,
        organizationId,
        readAt: null,
        OR: [
          {
            createdAt: {
              lte: new Date(listedAt.getTime() - NOTIFICATION_WRITE_MAX_MS),
            },
          },
          ...(shownIds.length > 0
            ? [{ id: { in: [...shownIds] }, createdAt: { lte: listedAt } }]
            : []),
        ],
      },
      data: { readAt: new Date() },
    });
    if (count > 0) {
      publishNotificationsChanged({ userId, organizationId });
    }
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
 * Opens one of the caller's notifications: marks it read and answers where
 * it leads, the comment on its booking's activity page. The booking and the
 * comment are read from the stored row, never from the request, and only
 * answered while the caller may read that activity (the rule the inbox
 * applies to show the link).
 *
 * @param args.userId - The signed-in person; only their own row matches
 * @param args.organizationId - Their current workspace
 * @param args.notificationId - The row they opened, from request input
 * @returns The in-app path to open, or `null` when the row is not theirs,
 *   its booking is gone, or they may not read its activity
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
}): Promise<{ path: string | null }> {
  let path: string | null = null;
  try {
    const row = await db.notification.findFirst({
      where: { id: notificationId, recipientUserId: userId, organizationId },
      select: {
        mention: {
          select: { authorUserId: true, bookingId: true, bookingNoteId: true },
        },
      },
    });
    const mention = row?.mention;
    if (mention?.bookingId) {
      const [membership, booking] = await Promise.all([
        db.userOrganization.findFirst({
          where: { userId, organizationId },
          select: {
            roles: true,
            organization: { select: MENTION_WORKSPACE_SELECT },
          },
        }),
        db.booking.findFirst({
          where: { id: mention.bookingId, organizationId },
          select: INBOX_BOOKING_SELECT,
        }),
      ]);
      if (
        membership &&
        booking &&
        mayReadBookingActivity({
          userId,
          roles: membership.roles,
          workspace: membership.organization,
          booking,
        })
      ) {
        path = inboxRowPath({
          bookingId: booking.id,
          noteId: mention.bookingNoteId,
        });
      }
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
  return { path };
}

/**
 * Where a row leads: the comment itself on the booking's activity page, or
 * the activity page when the row names no comment. An in-app path, so it
 * never carries the workspace.
 */
function inboxRowPath({
  bookingId,
  noteId,
}: {
  bookingId: string;
  noteId: string | null;
}): string {
  return noteId
    ? bookingCommentPath({ bookingId, noteId })
    : `/bookings/${encodeURIComponent(bookingId)}/activity`;
}

/** The distinct non-empty values of a list. */
function unique(values: readonly (string | null | undefined)[]): string[] {
  return [...new Set(values.filter((v): v is string => Boolean(v)))];
}
