import { useAtomValue } from "jotai";
import { useNavigation } from "react-router";
import { useHydrated } from "remix-utils/use-hydrated";
import { selectedBulkItemsAtom } from "~/atoms/list";
import { useControlledDropdownMenu } from "~/hooks/use-controlled-dropdown-menu";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { useRoleAccess } from "~/hooks/use-role-access";
import { useUserData } from "~/hooks/use-user-data";
import { isFormProcessing } from "~/utils/form";
import { someKitMemberBlocksCustodyAssignment } from "~/utils/kits";
import { isSelectingAllItems } from "~/utils/list";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { tw } from "~/utils/tw";
import BulkAssignCustodyDialog from "./bulk-assign-custody-dialog";
import BulkDeleteDialog from "./bulk-delete-dialog";
import KitBulkLocationUpdateDialog from "./bulk-location-update-dialog";
import BulkReleaseCustodyDialog from "./bulk-release-custody-dialog";
import KitsBulkStartAuditDialog from "./bulk-start-audit-dialog";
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
import When from "../when/when";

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
  const {
    ref: dropdownRef,
    onOpenChange,
    open,
    defaultOpen,
    setOpen,
  } = useControlledDropdownMenu();

  const navigation = useNavigation();
  const isLoading = isFormProcessing(navigation.state);

  const selectedKits = useAtomValue(selectedBulkItemsAtom);
  const allSelected = isSelectingAllItems(selectedKits);

  const roles = useOrganizationRoles();
  const assignsSelfOnly = useRoleAccess().custody.assign === "self";
  const user = useUserData();

  /**
   * "Select all" spans every page of the list, so when `allSelected` is true
   * the selection includes rows this client never loaded and the checks below
   * cannot be completed from what it holds. They resolve permissively in that
   * case and the server re-validates the request. Every guard here is an
   * affordance that explains why an action is unavailable — never the
   * enforcement.
   */

  const allKitsInCustody =
    allSelected || selectedKits.every((kit) => kit.status === "IN_CUSTODY");

  const allKitsAvailable =
    allSelected || selectedKits.every((kit) => kit.status === "AVAILABLE");

  const someKitsCheckedOut = selectedKits.some(
    (kit) => kit.status === "CHECKED_OUT"
  );

  const someAssetsInsideKitsCheckedOutOrInCustody =
    someKitMemberBlocksCustodyAssignment(selectedKits);

  const disabled = selectedKits.length === 0;

  const selfUserCustody = selectedKits.some(
    (k) => k?.custody?.custodian?.userId === user?.id
  );
  const disableReleaseCustody = assignsSelfOnly && !selfUserCustody;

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
          entity: PermissionEntity.kit,
          action: PermissionAction.delete,
        })}
      >
        <BulkDialogSession type="trash">
          <BulkDeleteDialog />
        </BulkDialogSession>
      </When>
      <When
        truthy={userHasPermission({
          roles,
          entity: PermissionEntity.kit,
          action: PermissionAction.update,
        })}
      >
        <BulkDialogSession type="location">
          <KitBulkLocationUpdateDialog />
        </BulkDialogSession>
      </When>

      <When
        truthy={userHasPermission({
          roles,
          entity: PermissionEntity.kit,
          action: PermissionAction.custody,
        })}
      >
        <BulkDialogSession type="assign-custody">
          <BulkAssignCustodyDialog />
        </BulkDialogSession>
        <BulkDialogSession type="release-custody">
          <BulkReleaseCustodyDialog />
        </BulkDialogSession>
      </When>

      <When
        truthy={userHasPermission({
          roles,
          entity: PermissionEntity.audit,
          action: PermissionAction.create,
        })}
      >
        <BulkDialogSession type="start-audit">
          <KitsBulkStartAuditDialog />
        </BulkDialogSession>
      </When>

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
                entity: PermissionEntity.kit,
                action: PermissionAction.custody,
              })}
            >
              <DropdownMenuItem className="py-1 lg:p-0">
                <BulkUpdateDialogTrigger
                  type="release-custody"
                  label="Release custody"
                  onClick={closeMenu}
                  disabled={
                    !allKitsInCustody || disableReleaseCustody
                      ? {
                          reason: disableReleaseCustody
                            ? "Self service can only release their own custody."
                            : "Some of the selected kits are not in custody",
                        }
                      : isLoading
                  }
                />
              </DropdownMenuItem>
              <DropdownMenuItem className="border-b py-1 lg:p-0">
                <BulkUpdateDialogTrigger
                  type="assign-custody"
                  label={assignsSelfOnly ? "Take custody" : "Assign custody"}
                  onClick={closeMenu}
                  disabled={
                    !allKitsAvailable ||
                    someAssetsInsideKitsCheckedOutOrInCustody
                      ? {
                          reason: someAssetsInsideKitsCheckedOutOrInCustody
                            ? "Some of the asset(s) inside this kits are either checked out or in custody. You need to resolve that before you can assign custody."
                            : "Some of the selected kits are not available",
                        }
                      : isLoading
                  }
                />
              </DropdownMenuItem>
            </When>

            <When
              truthy={userHasPermission({
                roles,
                entity: PermissionEntity.kit,
                action: PermissionAction.update,
              })}
            >
              <DropdownMenuItem className="py-1 lg:p-0">
                <BulkUpdateDialogTrigger
                  type="location"
                  onClick={closeMenu}
                  disabled={isLoading}
                />
              </DropdownMenuItem>
            </When>

            <When
              truthy={userHasPermission({
                roles,
                entity: PermissionEntity.kit,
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
                  disabled={
                    someKitsCheckedOut
                      ? {
                          reason:
                            "Some of the selected kits are checked out. Please finish your booking first, before deleting them.",
                        }
                      : isLoading
                  }
                />
              </DropdownMenuItem>
            </When>

            <DropdownMenuItem className="border-t md:hidden lg:p-0">
              <Button
                type="button"
                role="button"
                variant="secondary"
                className="flex items-center justify-center text-gray-700 hover:text-gray-700 "
                width="full"
                onClick={closeMenu}
              >
                Close
              </Button>
            </DropdownMenuItem>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
