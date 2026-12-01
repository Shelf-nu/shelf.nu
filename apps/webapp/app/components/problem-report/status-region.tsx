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
import { useCallback, useEffect, useRef, useState } from "react";
import { tw } from "~/utils/tw";

/** The last announcement and the view it was made in. */
type Announcement = {
  text: string;
  scope: string;
  /** Counts announcements, so the same sentence twice still takes focus. */
  count: number;
};

/**
 * State for one status region.
 *
 * @param scope - Names the view the region belongs to (the asset, or the
 *   list's current filters). A message lives only as long as the view it was
 *   announced in: it never follows the member to another asset or filter,
 *   and it is gone when they come back.
 * @returns `message` (null until something happened in this view),
 *   `regionRef` for {@link ProblemReportStatusRegion}, and `announce`, which
 *   shows a sentence and moves focus to the region. `announce` keeps one
 *   identity per scope, so it is safe as an effect dependency.
 */
export function useProblemReportStatusRegion(scope: string) {
  const [announcement, setAnnouncement] = useState<Announcement | null>(null);
  const regionRef = useRef<HTMLParagraphElement>(null);

  const announce = useCallback(
    (text: string) => {
      setAnnouncement((previous) => ({
        text,
        scope,
        count: (previous?.count ?? 0) + 1,
      }));
    },
    [scope]
  );

  // An announcement ends with the view it was made in. It is cleared, not
  // only hidden, so coming back to that view later shows no line: nothing
  // has just happened there. Adjusted while rendering, so the old line never
  // shows for a frame.
  if (announcement && announcement.scope !== scope) setAnnouncement(null);

  const count = announcement?.count ?? 0;
  useEffect(() => {
    // Focus moves once the announcement is on screen. An effect runs after
    // every cleanup of the same commit, so a dialog that closes with the
    // announcement has already handed focus back to its opener by now, and
    // the region keeps it. The region is always mounted, so it outlives the
    // row that was acted on.
    if (count > 0) regionRef.current?.focus();
  }, [count]);

  const message = announcement?.scope === scope ? announcement.text : null;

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
