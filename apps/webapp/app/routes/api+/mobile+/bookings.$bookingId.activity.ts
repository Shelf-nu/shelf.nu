/**
 * Mobile API route: a booking's activity (comments and system notes), and
 * writing a comment with mentions.
 *
 * Mobile twin of the web route `_layout+/bookings.$bookingId.activity.tsx`.
 * Both verbs call the same services the web page calls: `getBookingNotes` and
 * `getMentionedPeopleForNotes` to read, `createBookingComment` to write, so
 * the placeholder swap, the check of every mentioned id against the author's
 * picker, the transaction and the delivery queue are the web's own.
 *
 * Gates, in order: bearer auth, workspace membership, the TEAM-tier booking
 * gate, the `bookingNote` permission for the verb (`read` or `create`), then
 * the booking gate of the web activity page (`requireMobileVisibleBooking`):
 * in the caller's workspace and `canSeeBooking`, which opens a draft to its
 * creator only (a custodian who did not create it is refused), the one
 * person a mention on it can reach. A refusal answers 403, a booking outside
 * the workspace 404.
 *
 * A comment answers its display text as runs (`runs`): the plain text
 * `sanitizeNoteContent` gives the inbox, the email and the CSV, split so
 * each mention can be set apart. Typed Markdown reads as the author typed
 * it (an escaped `@[0]` as `@[0]`, code without its fences), and a mention
 * touching a word gets a space, as on the web. A system note keeps its
 * stored Markdoc (`content`), whose link tags the app opens.
 *
 * Reading never writes: the app marks the booking's notifications read with
 * its own call (`notifications.mark-record-read.ts`) once the screen shows.
 *
 * @see {@link file://../../_layout+/bookings.$bookingId.activity.tsx} web twin
 * @see {@link file://../../../modules/booking-note/service.server.ts}
 * @see {@link file://../../../modules/notification/service.server.ts}
 */
import type { BookingNote } from "@prisma/client";
import {
  data,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import { z } from "zod";
import { MarkdownNoteWithMentionsSchema } from "~/components/notes/markdown-note-form";
import {
  assertMobileCanUseBookings,
  getMobileUserContext,
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { parseMobileBody } from "~/modules/api/mobile-body.server";
import { requireMobileVisibleBooking as requireVisibleBooking } from "~/modules/api/mobile-booking-visibility.server";
import {
  createBookingComment,
  getBookingNotes,
} from "~/modules/booking-note/service.server";
import {
  getMentionedPeopleForNotes,
  getUnreadRecordNotificationCount,
} from "~/modules/notification/service.server";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { makeShelfError, notAllowedMethod } from "~/utils/error";
import { getActionMethod, getParams } from "~/utils/http.server";
import {
  sanitizeNoteRuns,
  type NoteTextRun,
} from "~/utils/note-sanitizer.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { hasPermission } from "~/utils/permissions/permission.validator.server";

/** One note of the activity, as the phone reads it. */
export type MobileBookingActivityNote = {
  id: string;
  /** Stored Markdoc; the app reads it for a system note. */
  content: string;
  /**
   * A comment's display text as text and mention runs, from
   * `sanitizeNoteRuns`; `null` for a system note.
   */
  runs: NoteTextRun[] | null;
  type: BookingNote["type"];
  createdAt: string;
  /** The author of a comment; `null` for a system note. */
  user: {
    id: string;
    displayName: string | null;
    firstName: string | null;
    lastName: string | null;
  } | null;
};

/** What `GET /api/mobile/bookings/:bookingId/activity` answers. */
export type MobileBookingActivityPayload = {
  /** Newest first, like the web activity. */
  notes: MobileBookingActivityNote[];
  /** The caller's unread notifications about this booking. */
  unreadMentions: number;
  /** Whether the caller may write a comment here (`bookingNote:create`). */
  canComment: boolean;
};

/** What `POST /api/mobile/bookings/:bookingId/activity` answers. */
export type MobileBookingCommentPayload = { note: { id: string } };

/** The mobile error body every route answers with. */
function errorResponse(cause: unknown, userId: string | undefined) {
  const reason = makeShelfError(cause, { userId });
  return data(
    { error: { message: reason.message } },
    { status: reason.status }
  );
}

/**
 * GET /api/mobile/bookings/:bookingId/activity
 *
 * @returns {@link MobileBookingActivityPayload}
 */
export async function loader({ request, params }: LoaderFunctionArgs) {
  let userId: string | undefined;
  try {
    const { user } = await requireMobileAuth(request);
    userId = user.id;
    const organizationId = await requireOrganizationAccess(request, user.id);
    await assertMobileCanUseBookings(organizationId);
    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.bookingNote,
      action: PermissionAction.read,
    });

    const { bookingId } = getParams(
      params,
      z.object({ bookingId: z.string().min(1) })
    );
    const { access, roles } = await getMobileUserContext(
      user.id,
      organizationId
    );

    // Gate before reading the notes, so a refused caller never loads them.
    await requireVisibleBooking({
      bookingId,
      organizationId,
      userId: user.id,
      access,
    });

    const notes = await getBookingNotes({ bookingId, organizationId });
    const [mentionedPeople, unreadMentions, canComment, prefs] =
      await Promise.all([
        getMentionedPeopleForNotes({ organizationId, notes }),
        getUnreadRecordNotificationCount({
          userId: user.id,
          organizationId,
          record: { bookingId },
        }),
        hasPermission({
          userId: user.id,
          organizationId,
          roles,
          workspace: access.workspaceGrants,
          entity: PermissionEntity.bookingNote,
          action: PermissionAction.create,
        }),
        resolveUserFormatPrefsById(user.id, null),
      ]);

    const payload: MobileBookingActivityPayload = {
      notes: notes.map((note) => ({
        id: note.id,
        content: note.content,
        runs:
          note.type === "COMMENT"
            ? sanitizeNoteRuns(note.content, prefs, {
                mentionNames: mentionedPeople.names,
              })
            : null,
        type: note.type,
        createdAt: note.createdAt.toISOString(),
        user: note.user
          ? {
              id: note.user.id,
              displayName: note.user.displayName,
              firstName: note.user.firstName,
              lastName: note.user.lastName,
            }
          : null,
      })),
      unreadMentions,
      canComment,
    };
    return data(payload);
  } catch (cause) {
    return errorResponse(cause, userId);
  }
}

/**
 * POST /api/mobile/bookings/:bookingId/activity
 *
 * Body: `{ content, mentions? }`. `content` holds a numbered placeholder
 * (`@[0]`) for each mention and `mentions[n]` the user id (or `group:admins`)
 * it stands for, exactly as the web editor submits them.
 *
 * @returns {@link MobileBookingCommentPayload}
 */
export async function action({ request, params }: ActionFunctionArgs) {
  let userId: string | undefined;
  try {
    const method = getActionMethod(request);
    if (method !== "POST") throw notAllowedMethod(method);

    const { user } = await requireMobileAuth(request);
    userId = user.id;
    const organizationId = await requireOrganizationAccess(request, user.id);
    await assertMobileCanUseBookings(organizationId);
    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.bookingNote,
      action: PermissionAction.create,
    });

    const { bookingId } = getParams(
      params,
      z.object({ bookingId: z.string().min(1) })
    );
    const { access } = await getMobileUserContext(user.id, organizationId);
    await requireVisibleBooking({
      bookingId,
      organizationId,
      userId: user.id,
      access,
    });

    const { content, mentions } = await parseMobileBody(
      MarkdownNoteWithMentionsSchema,
      request,
      "Booking"
    );

    const note = await createBookingComment({
      content,
      mentionUserIds: mentions,
      userId: user.id,
      bookingId,
      organizationId,
    });

    const payload: MobileBookingCommentPayload = { note: { id: note.id } };
    return data(payload);
  } catch (cause) {
    return errorResponse(cause, userId);
  }
}
