/**
 * Booking Draft Visibility
 *
 * The rule deciding which DRAFT bookings a viewer may see: a draft is visible
 * only to the person who created it, whatever their role. Kept dependency-free
 * (and client-safe) so any module that counts, lists or opens bookings can
 * apply it without importing the booking service.
 *
 * @see {@link file://./service.server.ts} `getBookings`, which applies it
 * @see {@link file://./../tag/service.server.ts} the tags list bookings count
 */
import type { Booking, Prisma } from "@prisma/client";

/**
 * DRAFT-visibility rule shared by every booking-list query: bookings that are
 * not DRAFT are visible to everyone in the org, while DRAFT bookings are only
 * visible to their creator. Every list and count of bookings applies this one
 * function (`getBookings`, `getMinimalBookings`, the bookings export, the tags
 * list count), so they cannot disagree on this permission-sensitive predicate.
 *
 * @param userId - The viewer, matched against `Booking.creatorId` for drafts.
 * @returns A `Prisma.BookingWhereInput` OR-clause to push into `where.AND`.
 */
export function bookingDraftVisibilityClause(
  userId: Booking["creatorId"]
): Prisma.BookingWhereInput {
  return {
    OR: [
      { status: { not: "DRAFT" } },
      { AND: [{ status: "DRAFT" }, { creatorId: userId }] },
    ],
  };
}

/** The two booking fields the draft rule reads. */
export type BookingDraftFields = {
  status: Booking["status"];
  creatorId: Booking["creatorId"];
};

/**
 * Whether `userId` is barred from a booking by the draft rule: a DRAFT is
 * visible only to its creator, whatever the viewer's role. The single-booking
 * mirror of {@link bookingDraftVisibilityClause}. Every guard that opens one
 * booking (`canSeeBooking`, `canWriteBooking`, the document and partial-scan
 * gates) applies it, so a draft hidden from a list cannot be opened by its id.
 *
 * @param params.booking - The booking's status and creator
 * @param params.userId - The viewer
 * @returns `true` when the booking is someone else's draft
 */
export function isOthersDraft({
  booking,
  userId,
}: {
  booking: BookingDraftFields;
  userId: string;
}): boolean {
  return booking.status === "DRAFT" && booking.creatorId !== userId;
}
