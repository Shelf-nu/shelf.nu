/**
 * Kit picker quantities: how many units of each selected quantity-tracked
 * asset the kit's "Add assets" dialog shows and submits.
 *
 * A row can be ticked by clicking it or by its checkbox, and only the row
 * click records a quantity. The dialog therefore never submits its raw
 * `quantities` state: it submits {@link quantitiesToSubmit}, which gives every
 * selected quantity-tracked asset the same number its row shows. The server
 * reads a missing entry as "the asset's whole pool", which is right for the
 * bulk-add and scan callers and wrong for a row whose input showed less.
 *
 * Every value here is `AssetKit.quantity`: units in this kit, never
 * `Asset.quantity` (see `.claude/rules/quantity-semantics-per-surface.md`).
 *
 * @see {@link file://./../../routes/_layout+/kits.$kitId.assets.manage-assets.tsx}
 * @see {@link file://./picker-meta.server.ts} for `maxAllowedForThisKit`
 */

import { AssetType } from "@prisma/client";

/** A selected row as the picker holds it. */
export type PickerSelection = {
  id: string;
  type?: AssetType | string | null;
  /** Workspace stock (`Asset.quantity`). */
  quantity?: number | null;
  /** Units this kit may claim; absent when the loader read no meta. */
  pickerMeta?: { maxAllowedForThisKit: number } | null;
};

/**
 * The quantity a quantity-tracked row starts at before the operator types
 * one: what the kit already holds, else everything this kit may claim, else
 * the asset's stock. Never below 1.
 *
 * @param item - The row
 * @param initialKitQuantities - `AssetKit.quantity` per asset already in the kit
 * @returns Units in this kit
 */
export function defaultKitQuantity(
  item: PickerSelection,
  initialKitQuantities: Record<string, number>
): number {
  const inKit = initialKitQuantities[item.id];
  if (inKit !== undefined) return inKit;
  return Math.max(
    1,
    item.pickerMeta?.maxAllowedForThisKit ?? item.quantity ?? 1
  );
}

/**
 * The quantity a row shows: the operator's entry, else its default.
 *
 * @param item - The row
 * @param quantities - Quantities the operator entered or the picker seeded
 * @param initialKitQuantities - `AssetKit.quantity` per asset already in the kit
 * @returns Units in this kit
 */
export function shownKitQuantity(
  item: PickerSelection,
  quantities: Record<string, number>,
  initialKitQuantities: Record<string, number>
): number {
  return quantities[item.id] ?? defaultKitQuantity(item, initialKitQuantities);
}

/**
 * The `assetQuantities` the dialog submits: one entry per selected
 * quantity-tracked asset, equal to what its row shows. Selected individual
 * assets and deselected rows are left out.
 *
 * A selected row is read from `current` (the rows the page renders now) when
 * it is there, because the selection keeps the row as it was when ticked and
 * its `pickerMeta` can be stale; the row display reads the current row.
 *
 * @param args.selected - The selected rows
 * @param args.current - The rows the page currently renders, if any
 * @param args.quantities - Quantities the operator entered or the picker seeded
 * @param args.initialKitQuantities - `AssetKit.quantity` per asset already in the kit
 * @returns Units in this kit per asset id
 */
export function quantitiesToSubmit({
  selected,
  current = [],
  quantities,
  initialKitQuantities,
}: {
  selected: PickerSelection[];
  current?: PickerSelection[];
  quantities: Record<string, number>;
  initialKitQuantities: Record<string, number>;
}): Record<string, number> {
  const currentById = new Map(current.map((row) => [row.id, row]));
  const out: Record<string, number> = {};
  for (const ticked of selected) {
    const item = currentById.get(ticked.id) ?? ticked;
    if (item.type !== AssetType.QUANTITY_TRACKED) continue;
    out[item.id] = shownKitQuantity(item, quantities, initialKitQuantities);
  }
  return out;
}
