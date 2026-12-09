/**
 * Mobile booking gate for the booking activity routes.
 *
 * Loads a booking the caller is about to read, comment on or mention people
 * on, by the rules of the web activity page: in the caller's workspace and
 * `canSeeBooking`. A draft is read only by the people it is about, its
 * creator and its custodian (`isDraftParticipant`), the rule the mention
 * eligibility applies, so whoever a mention on a draft reaches can open it.
 * A refusal answers 403, so "you may not see this" is not reported as a
 * missing row; a booking outside the workspace answers 404.
 *
 * @see {@link file://../../routes/api+/mobile+/bookings.$bookingId.ts} the same gate on the detail
 * @see {@link file://../../routes/api+/mobile+/bookings.$bookingId.activity.ts}
 * @see {@link file://../../routes/api+/mobile+/bookings.$bookingId.mention-candidates.ts}
 */
import { db } from "~/database/db.server";
import {
  canSeeBooking,
  isDraftParticipant,
} from "~/utils/booking-authorization.server";
import { ShelfError } from "~/utils/error";
import type { RoleAccess } from "~/utils/permissions/role-access";

/**
 * Loads the booking, or refuses it.
 *
 * @param args.bookingId - The booking from the route params
 * @param args.organizationId - The caller's validated workspace
 * @param args.userId - The caller
 * @param args.access - The caller's reach (`getMobileUserContext`)
 * @returns The booking's id and custody links
 * @throws {ShelfError} 404 when the booking is not in the workspace; 403
 *   when `canSeeBooking` refuses it or it is a draft the caller neither
 *   created nor holds
 */
export async function requireMobileVisibleBooking({
  bookingId,
  organizationId,
  userId,
  access,
}: {
  bookingId: string;
  organizationId: string;
  userId: string;
  access: RoleAccess;
}) {
  const booking = await db.booking.findFirst({
    where: {
      id: bookingId,
      organizationId,
    },
    select: {
      id: true,
      status: true,
      creatorId: true,
      // `canSeeBooking` reads both custody links.
      custodianUserId: true,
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

  if (
    !canSeeBooking({ access, booking, userId }) ||
    !isDraftParticipant({ booking, userId })
  ) {
    throw new ShelfError({
      cause: null,
      message: "You are not authorized to view this booking",
      additionalData: { userId, bookingId, organizationId },
      label: "Booking",
      status: 403,
      shouldBeCaptured: false,
    });
  }

  return booking;
}
