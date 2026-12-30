import { useMemo } from "react";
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
import { useCanTakeAssetsOutOfService } from "~/hooks/use-can-take-assets-out-of-service";
import { useControlledDropdownMenu } from "~/hooks/use-controlled-dropdown-menu";
import { useCurrentOrganization } from "~/hooks/use-current-organization";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { isSelectingAllItems } from "~/utils/list";
import { isPersonalOrg } from "~/utils/organization";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { tw } from "~/utils/tw";
import AddAssetsToExistingBookingDialog from "./add-assets-to-existing-booking-dialog";
import { resolveBookSelectedDisabledReason } from "./book-selected-disabled-reason";
import CreateBookingForSelectedAssetsDialog from "./create-booking-for-selected-assets-dialog";
import { BulkDialogSession } from "../../bulk-update-dialog/bulk-dialog-session";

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

  // Disabled under "select all" too: neither action expands it, see
  // `resolveBookSelectedDisabledReason`.
  const disabledReason = useMemo(
    () => resolveBookSelectedDisabledReason({ selectedAssets, canPutBack }),
    [selectedAssets, canPutBack]
  );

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
        <BulkDialogSession type="bookings">
          <CreateBookingForSelectedAssetsDialog />
        </BulkDialogSession>
      </When>
      <When
        truthy={userHasPermission({
          roles,
          entity: PermissionEntity.booking,
          action: PermissionAction.update,
        })}
      >
        <BulkDialogSession type="booking-exist">
          <AddAssetsToExistingBookingDialog />
        </BulkDialogSession>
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
