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
 * @see {@link file://./../../lib/hardware-scanner.ts}
 * @see {@link file://./scanner-screen.tsx}
 * @see {@link file://./../../app/(tabs)/audits/scan.tsx}
 * @see {@link file://./../quantity-input-sheet.tsx}
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AppState,
  Keyboard,
  Platform,
  StyleSheet,
  TextInput,
  type TextInputInstance,
} from "react-native";
import {
  createFocusKeeper,
  createHardwareScanQueue,
  createKeystrokeCollector,
  type HardwareScanQueue,
} from "@/lib/hardware-scanner";

/**
 * How long a reclaim waits: long enough for a closing sheet or a returning
 * screen to finish its transition, short enough that the next trigger press
 * lands.
 */
const RECLAIM_DELAY_MS = 150;

/**
 * The screen's hardware scan queue.
 *
 * @param active - True while the screen wants scans (focused, nothing in
 *   front of it). Waiting codes are sent when it turns true again.
 * @param canScan - True when the screen can take a scan now: no lookup holds
 *   its processing lock and nothing the last scan started is still opening.
 *   Read on every attempt, so it must read refs, not state.
 * @param onScan - The screen's scan handler. The next code waits until the
 *   returned promise settles.
 * @returns The queue: catchers `push` codes into it; `backlog` counts codes
 *   not looked up yet.
 */
export function useHardwareScanQueue({
  active,
  canScan,
  onScan,
}: {
  active: boolean;
  canScan: () => boolean;
  onScan: (code: string) => unknown;
}): HardwareScanQueue {
  const activeRef = useRef(active);
  const latest = useRef({ canScan, onScan });
  // Layout effects run before the screen paints and before any timer the
  // queue set, so a sheet a scan just opened is seen by the next attempt.
  useLayoutEffect(() => {
    activeRef.current = active;
    latest.current = { canScan, onScan };
  }, [active, canScan, onScan]);

  const [queue] = useState(() =>
    createHardwareScanQueue({
      submit: (code) => latest.current.onScan(code),
      canSubmit: () => activeRef.current && latest.current.canScan(),
    })
  );

  useEffect(() => {
    if (active) queue.wake();
  }, [active, queue]);

  useEffect(
    () => () => {
      activeRef.current = false;
      queue.dispose();
    },
    [queue]
  );

  return queue;
}

type CatcherProps = {
  /** True while this catcher should hold focus. */
  active: boolean;
  /** Receives each whole code the scanner typed. */
  onCode: (code: string) => void;
  /**
   * Any value; when it changes the catcher takes focus back (for moments the
   * focus may have moved without a blur reaching it, e.g. a sheet shown or a
   * result card cleared).
   */
  reclaimKey?: unknown;
  /**
   * Any value; when it changes, text typed so far is dropped (workspace or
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
 * blur, when the app comes back to the foreground, when another field's
 * keyboard closes and when `reclaimKey` changes. It never takes focus from a
 * field the user is typing in. When `active` turns false it lets go of focus,
 * so a key typed while another screen or sheet is in front does not land
 * here.
 *
 * @param props - See {@link CatcherProps}.
 * @returns A 1x1 invisible text field.
 */
export function HardwareScanCatcher({
  active,
  onCode,
  reclaimKey,
  resetKey,
  testID = "hardware-scan-catcher",
}: CatcherProps) {
  const inputRef = useRef<TextInputInstance>(null);
  const onCodeRef = useRef(onCode);
  useLayoutEffect(() => {
    onCodeRef.current = onCode;
  }, [onCode]);

  const [collector] = useState(() =>
    createKeystrokeCollector({
      onCode: (code) => onCodeRef.current(code),
      clearField: () => inputRef.current?.clear(),
    })
  );
  const [keeper] = useState(() =>
    createFocusKeeper({
      focus: () => {
        const input = inputRef.current;
        if (input && !input.isFocused()) input.focus();
      },
      blur: () => {
        const input = inputRef.current;
        if (input?.isFocused()) input.blur();
      },
      otherInputFocused: () => {
        const focused = TextInput.State.currentlyFocusedInput();
        return focused != null && focused !== inputRef.current;
      },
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
    // Keys stop arriving here: a code whose Enter already arrived goes on now
    // rather than after the settle time, so it is counted and kept.
    if (!holdsFocus) collector.flush();
    keeper.setActive(holdsFocus);
  }, [active, appActive, keeper, collector]);

  const seenResetKey = useRef(resetKey);
  useEffect(() => {
    if (Object.is(resetKey, seenResetKey.current)) return;
    seenResetKey.current = resetKey;
    collector.reset();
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
    let lastRelease = 0;
    const keyboardShow = Keyboard.addListener("keyboardDidShow", () => {
      if (Platform.OS !== "android") return;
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
        if (TextInput.State.currentlyFocusedInput() !== field) {
          keeper.reclaim();
          return;
        }
        field.blur();
        field.focus();
      }, RECLAIM_DELAY_MS);
    });
    return () => {
      appState.remove();
      keyboardHide.remove();
      keyboardShow.remove();
      keeper.setActive(false);
      keeper.dispose();
      collector.dispose();
    };
  }, [keeper, collector]);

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
      onSubmitEditing={collector.submit}
      onChangeText={collector.change}
      onBlur={keeper.reclaim}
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
