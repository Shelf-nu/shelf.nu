/**
 * useKeyboardVisible: whether the on-screen keyboard is up.
 *
 * For layout that should change while the keyboard is showing, such as a
 * bottom bar dropping the padding that otherwise clears the home indicator.
 */
import { useEffect, useState } from "react";
import { Keyboard, Platform } from "react-native";

/**
 * Tracks the on-screen keyboard.
 *
 * iOS reports the keyboard before it moves (`keyboardWillShow`), so the layout
 * changes along with it. Android only reports it afterwards.
 *
 * @returns True while the keyboard is showing
 */
export function useKeyboardVisible(): boolean {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const showEvent =
      Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
    const hideEvent =
      Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";
    const show = Keyboard.addListener(showEvent, () => setVisible(true));
    const hide = Keyboard.addListener(hideEvent, () => setVisible(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  return visible;
}
