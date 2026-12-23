/**
 * Problem Report Status Region
 *
 * The line that says what just happened to an issue ("Issue marked
 * resolved."). It also takes keyboard focus at that moment: the button that
 * was pressed disappears with its row, and focus would otherwise fall back to
 * the top of the page.
 *
 * It is two lines, both always mounted: a polite one (`role="status"`) for a
 * saved change and an assertive one (`role="alert"`) for a refusal. A screen
 * reader announces a change only in a live region that already exists with
 * its role, so a sentence is put into the line that has the right role, never
 * into a line whose role changes with it.
 *
 * @see {@link file://./status-button.tsx}
 */
import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { tw } from "~/utils/tw";

/** What an announcement reports: a saved change, or a refusal. */
export type ProblemReportAnnouncementTone = "done" | "refused";

/** The two lines of a region, one per tone. */
type RegionLines = Record<
  ProblemReportAnnouncementTone,
  HTMLParagraphElement | null
>;

/** Holds the region's two lines, for {@link ProblemReportStatusRegion}. */
export type ProblemReportStatusRegionRef = RefObject<RegionLines>;

/** The last announcement and the view it was made in. */
type Announcement = {
  text: string;
  /** A refusal is shown as an error and announced at once. */
  tone: ProblemReportAnnouncementTone;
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
 * @returns `message` (null until something happened in this view) and its
 *   `tone`, `regionRef` for {@link ProblemReportStatusRegion}, and `announce`,
 *   which shows a sentence (a refusal with the tone `refused`) and moves
 *   focus to the line that shows it. `announce` keeps one identity per scope,
 *   so it is safe as an effect dependency.
 */
export function useProblemReportStatusRegion(scope: string) {
  const [announcement, setAnnouncement] = useState<Announcement | null>(null);
  const regionRef = useRef<RegionLines>({ done: null, refused: null });

  const announce = useCallback(
    (text: string, tone: ProblemReportAnnouncementTone = "done") => {
      setAnnouncement((previous) => ({
        text,
        tone,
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
  const tone = announcement?.tone ?? "done";
  useEffect(() => {
    // Focus moves once the announcement is on screen. The region is always
    // mounted, so it outlives the row that was acted on. A dialog that closes
    // with the announcement would take focus back to its opener a tick later;
    // the list skips that return for a close caused by an answer
    // (`returnsFocusOnClose` in `list-state.ts`), which is what keeps focus
    // here.
    if (count > 0) regionRef.current[tone]?.focus();
  }, [count, tone]);

  const current = announcement?.scope === scope ? announcement : null;

  return {
    message: current?.text ?? null,
    tone: current?.tone ?? "done",
    regionRef,
    announce,
  };
}

/**
 * The region itself: both lines, always rendered so screen readers register
 * them before their first message. An empty line takes no space.
 *
 * @param props.message - The sentence to show, or null
 * @param props.tone - Which line shows it; `refused` is the error line
 * @param props.regionRef - From {@link useProblemReportStatusRegion}
 * @param props.className - Extra classes for the line while it shows a
 *   sentence
 */
export function ProblemReportStatusRegion({
  message,
  tone = "done",
  regionRef,
  className,
}: {
  message: string | null;
  tone?: ProblemReportAnnouncementTone;
  regionRef: ProblemReportStatusRegionRef;
  className?: string;
}) {
  const done = message && tone === "done" ? message : null;
  const refused = message && tone === "refused" ? message : null;

  return (
    <>
      {/* A confirmation waits its turn. */}
      <p
        ref={(line) => {
          regionRef.current.done = line;
        }}
        role="status"
        tabIndex={-1}
        className={tw(
          "text-sm text-gray-700 focus-visible:outline-none",
          done ? className : "sr-only"
        )}
      >
        {done}
      </p>
      {/* A refusal interrupts. */}
      <p
        ref={(line) => {
          regionRef.current.refused = line;
        }}
        role="alert"
        tabIndex={-1}
        className={tw(
          "text-sm text-error-500 focus-visible:outline-none",
          refused ? className : "sr-only"
        )}
      >
        {refused}
      </p>
    </>
  );
}
