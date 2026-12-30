import { useRef, useState } from "react";
import {
  Popover,
  PopoverContent,
  PopoverPortal,
  PopoverTrigger,
} from "@radix-ui/react-popover";
import {
  ARCHIVE_SHORTFALL_LABELS,
  archiveAssetBlockedReason,
  archivedAssetBlockedReason,
  isOutOfService,
  KIT_IN_USE_REINSTATE_REASON,
  kitMemberCustodyBlockedReason,
  OUT_OF_SERVICE_ACTION_LABELS,
  outOfServiceAssetsRefusal,
  PROBLEM_REPORT_LABELS,
} from "@shelf/labels";
import {
  AlarmClockIcon,
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowUpDownIcon,
  CircleCheckIcon,
  MessageSquareWarningIcon,
  WrenchIcon,
} from "lucide-react";
import { useFetcher, useLoaderData } from "react-router";
import { useHydrated } from "remix-utils/use-hydrated";
import { ChevronRight } from "~/components/icons/library";
import { useCanArchiveAssets } from "~/hooks/use-can-archive-assets";
import { useCanTakeAssetsOutOfService } from "~/hooks/use-can-take-assets-out-of-service";
import { useControlledDropdownMenu } from "~/hooks/use-controlled-dropdown-menu";
import { useCurrentOrganization } from "~/hooks/use-current-organization";
import { useDisabled } from "~/hooks/use-disabled";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { useRoleAccess } from "~/hooks/use-role-access";
import { useUserData } from "~/hooks/use-user-data";
import {
  CONFIRM_MODEL_SHORTFALL_FIELD,
  isModelShortfallMessage,
} from "~/modules/asset/archive-shortfall";
import {
  getPrimaryKit,
  isIndividualKitMember,
  isQuantityTracked,
} from "~/modules/asset/utils";
import { getPrimaryCustody, hasCustody } from "~/modules/custody/utils";
import type { loader } from "~/routes/_layout+/assets.$assetId";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { firstDisplayedElement } from "~/utils/sheet-viewport";
import { tw } from "~/utils/tw";
import { DeleteAsset } from "./delete-asset";
import { PutBackInServiceDialog } from "./put-back-in-service-dialog";
import { QuantityCustodyDialog } from "./quantity-custody-dialog";
import { QuickAdjustDialog } from "./quick-adjust-dialog";
import RelinkQrCodeDialog from "./relink-qr-code-dialog";
import { ReportProblemDialog } from "./report-problem-dialog";
import { TakeOutOfServiceDialog } from "./take-out-of-service-dialog";
import { UpdateGpsCoordinatesForm } from "./update-gps-coordinates-form";
import SetOrEditReminderDialog from "../asset-reminder/set-or-edit-reminder-dialog";
import Icon from "../icons/icon";
import { Button } from "../shared/button";
import { MobileDropdownStyles } from "../shared/mobile-dropdown-styles";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../shared/modal";
import When from "../when/when";

/** The dialogs the Actions menu opens beside itself. */
type ActionsMenuDialog =
  | "adjust-quantity"
  | "quantity-custody"
  | "relink-qr"
  | "set-reminder"
  | "report-problem"
  | "take-out-of-service"
  | "put-back-in-service";

// react-doctor:no-giant-component — deferred for follow-up refactor
const ConditionalActionsDropdown = () => {
  const { asset, custodySources } = useLoaderData<typeof loader>();
  /** The menu's dialogs open one at a time; `null` when none is open. */
  const [openDialog, setOpenDialog] = useState<ActionsMenuDialog | null>(null);
  /** Controlled `onOpenChange` for one dialog: closing it clears `openDialog`. */
  const dialogOpenChange = (dialog: ActionsMenuDialog) => (next: boolean) =>
    setOpenDialog(next ? dialog : null);
  /** The two Actions triggers (desktop and phone); one is hidden by CSS. */
  const desktopTriggerRef = useRef<HTMLElement>(null);
  const mobileTriggerRef = useRef<HTMLElement>(null);

  const isQtyTracked = isQuantityTracked(asset);
  const assetCanBeReleased = hasCustody(asset.custody);
  const assetIsCheckedOut = asset.status === "CHECKED_OUT";

  /** Compute available quantity for quantity-tracked assets */
  const quantityAvailable = isQtyTracked
    ? (asset.quantity ?? 0) -
      (asset.custody?.reduce(
        (sum: number, c: { quantity?: number }) => sum + (c.quantity ?? 0),
        0
      ) ?? 0)
    : 0;
  const noneAvailable = isQtyTracked && quantityAvailable <= 0;

  const roles = useOrganizationRoles();
  const canUpdateAsset = userHasPermission({
    roles,
    entity: PermissionEntity.asset,
    action: PermissionAction.update,
  });
  const canCreateAsset = userHasPermission({
    roles,
    entity: PermissionEntity.asset,
    action: PermissionAction.create,
  });
  /** Delete is its own grant: a member who may edit may still not delete. */
  const canDeleteAsset = userHasPermission({
    roles,
    entity: PermissionEntity.asset,
    action: PermissionAction.delete,
  });
  /** Reminders are their own entity, so "Set reminder" is gated on its grant. */
  const canSetReminder = userHasPermission({
    roles,
    entity: PermissionEntity.assetReminders,
    action: PermissionAction.create,
  });
  const canAssignCustody = userHasPermission({
    roles,
    entity: PermissionEntity.asset,
    action: PermissionAction.custody,
  });
  /**
   * Every role holds the grant; checked like any other. A Personal workspace
   * has one person, so a report there would go to its own author.
   */
  const isPersonalWorkspace = useCurrentOrganization()?.type === "PERSONAL";
  const canReportProblem =
    !isPersonalWorkspace &&
    userHasPermission({
      roles,
      entity: PermissionEntity.problemReport,
      action: PermissionAction.create,
    });
  /** Archive and Reinstate share one grant, `asset: archive` (issue #382). */
  const canArchiveAsset = useCanArchiveAssets();
  /**
   * Taking out of service and putting back share `asset: out-of-service`,
   * which Managers hold whatever the "Managers can edit assets" switch says,
   * so the two items sit outside the `asset: update` groups below.
   */
  const canTakeOutOfService = useCanTakeAssetsOutOfService();
  const assignsSelfOnly = useRoleAccess().custody.assign === "self";
  const user = useUserData();

  const { ref: popoverContentRef, open, setOpen } = useControlledDropdownMenu();
  const assetKitMembership = getPrimaryKit<{
    id: string;
    name: string;
    status: string;
  }>(asset);
  const assetIsPartOfKit = Boolean(assetKitMembership);
  const assetIsPartOfUnavailableKit = Boolean(
    assetKitMembership && assetKitMembership.status !== "AVAILABLE"
  );
  const custodyActionDisabled = assetIsCheckedOut && !assetCanBeReleased;
  const assetIsOutOfService = isOutOfService(asset);
  /**
   * An individually tracked kit member takes custody through its kit, so
   * "Assign custody" is disabled with the reason. The server refuses the same
   * request (`assertNotKitMembers`); this only says so before the click.
   */
  const assignCustodyKitReason =
    assetKitMembership && isIndividualKitMember(asset)
      ? kitMemberCustodyBlockedReason(assetKitMembership.name)
      : null;
  /**
   * Nothing new starts on an out-of-service asset, custody included. Said
   * here in the server's own refusal, worded for whether this member can put
   * the asset back. Release stays open.
   */
  const assignCustodyOutOfServiceReason = assetIsOutOfService
    ? outOfServiceAssetsRefusal({
        titles: [asset.title],
        action: "custody",
        fix: "put-back",
        canPutBack: canTakeOutOfService,
      })
    : null;

  // Archive / reinstate. Fetcher-driven (posts to the asset detail action).
  const archiveFetcher = useFetcher<{ error?: { message?: string } | null }>();
  const isArchiveSubmitting = useDisabled(archiveFetcher);
  const isArchived = Boolean(asset.archivedAt);

  /**
   * Archiving would leave a model reservation short (issue #382). The server
   * refuses the first attempt with a warning instead of an error toast; this
   * turns it into an "Archive anyway" prompt. A warning the user cancelled
   * stays dismissed until the next attempt returns a fresh one.
   */
  const shortfallWarning =
    archiveFetcher.state === "idle" &&
    isModelShortfallMessage(archiveFetcher.data?.error?.message)
      ? archiveFetcher.data?.error?.message ?? null
      : null;
  const [dismissedWarning, setDismissedWarning] = useState<string | null>(null);
  const isShortfallPromptOpen =
    shortfallWarning !== null && shortfallWarning !== dismissedWarning;
  /**
   * Why archiving is blocked for this asset, if at all. Mirrors the server
   * guard in `archiveAsset` so the UI explains the disabled state up-front;
   * the phone shows the same reason from `@shelf/labels`.
   */
  const archiveBlockedReason = archiveAssetBlockedReason({
    isQuantityTracked: isQtyTracked,
    isInUse: assetIsCheckedOut || assetCanBeReleased,
    isInUnavailableKit: assetIsPartOfUnavailableKit,
  });
  const archiveDisabledReason: { reason: string } | false = archiveBlockedReason
    ? { reason: archiveBlockedReason }
    : false;

  /**
   * Reinstating is refused while the asset's kit is in custody or out on a
   * booking (`unarchiveAsset`): the kit took its hold without this member, so
   * it would come back as an active member its own kit does not account for.
   * Said up-front, with the server's refusal text, rather than after the click.
   */
  const reinstateDisabledReason: { reason: string } | false =
    isArchived && assetIsPartOfUnavailableKit
      ? { reason: KIT_IN_USE_REINSTATE_REASON }
      : false;

  /**
   * An archived asset is frozen: every action is disabled except Reinstate.
   * Thread this into each action's `disabled` so the whole menu reads as
   * read-only with one consistent reason, while Reinstate stays enabled.
   */
  const archivedActionDisabled: { reason: string } | false = isArchived
    ? {
        // Members who see this menu without the archive grant cannot
        // reinstate, so they are told who can instead.
        reason: archivedAssetBlockedReason({ canReinstate: canArchiveAsset }),
      }
    : false;

  function handleMenuClose() {
    setOpen(false);
  }

  /** The visible Actions trigger, where focus returns when a dialog closes. */
  const visibleTrigger = () =>
    firstDisplayedElement(desktopTriggerRef.current, mobileTriggerRef.current);

  const disableReleaseForSelfService =
    assignsSelfOnly &&
    getPrimaryCustody(asset.custody)?.custodian?.userId !== user?.id;

  return (
    <>
      {open && (
        <div
          className={tw(
            "fixed right-0 top-0 z-10 h-screen w-screen cursor-pointer bg-backdrop/50  transition duration-300 ease-in-out md:hidden"
          )}
        />
      )}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="secondary"
            ref={desktopTriggerRef}
            data-test-id="assetActionsButton"
            className="asset-actions hidden md:flex"
          >
            <span className="flex items-center gap-2">
              Actions <ChevronRight className="chev" />
            </span>
          </Button>
        </PopoverTrigger>

        {/* using custom trigger on mobile which only opens popover to avoid conflicts with overlay */}
        <Button
          type="button"
          variant="secondary"
          ref={mobileTriggerRef}
          data-test-id="assetActionsButton"
          className="asset-actions md:hidden"
          onClick={() => setOpen(true)}
        >
          <span className="flex items-center gap-2">
            Actions <ChevronRight className="chev" />
          </span>
        </Button>

        <MobileDropdownStyles open={open} />
        <PopoverPortal>
          <PopoverContent
            data-mobile-sheet
            ref={popoverContentRef}
            tabIndex={-1}
            align="end"
            side="bottom"
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              popoverContentRef.current?.focus();
            }}
            className="order actions-dropdown static z-[99] !mt-0 w-screen rounded-b-none rounded-t-[4px] border border-gray-300 bg-white p-0 text-right md:static md:mt-auto md:w-[230px] md:rounded-t-[4px]"
          >
            <div className="order fixed bottom-0 left-0 max-h-[85dvh] w-screen overflow-y-auto rounded-b-none rounded-t-[4px] bg-white p-0 text-right md:static md:max-h-none md:w-full md:overflow-visible md:rounded-t-[4px]">
              <When truthy={isQtyTracked && canUpdateAsset}>
                <div className="border-b px-0 py-1 md:p-0">
                  <Button
                    type="button"
                    role="button"
                    variant="link"
                    className="justify-start px-4 py-3 text-gray-700 hover:bg-slate-100 hover:text-gray-700"
                    width="full"
                    onClick={() => {
                      handleMenuClose();
                      setOpenDialog("adjust-quantity");
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <ArrowUpDownIcon className="size-5" /> Adjust quantity
                    </span>
                  </Button>
                </div>
              </When>
              {/* Creates assets and lowers the pool, so it needs both grants.
                  Hidden on an archived pool, whose stock cannot change. */}
              <When
                truthy={
                  isQtyTracked &&
                  canUpdateAsset &&
                  canCreateAsset &&
                  !isArchived
                }
              >
                <div className="border-b px-0 py-1 md:p-0">
                  <Button
                    to="overview/create-from-stock"
                    role="link"
                    variant="link"
                    className="justify-start px-4 py-3 text-gray-700 hover:bg-slate-100 hover:text-gray-700"
                    width="full"
                    onClick={handleMenuClose}
                  >
                    <span className="flex items-center gap-2">
                      <Icon icon="duplicate" /> Create assets from stock
                    </span>
                  </Button>
                </div>
              </When>
              <When truthy={canAssignCustody}>
                <div
                  className="border-b px-0 py-1 md:p-0"
                  aria-disabled={custodyActionDisabled}
                >
                  {isQtyTracked ? (
                    <Button
                      type="button"
                      role="button"
                      variant="link"
                      className="justify-start px-4 py-3 text-gray-700 hover:bg-slate-100 hover:text-gray-700"
                      width="full"
                      disabled={
                        custodyActionDisabled ||
                        (assignCustodyOutOfServiceReason
                          ? { reason: assignCustodyOutOfServiceReason }
                          : false) ||
                        (noneAvailable
                          ? {
                              reason:
                                "All units are currently in custody. Release some before assigning more.",
                            }
                          : false)
                      }
                      onClick={() => {
                        handleMenuClose();
                        setOpenDialog("quantity-custody");
                      }}
                    >
                      <span className="flex items-center gap-2">
                        <Icon icon="assign-custody" />{" "}
                        {assignsSelfOnly ? "Take" : "Assign"} custody
                      </span>
                    </Button>
                  ) : assetCanBeReleased ? (
                    <Button
                      to="overview/release-custody"
                      role="link"
                      variant="link"
                      className="justify-start whitespace-nowrap px-4 py-3 text-gray-700 hover:bg-slate-100 hover:text-gray-700"
                      width="full"
                      onClick={handleMenuClose}
                      disabled={
                        archivedActionDisabled ||
                        custodyActionDisabled ||
                        assetIsPartOfUnavailableKit ||
                        disableReleaseForSelfService
                      }
                    >
                      <span className="flex items-center gap-1">
                        <Icon icon="release-custody" /> Release custody
                      </span>
                    </Button>
                  ) : (
                    <Button
                      to="overview/assign-custody"
                      role="link"
                      variant="link"
                      className="justify-start px-4 py-3 text-gray-700 hover:bg-slate-100 hover:text-gray-700"
                      width="full"
                      onClick={handleMenuClose}
                      disabled={
                        archivedActionDisabled ||
                        custodyActionDisabled ||
                        (assignCustodyOutOfServiceReason
                          ? { reason: assignCustodyOutOfServiceReason }
                          : false) ||
                        (assignCustodyKitReason
                          ? { reason: assignCustodyKitReason }
                          : false)
                      }
                    >
                      <span className="flex items-center gap-2">
                        <Icon icon="assign-custody" />{" "}
                        {assignsSelfOnly ? "Take" : "Assign"} custody
                      </span>
                    </Button>
                  )}
                </div>
              </When>

              <When truthy={canUpdateAsset}>
                <div className="px-0 py-1 md:p-0">
                  {/*
                    QUANTITY_TRACKED assets route to the multi-row
                    "Manage placements" dialog instead of the single-
                    location quick-set dialog — placements are the
                    asset's primary location concept once multiple
                    slices are possible. INDIVIDUAL assets keep the
                    original single-location dialog since they're
                    capped at one placement by the BEFORE trigger.
                    A checked-out asset can still move. Its booking owns
                    status and custody, not where the item is.
                  */}
                  <Button
                    to={
                      isQtyTracked
                        ? "overview/manage-placements"
                        : "overview/update-location"
                    }
                    role="link"
                    variant="link"
                    className="justify-start px-4 py-3 text-gray-700 hover:bg-slate-100 hover:text-gray-700"
                    width="full"
                    onClick={handleMenuClose}
                    disabled={
                      archivedActionDisabled
                        ? archivedActionDisabled
                        : assetIsPartOfKit
                        ? {
                            reason: (
                              <>
                                This asset's location is managed by its parent
                                kit{" "}
                                <strong>"{assetKitMembership?.name}"</strong>.
                                Update the kit's location instead.
                              </>
                            ),
                          }
                        : undefined
                    } // to show tooltip only when disabled
                  >
                    <span className="flex items-center gap-2">
                      <Icon icon="location" />{" "}
                      {isQtyTracked ? "Manage placements" : "Update location"}
                    </span>
                  </Button>
                </div>

                <div className={tw("border-b px-0 py-1 md:p-0")}>
                  <UpdateGpsCoordinatesForm
                    // Closes the dropdown when the button is clicked
                    callback={handleMenuClose}
                    disabled={archivedActionDisabled}
                  />
                </div>
                <div className="border-b px-0 py-1 md:p-0">
                  <Button
                    type="button"
                    role="button"
                    variant="link"
                    className="justify-start px-4 py-3 text-gray-700 hover:bg-slate-100 hover:text-gray-700"
                    width="full"
                    disabled={archivedActionDisabled}
                    onClick={() => {
                      handleMenuClose();
                      setOpenDialog("relink-qr");
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <Icon icon="barcode" />
                      Relink QR Code
                    </span>
                  </Button>
                </div>
              </When>

              {/* Reminders are gated on their own grant, not on `asset:update`. */}
              <When truthy={canSetReminder}>
                <div className="border-b px-0 py-1 md:p-0">
                  <Button
                    type="button"
                    role="button"
                    variant="link"
                    className="justify-start px-4 py-3 text-gray-700 hover:bg-slate-100 hover:text-gray-700"
                    width="full"
                    disabled={archivedActionDisabled}
                    onClick={() => {
                      handleMenuClose();
                      setOpenDialog("set-reminder");
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <AlarmClockIcon className="size-5" />
                      Set reminder
                    </span>
                  </Button>
                </div>
              </When>

              {/* Individual, active assets only: a quantity-tracked pool has
                  no out-of-service state, and an archived asset is frozen. */}
              <When
                truthy={canTakeOutOfService && !isQtyTracked && !isArchived}
              >
                <div className="border-b px-0 py-1 md:p-0">
                  <Button
                    type="button"
                    role="button"
                    variant="link"
                    className="justify-start px-4 py-3 text-gray-700 hover:bg-slate-100 hover:text-gray-700"
                    width="full"
                    onClick={() => {
                      handleMenuClose();
                      setOpenDialog(
                        assetIsOutOfService
                          ? "put-back-in-service"
                          : "take-out-of-service"
                      );
                    }}
                  >
                    <span className="flex items-center gap-2">
                      {assetIsOutOfService ? (
                        <CircleCheckIcon className="size-5" aria-hidden />
                      ) : (
                        <WrenchIcon className="size-5" aria-hidden />
                      )}
                      {assetIsOutOfService
                        ? OUT_OF_SERVICE_ACTION_LABELS.PUT_BACK
                        : OUT_OF_SERVICE_ACTION_LABELS.TAKE_OUT}
                    </span>
                  </Button>
                </div>
              </When>

              <When truthy={canUpdateAsset}>
                <div className="px-0 py-1 md:p-0">
                  <Button
                    to="edit"
                    role="link"
                    variant="link"
                    className="justify-start px-4 py-3 text-gray-700 hover:bg-slate-100 hover:text-gray-700"
                    width="full"
                    disabled={archivedActionDisabled}
                  >
                    <span className="flex items-center gap-2">
                      <Icon icon="pen" /> Edit
                    </span>
                  </Button>
                </div>
                <div className="px-0 py-1 md:p-0">
                  <Button
                    to="overview/duplicate"
                    role="link"
                    variant="link"
                    className="justify-start px-4 py-3 text-gray-700 hover:bg-slate-100 hover:text-gray-700"
                    width="full"
                    onClick={handleMenuClose}
                    disabled={archivedActionDisabled}
                  >
                    <span className="flex items-center gap-2">
                      <Icon icon="duplicate" /> Duplicate
                    </span>
                  </Button>
                </div>
                <When truthy={canArchiveAsset}>
                  <div className="border-b px-0 py-1 md:p-0">
                    <Button
                      type="button"
                      variant="link"
                      data-test-id={
                        isArchived
                          ? "reinstateAssetButton"
                          : "archiveAssetButton"
                      }
                      className="justify-start px-4 py-3 text-gray-700 hover:bg-slate-100 hover:text-gray-700"
                      width="full"
                      disabled={
                        isArchived
                          ? reinstateDisabledReason || isArchiveSubmitting
                          : archiveDisabledReason || isArchiveSubmitting
                      }
                      onClick={() => {
                        // Submit imperatively so closing the popover (which
                        // unmounts this subtree) can't cancel an in-flight form
                        // submit. The fetcher request is dispatched first, then
                        // the menu closes. `void` — fire-and-forget; the fetcher
                        // tracks its own state.
                        void archiveFetcher.submit(
                          { intent: isArchived ? "reinstate" : "archive" },
                          { method: "post", action: `/assets/${asset.id}` }
                        );
                        handleMenuClose();
                      }}
                    >
                      <span className="flex items-center gap-2">
                        {isArchived ? (
                          <ArchiveRestoreIcon className="size-5" />
                        ) : (
                          <ArchiveIcon className="size-5" />
                        )}
                        {isArchived ? "Reinstate" : "Archive"}
                      </span>
                    </Button>
                  </div>
                </When>
                <When truthy={canDeleteAsset}>
                  <div
                    className="px-0 py-1 md:p-0"
                    aria-disabled={
                      assetIsCheckedOut || assetIsPartOfUnavailableKit
                    }
                  >
                    <DeleteAsset
                      asset={asset}
                      trigger={
                        <Button
                          type="button"
                          variant="link"
                          data-test-id="deleteAssetButton"
                          icon="trash"
                          className="justify-start rounded-sm px-4 py-3 text-sm font-semibold text-gray-700 data-[disabled]:pointer-events-none data-[disabled]:opacity-50 hover:bg-slate-100 hover:text-gray-700"
                          width="full"
                          disabled={
                            // Archived assets can still be permanently deleted
                            // (along with Reinstate, the only allowed actions).
                            assetIsCheckedOut || assetIsPartOfUnavailableKit
                          }
                        >
                          Delete
                        </Button>
                      }
                    />
                  </div>
                </When>
              </When>
              <When truthy={canReportProblem}>
                <div className="border-b px-0 py-1 md:p-0">
                  <Button
                    type="button"
                    role="button"
                    variant="link"
                    className="justify-start px-4 py-3 text-gray-700 hover:bg-slate-100 hover:text-gray-700"
                    width="full"
                    disabled={archivedActionDisabled}
                    onClick={() => {
                      handleMenuClose();
                      setOpenDialog("report-problem");
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <MessageSquareWarningIcon className="size-5" />
                      {PROBLEM_REPORT_LABELS.ACTION}
                    </span>
                  </Button>
                </div>
              </When>
              {/* Outside the update group: everyone who can open this menu
                  (custody-only members included) can close it on mobile and
                  sees why an action is disabled. */}
              <div className="border-t p-4 md:hidden md:p-0">
                <Button
                  type="button"
                  role="button"
                  variant="secondary"
                  className="flex items-center justify-center text-gray-700 hover:text-gray-700 "
                  width="full"
                  onClick={handleMenuClose}
                >
                  Close
                </Button>
              </div>
              {assetIsCheckedOut && (canUpdateAsset || canAssignCustody) ? (
                <div className=" border-t p-2 text-left text-xs">
                  Some actions are disabled due to the asset being checked out.
                </div>
              ) : null}
              {assetIsPartOfUnavailableKit &&
              (canUpdateAsset || canAssignCustody) ? (
                <div className=" border-t p-2 text-left text-xs">
                  Some actions are disabled due to the asset being part of a
                  kit.
                </div>
              ) : null}
            </div>
          </PopoverContent>
        </PopoverPortal>
      </Popover>

      <AlertDialog
        open={isShortfallPromptOpen}
        onOpenChange={(open) => {
          if (!open) setDismissedWarning(shortfallWarning);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {ARCHIVE_SHORTFALL_LABELS.TITLE}
            </AlertDialogTitle>
            <AlertDialogDescription>{shortfallWarning}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <div className="flex justify-center gap-2">
              <AlertDialogCancel asChild>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={isArchiveSubmitting}
                >
                  Cancel
                </Button>
              </AlertDialogCancel>
              <Button
                type="button"
                disabled={isArchiveSubmitting}
                onClick={() => {
                  void archiveFetcher.submit(
                    {
                      intent: "archive",
                      [CONFIRM_MODEL_SHORTFALL_FIELD]: "true",
                    },
                    { method: "post", action: `/assets/${asset.id}` }
                  );
                }}
              >
                {ARCHIVE_SHORTFALL_LABELS.CONFIRM}
              </Button>
            </div>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <When truthy={openDialog === "relink-qr"}>
        <RelinkQrCodeDialog
          key={asset.qrCodes[0]?.id || asset.id}
          open={openDialog === "relink-qr"}
          onClose={() => {
            setOpenDialog(null);
          }}
        />
      </When>
      <When truthy={openDialog === "set-reminder" && canSetReminder}>
        <SetOrEditReminderDialog
          action={`/assets/${asset.id}`}
          open={openDialog === "set-reminder"}
          onClose={() => {
            setOpenDialog(null);
          }}
        />
      </When>
      <When truthy={openDialog === "quantity-custody"}>
        {/* Max and sources come from the same loader summary the custody
            card's dialog reads, so both entry points agree. */}
        <QuantityCustodyDialog
          assetId={asset.id}
          unitOfMeasure={asset.unitOfMeasure}
          availableQuantity={custodySources.poolAvailable}
          sources={custodySources}
          open={openDialog === "quantity-custody"}
          onOpenChange={dialogOpenChange("quantity-custody")}
        />
      </When>
      <When truthy={openDialog === "report-problem" && canReportProblem}>
        <ReportProblemDialog
          assetId={asset.id}
          assetTitle={asset.title}
          open={openDialog === "report-problem"}
          onOpenChange={dialogOpenChange("report-problem")}
          returnFocusTo={visibleTrigger}
        />
      </When>
      <When
        truthy={openDialog === "take-out-of-service" && canTakeOutOfService}
      >
        <TakeOutOfServiceDialog
          assetId={asset.id}
          assetTitle={asset.title}
          open={openDialog === "take-out-of-service"}
          onOpenChange={dialogOpenChange("take-out-of-service")}
          returnFocusTo={visibleTrigger}
        />
      </When>
      <When
        truthy={openDialog === "put-back-in-service" && canTakeOutOfService}
      >
        <PutBackInServiceDialog
          assetId={asset.id}
          assetTitle={asset.title}
          open={openDialog === "put-back-in-service"}
          onOpenChange={dialogOpenChange("put-back-in-service")}
          returnFocusTo={visibleTrigger}
        />
      </When>
      <When truthy={openDialog === "adjust-quantity"}>
        <QuickAdjustDialog
          assetId={asset.id}
          unitOfMeasure={asset.unitOfMeasure}
          sources={custodySources}
          availableQuantity={
            (asset.quantity ?? 0) -
            (asset.custody?.reduce(
              (sum: number, c: { quantity?: number }) =>
                sum + (c.quantity ?? 0),
              0
            ) ?? 0)
          }
          open={openDialog === "adjust-quantity"}
          onOpenChange={dialogOpenChange("adjust-quantity")}
        />
      </When>
    </>
  );
};

const ActionsDropdown = () => {
  const isHydrated = useHydrated();

  if (!isHydrated)
    return (
      <Button variant="secondary" to="#" data-test-id="assetActionsButton">
        <span className="flex items-center gap-2">
          Actions <ChevronRight className="chev rotate-90" />
        </span>
      </Button>
    );

  return (
    <div className="actions-dropdown flex">
      <ConditionalActionsDropdown />
    </div>
  );
};

export default ActionsDropdown;
