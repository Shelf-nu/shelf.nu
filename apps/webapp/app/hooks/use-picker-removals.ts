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
 * the items it has shown as ticked. A tick the hook made itself follows the
 * item: when a later reload shows the item detached again, the hook unticks
 * it, so a save does not attach something the user never chose. The pure
 * rules live in `picker-changes.ts`.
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

/** What the hook remembers about the attached items it has seen. */
type TrackedIds = {
  /**
   * Ids the picker has shown as ticked because they are attached: the ones it
   * opened with, plus the ones someone else attached since. Only these can be
   * submitted as removed.
   */
  known: ReadonlySet<string>;
  /**
   * The subset of `known` the hook ticked itself, because the item became
   * attached while the picker was open. The opening items are never in it,
   * and neither is an item the user had already ticked when it arrived.
   */
  tickedByHook: ReadonlySet<string>;
};

/**
 * Tracks the attached items the user unticked.
 *
 * Seeding the opening selection stays with the picker; this hook only handles
 * the items that become attached, or stop being attached, afterwards:
 *
 * - an item someone else attached is ticked when it arrives
 * - that same item is unticked when a reload shows it detached again, even if
 *   the user unticked and ticked it in between
 * - an item the picker opened with stays ticked when someone else detaches
 *   it, so the user keeps the selection they were looking at
 * - an item the user had ticked before someone else attached it is the
 *   user's own choice: it stays ticked when it is detached again
 *
 * @param attached - The items attached now, as last loaded, in full (not one
 *   page of them). Pass a memoized array: a new one on every render re-runs
 *   the reload check
 * @returns The items of `attached` to submit as removed: those the picker
 *   has shown as ticked and the user unticked
 */
export function usePickerRemovals<T extends ListItemData>(attached: T[]): T[] {
  const selected = useAtomValue(selectedBulkItemsAtom);
  const setSelected = useSetAtom(selectedBulkItemsAtom);

  const [tracked, setTracked] = useState<TrackedIds>(() => ({
    known: new Set(attached.map((item) => item.id)),
    tickedByHook: new Set(),
  }));

  useEffect(() => {
    const attachedIds = new Set(attached.map((item) => item.id));
    const arrived = newlyBookedItems(attached, tracked.known);
    const departedIds = new Set(
      [...tracked.tickedByHook].filter((id) => !attachedIds.has(id))
    );
    if (arrived.length === 0 && departedIds.size === 0) return;
    // An arrived item the user had already ticked, to attach it themselves,
    // is the user's tick: it stays if the item is detached again.
    const tickedByUser = new Set(selected.map((item) => item.id));

    setTracked((prev) => {
      const known = new Set(prev.known);
      const tickedByHook = new Set(prev.tickedByHook);
      for (const item of arrived) {
        known.add(item.id);
        if (!tickedByUser.has(item.id)) tickedByHook.add(item.id);
      }
      // Forgotten entirely, so it is ticked again if it is attached again.
      for (const id of departedIds) {
        known.delete(id);
        tickedByHook.delete(id);
      }
      return { known, tickedByHook };
    });
    setSelected((prev) =>
      withItemsTicked(
        departedIds.size > 0
          ? prev.filter((item) => !departedIds.has(item.id))
          : prev,
        arrived
      )
    );
  }, [attached, tracked, selected, setSelected]);

  const selectedIds = useMemo(
    () => new Set(selected.map((item) => item.id)),
    [selected]
  );

  return useMemo(
    () =>
      itemsRemovedByUser({
        booked: attached,
        knownIds: tracked.known,
        selectedIds,
      }),
    [attached, tracked.known, selectedIds]
  );
}
