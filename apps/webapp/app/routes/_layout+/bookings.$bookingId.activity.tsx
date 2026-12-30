import type {
  LoaderFunctionArgs,
  ActionFunctionArgs,
  MetaFunction,
} from "react-router";
import { data, useLoaderData } from "react-router";
import { z } from "zod";
import { BookingNotes } from "~/components/booking/notes";
import { ErrorContent } from "~/components/errors";
import { NoPermissionsIcon } from "~/components/icons/library";
import type { HeaderData } from "~/components/layout/header/types";
import { MarkdownNoteWithMentionsSchema } from "~/components/notes/markdown-note-form";
import TextualDivider from "~/components/shared/textual-divider";
import { db } from "~/database/db.server";
import { useMarkRecordNotificationsRead } from "~/hooks/use-mark-record-notifications-read";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { getBooking } from "~/modules/booking/service.server";
import { mayReadBookingActivity } from "~/modules/booking-note/activity-access.server";
import {
  getBookingNotes,
  createBookingComment,
  deleteBookingNote,
} from "~/modules/booking-note/service.server";
import { getLinkTitles } from "~/modules/link-preview/service.server";
import {
  getMentionedPeopleForNotes,
  getUnreadNotificationIdsForNotes,
} from "~/modules/notification/service.server";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { canSeeBooking } from "~/utils/booking-authorization.server";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { makeShelfError, notAllowedMethod, ShelfError } from "~/utils/error";
import {
  payload,
  error,
  getActionMethod,
  getParams,
  parseData,
} from "~/utils/http.server";
import { Logger } from "~/utils/logger";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { requirePermission } from "~/utils/roles.server";

export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  const { bookingId: id } = getParams(
    params,
    z.object({ bookingId: z.string() }),
    {
      additionalData: { userId },
    }
  );

  try {
    // Parent route already enforces booking.read permission
    // Only check bookingNote.read permission here
    const { organizationId, userOrganizations, currentOrganization } =
      await requirePermission({
        userId,
        request,
        entity: PermissionEntity.bookingNote,
        action: PermissionAction.read,
      });

    const booking = await getBooking({ id, organizationId, request });

    /**
     * Who may read this booking's activity: the one rule the mention code
     * uses too (`canReadBookingActivity`). The permission checks above pass
     * for BASE and SELF_SERVICE, and `getBooking` is org-scoped only, so
     * without this any booking's activity feed would be readable by id.
     *
     * Gate BEFORE fetching notes so an unauthorized request never reads
     * another user's activity rows: a precondition, not a filter applied
     * after the data is in memory.
     */
    const roles = userOrganizations.find(
      (membership) => membership.organization.id === organizationId
    )?.roles;
    if (
      !mayReadBookingActivity({
        userId,
        roles,
        workspace: currentOrganization,
        booking,
      })
    ) {
      throw new ShelfError({
        cause: null,
        message: "You are not authorized to view this booking",
        status: 403,
        label: "Booking",
        shouldBeCaptured: false,
      });
    }

    const bookingNotes = await getBookingNotes({
      bookingId: id,
      organizationId,
    });

    const header: HeaderData = {
      title: `${booking.name}'s activity`,
    };

    const [linkTitles, mentionedPeople, unreadMentionIds] = await Promise.all([
      /** Titles for the web links in the notes, for their chips. */
      getLinkTitles({ organizationId, notes: bookingNotes }),
      /**
       * Current names of the people the notes mention, for their tags, and
       * which of them are still members, whose chips may link.
       */
      getMentionedPeopleForNotes({ organizationId, notes: bookingNotes }),
      /**
       * The reader's unread notifications about the comments read above,
       * which are the ones this page shows and so the only ones it clears.
       * Only read here: the page marks them read with an action call once
       * it shows. A failed read leaves them unread rather than failing the
       * page: the comments are already authorized and read.
       */
      getUnreadNotificationIdsForNotes({
        userId,
        organizationId,
        bookingNoteIds: bookingNotes.map((note) => note.id),
      }).catch((cause: unknown) => {
        Logger.warn(cause);
        return [] as string[];
      }),
    ]);

    return payload({
      booking: { ...booking, notes: bookingNotes },
      header,
      linkTitles,
      mentionNames: mentionedPeople.names,
      mentionMemberIds: mentionedPeople.memberIds,
      unreadMentionIds,
    });
  } catch (cause) {
    const reason = makeShelfError(cause);
    throw data(error(reason), { status: reason.status });
  }
}

export async function action({ context, request, params }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { bookingId } = getParams(params, z.object({ bookingId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const method = getActionMethod(request);

    if (method !== "POST" && method !== "DELETE") {
      throw notAllowedMethod(method);
    }

    /*
     * Permission required depends on the HTTP verb: POST creates a note,
     * DELETE removes one. Using a single `bookingNote.create` check for both
     * would let a role with only `create` delete notes it authored even when
     * the permission matrix does not grant `bookingNote.delete` to that role
     * (BASE / SELF_SERVICE have `create` + `read` but not `delete`).
     */
    const requiredAction =
      method === "DELETE" ? PermissionAction.delete : PermissionAction.create;

    const { organizationId, access } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.bookingNote,
      action: requiredAction,
    });

    /*
     * Validate that the booking belongs to the requester's current organization
     * BEFORE performing any note mutation. This closes the cross-organization
     * IDOR where an attacker in Org A could post/delete notes on Org B's
     * bookings simply by knowing the bookingId. The service layer enforces the
     * same invariant as defense-in-depth, but checking here produces a
     * consistent 404 response shape and avoids spurious side effects (e.g.
     * success toasts) prior to hitting the service.
     */
    const booking = await db.booking.findFirst({
      where: { id: bookingId, organizationId },
      select: {
        id: true,
        custodianUserId: true,
        status: true,
        creatorId: true,
        // Custody can be recorded on the team-member link alone; the gate
        // below matches on either link, so both must be selected.
        custodianTeamMember: { select: { userId: true } },
      },
    });

    if (!booking) {
      throw new ShelfError({
        cause: null,
        message: "Booking not found or access denied",
        additionalData: { userId, bookingId, organizationId },
        label: "Booking",
        status: 404,
        shouldBeCaptured: false,
      });
    }

    /**
     * Same-org is not sufficient: `bookingNote.create` is granted to BASE and
     * SELF_SERVICE, so without this check either role could write notes onto
     * any booking in the workspace by id. The loader gates reading another
     * user's activity feed for these roles; gating the mutation here keeps the
     * write path from being a way around that.
     */
    if (!canSeeBooking({ access, booking, userId })) {
      throw new ShelfError({
        cause: null,
        message: "You are not authorized to modify notes on this booking",
        additionalData: { userId, bookingId, organizationId },
        label: "Booking",
        status: 403,
        shouldBeCaptured: false,
      });
    }

    switch (method) {
      case "POST": {
        const { content, mentions } = parseData(
          await request.formData(),
          MarkdownNoteWithMentionsSchema,
          {
            additionalData: { userId, bookingId },
          }
        );

        await createBookingComment({
          content,
          mentionUserIds: mentions,
          userId,
          bookingId,
          organizationId,
        });

        sendNotification({
          title: "Note created",
          message: "Your note has been created successfully",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return payload({ success: true });
      }

      case "DELETE": {
        const { noteId } = parseData(
          await request.formData(),
          z.object({
            noteId: z.string(),
          }),
          { additionalData: { userId, bookingId } }
        );

        await deleteBookingNote({
          id: noteId,
          bookingId,
          userId,
          organizationId,
        });

        sendNotification({
          title: "Note deleted",
          message: "Your note has been deleted successfully",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return payload({ success: true });
      }
    }

    throw notAllowedMethod(method);
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, bookingId });
    return data(error(reason), { status: reason.status });
  }
}

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? appendToMetaTitle(data.header.title) : "" },
];

export default function BookingActivity() {
  const { booking, unreadMentionIds } = useLoaderData<typeof loader>();
  // Seeing the activity is reading its comments: clear the reader's
  // notifications about the comments shown.
  useMarkRecordNotificationsRead({
    bookingId: booking.id,
    notificationIds: unreadMentionIds,
  });
  const roles = useOrganizationRoles();
  const canReadBookingNotes = userHasPermission({
    roles,
    entity: PermissionEntity.bookingNote,
    action: PermissionAction.read,
  });

  return (
    <div className="w-full">
      {canReadBookingNotes ? (
        <>
          <TextualDivider text="Notes" className="mb-8 lg:hidden" />
          <BookingNotes />
        </>
      ) : (
        <div className="flex h-full flex-col justify-center">
          <div className="flex flex-col items-center justify-center  text-center">
            <div className="mb-4 inline-flex size-8 items-center justify-center  rounded-full bg-primary-100 p-2 text-primary-600">
              <NoPermissionsIcon />
            </div>
            <h5>Insufficient permissions</h5>
            <p>You are not allowed to view booking notes</p>
          </div>
        </div>
      )}
    </div>
  );
}

export const ErrorBoundary = () => <ErrorContent />;
