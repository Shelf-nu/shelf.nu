/**
 * Keeps what floats at the bottom of the window from covering each other: the
 * bar at the end of the asset list, a card in the bottom-right corner above
 * it, and toasts above the card. Each publishes its height as a CSS variable
 * on `<html>`, and the next one up adds it to its own position.
 *
 * @see {@link file://./../components/shared/toast.tsx} reads the card's height
 * @see {@link file://./../components/layout/asset-import-card.tsx}
 * @see {@link file://./../components/layout/free-plan-question.tsx}
 * @see {@link file://./../components/assets/assets-index/asset-index-pagination.tsx}
 */
import { useEffect, useRef } from "react";

/** Height of the bar fixed to the bottom of the window; unset without one. */
const BOTTOM_BAR_HEIGHT_VAR = "--bottom-bar-height";

/** Room a corner card takes above the corner, the bar under it included. */
const CORNER_CARD_OFFSET_VAR = "--asset-import-card-offset";

/** Gap between the card and a toast stacked above it, matching toast spacing. */
const TOAST_GAP_PX = 10;

/** The published value for a bar of this height. */
const barHeight = (height: number) => `${height}px`;

/** The published value for a card of this height. */
const cardOffset = (height: number) =>
  `calc(${height + TOAST_GAP_PX}px + var(${BOTTOM_BAR_HEIGHT_VAR}, 0px))`;

/**
 * Publishes an element's height on `<html>` while it is mounted, follows its
 * size, and clears the variable afterwards.
 *
 * @param variable - The CSS variable
 * @param toValue - Turns the height in pixels into the variable's value
 * @param enabled - False while the element takes no room of its own
 * @returns Ref to attach to the element
 */
function usePublishedHeight<T extends HTMLElement>(
  variable: string,
  toValue: (height: number) => string,
  enabled = true
) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const element = ref.current;
    const root = document.documentElement;
    if (!element || !enabled) return;
    const publish = () =>
      root.style.setProperty(variable, toValue(element.offsetHeight));
    publish();
    // Collapsing, wrapping and status changes resize the element.
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(publish);
    observer?.observe(element);
    return () => {
      observer?.disconnect();
      root.style.removeProperty(variable);
    };
  }, [variable, toValue, enabled]);
  return ref;
}

/**
 * For a card in the bottom-right corner: toasts stack above it while it is
 * mounted, and drop back to the corner afterwards.
 *
 * @returns Ref to attach to the card
 */
export function useToastOffset<T extends HTMLElement>() {
  return usePublishedHeight<T>(CORNER_CARD_OFFSET_VAR, cardOffset);
}

/**
 * For a bar across the bottom of the window: corner cards sit above it, also
 * when it wraps onto a second row.
 *
 * @param fixed - Whether the bar is fixed to the window right now
 * @returns Ref to attach to the bar
 */
export function useBottomBar<T extends HTMLElement>(fixed: boolean) {
  return usePublishedHeight<T>(BOTTOM_BAR_HEIGHT_VAR, barHeight, fixed);
}
