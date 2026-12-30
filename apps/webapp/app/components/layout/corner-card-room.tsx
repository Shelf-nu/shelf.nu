/**
 * Room at the end of the page for a card in the bottom-right corner.
 *
 * @see {@link file://./asset-import-card.tsx}
 * @see {@link file://./free-plan-question.tsx}
 * @see {@link file://./../../hooks/use-toast-offset.ts} publishes the height
 */

/**
 * An empty block as high as the corner card, so everything on the page can be
 * scrolled clear of it. A card renders it next to itself, at the end of the
 * scrolling page, for as long as the card is on screen.
 */
export function CornerCardRoom() {
  return (
    <div
      aria-hidden="true"
      data-testid="corner-card-room"
      className="h-[calc(var(--asset-import-card-offset,0px)+env(safe-area-inset-bottom))]"
    />
  );
}
