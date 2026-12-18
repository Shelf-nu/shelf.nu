/**
 * useServiceActions: taking an asset out of service and putting it back, for
 * the asset detail screen.
 *
 * Both actions tell other screens the asset changed (`markAssetChanged`), after
 * a refusal too, and read the asset again behind the result: a refusal usually
 * means the asset changed elsewhere (the web, another phone), and the screen
 * must show the state the server's sentence describes.
 *
 * @see {@link file://./../app/(tabs)/assets/[id].tsx} the screen
 * @see {@link file://./use-service-actions.test.ts}
 */
import { useState } from "react";
import { Alert } from "react-native";
import * as Haptics from "expo-haptics";
import {
  OUT_OF_SERVICE_ACTION_LABELS,
  PUT_BACK_IN_SERVICE_RESULT,
} from "@shelf/labels";
import { api } from "@/lib/api";
import { markAssetChanged } from "@/lib/asset-refresh";
import {
  putBackInServiceConfirmMessage,
  takeOutOfServiceResult,
} from "@/lib/out-of-service";
import { sendThenReload } from "@/lib/refresh-on-refusal";
import type { TakeOutOfServiceInput } from "@/components/asset-detail/take-out-of-service-sheet";

/** What the hook needs from the screen. */
type UseServiceActionsParams = {
  /** The asset on screen; the actions do nothing without one. */
  asset: { id: string; title: string } | null;
  currentOrg: { id: string } | null;
  /**
   * Reads the asset again without swapping the screen for an error state when
   * the read fails.
   */
  reloadAsset: () => Promise<void>;
};

/** The take-out sheet's state and both actions. */
type UseServiceActionsReturn = {
  showTakeOutSheet: boolean;
  setShowTakeOutSheet: (show: boolean) => void;
  /** True while a put-back request runs. */
  isPuttingBack: boolean;
  /**
   * Sends the take-out from the sheet, which stays open while it runs. On
   * success the sheet closes and the result says what the take-out left
   * short. A refusal (400, or 409 when it is already out of service) goes back
   * to the sheet, which shows the server's sentence while the screen behind it
   * shows the asset as it now is.
   *
   * @param input - The reason and the optional expected-back date
   * @returns The server's refusal, or null once accepted
   */
  performTakeOutOfService: (
    input: TakeOutOfServiceInput
  ) => Promise<string | null>;
  /** Asks to confirm, then puts the asset back in service. */
  handlePutBackInService: () => void;
};

/**
 * Wires the asset screen's out-of-service actions.
 *
 * @param params - The asset, the workspace and the quiet reload
 * @returns The take-out sheet's state and both actions
 */
export function useServiceActions({
  asset,
  currentOrg,
  reloadAsset,
}: UseServiceActionsParams): UseServiceActionsReturn {
  const [showTakeOutSheet, setShowTakeOutSheet] = useState(false);
  const [isPuttingBack, setIsPuttingBack] = useState(false);

  const performTakeOutOfService = async (
    input: TakeOutOfServiceInput
  ): Promise<string | null> => {
    if (!currentOrg || !asset) return "Something went wrong.";
    const { data, error: err } = await api.takeOutOfService(currentOrg.id, {
      assetId: asset.id,
      reason: input.reason,
      until: input.until,
    });
    // The list skips refetches while its rows are fresh, so it is told the
    // asset changed, after a refusal too.
    markAssetChanged(asset.id);
    if (err || !data) {
      await reloadAsset();
      return err ?? "Something went wrong.";
    }
    setShowTakeOutSheet(false);
    await reloadAsset();
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    const result = takeOutOfServiceResult(data.modelReservationsShort);
    Alert.alert(result.title, result.message);
    return null;
  };

  const performPutBackInService = async () => {
    if (!currentOrg || !asset) return;
    setIsPuttingBack(true);
    const err = await sendThenReload({
      request: async () => {
        const response = await api.putBackInService(currentOrg.id, asset.id);
        markAssetChanged(asset.id);
        return response;
      },
      reload: reloadAsset,
      onRefused: (message) =>
        Alert.alert("Couldn't put it back in service", message),
    });
    setIsPuttingBack(false);
    if (err) return;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    Alert.alert(
      PUT_BACK_IN_SERVICE_RESULT.title,
      PUT_BACK_IN_SERVICE_RESULT.message
    );
  };

  // Same action as the web asset page's "Put back in service", behind a
  // confirm. A refusal (409 when it is already in service) reads the asset
  // again, so the card goes away when someone else already put it back.
  const handlePutBackInService = () => {
    if (!asset) return;
    Alert.alert(
      `${OUT_OF_SERVICE_ACTION_LABELS.PUT_BACK}?`,
      putBackInServiceConfirmMessage(asset.title),
      [
        { text: "Cancel", style: "cancel" },
        {
          text: OUT_OF_SERVICE_ACTION_LABELS.PUT_BACK,
          onPress: () => void performPutBackInService(),
        },
      ]
    );
  };

  return {
    showTakeOutSheet,
    setShowTakeOutSheet,
    isPuttingBack,
    performTakeOutOfService,
    handlePutBackInService,
  };
}
