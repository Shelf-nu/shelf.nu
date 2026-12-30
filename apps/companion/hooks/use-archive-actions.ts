/**
 * useArchiveActions: archiving an asset and reinstating it, for the asset
 * detail screen.
 *
 * Both ask first, send once, and show the new state from the server's answer
 * before the quiet reload behind it. A member can switch workspace, leave the
 * screen, or open another asset on it while a request runs, so every step
 * that touches the screen checks that it still shows the same asset in the
 * same workspace (`captureRequestScope`). A failure is told wherever the
 * member is by then, naming the asset. The server's answer is told only while
 * their account is signed in; a request that was never sent is always told.
 *
 * @see {@link file://./../lib/asset-archive.ts} the rules and the request flow
 * @see {@link file://./../app/(tabs)/assets/[id].tsx} the screen
 * @see {@link file://./use-archive-actions.test.ts}
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import { useFocusEffect } from "expo-router";
import * as Haptics from "expo-haptics";
import {
  ARCHIVE_EFFECT,
  ARCHIVE_SHORTFALL_LABELS,
  isOutOfService,
} from "@shelf/labels";
import { accountGeneration, api, type AssetDetail } from "@/lib/api";
import { whenInForeground } from "@/lib/foreground";
import {
  archiveBlockedReason,
  captureRequestScope,
  failureTitle,
  landArchiveChange,
  OTHER_CHANGE_RUNNING_MESSAGE,
  runArchive,
  runReinstate,
  type ArchiveChangeResult,
  type RequestScope,
} from "@/lib/asset-archive";
import { reinstateConfirmMessage } from "@/lib/out-of-service";
import { isQuantityTracked } from "@/lib/quantity-format";
import type { ReloadResult } from "@/lib/refresh-on-refusal";
import { alertSavedButNotRefreshed } from "@/lib/saved-notice";

/** What the hook needs from the screen. */
type UseArchiveActionsParams = {
  /** The asset id in the screen's route, which changes before `asset` does. */
  assetId: string;
  /** The asset on screen; the actions do nothing without one. */
  asset: AssetDetail | null;
  setAsset: React.Dispatch<React.SetStateAction<AssetDetail | null>>;
  currentOrg: { id: string } | null;
  /**
   * Reads the asset again without swapping the screen for an error state when
   * the read fails. Resolves `false` when that read failed.
   */
  reloadAsset: () => Promise<ReloadResult>;
  /** Shows the action row as busy while an archive runs. */
  setIsActionLoading: (loading: boolean) => void;
};

type UseArchiveActionsReturn = {
  /** True while a reinstate request runs. */
  isReinstating: boolean;
  /** Says why the asset cannot be archived, or asks to confirm and archives. */
  handleArchive: () => void;
  /** Asks to confirm, then makes the archived asset active again. */
  handleReinstate: () => void;
};

/**
 * Shows an alert about the server's answer once the app is on screen, unless
 * the account that asked is no longer signed in: the alert names an asset, and
 * can name bookings, of that account's workspace. A sign-out counts too, since
 * the next person may be the one looking at the phone.
 *
 * @param account - the account generation the request started in
 * @param show - opens the alert
 */
function showAnswer(account: number, show: () => void): void {
  void whenInForeground().then(() => {
    if (accountGeneration.current() === account) show();
  });
}

/** Shows the server's model-reservation warning; resolves the choice. */
function confirmArchiveAnyway(message: string): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      ARCHIVE_SHORTFALL_LABELS.TITLE,
      message,
      [
        { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
        {
          text: ARCHIVE_SHORTFALL_LABELS.CONFIRM,
          onPress: () => resolve(true),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) }
    );
  });
}

/**
 * Wires the asset screen's Archive and Reinstate.
 *
 * @param params - The asset, the workspace and the quiet reload
 * @returns Both actions, and whether a reinstate is running
 */
export function useArchiveActions({
  assetId,
  asset,
  setAsset,
  currentOrg,
  reloadAsset,
  setIsActionLoading,
}: UseArchiveActionsParams): UseArchiveActionsReturn {
  const [isReinstating, setIsReinstating] = useState(false);

  // What the screen shows now, read after an await: a request's own closure
  // still holds the workspace and asset it started on.
  const shownScope = useRef<RequestScope>({
    workspaceId: currentOrg?.id,
    assetId,
  });
  shownScope.current = { workspaceId: currentOrg?.id, assetId };

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // False while another screen or tab covers this one.
  const focused = useRef(true);
  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      return () => {
        focused.current = false;
      };
    }, [])
  );

  /**
   * Captures the screen as a confirm opens. The check it returns is false once
   * the screen moved or is gone. Null when the screen already shows something
   * else than `asset`: the iOS action sheet keeps the handlers of the render
   * that opened it, and a deep link can move the screen behind it.
   */
  const captureScreen = () => {
    const shown = shownScope.current;
    if (asset?.id !== shown.assetId || currentOrg?.id !== shown.workspaceId) {
      return null;
    }
    const sameScope = captureRequestScope(() => shownScope.current);
    return () => mounted.current && sameScope();
  };

  // The asset a request is running for. Held until the server answers, so a
  // second confirm in the same tick sends nothing. Free again before the
  // reload that follows: the screen already shows the new state, and its
  // button must work. A ref, since state waits for a render.
  const inFlight = useRef<string | null>(null);

  /**
   * Whether a request is still running. The screen can show another asset by
   * then, and its busy state does not say why this action does nothing, so
   * that case is told.
   */
  const isBusy = (action: "archive" | "reinstate", target: AssetDetail) => {
    if (inFlight.current === null) return false;
    if (inFlight.current !== target.id) {
      Alert.alert(
        `Couldn't ${action} "${target.title}"`,
        OTHER_CHANGE_RUNNING_MESSAGE
      );
    }
    return true;
  };

  /** Lands how a request ended on the screen; see `landArchiveChange`. */
  const land = (
    result: ArchiveChangeResult,
    options: {
      changed: AssetDetail;
      /** The account generation the request started in. */
      account: number;
      isStillHere: () => boolean;
      action: "archive" | "reinstate";
      /** News the screen does not show, told as soon as the server answers. */
      note?: { title: string; message: string } | null;
    }
  ) =>
    landArchiveChange(result, {
      assetId: options.changed.id,
      kitId: options.changed.kit?.id ?? null,
      isStillHere: options.isStillHere,
      showFailure: (failure) => {
        const show = () =>
          Alert.alert(
            failureTitle(failure, options.action, options.changed.title),
            failure.message
          );
        // Not the server's answer, but the reason nothing was sent. An expired
        // session is one, and it signs the member out before this runs.
        if (failure.notSent) void whenInForeground().then(show);
        else showAnswer(options.account, show);
      },
      onAccepted: () => {
        const { note } = options;
        if (!note) return;
        showAnswer(options.account, () =>
          Alert.alert(note.title, note.message)
        );
      },
      apply: (archivedAt) =>
        setAsset((current) =>
          current?.id === options.changed.id
            ? { ...current, archivedAt }
            : current
        ),
      refetch: reloadAsset,
      onChanged: (reloaded) => {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        // One alert at a time: on Android a second one replaces the first
        // unread. The note says the change was saved, and the screen shows it.
        if (reloaded === false && !options.note) {
          showAnswer(options.account, alertSavedButNotRefreshed);
        }
      },
    });

  const performArchive = async (isStillHere: () => boolean) => {
    if (!currentOrg || !asset || isBusy("archive", asset)) return;
    const account = accountGeneration.current();
    inFlight.current = asset.id;
    setIsActionLoading(true);
    try {
      const outcome = await runArchive({
        send: (confirmModelShortfall) =>
          api.archiveAsset(currentOrg.id, asset.id, { confirmModelShortfall }),
        confirmShortfall: confirmArchiveAnyway,
        whenInForeground,
        // The shortfall prompt does not name the asset, so it never opens
        // over another screen. It names bookings of the account that asked, so
        // after a sign-out it is not shown either.
        mustNotAsk: () =>
          !focused.current || accountGeneration.current() !== account,
        isStillHere,
      }).finally(() => {
        inFlight.current = null;
      });
      await land(
        outcome.kind === "archived"
          ? { kind: "changed", archivedAt: outcome.data.asset.archivedAt }
          : outcome,
        {
          changed: asset,
          account,
          isStillHere,
          action: "archive",
          // The archived badge and notice say the rest; a draft booking still
          // holding the asset is news the screen does not show.
          note:
            outcome.kind === "archived" && outcome.data.draftBookingCount > 0
              ? {
                  title: `"${asset.title}" archived`,
                  message: outcome.data.message,
                }
              : null,
        }
      );
    } finally {
      setIsActionLoading(false);
    }
  };

  // Same action as the web asset page's Archive. The web archives on one
  // click; the phone confirms first, because an action sheet is easy to
  // mis-tap. A blocked asset gets the reason instead of the confirm.
  const handleArchive = () => {
    if (!asset) return;
    const isStillHere = captureScreen();
    if (!isStillHere || isBusy("archive", asset)) return;
    const blocked = archiveBlockedReason(asset, isQuantityTracked(asset));
    if (blocked) {
      Alert.alert("Can't archive this asset", blocked);
      // The reason comes from the asset on screen, which can be behind the
      // server: releasing its kit does not mark the asset changed. Once this
      // has loaded, a tap reads the current state.
      void reloadAsset();
      return;
    }
    Alert.alert(
      "Archive asset?",
      `"${asset.title}" ${ARCHIVE_EFFECT} You can reinstate it any time.`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Archive", onPress: () => void performArchive(isStillHere) },
      ]
    );
  };

  const performReinstate = async (isStillHere: () => boolean) => {
    if (!currentOrg || !asset || isBusy("reinstate", asset)) return;
    const account = accountGeneration.current();
    inFlight.current = asset.id;
    setIsReinstating(true);
    try {
      const result = await runReinstate({
        send: () => api.reinstateAsset(currentOrg.id, asset.id),
        isStillHere,
      }).finally(() => {
        inFlight.current = null;
      });
      await land(result, {
        changed: asset,
        account,
        isStillHere,
        action: "reinstate",
      });
    } finally {
      setIsReinstating(false);
    }
  };

  // Same action as the web asset page's "Reinstate", behind a confirm because
  // it makes the asset active again for everyone in the workspace. It leaves
  // an out-of-service asset out of service, and the confirm says so.
  const handleReinstate = () => {
    if (!asset) return;
    const isStillHere = captureScreen();
    if (!isStillHere || isBusy("reinstate", asset)) return;
    Alert.alert(
      "Reinstate asset?",
      reinstateConfirmMessage({
        title: asset.title,
        outOfService: isOutOfService(asset),
        availableToBook: asset.availableToBook,
      }),
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Reinstate",
          onPress: () => void performReinstate(isStillHere),
        },
      ]
    );
  };

  return { isReinstating, handleArchive, handleReinstate };
}
