/**
 * Keeps toasts clear of a floating card in the bottom-right corner.
 *
 * The toast viewport shares that corner. A card that uses this hook publishes
 * its height, so toasts stack above the card instead of covering it.
 *
 * @see {@link file://./../components/shared/toast.tsx} reads the variable
 * @see {@link file://./../components/layout/asset-import-card.tsx}
 * @see {@link file://./../components/layout/free-plan-question.tsx}
 */
import { useEffect, useRef } from "react";

/**
 * CSS variable on `<html>` holding the card's height plus the toast gap, read
 * by the toast viewport in `components/shared/toast.tsx`.
 */
const CORNER_CARD_OFFSET_VAR = "--asset-import-card-offset";

/** Gap between the card and a toast stacked above it, matching toast spacing. */
const TOAST_GAP_PX = 10;

/**
 * Publishes the element's height as {@link CORNER_CARD_OFFSET_VAR} while it is
 * mounted, and clears it on unmount so toasts drop back to the corner.
 *
 * @returns Ref to attach to the card
 */
export function useToastOffset<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const element = ref.current;
    const root = document.documentElement;
    if (!element) return;
    const publish = () =>
      root.style.setProperty(
        CORNER_CARD_OFFSET_VAR,
        `${element.offsetHeight + TOAST_GAP_PX}px`
      );
    publish();
    // Collapsing and status changes resize the card.
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(publish);
    observer?.observe(element);
    return () => {
      observer?.disconnect();
      root.style.removeProperty(CORNER_CARD_OFFSET_VAR);
    };
  }, []);
  return ref;
}
