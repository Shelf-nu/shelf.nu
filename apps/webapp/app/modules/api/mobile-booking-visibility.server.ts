/**
 * Mobile booking visibility gate for the booking activity routes.
 *
 * Loads a booking the caller is about to read, comment on or mention people
 * on, by the rules the mobile booking detail applies: in the caller's
 * workspace, not someone else's draft (`bookingDraftVisibilityClause`), and
 * `canSeeBooking`. A refusal of the last answers 403, so "you may not see
 * this" is not reported as a missing row.
 *
 * @see {@link file://../../routes/api+/mobile+/bookings.$bookingId.ts} the same gate on the detail
 * @see {@link file://../../routes/api+/mobile+/bookings.$bookingId.activity.ts}
 * @see {@link file://../../routes/api+/mobile+/bookings.$bookingId.mention-candidates.ts}
 */
import { db } from "~/database/db.server";
import { bookingDraftVisibilityClause } from "~/modules/booking/draft-visibility";
import { canSeeBooking } from "~/utils/booking-authorization.server";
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
 * @throws {ShelfError} 404 when the booking is not in the workspace or is
 *   someone else's draft; 403 when `canSeeBooking` refuses it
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
      // A draft is private to its creator, on the web and on the phone.
      AND: [bookingDraftVisibilityClause(userId)],
    },
    select: {
      id: true,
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

  if (!canSeeBooking({ access, booking, userId })) {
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
