import { useMemo } from "react";
import type { Asset } from "@prisma/client";
import { isOutOfService, outOfServiceAssetsRefusal } from "@shelf/labels";
import { useAtomValue } from "jotai";
import { ChevronRightIcon } from "lucide-react";
import { useHydrated } from "remix-utils/use-hydrated";
import { selectedBulkItemsAtom } from "~/atoms/list";
import { BulkUpdateDialogTrigger } from "~/components/bulk-update-dialog/bulk-update-dialog";
import { Button } from "~/components/shared/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/shared/dropdown";
import { MobileDropdownStyles } from "~/components/shared/mobile-dropdown-styles";
import When from "~/components/when/when";
import { useSearchParams } from "~/hooks/search-params";
import { useCanTakeAssetsOutOfService } from "~/hooks/use-can-take-assets-out-of-service";
import { useCanViewArchivedAssets } from "~/hooks/use-can-view-archived-assets";
import { useControlledDropdownMenu } from "~/hooks/use-controlled-dropdown-menu";
import { useCurrentOrganization } from "~/hooks/use-current-organization";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { isDirectBookingBlockedByKit } from "~/modules/asset/utils";
import { ALL_SELECTED_KEY, isSelectingAllItems } from "~/utils/list";
import { isPersonalOrg } from "~/utils/organization";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { tw } from "~/utils/tw";
import AddAssetsToExistingBookingDialog from "./add-assets-to-existing-booking-dialog";
import CreateBookingForSelectedAssetsDialog from "./create-booking-for-selected-assets-dialog";

/** A selected assets index row, narrowed to the columns read here. */
type SelectedAssetBookingRow = {
  id: string;
  title?: Asset["title"];
  archivedAt?: Asset["archivedAt"] | string;
  outOfServiceAt?: Asset["outOfServiceAt"] | string;
};

/**
 * Titles of the selected rows that are out of service and not archived (the
 * archived check speaks for those). Both index queries, simple and advanced,
 * select `title`, `archivedAt` and `outOfServiceAt`.
 *
 * @param rows - The selected index rows, without the select-all marker
 * @returns Their titles, in selection order
 */
export function outOfServiceTitlesOf(
  rows: SelectedAssetBookingRow[]
): string[] {
  return rows
    .filter((row) => !row.archivedAt && isOutOfService(row))
    .map((row) => String(row.title));
}

export default function BookSelectedAssetsDropdown() {
  const isHydrated = useHydrated();

  if (!isHydrated) {
    return (
      <Button type="button" variant="secondary">
        <span className="flex items-center gap-2">
          Book <ChevronRightIcon className="chev size-4" />
        </span>
      </Button>
    );
  }

  return <ConditionalActionsDropdown />;
}

function ConditionalActionsDropdown() {
  const {
    ref: dropdownRef,
    onOpenChange,
    open,
    defaultOpen,
    setOpen,
  } = useControlledDropdownMenu();
  const organization = useCurrentOrganization();
  const selectedAssets = useAtomValue(selectedBulkItemsAtom);
  const [searchParams] = useSearchParams();
  /**
   * Active / Archived / All view dimension (issue #382). Honoured only for
   * members who may see archived assets, as the list itself is; anyone else is looking at
   * the Active view whatever the URL says.
   */
  const canViewArchivedAssets = useCanViewArchivedAssets();
  const archivedFilter = canViewArchivedAssets
    ? searchParams.get("archived") ?? "active"
    : "active";
  const roles = useOrganizationRoles();
  const canPutBack = useCanTakeAssetsOutOfService();

  const allSelected = isSelectingAllItems(selectedAssets);
  const buttonTitle = `Book selection ${
    !selectedAssets.length
      ? ""
      : allSelected
      ? "(All)"
      : `(${selectedAssets.length})`
  }`;

  const disabledReason = useMemo(() => {
    // Filter out the ALL_SELECTED_KEY marker which is not a real asset
    const realAssets = selectedAssets.filter(
      (asset) => asset.id !== ALL_SELECTED_KEY
    );

    /**
     * If any asset can't be booked outside of its kit.
     *
     * Only INDIVIDUAL assets qualify — a QUANTITY_TRACKED asset allocates a
     * slice of its pool per kit and keeps the remainder free for direct
     * bookings. See `isDirectBookingBlockedByKit`.
     */
    const someAssetsPartOfKit = realAssets.some(isDirectBookingBlockedByKit);
    if (someAssetsPartOfKit) {
      return {
        reason:
          "Cannot book assets directly because some of the assets are part of a kit.",
      };
    }

    /**
     * If any selected asset is archived (frozen — can't be booked).
     *
     * "Select all" puts only the ALL_SELECTED_KEY marker in the selection, so
     * `realAssets` is empty and per-asset inspection sees nothing. Fall back to
     * the view filter in that case: any view other than Active can contain
     * archived assets, and the server would refuse the booking anyway.
     */
    const someAssetsArchived = allSelected
      ? archivedFilter !== "active"
      : realAssets.some((asset) => !!asset.archivedAt);
    if (someAssetsArchived) {
      return {
        reason: "Some of the assets are archived. Reinstate them to book.",
      };
    }

    /**
     * Out-of-service assets in the selection, named in the sentence the
     * server refuses with. Under "Select all" the rows are not on hand, so
     * the server's refusal speaks for them.
     */
    const outOfServiceTitles = outOfServiceTitlesOf(realAssets);
    if (outOfServiceTitles.length > 0) {
      return {
        reason: outOfServiceAssetsRefusal({
          titles: outOfServiceTitles,
          action: "booking",
          fix: "remove-from-list",
          canPutBack,
        }),
      };
    }

    /** If any asset is marked as unavailable. */
    const someAssetsMarkedUnavailable = realAssets.some(
      (asset) => !asset.availableToBook
    );
    if (someAssetsMarkedUnavailable) {
      return { reason: "Some of the assets are marked as unavailable." };
    }

    /** If user has not selected any asset. */
    if (!selectedAssets.length) {
      return { reason: "You must select at least 1 asset to book." };
    }

    return false;
  }, [selectedAssets, allSelected, archivedFilter, canPutBack]);

  function closeMenu() {
    setOpen(false);
  }

  if (isPersonalOrg(organization)) {
    return null;
  }

  return (
    <>
      {open && (
        <div
          className={tw(
            "fixed right-0 top-0 z-10 h-screen w-screen cursor-pointer bg-gray-700/50  transition duration-300 ease-in-out md:hidden"
          )}
        />
      )}

      <When
        truthy={userHasPermission({
          roles,
          entity: PermissionEntity.booking,
          action: PermissionAction.create,
        })}
      >
        <CreateBookingForSelectedAssetsDialog />
      </When>
      <When
        truthy={userHasPermission({
          roles,
          entity: PermissionEntity.booking,
          action: PermissionAction.update,
        })}
      >
        <AddAssetsToExistingBookingDialog />
      </When>

      <DropdownMenu
        modal={false}
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={onOpenChange}
      >
        <DropdownMenuTrigger className="hidden md:flex" asChild>
          <Button type="button" disabled={disabledReason}>
            <span className="flex items-center gap-2">
              {buttonTitle} <ChevronRightIcon className="chev size-4" />
            </span>
          </Button>
        </DropdownMenuTrigger>

        {/* using custom dropdown menu triggerer on mobile which only opens dropdown not toggles menu to avoid conflicts with overlay*/}
        <Button
          type="button"
          className="flex-1 md:hidden"
          onClick={() => setOpen(true)}
          disabled={disabledReason}
        >
          <span className="flex items-center gap-2">
            {buttonTitle} <ChevronRightIcon className="chev size-4" />
          </span>
        </Button>

        <MobileDropdownStyles open={open} />

        <DropdownMenuContent
          data-mobile-sheet
          ref={dropdownRef}
          asChild
          className="order actions-dropdown w-screen rounded-b-none rounded-t bg-white p-0 text-right md:static md:w-56"
        >
          <div className="fixed bottom-0 left-0">
            <When
              truthy={userHasPermission({
                roles,
                entity: PermissionEntity.booking,
                action: PermissionAction.create,
              })}
            >
              <DropdownMenuItem className="py-1 lg:p-0">
                <BulkUpdateDialogTrigger
                  type="bookings"
                  label="Create new booking"
                  onClick={closeMenu}
                  disabled={disabledReason}
                />
              </DropdownMenuItem>
            </When>
            <When
              truthy={userHasPermission({
                roles,
                entity: PermissionEntity.booking,
                action: PermissionAction.update,
              })}
            >
              <DropdownMenuItem className="py-1 lg:p-0">
                <BulkUpdateDialogTrigger
                  type="booking-exist"
                  label="Add to existing"
                  onClick={closeMenu}
                  disabled={disabledReason}
                />
              </DropdownMenuItem>
            </When>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
