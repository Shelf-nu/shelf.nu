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
 * manual entry is open, the screen is not in front) it lets go of focus and
 * holds any code already typed until it is active again.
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
export function HardwareScanInput({ active, onScan }: Props) {
  const inputRef = useRef<TextInputInstance>(null);
  const onScanRef = useRef(onScan);
  useLayoutEffect(() => {
    onScanRef.current = onScan;
  }, [onScan]);

  const [queue] = useState(() =>
    createHardwareScanQueue({ submit: (code) => onScanRef.current(code) })
  );
  const [keeper] = useState(() =>
    createFocusKeeper({
      focus: () => inputRef.current?.focus(),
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
    queue.setReady(active);
    keeper.setActive(active);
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
    };
  }, [keeper]);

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
        queue.push(event.nativeEvent.text);
        inputRef.current?.clear();
      }}
      onChangeText={(text) => {
        const { scans } = takeCompleteScans(text);
        if (scans.length === 0) return;
        scans.forEach(queue.push);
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
