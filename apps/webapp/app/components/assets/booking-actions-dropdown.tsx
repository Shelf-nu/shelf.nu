import {
  archivedAssetBlockedReason,
  isOutOfService,
  outOfServiceAssetsRefusal,
} from "@shelf/labels";
import { useLoaderData } from "react-router";
import { useCanArchiveAssets } from "~/hooks/use-can-archive-assets";
import { useCanTakeAssetsOutOfService } from "~/hooks/use-can-take-assets-out-of-service";
import { useCurrentOrganization } from "~/hooks/use-current-organization";
import {
  getPrimaryKit,
  isDirectBookingBlockedByKit,
} from "~/modules/asset/utils";
import type { loader } from "~/routes/_layout+/assets.$assetId";
import { isPersonalOrg } from "~/utils/organization";
import { Button } from "../shared/button";
import type { BookLink } from "../shared/generic-add-to-bookings-actions-dropdown";
import { GenericBookActionsDropdown } from "../shared/generic-add-to-bookings-actions-dropdown";

export default function BookingActionsDropdown() {
  const { asset } = useLoaderData<typeof loader>();
  const organization = useCurrentOrganization();
  const canReinstate = useCanArchiveAssets();
  const canPutBack = useCanTakeAssetsOutOfService();
  const { availableToBook } = asset;

  if (isPersonalOrg(organization)) return null;

  const assetKit = getPrimaryKit<{ id: string; name: string }>(asset);

  /**
   * Kit membership only blocks INDIVIDUAL assets — a QUANTITY_TRACKED asset
   * allocates a slice of its pool to each kit and keeps the rest free for
   * direct bookings (see `isDirectBookingBlockedByKit`). Blocking on mere
   * membership hid the Book action from customers whose qty-tracked asset had
   * standalone units left, even though the booking page's picker accepted it.
   */
  const disabled =
    isDirectBookingBlockedByKit(asset) && assetKit
      ? {
          reason: (
            <>
              Cannot book this asset directly because it's part of a kit. Please
              book the{" "}
              <Button
                to={`/kits/${assetKit.id}`}
                target="_blank"
                variant="link"
              >
                kit
              </Button>{" "}
              instead.
            </>
          ),
        }
      : false;

  const disabledTrigger = asset.archivedAt
    ? {
        // Members without the archive grant (Manager, self service, base)
        // cannot reinstate, so they are told who can.
        reason: archivedAssetBlockedReason({ canReinstate, action: "book" }),
      }
    : isOutOfService(asset)
    ? {
        // The sentence the server refuses with, worded for whether this
        // member can put the asset back.
        reason: outOfServiceAssetsRefusal({
          titles: [asset.title],
          action: "booking",
          fix: "put-back",
          canPutBack,
        }),
      }
    : availableToBook
    ? false
    : {
        reason: "This asset has been marked as unavailable for bookings.",
      };

  const links = [
    {
      indexType: "asset",
      id: asset.id,
      disabled,
      label: "Create new booking",
      icon: "bookings",
      to: "overview/create-new-booking",
    },
    {
      indexType: "asset",
      id: asset.id,
      label: "Add to existing booking",
      icon: "booking-exist",
      disabled,
      to: `overview/add-to-existing-booking`,
    },
  ] as BookLink[];

  return (
    <div className="actions-dropdown flex">
      <GenericBookActionsDropdown
        links={links}
        key={"asset"}
        label={"Book"}
        disabledTrigger={disabledTrigger}
      />
    </div>
  );
}
