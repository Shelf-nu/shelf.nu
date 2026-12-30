/**
 * The Updates page timeline: one `UpdateTimelineItem` per update, or an empty
 * state when there is nothing to show.
 *
 * @see {@link file://./update-timeline-item.tsx}
 * @see {@link file://../../routes/_layout+/updates.tsx}
 */
import { BellIcon } from "lucide-react";
import type { UpdateTimelineEntry } from "./update-timeline-item";
import { UpdateTimelineItem } from "./update-timeline-item";

/** Props for {@link UpdateTimeline}. */
interface UpdateTimelineProps {
  /** Updates to render, newest first. */
  updates: UpdateTimelineEntry[];
}

/** Renders the list of updates as a vertical timeline. */
export function UpdateTimeline({ updates }: UpdateTimelineProps) {
  if (updates.length === 0) {
    return (
      <div className="py-24 text-center">
        <div className="mx-auto mb-6 flex size-20 items-center justify-center rounded-full bg-gray-100">
          <BellIcon className="size-10 text-gray-400" />
        </div>
        <h3 className="mb-2 text-xl font-semibold text-gray-900">
          No updates yet
        </h3>
        <p className="text-sm text-gray-600">
          Check back later for the latest news and updates
        </p>
      </div>
    );
  }

  return (
    <div className="relative">
      {updates.map((update) => (
        <UpdateTimelineItem key={update.id} update={update} />
      ))}
    </div>
  );
}
