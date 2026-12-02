/**
 * Kit Picker Status
 *
 * The status of one kit row in the booking's kit picker: the kit's own status
 * chip, and the availability label that says what the kit means for this
 * booking.
 *
 * Each fact is said once. The label names the kit's non-bookable and
 * out-of-service members ("Contains non-bookable assets", "Contains
 * out-of-service assets", with the members in its tooltip), so the chip is
 * drawn with `availableToBook` held true and no out-of-service members.
 *
 * @see {@link file://./../../routes/_layout+/bookings.$bookingId.overview.manage-kits.tsx}
 * @see {@link file://./availability-label.tsx} KitAvailabilityLabel
 */
import { AssetStatus, KitStatus } from "@prisma/client";
import type { KitForBooking } from "~/routes/_layout+/bookings.$bookingId.overview.manage-kits";
import { KitAvailabilityLabel } from "./availability-label";
import { KitStatusBadge } from "../kits/kit-status-badge";
import When from "../when/when";

/**
 * The kit's status chip and its availability label for this booking.
 *
 * @param kit - The picker row's kit
 * @param isCheckedOutInCurrentBooking - The kit is out on this booking, which
 *   the chip then shows as checked out and the label leaves alone
 */
export function KitPickerStatus({
  kit,
  isCheckedOutInCurrentBooking,
}: {
  kit: KitForBooking;
  isCheckedOutInCurrentBooking: boolean;
}) {
  return (
    <>
      <When truthy={isCheckedOutInCurrentBooking}>
        <KitStatusBadge
          status={KitStatus.CHECKED_OUT}
          availableToBook
          outOfServiceMembers={[]}
        />
      </When>
      <When
        truthy={
          kit.status === AssetStatus.AVAILABLE && !isCheckedOutInCurrentBooking
        }
      >
        <KitStatusBadge
          status={kit.status}
          availableToBook
          outOfServiceMembers={[]}
        />
      </When>
      <KitAvailabilityLabel kit={kit} />
    </>
  );
}
