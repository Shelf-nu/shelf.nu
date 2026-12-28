/**
 * Tests for keeping a focused form field above the keyboard: where the screen
 * scrolls when the space or the field changes, and when it stays put.
 *
 * Runs under `node --test`, rendering the hook in a plain React test tree.
 *
 * @see {@link file://./use-reveal-focused-field.ts}
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { act, createElement } from "react";
import type {
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  ScrollViewInstance,
} from "react-native";
import { create } from "react-test-renderer";

let useRevealFocusedField: typeof import("./use-reveal-focused-field").useRevealFocusedField;

before(async () => {
  ({ useRevealFocusedField } = await import("./use-reveal-focused-field"));
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

/** A layout event carrying only what the hook reads. */
const layout = (y: number, height: number) =>
  ({
    nativeEvent: { layout: { x: 0, y, width: 0, height } },
  }) as LayoutChangeEvent;

/** A scroll event carrying only what the hook reads. */
const scrolledTo = (y: number) =>
  ({
    nativeEvent: { contentOffset: { x: 0, y } },
  }) as NativeSyntheticEvent<NativeScrollEvent>;

/**
 * Renders the hook for a 300-point field starting 100 points down a
 * 600-point tall scroll area, and records every scroll it asks for.
 */
function renderForm() {
  let form!: ReturnType<typeof useRevealFocusedField>;
  function Probe() {
    form = useRevealFocusedField();
    return null;
  }
  act(() => {
    create(createElement(Probe));
  });
  const scrolls: number[] = [];
  form.scrollViewProps.ref.current = {
    scrollTo: ({ y }: { y: number }) => {
      scrolls.push(y);
      form.scrollViewProps.onScroll(scrolledTo(y));
    },
  } as unknown as ScrollViewInstance;
  form.scrollViewProps.onLayout(layout(0, 600));
  form.fieldProps.onLayout(layout(100, 300));
  return { form, scrolls };
}

describe("a focused form field", () => {
  it("scrolls its end back into view when the keyboard takes the space", () => {
    const { form, scrolls } = renderForm();
    form.inputProps.onFocus();
    form.scrollViewProps.onLayout(layout(0, 350));
    // The field ends at 400, plus 8 points of air, in 350 points of space.
    assert.deepEqual(scrolls, [58]);
  });

  it("does not scroll while the whole field still fits above the keyboard", () => {
    const { form, scrolls } = renderForm();
    form.inputProps.onFocus();
    form.scrollViewProps.onLayout(layout(0, 420));
    assert.deepEqual(scrolls, []);
    // One line more and it no longer fits.
    form.fieldProps.onLayout(layout(100, 320));
    assert.deepEqual(scrolls, [8]);
  });

  it("follows the field when a line appears under it", () => {
    const { form, scrolls } = renderForm();
    form.inputProps.onFocus();
    form.scrollViewProps.onLayout(layout(0, 350));
    form.fieldProps.onLayout(layout(100, 320));
    assert.deepEqual(scrolls, [58, 78]);
  });

  it("brings the field back when the user had scrolled past its start", () => {
    const { form, scrolls } = renderForm();
    form.scrollViewProps.onLayout(layout(0, 350));
    form.scrollViewProps.onScroll(scrolledTo(200));
    assert.deepEqual(scrolls, []);
    form.inputProps.onFocus();
    assert.deepEqual(scrolls, [58]);
  });

  it("stays put once the field loses focus", () => {
    const { form, scrolls } = renderForm();
    form.inputProps.onFocus();
    form.inputProps.onBlur();
    form.scrollViewProps.onLayout(layout(0, 350));
    assert.deepEqual(scrolls, []);
  });
});
