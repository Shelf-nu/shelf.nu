/**
 * Who the signed-in member may mention in a comment on one booking.
 *
 * Feeds the "@" picker of the booking comment editor. It answers the same
 * list the comment action checks submitted ids against
 * (`getBookingMentionPickerUserIds`), so the picker never offers someone the
 * action would refuse, and the other way round.
 *
 * Only an id and a display name leave the server. A member whose role does
 * not see the member list is offered the authors of comments on the booking
 * and nobody else. A member who may comment is also offered the `@Admins`
 * group, named and described but never listed, as long as it reaches at
 * least one person on the booking.
 *
 * @see {@link file://./../../components/editor-v2/hooks/use-mention-menu.ts}
 * @see {@link file://./../../modules/notification/service.server.ts}
 * @see {@link file://./../../modules/notification/mention-eligibility.server.ts}
 */
import { data, type LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import { getBookingMentionPicker } from "~/modules/notification/service.server";
import type {
  MentionPickerGroup,
  MentionPickerUser,
} from "~/modules/notification/service.server";
import { makeShelfError } from "~/utils/error";
import { error, getParams, payload } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

/** What the picker reads from this route. */
export type MentionCandidatesPayload = {
  users: MentionPickerUser[];
  groups: MentionPickerGroup[];
};

/**
 * Lists the people and groups the caller may mention on the booking.
 *
 * The caller needs `bookingNote:create`. The list itself is empty unless the
 * booking is in their workspace and they may write a comment on it, so a
 * booking id from elsewhere, or one the caller cannot open, names nobody.
 *
 * @param args.context - Carries the auth session
 * @param args.request - Read for the active organization
 * @param args.params - Carries `bookingId`
 * @returns `{ users, groups }`, or an error body with status 403 (no
 *   `bookingNote:create`)
 */
export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const { userId } = context.getSession();
  const { bookingId } = getParams(params, z.object({ bookingId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { organizationId } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.bookingNote,
      action: PermissionAction.create,
    });

    const { users, groups } = await getBookingMentionPicker({
      organizationId,
      bookingId,
      authorUserId: userId,
    });

    return data(payload({ users, groups } satisfies MentionCandidatesPayload));
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, bookingId });
    return data(error(reason), { status: reason.status });
  }
}
