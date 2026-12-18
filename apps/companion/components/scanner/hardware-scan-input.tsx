/**
 * HardwareScanInput: the hidden field that receives scans from a hardware
 * scanner.
 *
 * Rugged Android handhelds and Bluetooth barcode scanners type each code as
 * keyboard input and press Enter. Several of them insert the text into the
 * focused field instead of sending key events, so a key listener is not
 * enough: this is a real, focused text field. It is invisible, never opens
 * the on-screen keyboard, and hands each code to the screen's own scan
 * handler, the same one the camera and the "Enter code" field use.
 *
 * Mount it outside the camera and the result card, so a paused camera or a
 * card on screen never unmounts it. While `active` is false (a sheet is open,
 * manual entry is open, the screen is not in front) it lets go of focus. Codes
 * already typed wait until the screen is active and `canScan` says yes.
 *
 * @see {@link file://./../../lib/hardware-scanner.ts}
 * @see {@link file://./scanner-screen.tsx}
 * @see {@link file://./../../app/(tabs)/audits/scan.tsx}
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AppState,
  Keyboard,
  StyleSheet,
  TextInput,
  type TextInputInstance,
} from "react-native";
import {
  createFocusKeeper,
  createHardwareScanQueue,
  takeCompleteScans,
} from "@/lib/hardware-scanner";

/**
 * How long a reclaim waits: long enough for a closing sheet or a returning
 * screen to finish its transition, short enough that the next trigger press
 * lands.
 */
const RECLAIM_DELAY_MS = 150;

type Props = {
  /** True while the screen wants hardware scans. */
  active: boolean;
  /**
   * True when the screen can take a scan now: no lookup holds its processing
   * lock and nothing the last scan started is still opening. Read on every
   * attempt, so it must read refs, not state.
   */
  canScan: () => boolean;
  /**
   * The screen's scan handler. The next code waits until the returned
   * promise settles.
   */
  onScan: (code: string) => unknown;
};

/**
 * Renders the hidden hardware scan field.
 *
 * @param props - See {@link Props}.
 * @returns A 1x1 invisible text field.
 */
export function HardwareScanInput({ active, canScan, onScan }: Props) {
  const inputRef = useRef<TextInputInstance>(null);
  // Written during render: a sheet that a scan opened turns `active` off in
  // the very next render, before any effect runs, and the queue must see it.
  const activeRef = useRef(active);
  activeRef.current = active;
  const latest = useRef({ canScan, onScan });
  useLayoutEffect(() => {
    latest.current = { canScan, onScan };
  }, [canScan, onScan]);
  /** Text typed after the last line break, waiting for the rest of its code. */
  const partialRef = useRef("");

  const [queue] = useState(() =>
    createHardwareScanQueue({
      submit: (code) => latest.current.onScan(code),
      canSubmit: () => activeRef.current && latest.current.canScan(),
    })
  );
  const [keeper] = useState(() =>
    createFocusKeeper({
      focus: () => {
        const input = inputRef.current;
        if (!input || input.isFocused()) return;
        // A keyboard left open by a field that just closed stays open when
        // focus moves here; this field never opens one of its own. Only
        // called while this field is not focused: dismiss blurs the focused
        // field, and that blur would schedule another reclaim.
        Keyboard.dismiss();
        input.focus();
      },
      blur: () => inputRef.current?.blur(),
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

  useEffect(() => {
    keeper.setActive(active);
    if (active) queue.wake();
  }, [active, queue, keeper]);

  useEffect(() => {
    // Back from the background, or another field's keyboard just closed:
    // the field may have lost focus without a blur reaching it.
    const appState = AppState.addEventListener("change", (next) => {
      if (next === "active") keeper.reclaim();
    });
    const keyboard = Keyboard.addListener("keyboardDidHide", keeper.reclaim);
    return () => {
      appState.remove();
      keyboard.remove();
      keeper.setActive(false);
      keeper.dispose();
      queue.dispose();
    };
  }, [keeper, queue]);

  return (
    <TextInput
      ref={inputRef}
      testID="hardware-scan-input"
      style={styles.hidden}
      // The scanner is the keyboard; the on-screen one must stay closed.
      showSoftInputOnFocus={false}
      // Enter submits and the field keeps focus for the next scan.
      submitBehavior="submit"
      onSubmitEditing={(event) => {
        queue.push(partialRef.current + event.nativeEvent.text);
        partialRef.current = "";
        inputRef.current?.clear();
      }}
      onChangeText={(text) => {
        const { scans, rest } = takeCompleteScans(partialRef.current + text);
        if (scans.length === 0) return;
        scans.forEach(queue.push);
        // The field is cleared, so the start of the next code is kept here
        // and put in front of what is typed after it.
        partialRef.current = rest;
        inputRef.current?.clear();
      }}
      onBlur={keeper.reclaim}
      autoCapitalize="none"
      autoCorrect={false}
      autoComplete="off"
      spellCheck={false}
      importantForAutofill="no"
      caretHidden
      contextMenuHidden
      disableFullscreenUI
      accessible={false}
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
