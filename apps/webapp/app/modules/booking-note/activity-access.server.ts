/**
 * Who may read a booking's activity log, for the routes that show it.
 *
 * The web log and its CSV export ask the same rule the mention code asks
 * (`canReadBookingActivity`: `bookingNote: read` and `canSeeBooking`), so the
 * page, the export and who can be mentioned or notified about a comment never
 * disagree.
 *
 * @see {@link file://../notification/mention-eligibility.server.ts} the rule
 * @see {@link file://../../routes/_layout+/bookings.$bookingId.activity.tsx}
 * @see {@link file://../../routes/_layout+/bookings.$bookingId.activity[.csv].ts}
 */
import type { BookingStatus, Prisma } from "@prisma/client";
import { canReadBookingActivity } from "~/modules/notification/mention-eligibility.server";
import type { MentionWorkspace } from "~/modules/notification/mention-eligibility.server";
import type { BookingCustodyLinks } from "~/utils/booking-authorization.server";

/**
 * The booking fields the rule reads. The mention rules read the same ones, so
 * every caller of either selects this.
 */
export const BOOKING_ACTIVITY_ACCESS_SELECT = {
  status: true,
  creatorId: true,
  custodianUserId: true,
  // Custody can be recorded on the team-member link alone.
  custodianTeamMember: { select: { userId: true } },
} satisfies Prisma.BookingSelect;

/**
 * Whether the signed-in member may read a booking's activity log.
 *
 * @param args.userId - The signed-in member
 * @param args.roles - Their roles in the booking's workspace
 * @param args.workspace - The workspace's switches (its organization row)
 * @param args.booking - The booking, with {@link BOOKING_ACTIVITY_ACCESS_SELECT}
 * @returns Whether they may read it
 */
export function mayReadBookingActivity({
  userId,
  roles,
  workspace,
  booking,
}: {
  userId: string;
  roles: readonly string[] | undefined;
  workspace: MentionWorkspace;
  booking: { status: BookingStatus; creatorId: string } & BookingCustodyLinks;
}): boolean {
  return canReadBookingActivity({
    member: { userId, roles: roles ?? [] },
    record: {
      kind: "booking",
      status: booking.status,
      creatorId: booking.creatorId,
      custodianUserId: booking.custodianUserId,
      custodianTeamMember: booking.custodianTeamMember ?? null,
    },
    workspace,
  });
}
