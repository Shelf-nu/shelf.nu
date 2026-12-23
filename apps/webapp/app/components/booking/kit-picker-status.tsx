/**
 * Kit Picker Status
 *
 * The status of one kit row in the booking's kit picker: the kit's own status
 * badge, and the availability label that says what the kit means for this
 * booking.
 *
 * The badge reads the kit's state as the kit lists do, so an available kit
 * with an out-of-service member reads "Out of service", never "Available",
 * and the label beside it ("Contains out-of-service assets") says the kit
 * can't be added until that member is put back. The label also says that a kit
 * holds non-bookable assets, so the badge is drawn with `availableToBook` held
 * true: its "Not bookable" chip would say that twice.
 *
 * @see {@link file://./../../routes/_layout+/bookings.$bookingId.overview.manage-kits.tsx}
 * @see {@link file://./availability-label.tsx} KitAvailabilityLabel
 */
import { AssetStatus, KitStatus } from "@prisma/client";
import { outOfServiceKitMembers } from "~/modules/kit/out-of-service-members";
import type { KitForBooking } from "~/routes/_layout+/bookings.$bookingId.overview.manage-kits";
import { KitAvailabilityLabel } from "./availability-label";
import { KitStatusBadge } from "../kits/kit-status-badge";
import When from "../when/when";

/**
 * The kit's status badge and its availability label for this booking.
 *
 * @param kit - The picker row's kit
 * @param isCheckedOutInCurrentBooking - The kit is out on this booking, which
 *   the badge then shows as checked out and the label leaves alone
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
          outOfServiceMembers={outOfServiceKitMembers(
            kit.assetKits.map((assetKit) => assetKit.asset)
          )}
        />
      </When>
      <KitAvailabilityLabel kit={kit} />
    </>
  );
}
