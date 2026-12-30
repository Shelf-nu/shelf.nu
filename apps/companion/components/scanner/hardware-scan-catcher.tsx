/**
 * Hardware scan catcher: the hidden field that receives scans from a hardware
 * scanner, and the queue that hands them to the screen's scan handler.
 *
 * Rugged Android handhelds and Bluetooth barcode scanners type each code as
 * keyboard input and press Enter. Several of them insert the text into the
 * focused field instead of sending key events, so a key listener is not
 * enough: the catcher is a real, focused text field. It is invisible, never
 * asks for the on-screen keyboard, and passes each whole code on.
 *
 * Each scan screen owns one queue ({@link useHardwareScanQueue}) and mounts
 * one catcher outside the camera and the result card, so a paused camera or a
 * card on screen never unmounts it. A sheet that a scan can open (the units
 * sheet, the audit count sheet) mounts its own catcher, because a sheet is a
 * separate native window and keys go to the field focused there. Both
 * catchers feed the same queue, so a trigger press while the sheet is open is
 * held until the screen can take it, instead of typing into the units field.
 *
 * Each screen also passes a touch signal from its root view: a blur right
 * after a touch is taken back, while a blur without one is keyboard or D-pad
 * navigation, and the field leaves that focus alone until the next touch.
 *
 * @see {@link file://./../../lib/hardware-scanner.ts}
 * @see {@link file://./scanner-screen.tsx}
 * @see {@link file://./../../app/(tabs)/audits/scan.tsx}
 * @see {@link file://./../quantity-input-sheet.tsx}
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  AppState,
  Keyboard,
  Platform,
  StyleSheet,
  TextInput,
  View,
  type TextInputInstance,
  type ViewProps,
} from "react-native";
import {
  createFocusKeeper,
  createHardwareScanQueue,
  createKeystrokeCollector,
  type HardwareScanQueue,
  type TouchSignal,
} from "@/lib/hardware-scanner";
import { clearSameCodeMemory, scanListTaps } from "@/lib/hardware-scan-gates";

/**
 * How long a reclaim waits: long enough for a closing sheet or a returning
 * screen to finish its transition, short enough that the next trigger press
 * lands.
 */
const RECLAIM_DELAY_MS = 150;

/** How often, and how long, closing Android's keyboard waits for a label. */
const RELEASE_CHECK_MS = 20;
const RELEASE_WAIT_MS = 1_000;

/** Whether the scan screen's hidden field may hold focus, for its lists. */
const ScanFieldActiveContext = createContext(false);

/**
 * The root view of a scan screen. `fieldActive` is true while the screen's
 * hidden field may hold focus; lists under it read it through
 * {@link useScanListTaps}.
 *
 * @param props - The view's props, and `fieldActive`.
 * @returns The view.
 */
export function ScanScreenRoot({
  fieldActive,
  ...viewProps
}: ViewProps & { fieldActive: boolean }) {
  return (
    <ScanFieldActiveContext.Provider value={fieldActive}>
      <View {...viewProps} />
    </ScanFieldActiveContext.Provider>
  );
}

/**
 * `keyboardShouldPersistTaps` for a list on a scan screen (see
 * `scanListTaps`). Outside a scan screen it is "never", the default.
 *
 * @returns The list's setting.
 */
export function useScanListTaps(): "always" | "never" {
  return scanListTaps(useContext(ScanFieldActiveContext));
}

/**
 * The screen's hardware scan queue.
 *
 * Owns what both scan screens share: codes are sent one at a time to
 * `onScan`, after clearing the camera's same-code memory (a scanner press is
 * deliberate); waiting codes are dropped when `scope` changes (workspace or
 * action) or the screen loses focus; and nothing is retried while `active`
 * is false, `wake` starts it again when it turns true.
 *
 * @param active - True while the screen wants scans (focused, nothing in
 *   front of it).
 * @param screenFocused - True while the screen is the one in front.
 * @param canScan - True when the screen can take a scan now: no lookup holds
 *   its processing lock and nothing the last scan started is still opening.
 *   Read on every attempt, so it must read refs, not state.
 * @param onScan - The screen's scan handler. The next code waits until the
 *   returned promise settles.
 * @param onCutScan - Shows that a label did not arrive whole and must be
 *   scanned again. The message must count as an error for `useRefusalHold`.
 * @param scope - Any value; when it changes, waiting codes are dropped.
 * @param sameCode - The screen's same-code memory and its cooldown cancel
 *   (`useScanCooldown`).
 * @returns The queue: catchers `push` codes into it; `backlog` counts codes
 *   not looked up yet.
 */
export function useHardwareScanQueue({
  active,
  screenFocused,
  canScan,
  onScan,
  onCutScan,
  scope,
  sameCode,
}: {
  active: boolean;
  screenFocused: boolean;
  canScan: () => boolean;
  onScan: (code: string) => unknown;
  onCutScan: () => void;
  scope: string;
  sameCode: { lastScanRef: { current: string }; cancel: () => void };
}): HardwareScanQueue {
  const activeRef = useRef(active);
  const latest = useRef({ canScan, onScan, onCutScan, sameCode });
  // Layout effects run before the screen paints and before any timer the
  // queue set, so a sheet a scan just opened is seen by the next attempt.
  useLayoutEffect(() => {
    activeRef.current = active;
    latest.current = { canScan, onScan, onCutScan, sameCode };
  }, [active, canScan, onScan, onCutScan, sameCode]);

  const [queue] = useState(() =>
    createHardwareScanQueue({
      submit: (code) => {
        const { sameCode: memory, onScan: scan } = latest.current;
        clearSameCodeMemory(memory.lastScanRef, memory.cancel);
        return scan(code);
      },
      showCut: () => latest.current.onCutScan(),
      canSubmit: () => latest.current.canScan(),
      isActive: () => activeRef.current,
    })
  );

  // A waiting code belongs to the workspace and action it was typed in, and
  // to the visit to this screen: it never runs after a switch or a return.
  useEffect(() => {
    queue.clear();
  }, [scope, queue]);
  // On leaving and on coming back: a code can still arrive just after leaving.
  useEffect(() => {
    queue.clear();
  }, [screenFocused, queue]);

  // After the clears above, so a return never starts an old code.
  useEffect(() => {
    if (active) queue.wake();
  }, [active, queue]);

  // React can run this cleanup and the effect again while the screen stays
  // (Strict Mode, a development reload): the queue starts again with it.
  useEffect(() => {
    queue.start();
    return () => queue.dispose();
  }, [queue]);

  return queue;
}

/** How long an error stays up before a waiting code may replace it. */
export const REFUSAL_READ_MS = 1_200;

/**
 * Tells when a scan's error has just come up. The next scan replaces the
 * message, and a waiting code would do so at once, before the operator could
 * read which item was refused.
 *
 * @param refusal - The error on screen, a new object for each one, or null.
 * @returns Reads whether the error came up less than `REFUSAL_READ_MS` ago.
 */
export function useRefusalHold(refusal: object | null): () => boolean {
  const heldUntil = useRef(0);
  // A layout effect: it runs before the queue considers the next code.
  useLayoutEffect(() => {
    heldUntil.current = refusal ? Date.now() + REFUSAL_READ_MS : 0;
  }, [refusal]);
  return useCallback(() => Date.now() < heldUntil.current, []);
}

type CatcherProps = {
  /** True while this catcher should hold focus. */
  active: boolean;
  /** Where each whole code goes (the screen's queue). */
  queue: HardwareScanQueue;
  /**
   * Touches on the screen around the catcher, so a blur after a touch is
   * told apart from keyboard navigation. Without one, every blur is taken
   * back.
   */
  touches?: TouchSignal;
  /**
   * Any value; when it changes the catcher takes focus back (for moments the
   * focus may have moved without a blur reaching it, e.g. a sheet shown or a
   * result card cleared).
   */
  reclaimKey?: unknown;
  /**
   * Any value; when it changes, a label being typed is refused (workspace or
   * action switch), so a code started before the switch never runs after it.
   */
  resetKey?: unknown;
  /** Test id, for e2e flows. */
  testID?: string;
};

/**
 * Renders the hidden field that catches hardware scans.
 *
 * While `active` and the app is in front, it keeps focus: on mount, after a
 * blur that follows a touch, when the app comes back to the foreground, when
 * another field's keyboard closes and when `reclaimKey` changes. A blur with
 * no touch is keyboard or D-pad navigation: the field leaves focus alone
 * until the next touch. It never takes focus from a field the user is typing
 * in. When `active` turns false it lets go of focus, so a key typed while
 * another screen or sheet is in front does not land here.
 *
 * @param props - See {@link CatcherProps}.
 * @returns A 1x1 invisible text field.
 */
export function HardwareScanCatcher({
  active,
  queue,
  touches,
  reclaimKey,
  resetKey,
  testID = "hardware-scan-catcher",
}: CatcherProps) {
  const inputRef = useRef<TextInputInstance>(null);
  const queueRef = useRef(queue);
  useLayoutEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  const [collector] = useState(() =>
    createKeystrokeCollector({
      onCode: (code, times) => queueRef.current.push(code, times),
      onCut: () => queueRef.current.pushCut(),
      clearField: () => inputRef.current?.clear(),
      keysFollowEnter: Platform.OS === "android",
    })
  );
  // A code still being typed or settling counts as waiting, so a submit or a
  // completed audit waits for it.
  useEffect(
    () => queue.registerSource(collector.holdsCode),
    [queue, collector]
  );
  const [keeper] = useState(() =>
    createFocusKeeper({
      // React Native focuses or blurs only when that changes something.
      focus: () => inputRef.current?.focus(),
      blur: () => inputRef.current?.blur(),
      // Any focused field, this one included: when it is this one, the
      // field needs nothing.
      otherInputFocused: () => TextInput.State.currentlyFocusedInput() != null,
      defer: (run) => {
        const timer = setTimeout(run, RECLAIM_DELAY_MS);
        return () => clearTimeout(timer);
      },
    })
  );

  // While the app is not in front the field lets go of focus. Android shows
  // the on-screen keyboard for a focused text field when its window comes
  // back from the background, whatever `showSoftInputOnFocus` says; with no
  // field focused at that moment there is nothing to show it for, and the
  // field takes focus back right after. Scan screens mount in the
  // foreground, and `AppState.currentState` can still read "unknown" or an
  // old value then, so this starts true and follows the change events.
  const [appActive, setAppActive] = useState(true);

  const holdsFocusRef = useRef(false);
  useEffect(() => {
    const holdsFocus = active && appActive;
    holdsFocusRef.current = holdsFocus;
    if (holdsFocus) collector.open();
    else collector.close();
    keeper.setActive(holdsFocus);
  }, [active, appActive, keeper, collector]);

  // Also runs on mount, where the collector is empty and this changes nothing.
  useEffect(() => {
    collector.cut();
  }, [resetKey, collector]);

  useEffect(() => {
    keeper.reclaim();
  }, [reclaimKey, keeper]);

  useEffect(() => {
    const appState = AppState.addEventListener("change", (next) => {
      setAppActive(next === "active");
    });
    // Another field's keyboard just closed: the field may have lost focus
    // without a blur reaching it.
    const keyboardHide = Keyboard.addListener(
      "keyboardDidHide",
      keeper.reclaim
    );
    // Android can still show the on-screen keyboard for this field: when the
    // window comes back from the background it shows it for whatever field
    // is focused ("forward navigation"), and on a slow device that lands
    // after the field took focus back. A blur hides it; the field then takes
    // focus back programmatically, which never asks for a keyboard. At most
    // once a second, so a keyboard that keeps coming back cannot loop.
    //
    // With "show on-screen keyboard while a physical keyboard is active" on,
    // the first key of each label shows it too. A blur then would cut that
    // label, so the release waits until the label is over. The field is then
    // without focus for `RECLAIM_DELAY_MS`: a label that starts in that time
    // is lost or refused. The wait ends after `RELEASE_WAIT_MS`: a label still
    // not over has no Enter or comes from a slow scanner. Letting go once a
    // label without an Enter is dropped could lose the next scan, so the
    // keyboard then stays open until the operator closes it. Keys land with
    // it open too.
    let lastRelease = 0;
    let waitForLabel: ReturnType<typeof setTimeout> | undefined;
    const releaseKeyboard = (shownAt: number) => {
      clearTimeout(waitForLabel);
      if (collector.holdsCode()) {
        if (Date.now() - shownAt >= RELEASE_WAIT_MS) return;
        waitForLabel = setTimeout(
          () => releaseKeyboard(shownAt),
          RELEASE_CHECK_MS
        );
        return;
      }
      const input = inputRef.current;
      const now = Date.now();
      if (!input?.isFocused() || now - lastRelease < 1_000) return;
      lastRelease = now;
      input.blur();
      // Android can give the field its focus back natively right after the
      // blur, without a new input connection: React Native then reports it
      // focused, the reclaim does nothing, and keys go nowhere. A blur and
      // focus from JS once things settle opens a fresh connection.
      setTimeout(() => {
        const field = inputRef.current;
        if (!field || !holdsFocusRef.current) return;
        // Another field took focus meanwhile (a tap on a units field): its
        // focus stays.
        const focused = TextInput.State.currentlyFocusedInput();
        if (focused != null && focused !== field) return;
        if (focused === field) field.blur();
        field.focus();
      }, RECLAIM_DELAY_MS);
    };
    const keyboardShow = Keyboard.addListener("keyboardDidShow", () => {
      if (Platform.OS === "android") releaseKeyboard(Date.now());
    });
    return () => {
      clearTimeout(waitForLabel);
      appState.remove();
      keyboardHide.remove();
      keyboardShow.remove();
      // A pending reclaim finds no field (refs are detached before this runs).
      // The screen's queue lives on when a sheet's catcher unmounts: a label
      // cut by that is refused there.
      collector.close();
    };
  }, [keeper, collector]);

  // A touch ends keyboard navigation: a parked field takes focus back.
  useEffect(() => touches?.subscribe(keeper.touched), [touches, keeper]);

  return (
    <TextInput
      ref={inputRef}
      testID={testID}
      style={styles.hidden}
      // The scanner is the keyboard: taking focus never opens the on-screen
      // one (Android `setShowSoftInputOnFocus`, iOS an empty input view).
      showSoftInputOnFocus={false}
      // Enter submits and the field keeps focus for the next scan.
      submitBehavior="submit"
      onSubmitEditing={(event) => collector.submit(event.timeStamp)}
      onChange={(event) =>
        collector.change(event.nativeEvent.text, event.timeStamp)
      }
      onBlur={() => {
        collector.cut();
        keeper.blurred(touches ? touches.recentlyTouched() : true);
      }}
      onFocus={(event) => {
        collector.focused(event.timeStamp);
        keeper.focused();
      }}
      autoCapitalize="none"
      autoCorrect={false}
      autoComplete="off"
      spellCheck={false}
      importantForAutofill="no"
      caretHidden
      contextMenuHidden
      disableFullscreenUI
      // Hidden from screen readers.
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
    />
  );
}

const styles = StyleSheet.create({
  hidden: {
    position: "absolute",
    top: 0,
    left: 0,
    width: 1,
    height: 1,
    opacity: 0,
    pointerEvents: "none",
  },
});
