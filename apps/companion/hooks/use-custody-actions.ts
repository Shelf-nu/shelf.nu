import { useState } from "react";
import { Alert } from "react-native";
import * as Haptics from "expo-haptics";
import { api, type AssetDetail, type TeamMember } from "@/lib/api";
import { useSheetSubmit } from "@/hooks/use-sheet-submit";
import {
  SAVED_BUT_NOT_REFRESHED,
  sendThenReload,
  throwingWhenNotReloaded,
  type ReloadResult,
} from "@/lib/refresh-on-refusal";
import { markAssetChanged } from "@/lib/asset-refresh";

interface UseCustodyActionsParams {
  asset: AssetDetail | null;
  currentOrg: { id: string } | null;
  /**
   * Reloads the asset without swapping the screen for an error state when the
   * reload fails. Runs after an assign whether the server accepted or refused
   * it: a refusal usually means the asset changed elsewhere (taken out of
   * service on the web, given to someone else), and the screen must show that.
   * Also the reload after a release and after a quantity sheet's change.
   * Resolves `false` when the reload failed, so an accepted change can still
   * be confirmed to the member (see `ReloadResult`).
   */
  reloadAsset: () => Promise<ReloadResult>;
  /**
   * The member may only take custody for themselves
   * (`access.custody.assign === "self"`), so the confirm says "Take" rather
   * than naming a custodian to assign to.
   */
  isSelfService?: boolean;
}

interface UseCustodyActionsReturn {
  isActionLoading: boolean;
  setIsActionLoading: React.Dispatch<React.SetStateAction<boolean>>;
  handleAssignCustody: (member: TeamMember) => void;
  handleReleaseCustody: () => void;
  /**
   * Assign `quantity` units of a QUANTITY_TRACKED asset to `member`.
   * No Alert confirm step: the QuantityInputSheet's explicit submit IS the
   * confirmation (a second Alert would be double-confirmation).
   *
   * The request runs with the sheet still open. `closeSheet` runs only once
   * the server accepts the assignment, so a refusal leaves the entered
   * quantity on screen.
   */
  performAssignQuantity: (
    member: TeamMember,
    quantity: number,
    closeSheet: () => void,
    /**
     * Where the units come from, for a pool placed at two or more locations:
     * a location id, or `null` for the unplaced units. Leave it out and the
     * server records its own default.
     */
    locationId?: string | null
  ) => Promise<void>;
  /**
   * Release `quantity` units of a QUANTITY_TRACKED asset from the custodian
   * identified by `custodianId` (team-member id). Confirmed by the sheet, and
   * closes it only once accepted, same as `performAssignQuantity`.
   *
   * `consumed` records how many of those units were used up rather than
   * handed back. Pass `undefined` and the server derives the outcome from the
   * asset's consumptionType.
   */
  performReleaseQuantity: (
    custodianId: string,
    quantity: number,
    consumed: number | undefined,
    closeSheet: () => void,
    /**
     * Release only the units taken from this source: a location id, `null`
     * for the unplaced units, or `"unrecorded"`. Leave it out and the server
     * draws the holder's rows in its fixed order.
     */
    locationId?: string | null
  ) => Promise<void>;
}

export function useCustodyActions({
  asset,
  currentOrg,
  reloadAsset,
  isSelfService = false,
}: UseCustodyActionsParams): UseCustodyActionsReturn {
  const [isActionLoading, setIsActionLoading] = useState(false);

  // An accepted change whose reload failed: the change went through, the
  // screen still shows the old state.
  const tellSavedButNotRefreshed = () =>
    Alert.alert(SAVED_BUT_NOT_REFRESHED.title, SAVED_BUT_NOT_REFRESHED.message);

  const performAssign = async (custodianId: string) => {
    if (!currentOrg || !asset) return;
    setIsActionLoading(true);
    try {
      const err = await sendThenReload({
        request: async () => {
          const response = await api.assignCustody(
            currentOrg.id,
            asset.id,
            custodianId
          );
          // Marked before the quiet reload: if that reload fails, the next
          // focus of this screen (and the list) still reads the asset again.
          markAssetChanged(asset.id);
          return response;
        },
        reload: reloadAsset,
        onRefused: (message) => Alert.alert("Error", message),
        onReloadFailed: tellSavedButNotRefreshed,
      });
      if (!err) Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch {
      Alert.alert("Error", "Something went wrong");
    } finally {
      setIsActionLoading(false);
    }
  };

  const handleAssignCustody = (member: TeamMember) => {
    const displayName = member.user
      ? [member.user.firstName, member.user.lastName]
          .filter(Boolean)
          .join(" ") || member.name
      : member.name;

    Alert.alert(
      isSelfService ? "Take Custody" : "Assign Custody",
      isSelfService
        ? `Take custody of "${asset?.title}"?`
        : `Assign "${asset?.title}" to ${displayName}?`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: isSelfService ? "Take" : "Assign",
          onPress: () => performAssign(member.id),
        },
      ]
    );
  };

  const performRelease = async () => {
    if (!currentOrg || !asset) return;
    setIsActionLoading(true);
    try {
      const { error: err } = await api.releaseCustody(currentOrg.id, asset.id);
      if (err) Alert.alert("Error", err);
      else {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        // Quiet: a failed reload keeps the asset on screen and says the
        // release went through, rather than swapping in the error view.
        if ((await reloadAsset()) === false) tellSavedButNotRefreshed();
      }
    } catch {
      Alert.alert("Error", "Something went wrong");
    } finally {
      setIsActionLoading(false);
    }
  };

  const handleReleaseCustody = () => {
    if (!asset?.custody) return;
    Alert.alert(
      "Release Custody",
      `Release "${asset.title}" from ${asset.custody.custodian.name}?`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Release", style: "destructive", onPress: performRelease },
      ]
    );
  };

  // ── Quantity-custody actions (QUANTITY_TRACKED assets only) ──────────
  // The QuantityInputSheet's explicit submit replaces the Alert confirm step
  // (the sheet already shows amount + custodian + unit). The request runs with
  // the sheet still open, and the sheet closes only once the server accepts;
  // the quiet reload then refreshes quantityBreakdown, custodyList, and status
  // in one shot.
  const submitFromSheet = useSheetSubmit({
    // A failed reload throws, so the sheet says the change was saved.
    refresh: throwingWhenNotReloaded(reloadAsset),
    setSubmitting: setIsActionLoading,
  });

  const performAssignQuantity = async (
    member: TeamMember,
    quantity: number,
    closeSheet: () => void,
    locationId?: string | null
  ) => {
    if (!currentOrg || !asset) return;
    const orgId = currentOrg.id;
    const assetId = asset.id;
    await submitFromSheet(
      () =>
        api.assignQuantityCustody(
          orgId,
          assetId,
          member.id,
          quantity,
          undefined,
          locationId
        ),
      closeSheet
    );
  };

  const performReleaseQuantity = async (
    custodianId: string,
    quantity: number,
    consumed: number | undefined,
    closeSheet: () => void,
    locationId?: string | null
  ) => {
    if (!currentOrg || !asset) return;
    const orgId = currentOrg.id;
    const assetId = asset.id;
    await submitFromSheet(
      () =>
        api.releaseQuantityCustody(orgId, assetId, custodianId, quantity, {
          consumed,
          locationId,
        }),
      closeSheet
    );
  };

  return {
    isActionLoading,
    setIsActionLoading,
    handleAssignCustody,
    handleReleaseCustody,
    performAssignQuantity,
    performReleaseQuantity,
  };
}
