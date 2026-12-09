/**
 * Opens the comment a link points at.
 *
 * A link to one comment carries its note id in the `comment` query parameter
 * (`bookingCommentPath`). When the page shows that comment, this hook scrolls
 * it to the middle of the app's scroll area (instantly), moves focus to it so
 * a screen reader starts there, and reports it as highlighted for
 * {@link LINKED_COMMENT_HIGHLIGHT_MS}; the note's own styles fade the tint
 * out after that.
 *
 * It runs once per comment id: the page's data reloading (after the mark-read
 * call, for example) never scrolls the reader back. It writes nothing.
 *
 * @see {@link file://../modules/booking-note/comment-link.ts} the link shape
 * @see {@link file://../components/booking/notes/index.tsx} the caller
 */
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "~/hooks/search-params";
import {
  BOOKING_COMMENT_PARAM,
  bookingCommentAnchorId,
} from "~/modules/booking-note/comment-link";

/** How long the linked comment stays tinted before the tint fades. */
export const LINKED_COMMENT_HIGHLIGHT_MS = 3000;

/**
 * Scrolls to and highlights the comment named in the URL.
 *
 * @param noteIds - The ids of the comments the page shows; a link to any
 *   other note does nothing
 * @returns The id of the comment to show highlighted, or null
 */
export function useLinkedComment(noteIds: readonly string[]): string | null {
  const [searchParams] = useSearchParams();
  const linked = searchParams.get(BOOKING_COMMENT_PARAM);
  const shown = Boolean(linked && noteIds.includes(linked));
  const [highlighted, setHighlighted] = useState<string | null>(null);
  // The comment already opened, so a reload of the page's data does not
  // scroll the reader back to it.
  const openedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!linked || !shown || openedRef.current === linked) return;
    const element = document.getElementById(bookingCommentAnchorId(linked));
    if (!element) return;
    openedRef.current = linked;

    // Instant, like `useSectionHashSync`: a smooth scroll can be cut short
    // while the page settles, and the tint already shows where to look.
    element.scrollIntoView({ block: "center", behavior: "auto" });
    element.focus({ preventScroll: true });
    setHighlighted(linked);
  }, [linked, shown]);

  // The tint's own timer, apart from the effect above: that one can run
  // again when the page's data reloads, and must not cancel the fade.
  useEffect(() => {
    if (!highlighted) return;
    const timer = window.setTimeout(
      () => setHighlighted(null),
      LINKED_COMMENT_HIGHLIGHT_MS
    );
    return () => window.clearTimeout(timer);
  }, [highlighted]);

  return highlighted;
}
