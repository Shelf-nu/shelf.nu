/**
 * Which rows the booking asset picker disables, and so which rows a click can
 * neither tick nor untick.
 *
 * @see {@link file://./picker-disabled-rows.ts}
 */
import { describe, expect, it } from "vitest";

import type { PickerAssetRow } from "./picker-disabled-rows";
import { assetPickerDisabledRows } from "./picker-disabled-rows";

const OUT = "2026-11-20T09:00:00.000Z";

/** An individual asset that can be booked, unless overridden. */
function row(id: string, overrides: Partial<PickerAssetRow> = {}) {
  return {
    id,
    type: "INDIVIDUAL",
    archivedAt: null,
    outOfServiceAt: null,
    availableToBook: true,
    assetKits: [],
    modelReservedElsewhere: false,
    ...overrides,
  } satisfies PickerAssetRow;
}

/** The ids the picker disables among `rows`. */
function disabledIds(
  rows: PickerAssetRow[],
  alreadyOnBooking: string[] = [],
  blockedByHeadroom: string[] = []
) {
  return assetPickerDisabledRows({
    rows,
    alreadyOnBookingIds: new Set(alreadyOnBooking),
    blockedByHeadroom: new Set(blockedByHeadroom),
  }).map((asset) => asset.id);
}

describe("assetPickerDisabledRows", () => {
  it("disables an out-of-service asset that would be added, not one the booking holds", () => {
    expect(
      disabledIds(
        [
          row("on-booking", { outOfServiceAt: OUT }),
          row("new", { outOfServiceAt: OUT }),
          row("in-service"),
        ],
        ["on-booking"]
      )
    ).toEqual(["new"]);
  });

  it("keeps disabling a held asset for the reasons that were there before", () => {
    expect(
      disabledIds(
        [
          row("unbookable", { availableToBook: false, outOfServiceAt: OUT }),
          row("in-kit", { assetKits: [{ kitId: "kit-1" }] }),
          row("reserved", { modelReservedElsewhere: true }),
          row("capped"),
        ],
        ["unbookable", "in-kit", "reserved", "capped"],
        ["capped"]
      )
    ).toEqual(["unbookable", "in-kit", "reserved", "capped"]);
  });

  it("never disables a quantity-tracked asset", () => {
    expect(
      disabledIds([
        row("qt", { type: "QUANTITY_TRACKED", availableToBook: false }),
      ])
    ).toEqual([]);
  });
});
