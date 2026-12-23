import { useState } from "react";
import type { Prisma } from "@prisma/client";
import {
  kitsWithOutOfServiceAssetsRefusal,
  kitWithoutActiveAssetsReason,
} from "@shelf/labels";
import { MapPinIcon } from "lucide-react";
import { useLoaderData } from "react-router";
import { useHydrated } from "remix-utils/use-hydrated";
import { StartAuditFromContextDialog } from "~/components/audit/start-audit-from-context-dialog";
import { useCanTakeAssetsOutOfService } from "~/hooks/use-can-take-assets-out-of-service";
import { useControlledDropdownMenu } from "~/hooks/use-controlled-dropdown-menu";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { useRoleAccess } from "~/hooks/use-role-access";
import { useUserData } from "~/hooks/use-user-data";
import { outOfServiceKitMembers } from "~/modules/kit/out-of-service-members";
import type { loader } from "~/routes/_layout+/kits.$kitId";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { tw } from "~/utils/tw";
import DeleteKit from "./delete-kit";
import RelinkQrCodeDialog from "./relink-qr-code-dialog";
import Icon from "../icons/icon";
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

export default function ActionsDropdown({
  fullWidth,
}: {
  fullWidth?: boolean;
}) {
  const isHydrated = useHydrated();

  if (!isHydrated) {
    return (
      <Button variant="secondary" to="#" className={fullWidth && "w-full"}>
        <span className="flex items-center gap-2">
          Actions <ChevronRight className="chev rotate-90" />
        </span>
      </Button>
    );
  }

  return (
    <div className={tw("actions-dropdown flex", fullWidth && "w-full")}>
      <ConditionalActionsDropdown fullWidth={fullWidth} />
    </div>
  );
}

function ConditionalActionsDropdown({ fullWidth }: { fullWidth?: boolean }) {
  const { kit, archivedMemberCount } = useLoaderData<typeof loader>();
  const kitCanBeReleased = kit.custody;
  const kitIsCheckedOut = kit.status === "CHECKED_OUT";

  const kitCustody = kit.custody as unknown as Prisma.KitCustodyGetPayload<{
    select: { custodian: { select: { userId: true } } };
  }>;

  // QUANTITY_TRACKED assets don't block kit actions: their row-level status
  // can be IN_CUSTODY because *some* units are operator-allocated, but
  // Option B math (Phase 3d-Polish-2 `buildKitCustodyInheritData`) handles
  // that on assign by writing only the remaining-pool quantity. Same
  // precedent as the manage-assets picker filter (asset/service.server.ts).
  // Fully-allocated qty-tracked assets are silently skipped by Option B,
  // they still don't block.
  const someAssetIsNotAvailable = kit.assetKits.some(
    (ak) =>
      ak.asset.type !== "QUANTITY_TRACKED" && ak.asset.status !== "AVAILABLE"
  );

  const canPutBack = useCanTakeAssetsOutOfService();
  // A kit is one unit, so an out-of-service member refuses custody of the
  // whole kit. Release stays open.
  const outOfServiceMembers = outOfServiceKitMembers(
    kit.assetKits.map((ak) => ak.asset)
  );

  // `kit.assetKits` holds the active members only. A kit without one (all
  // archived, or empty) has nothing to put into custody, which the server
  // refuses too.
  const assignCustodyDisabled =
    kit.assetKits.length === 0
      ? {
          reason: kitWithoutActiveAssetsReason({
            hasArchivedAssets: archivedMemberCount > 0,
            action: "custody",
          }),
        }
      : outOfServiceMembers.length > 0
      ? {
          // The sentence the server refuses with, naming the members.
          reason: kitsWithOutOfServiceAssetsRefusal({
            kits: [
              {
                name: kit.name,
                outOfServiceTitles: outOfServiceMembers.map((m) => m.title),
              },
            ],
            action: "custody",
            canPutBack,
          }),
        }
      : someAssetIsNotAvailable;

  const roles = useOrganizationRoles();
  const assignsSelfOnly = useRoleAccess().custody.assign === "self";
  const user = useUserData();

  const {
    ref: dropdownRef,
    onOpenChange,
    open,
    defaultOpen,
    setOpen,
  } = useControlledDropdownMenu();

  const [isRelinkQrDialogOpen, setIsRelinkQrDialogOpen] = useState(false);
  const [isStartAuditOpen, setIsStartAuditOpen] = useState(false);

  const disableReleaseForSelfService =
    assignsSelfOnly && kitCustody?.custodian?.userId !== user?.id;

  return (
    <>
      {open && (
        <div
          className={tw(
            "fixed right-0 top-0 z-10 h-screen w-screen cursor-pointer bg-gray-700/50  transition duration-300 ease-in-out md:hidden"
          )}
        />
      )}

      <DropdownMenu
        modal={false}
        onOpenChange={onOpenChange}
        open={open}
        defaultOpen={defaultOpen}
      >
        <DropdownMenuTrigger
          className={tw(
            "actions-dropdown hidden md:flex",
            fullWidth ? "w-full" : ""
          )}
          asChild
        >
          <Button
            type="button"
            variant="secondary"
            aria-label="Actions Trigger"
          >
            <span className="flex items-center gap-2">
              Actions <ChevronRight className="chev" />
            </span>
          </Button>
        </DropdownMenuTrigger>

        {/* using custom dropdown menu trigger on mobile which only opens dropdown not toggles menu to avoid conflicts with overlay*/}
        <Button
          type="button"
          variant="secondary"
          className="actions-dropdown md:hidden"
          width="full"
          onClick={() => setOpen(true)}
          aria-label="Actions Trigger"
        >
          <span className="flex items-center gap-2">
            Actions <ChevronRight className="chev" />
          </span>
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
                entity: PermissionEntity.kit,
                action: PermissionAction.custody,
              })}
            >
              <DropdownMenuItem className="border-b  px-4 py-1 md:p-0">
                {kitCanBeReleased ? (
                  <Button
                    to="assets/release-custody"
                    role="link"
                    variant="link"
                    className="justify-start whitespace-nowrap px-4 py-3  text-gray-700 hover:text-gray-700"
                    width="full"
                    onClick={() => setOpen(false)}
                    disabled={disableReleaseForSelfService}
                    aria-label="Release Custody"
                  >
                    <span className="flex items-center gap-1">
                      <Icon icon="release-custody" /> Release custody
                    </span>
                  </Button>
                ) : (
                  <Button
                    to="assets/assign-custody"
                    role="link"
                    variant="link"
                    className="justify-start px-4 py-3 text-gray-700 hover:text-gray-700"
                    width="full"
                    onClick={() => setOpen(false)}
                    disabled={assignCustodyDisabled}
                    aria-label="Assign/Take Custody"
                  >
                    <span className="flex items-center gap-2">
                      <Icon icon="assign-custody" />{" "}
                      {assignsSelfOnly ? "Take" : "Assign"} custody
                    </span>
                  </Button>
                )}
              </DropdownMenuItem>
            </When>

            {/* Start Audit - only visible to users with audit create permission */}
            <When
              truthy={userHasPermission({
                roles,
                entity: PermissionEntity.audit,
                action: PermissionAction.create,
              })}
            >
              <DropdownMenuItem className="border-b px-4 py-1 md:p-0">
                <Button
                  type="button"
                  variant="link"
                  className="justify-start px-4 py-3 text-gray-700 hover:text-gray-700"
                  width="full"
                  onClick={() => {
                    setOpen(false);
                    setIsStartAuditOpen(true);
                  }}
                >
                  <span className="flex items-center gap-2">
                    <Icon icon="start-audit" /> Create audit
                  </span>
                </Button>
              </DropdownMenuItem>
            </When>

            <When
              truthy={userHasPermission({
                roles,
                entity: PermissionEntity.kit,
                action: PermissionAction.update,
              })}
            >
              <DropdownMenuItem className="px-4 py-1 md:p-0">
                <Button
                  to="assets/update-location"
                  role="link"
                  variant="link"
                  className="justify-start px-4 py-3  text-gray-700 hover:text-gray-700"
                  width="full"
                  onClick={() => setOpen(false)}
                >
                  <span className="flex items-center gap-2">
                    <MapPinIcon className="size-4" /> Update location
                  </span>
                </Button>
              </DropdownMenuItem>

              <DropdownMenuItem className="px-4 py-1 md:p-0">
                <Button
                  type="button"
                  role="button"
                  variant="link"
                  className="justify-start px-4 py-3 text-gray-700 hover:text-gray-700"
                  width="full"
                  onClick={() => {
                    setOpen(false);
                    setIsRelinkQrDialogOpen(true);
                  }}
                >
                  <span className="flex items-center gap-2">
                    <Icon icon="barcode" />
                    Relink QR Code
                  </span>
                </Button>
              </DropdownMenuItem>

              <DropdownMenuItem className="px-4 py-1 md:p-0">
                <Button
                  to="edit"
                  role="link"
                  variant="link"
                  className="justify-start px-4 py-3  text-gray-700 hover:text-gray-700"
                  width="full"
                >
                  <span className="flex items-center gap-2">
                    <Icon icon="pen" /> Edit
                  </span>
                </Button>
              </DropdownMenuItem>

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
                  disabled={kitIsCheckedOut || someAssetIsNotAvailable}
                >
                  <DeleteKit kit={kit} />
                </DropdownMenuItem>
              </When>
            </When>

            <When truthy={!assignsSelfOnly}>
              {kitIsCheckedOut || someAssetIsNotAvailable ? (
                <div className=" border-t p-2 text-left text-xs">
                  Some actions are disabled due to asset(s) not being Available.
                </div>
              ) : null}
            </When>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>

      <When truthy={isRelinkQrDialogOpen}>
        <RelinkQrCodeDialog
          key={kit.qrCodes[0]?.id || kit.id}
          open={isRelinkQrDialogOpen}
          onClose={() => setIsRelinkQrDialogOpen(false)}
        />
      </When>

      <StartAuditFromContextDialog
        contextType="kit"
        contextId={kit.id}
        contextName={kit.name}
        // An audit started from a kit lists its archived members too.
        assetCount={kit.assetKits.length + archivedMemberCount}
        open={isStartAuditOpen}
        onClose={() => setIsStartAuditOpen(false)}
        showTrigger={false}
      />
    </>
  );
}
