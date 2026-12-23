import { useAtomValue } from "jotai";
import { useHydrated } from "remix-utils/use-hydrated";
import { selectedBulkItemsCountAtom } from "~/atoms/list";
import When from "~/components/when/when";
import { useControlledDropdownMenu } from "~/hooks/use-controlled-dropdown-menu";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { tw } from "~/utils/tw";
import BulkDeleteDialog from "./bulk-delete-dialog";
import LocationsBulkStartAuditDialog from "./bulk-start-audit-dialog";
import { BulkDialogSession } from "../bulk-update-dialog/bulk-dialog-session";
import { BulkUpdateDialogTrigger } from "../bulk-update-dialog/bulk-update-dialog";
import { ChevronRight } from "../icons/library";
import { Button } from "../shared/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../shared/dropdown";
import { MobileDropdownStyles } from "../shared/mobile-dropdown-styles";

export default function BulkActionsDropdown() {
  const isHydrated = useHydrated();

  if (!isHydrated) {
    return (
      <Button variant="secondary" to="#">
        <span className="flex items-center gap-2">
          Actions <ChevronRight className="chev rotate-90" />
        </span>
      </Button>
    );
  }

  return (
    <div className="actions-dropdown flex w-full justify-end">
      <ConditionalDropdown />
    </div>
  );
}

function ConditionalDropdown() {
  const roles = useOrganizationRoles();
  const selectedLocationsCount = useAtomValue(selectedBulkItemsCountAtom);

  const disabled = selectedLocationsCount === 0;

  const {
    ref: dropdownRef,
    onOpenChange,
    open,
    defaultOpen,
    setOpen,
  } = useControlledDropdownMenu();

  function closeMenu() {
    setOpen(false);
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
          entity: PermissionEntity.location,
          action: PermissionAction.delete,
        })}
      >
        <BulkDialogSession type="trash">
          <BulkDeleteDialog />
        </BulkDialogSession>
      </When>
      <BulkDialogSession type="start-audit">
        <LocationsBulkStartAuditDialog />
      </BulkDialogSession>

      <DropdownMenu
        modal={false}
        onOpenChange={onOpenChange}
        open={open}
        defaultOpen={defaultOpen}
      >
        <DropdownMenuTrigger
          className="actions-dropdown hidden md:flex"
          asChild
          disabled={disabled}
        >
          <Button type="button" variant="secondary">
            <span className="flex items-center gap-2">Actions</span>
          </Button>
        </DropdownMenuTrigger>

        {/* using custom dropdown menu trigger on mobile which only opens dropdown not toggles menu to avoid conflicts with overlay*/}
        <Button
          variant="secondary"
          className="asset-actions flex-1 md:hidden"
          onClick={() => setOpen(true)}
          disabled={disabled}
          type="button"
        >
          <span className="flex items-center gap-2">Actions</span>
        </Button>

        <MobileDropdownStyles open={open} />

        <DropdownMenuContent
          data-mobile-sheet
          asChild
          align="end"
          className="order actions-dropdown static w-screen rounded-b-none rounded-t-[4px] bg-white p-0 text-right md:static md:w-[230px] md:rounded-t-[4px]"
          ref={dropdownRef}
        >
          <div className="order fixed bottom-0 left-0 w-screen rounded-b-none rounded-t-[4px] bg-white p-0 text-right md:static md:w-[180px] md:rounded-t-[4px]">
            <When
              truthy={userHasPermission({
                roles,
                entity: PermissionEntity.audit,
                action: PermissionAction.create,
              })}
            >
              <DropdownMenuItem
                className="px-4 py-1 md:p-0"
                onSelect={(e) => {
                  e.preventDefault();
                }}
              >
                <BulkUpdateDialogTrigger
                  type="start-audit"
                  label="Create audit"
                  onClick={closeMenu}
                />
              </DropdownMenuItem>
            </When>

            <When
              truthy={userHasPermission({
                roles,
                entity: PermissionEntity.location,
                action: PermissionAction.delete,
              })}
            >
              <DropdownMenuItem
                className="px-4 py-1 md:p-0"
                onSelect={(e) => {
                  e.preventDefault();
                }}
              >
                <BulkUpdateDialogTrigger
                  type="trash"
                  label="Delete"
                  onClick={closeMenu}
                />
              </DropdownMenuItem>
            </When>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
