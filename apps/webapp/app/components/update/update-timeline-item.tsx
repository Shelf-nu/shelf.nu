/**
 * One entry on the Updates page timeline: date column, timeline dot and the
 * update body.
 *
 * The entry does not know which source (website feed or `Update` table) the
 * update came from: it renders an `UpdateListItem`. When it scrolls half into
 * view while unread, it marks itself read through `/api/updates`.
 *
 * @see {@link file://./update-timeline.tsx}
 * @see {@link file://../../modules/update/types.ts} UpdateListItem
 * @see {@link file://../../routes/api+/updates.tsx} the read and click intents
 */
import { useCallback, useEffect, useRef } from "react";
import type { RenderableTreeNodes } from "@markdoc/markdoc";
import { ExternalLinkIcon } from "lucide-react";
import { useFetcher } from "react-router";
import { MarkdownViewer } from "~/components/markdown/markdown-viewer";
import { Badge } from "~/components/shared/badge";
import { DateS } from "~/components/shared/date";
import type { UpdateListItem } from "~/modules/update/types";
import { BADGE_COLORS } from "~/utils/badge-colors";
import { tw } from "~/utils/tw";

/**
 * The UTC calendar day of a date-only instant, as `YYYY-MM-DD`.
 *
 * Date-only updates are stamped at midnight UTC. `DateS` renders a bare
 * `YYYY-MM-DD` as that calendar day with no time-zone conversion, so a
 * reader west of UTC sees the published day, not the one before.
 *
 * @param date - The publish date, as a `Date` or a serialized ISO string
 * @returns The day in `YYYY-MM-DD` form
 */
export function calendarDateOf(date: Date | string): string {
  return new Date(date).toISOString().slice(0, 10);
}

/**
 * An update as the timeline receives it from the loader: `content` is the
 * Markdoc tree the route parsed (or raw Markdown), and `publishDate` may arrive
 * as a string once serialized.
 */
export type UpdateTimelineEntry = Omit<
  UpdateListItem,
  "content" | "publishDate"
> & {
  content: string | RenderableTreeNodes;
  publishDate: Date | string;
};

/** Props for {@link UpdateTimelineItem}. */
interface UpdateTimelineItemProps {
  /** The update to render. */
  update: UpdateTimelineEntry;
}

/**
 * Renders one update on the timeline, with a "New" badge while unread and the
 * time of day only when the source has a meaningful one (`showTime`).
 */
export function UpdateTimelineItem({ update }: UpdateTimelineItemProps) {
  const isUnread = !update.isRead;
  const itemRef = useRef<HTMLDivElement>(null);
  const hasTrackedView = useRef(false);
  const fetcher = useFetcher({ key: `mark-update-read-${update.id}` });

  // Track when update becomes visible (scroll-based read tracking)
  const handleIntersection = useCallback(
    (entries: IntersectionObserverEntry[]) => {
      if (entries[0].isIntersecting && !hasTrackedView.current) {
        hasTrackedView.current = true;
        // Submit with this update's own fetcher
        void fetcher.submit(
          { intent: "markAsRead", updateId: update.id },
          { method: "POST", action: "/api/updates" }
        );
      }
    },
    [update.id, fetcher]
  );

  useEffect(() => {
    if (!isUnread || hasTrackedView.current) return;

    const observer = new IntersectionObserver(handleIntersection, {
      threshold: 0.5, // 50% visible
    });

    if (itemRef.current) {
      observer.observe(itemRef.current);
    }

    return () => observer.disconnect();
  }, [isUnread, handleIntersection]);

  return (
    <div
      ref={itemRef}
      className="grid grid-cols-1 gap-4 md:grid-cols-[200px_40px_1fr] md:gap-6"
    >
      {/* Left: Date/Time - shows on top on mobile, sticky on desktop */}
      <div className="text-left md:sticky md:top-4 md:self-start md:pb-16 md:text-right">
        <div className="text-sm font-medium text-gray-900">
          <DateS
            date={
              update.showTime
                ? update.publishDate
                : calendarDateOf(update.publishDate)
            }
            options={{ month: "long", day: "numeric", year: "numeric" }}
          />
        </div>
        {/* Feed items carry a date only, so their time line is hidden */}
        {update.showTime && (
          <div className="mt-1 text-sm text-gray-600">
            <DateS date={update.publishDate} onlyTime />
          </div>
        )}
        {isUnread && (
          <div className="mt-3">
            <Badge
              color={BADGE_COLORS.blue.bg}
              textColor={BADGE_COLORS.blue.text}
            >
              New
            </Badge>
          </div>
        )}
      </div>

      {/* Center: Timeline dot and line - hidden on mobile */}
      <div className="relative hidden flex-col items-center md:flex">
        <div
          className={tw(
            "z-10 size-3 rounded-full border-2 border-white shadow-sm",
            isUnread ? "bg-blue-500" : "bg-gray-400"
          )}
        />
        <div className="absolute top-3 h-full w-px bg-gray-200" />
      </div>

      {/* Right: Content */}
      <div className="pb-8 md:pb-12">
        <h2 className="mb-4 text-2xl font-bold leading-tight text-gray-900">
          {update.title}
        </h2>

        {/* Featured Image */}
        {update.imageUrl && (
          <div className="mb-6 overflow-hidden rounded-lg">
            <img
              src={update.imageUrl}
              alt={update.title}
              className="aspect-video h-auto w-full object-cover"
              loading="lazy"
              decoding="async"
              onError={(e) => {
                e.currentTarget.style.display = "none";
              }}
            />
          </div>
        )}

        <div className="prose prose-gray max-w-none text-[15px] leading-relaxed text-gray-700">
          {/* Update bodies come from the admin dashboard (behind `requireAdmin`)
              or from Shelf's own website feed, so external links and https
              images are intended. Member-written text never opts in. */}
          <MarkdownViewer
            content={update.content}
            allowExternalLinks
            allowExternalImages
          />
        </div>

        {update.url && (
          <div className="mt-6">
            <a
              href={update.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => {
                void fetcher.submit(
                  { intent: "trackClick", updateId: update.id },
                  { method: "POST", action: "/api/updates" }
                );
              }}
              aria-label={`Learn more about ${update.title}`}
              className="inline-flex items-center gap-2 text-sm font-medium text-blue-600 transition-colors hover:text-blue-700 hover:underline"
            >
              Learn more
              <ExternalLinkIcon className="size-4" />
            </a>
          </div>
        )}
      </div>
    </div>
  );
}
