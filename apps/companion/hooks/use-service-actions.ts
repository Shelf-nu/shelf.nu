/**
 * useServiceActions: taking an asset out of service and putting it back, for
 * the asset detail screen.
 *
 * Both actions tell other screens the asset changed (`markAssetChanged`, and
 * `markKitChanged` for the kit it belongs to, whose block follows its
 * members), after
 * a refusal too, and read the asset again behind the result: a refusal usually
 * means the asset changed elsewhere (the web, another phone), and the screen
 * must show the state the server's sentence describes.
 *
 * @see {@link file://./../app/(tabs)/assets/[id].tsx} the screen
 * @see {@link file://./use-service-actions.test.ts}
 */
import { useEffect, useRef, useState } from "react";
import { Alert, Platform } from "react-native";
import * as Haptics from "expo-haptics";
import {
  OUT_OF_SERVICE_ACTION_LABELS,
  PUT_BACK_IN_SERVICE_RESULT,
} from "@shelf/labels";
import { api } from "@/lib/api";
import { markAssetChanged } from "@/lib/asset-refresh";
import { markKitChanged } from "@/lib/kit-refresh";
import {
  putBackInServiceConfirmMessage,
  takeOutOfServiceResult,
} from "@/lib/out-of-service";
import {
  sendThenReload,
  withReloadNote,
  type ReloadResult,
} from "@/lib/refresh-on-refusal";
import {
  createSelectAfterDismiss,
  type SelectAfterDismiss,
} from "@/lib/select-after-dismiss";
import type { TakeOutOfServiceInput } from "@/components/asset-detail/take-out-of-service-sheet";

/** What the hook needs from the screen. */
type UseServiceActionsParams = {
  /** The asset on screen; the actions do nothing without one. */
  asset: {
    id: string;
    title: string;
    /** The kit the asset belongs to, told too: its block follows members. */
    kit?: { id: string } | null;
  } | null;
  currentOrg: { id: string } | null;
  /**
   * Reads the asset again without swapping the screen for an error state when
   * the read fails. Resolves `false` when that read failed, so an accepted
   * change still says it went through and that the screen is not current.
   */
  reloadAsset: () => Promise<ReloadResult>;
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
  /**
   * True from an accepted take-out until its result alert is shown. The
   * screen keeps the sheet mounted meanwhile, so it can report that it has
   * closed.
   */
  isTakeOutSheetClosing: boolean;
  /** Pass to the sheet's `onDismissed`: shows a held result alert. */
  onTakeOutSheetDismissed: () => void;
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
  const [isTakeOutSheetClosing, setIsTakeOutSheetClosing] = useState(false);

  // On iOS an alert presented while the page sheet is still animating away
  // can stall the UI or leave an invisible window that swallows taps (see
  // lib/select-after-dismiss.ts), so the result waits for the sheet to report
  // it has closed, with a fallback timer.
  const resultAfterClose = useRef<SelectAfterDismiss<{
    title: string;
    message: string;
  }> | null>(null);
  if (!resultAfterClose.current) {
    resultAfterClose.current = createSelectAfterDismiss({
      waitForDismiss: Platform.OS === "ios",
      deliver: (result) => {
        setIsTakeOutSheetClosing(false);
        Alert.alert(result.title, result.message);
      },
    });
  }
  // False once the screen is gone: a take-out or put-back whose reload
  // answers after that shows no result over another screen.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      resultAfterClose.current?.cancel();
    };
  }, []);

  // The take-out in flight. A second Confirm in the same tick, before the
  // sheet shows it is sending, shares its answer instead of sending another.
  const takeOutInFlight = useRef<Promise<string | null> | null>(null);

  const performTakeOutOfService = (
    input: TakeOutOfServiceInput
  ): Promise<string | null> => {
    if (takeOutInFlight.current) return takeOutInFlight.current;
    const sending = sendTakeOutOfService(input).finally(() => {
      takeOutInFlight.current = null;
    });
    takeOutInFlight.current = sending;
    return sending;
  };

  const sendTakeOutOfService = async (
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
    if (asset.kit) markKitChanged(asset.kit.id);
    if (err || !data) {
      await reloadAsset();
      return err ?? "Something went wrong.";
    }
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setIsTakeOutSheetClosing(true);
    setShowTakeOutSheet(false);
    // The result waits for the reload, so a failed reload adds to it that the
    // screen is not current. Held until the sheet has closed (iOS), delivered
    // at once elsewhere.
    const reloaded = await reloadAsset();
    if (!mounted.current) return null;
    resultAfterClose.current?.select(
      withReloadNote(
        takeOutOfServiceResult(data.modelReservationsShort),
        reloaded
      )
    );
    return null;
  };

  // Held while a put-back runs, so confirming it again from the More menu
  // sends nothing. A ref, since state cannot block a second tap in the same
  // tick.
  const putBackLock = useRef(false);

  const performPutBackInService = async () => {
    if (!currentOrg || !asset || putBackLock.current) return;
    putBackLock.current = true;
    setIsPuttingBack(true);
    let err: string | null;
    let reloadFailed = false;
    try {
      err = await sendThenReload({
        request: async () => {
          const response = await api.putBackInService(currentOrg.id, asset.id);
          markAssetChanged(asset.id);
          if (asset.kit) markKitChanged(asset.kit.id);
          return response;
        },
        reload: reloadAsset,
        onReloadFailed: () => {
          reloadFailed = true;
        },
        // A screen left while the put-back ran shows nothing over the next
        // one: no refusal, no error, no result.
        onRefused: (message) => {
          if (mounted.current) {
            Alert.alert("Couldn't put it back in service", message);
          }
        },
      });
    } catch {
      // A throw (a dropped connection) says nothing about the asset: tell the
      // member it did not go through, and leave the action to try again.
      if (mounted.current) {
        Alert.alert(
          "Couldn't put it back in service",
          "Something went wrong. Try again."
        );
      }
      return;
    } finally {
      // Released even if the request or the reload throws, so the action is
      // never left dead until the screen remounts.
      putBackLock.current = false;
      setIsPuttingBack(false);
    }
    if (err || !mounted.current) return;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    const result = withReloadNote(
      PUT_BACK_IN_SERVICE_RESULT,
      reloadFailed ? false : true
    );
    Alert.alert(result.title, result.message);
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
    isTakeOutSheetClosing,
    onTakeOutSheetDismissed: () => resultAfterClose.current?.dismissed(),
  };
}
