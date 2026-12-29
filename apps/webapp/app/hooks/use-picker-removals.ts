/**
 * Which attached items the user unticked in a manage picker.
 *
 * A manage picker (a booking's assets or kits, a location's assets or kits)
 * opens with the attached items ticked, and its rows reload while it is open:
 * a search, a filter, a page change or a refused save. A reload can carry an
 * item someone else attached meanwhile. That item is not ticked, and reading
 * "attached but not ticked" as a removal would detach it on the next save.
 *
 * This hook ticks such an item when it arrives and reports as removed only
 * the items it has shown as ticked. The rules themselves are pure and live in
 * `picker-changes.ts`.
 *
 * @see {@link file://./../modules/booking/picker-changes.ts}
 * @see {@link file://./use-seed-form-selection.ts} the opening selection
 */
import { useEffect, useMemo, useState } from "react";
import { useAtomValue, useSetAtom } from "jotai";
import { selectedBulkItemsAtom } from "~/atoms/list";
import type { ListItemData } from "~/components/list/list-item";
import {
  itemsRemovedByUser,
  newlyBookedItems,
} from "~/modules/booking/picker-changes";
import { withItemsTicked } from "~/modules/booking/picker-removal-guard";

/**
 * Tracks the attached items the user unticked.
 *
 * Seeding the opening selection stays with the picker; this hook only adds
 * the items that become attached afterwards.
 *
 * @param attached - The items attached now, as last loaded. Pass a memoized
 *   array: a new one on every render re-runs the tick-on-reload check
 * @returns The items of `attached` to submit as removed: those the picker
 *   has shown as ticked and the user unticked
 */
export function usePickerRemovals<T extends ListItemData>(attached: T[]): T[] {
  const selected = useAtomValue(selectedBulkItemsAtom);
  const setSelected = useSetAtom(selectedBulkItemsAtom);

  /**
   * Ids the picker has shown as ticked because they are attached: the ones it
   * opened with, plus the ones someone else attached since. Only these can be
   * submitted as removed.
   */
  const [knownIds, setKnownIds] = useState(
    () => new Set(attached.map((item) => item.id))
  );

  useEffect(() => {
    // A reload can bring in an item someone else attached. It is attached, so
    // it shows ticked; the user can still untick it on purpose afterwards.
    const added = newlyBookedItems(attached, knownIds);
    if (added.length === 0) return;
    setKnownIds((prev) => new Set([...prev, ...added.map((item) => item.id)]));
    setSelected((prev) => withItemsTicked(prev, added));
  }, [attached, knownIds, setSelected]);

  const selectedIds = useMemo(
    () => new Set(selected.map((item) => item.id)),
    [selected]
  );

  return useMemo(
    () => itemsRemovedByUser({ booked: attached, knownIds, selectedIds }),
    [attached, knownIds, selectedIds]
  );
}
