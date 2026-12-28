/**
 * Booking Slice Attribution Reader
 *
 * Loads who checked each slice of a booking out and in, and when, for the
 * booking page's "Checked out on / by" and "Checked in on / by" cells.
 *
 * @see {@link file://./slice-attribution.ts} the pure builder and row resolver
 * @see {@link file://./../../routes/_layout+/bookings.$bookingId.overview.tsx} the loader that ships it
 */
import { db } from "~/database/db.server";
import { USER_NAME_SELECT } from "~/modules/user/fields";
import {
  buildSliceAttribution,
  sliceAttributionUserIds,
} from "./slice-attribution";
import type { BookingSliceAttribution } from "./slice-attribution";

/**
 * Reads the booking's slices and progressive check-out sessions, scoped to
 * the workspace, and the users they name. The users are looked up by the ids those slices recorded and
 * not by current membership, so someone who has since left the workspace is
 * still named on the moves they made.
 *
 * @param args.bookingId - The booking whose slices to read
 * @param args.organizationId - The caller's workspace; slices of a booking
 *   outside it are not read
 * @returns The booking's attribution, see {@link BookingSliceAttribution}
 */
export async function getBookingSliceAttribution({
  bookingId,
  organizationId,
}: {
  bookingId: string;
  organizationId: string;
}): Promise<BookingSliceAttribution> {
  const slices = await db.bookingAsset.findMany({
    where: { bookingId, booking: { organizationId } },
    select: {
      id: true,
      assetId: true,
      checkedOutAt: true,
      checkedOutById: true,
      checkedInAt: true,
      checkedInById: true,
    },
  });
  const checkoutSessions = (
    await db.partialBookingCheckout.findMany({
      where: { bookingId, booking: { organizationId } },
      select: {
        assetIds: true,
        bookingAssetIds: true,
        checkoutTimestamp: true,
        checkedOutById: true,
      },
    })
  ).map((session) => ({
    assetIds: session.assetIds,
    bookingAssetIds: session.bookingAssetIds,
    at: session.checkoutTimestamp,
    byId: session.checkedOutById,
  }));
  const userIds = sliceAttributionUserIds(slices, checkoutSessions);
  const users =
    userIds.length > 0
      ? await db.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, ...USER_NAME_SELECT, profilePicture: true },
        })
      : [];
  return buildSliceAttribution(slices, users, checkoutSessions);
}
