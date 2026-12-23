/**
 * Revert-to-draft notice
 *
 * The notice a member sees on the bookings list after reverting a booking that
 * the draft rule then hides from them (someone else's draft). They cannot
 * reopen that draft to find out what happened, so the booking page leaves the
 * explanation in the flash-notice cookie, which the next page shows once,
 * instead of relying on the live notification stream.
 *
 * @see {@link file://./../../utils/flash-notice.ts} the cookie that carries it
 * @see {@link file://./../../routes/_layout+/bookings.$bookingId.overview.tsx} the revert action
 */
import type { FlashNotice } from "~/utils/flash-notice";

/**
 * How long the notice may wait to be shown. The redirect lands on the list at
 * once; the margin covers a slow page load, and a notice found much later
 * would no longer read as the result of what the person just did.
 */
export const REVERTED_NOTICE_MAX_AGE_SECONDS = 60;

/**
 * The notice for a revert that took the booking out of the caller's sight.
 *
 * Scoped to the caller and the workspace, so a shared browser or a workspace
 * switch in between never shows it to someone it is not about.
 *
 * @param params.userId - The member who reverted the booking
 * @param params.organizationId - The workspace the booking is in
 * @returns The notice to put in the flash-notice cookie
 */
export function revertedOutOfSightNotice({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string;
}): FlashNotice {
  return {
    title: "Booking reverted to draft",
    message:
      "Only the person who created a draft can see it, so it is no longer in your list. It returns once they reserve it again.",
    userId,
    organizationId,
  };
}
