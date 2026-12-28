/**
 * useRevealFocusedField: keeps a form field in view while the user types in
 * it, together with the lines under it (a character counter, an error).
 *
 * For a tall field on a form that has a bar under its ScrollView. Opening the
 * keyboard shrinks the scroll area but does not move its content, so the end
 * of the field and its counter would sit behind the bar.
 */
import { useRef } from "react";
import type {
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  ScrollViewInstance,
} from "react-native";

/** Space left between the end of the field and the edge of the scroll area. */
const GAP = 8;

/**
 * When the field takes focus, and whenever the scroll area or the field changes
 * size while it has focus, checks that the whole field is in view. If part of
 * it is not, scrolls the end of the field to the bottom of the visible area.
 *
 * The field's wrapper must be a direct child of the ScrollView's content.
 *
 * @returns Props to spread on the ScrollView, the field's wrapper and its input
 */
export function useRevealFocusedField() {
  const scrollRef = useRef<ScrollViewInstance>(null);
  const isFocused = useRef(false);
  const view = useRef({ offset: 0, height: 0 });
  const field = useRef({ start: 0, end: 0 });

  const reveal = () => {
    const { offset, height } = view.current;
    const { start, end } = field.current;
    const isInView = offset <= start && end + GAP <= offset + height;
    if (!isFocused.current || isInView) return;
    scrollRef.current?.scrollTo({ y: Math.max(0, end + GAP - height) });
  };

  return {
    scrollViewProps: {
      ref: scrollRef,
      onLayout: (event: LayoutChangeEvent) => {
        view.current.height = event.nativeEvent.layout.height;
        reveal();
      },
      onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
        view.current.offset = event.nativeEvent.contentOffset.y;
      },
      scrollEventThrottle: 16,
    },
    fieldProps: {
      onLayout: (event: LayoutChangeEvent) => {
        const { y, height } = event.nativeEvent.layout;
        field.current = { start: y, end: y + height };
        reveal();
      },
    },
    inputProps: {
      onFocus: () => {
        isFocused.current = true;
        reveal();
      },
      onBlur: () => {
        isFocused.current = false;
      },
    },
  };
}
