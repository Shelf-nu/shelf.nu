/**
 * Problem Report Status Region
 *
 * The line that says what just happened to a report ("Report marked
 * resolved."). It also takes keyboard focus at that moment: the button that
 * was pressed disappears with its row, and focus would otherwise fall back to
 * the top of the page.
 *
 * @see {@link file://./status-button.tsx}
 */
import type { RefObject } from "react";
import { useCallback, useRef, useState } from "react";
import { tw } from "~/utils/tw";

/**
 * State for one status region.
 *
 * @returns `message` (null until something happened), `regionRef` for
 *   {@link ProblemReportStatusRegion}, and `announce`, which shows a sentence
 *   and moves focus to the region. `announce` keeps one identity, so it is
 *   safe as an effect dependency.
 */
export function useProblemReportStatusRegion() {
  const [message, setMessage] = useState<string | null>(null);
  const regionRef = useRef<HTMLParagraphElement>(null);

  const announce = useCallback((next: string) => {
    setMessage(next);
    // The region is always mounted, so it can be focused in the same tick,
    // before the list reloads and removes the row that was acted on.
    regionRef.current?.focus();
  }, []);

  return { message, regionRef, announce };
}

/**
 * The region itself. Always rendered so screen readers register it before
 * its first message; it takes no space while empty.
 *
 * @param props.message - The sentence to show, or null
 * @param props.regionRef - From {@link useProblemReportStatusRegion}
 * @param props.className - Extra classes for the visible state
 */
export function ProblemReportStatusRegion({
  message,
  regionRef,
  className,
}: {
  message: string | null;
  regionRef: RefObject<HTMLParagraphElement | null>;
  className?: string;
}) {
  return (
    <p
      ref={regionRef}
      role="status"
      tabIndex={-1}
      className={tw(
        "text-sm text-gray-700 focus-visible:outline-none",
        message ? className : "sr-only"
      )}
    >
      {message}
    </p>
  );
}
