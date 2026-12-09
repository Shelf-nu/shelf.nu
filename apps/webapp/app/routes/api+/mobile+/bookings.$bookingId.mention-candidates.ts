/**
 * Mobile API route: who the caller may mention in a comment on one booking.
 *
 * Mobile twin of `api+/bookings.$bookingId.mention-candidates.ts`. It answers
 * from the same service (`getBookingMentionPicker`), so the phone's "@"
 * picker offers exactly the people and groups the web picker offers, and the
 * comment route checks submitted ids against that same list.
 *
 * Gates: bearer auth, workspace membership, the TEAM-tier booking gate and
 * `bookingNote:create`, like the web route, then the booking gate of the
 * activity route (workspace, `canSeeBooking`, drafts for their creator and
 * custodian). The service also
 * answers an empty list unless the caller may comment on the booking.
 *
 * @see {@link file://../bookings.$bookingId.mention-candidates.ts} web twin
 * @see {@link file://../../../modules/notification/service.server.ts}
 */
import { data, type LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import {
  assertMobileCanUseBookings,
  getMobileUserContext,
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { requireMobileVisibleBooking } from "~/modules/api/mobile-booking-visibility.server";
import { getBookingMentionPicker } from "~/modules/notification/service.server";
import type {
  MentionPickerGroup,
  MentionPickerUser,
} from "~/modules/notification/service.server";
import { makeShelfError } from "~/utils/error";
import { getParams } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";

/** What `GET /api/mobile/bookings/:bookingId/mention-candidates` answers. */
export type MobileMentionCandidatesPayload = {
  users: MentionPickerUser[];
  groups: MentionPickerGroup[];
};

/**
 * GET /api/mobile/bookings/:bookingId/mention-candidates
 *
 * @returns {@link MobileMentionCandidatesPayload}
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
      action: PermissionAction.create,
    });

    const { bookingId } = getParams(
      params,
      z.object({ bookingId: z.string().min(1) })
    );

    // The booking gate the activity route applies, so a booking the caller
    // cannot open answers here as it does there.
    const { access } = await getMobileUserContext(user.id, organizationId);
    await requireMobileVisibleBooking({
      bookingId,
      organizationId,
      userId: user.id,
      access,
    });

    const { users, groups } = await getBookingMentionPicker({
      organizationId,
      bookingId,
      authorUserId: user.id,
    });

    const payload: MobileMentionCandidatesPayload = { users, groups };
    return data(payload);
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
