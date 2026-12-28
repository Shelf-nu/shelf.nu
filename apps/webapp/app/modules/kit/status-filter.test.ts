/**
 * The kit status filter values, and how the `status` param reads.
 *
 * @see {@link file://./status-filter.ts}
 * @see {@link file://./utils.server.test.ts} `buildKitStatusWhere`
 */
import { describe, expect, it } from "vitest";
import {
  KIT_STATUS_FILTER_ITEMS,
  KIT_STATUS_FILTER_LABELS,
  parseKitStatusFilterValue,
} from "./status-filter";

describe("kit status filter values", () => {
  it("offers the three statuses and Out of service, in that order", () => {
    const values = Object.values(KIT_STATUS_FILTER_ITEMS);

    expect(values.map((value) => KIT_STATUS_FILTER_LABELS[value])).toEqual([
      "Available",
      "In custody",
      "Checked out",
      "Out of service",
    ]);
  });
});

describe("parseKitStatusFilterValue", () => {
  it.each(["AVAILABLE", "IN_CUSTODY", "CHECKED_OUT", "OUT_OF_SERVICE"])(
    "reads %s",
    (value) => {
      expect(parseKitStatusFilterValue(value)).toBe(value);
    }
  );

  it.each([null, undefined, "", "ALL", "is:AVAILABLE", "available"])(
    "narrows nothing for %j",
    (value) => {
      expect(parseKitStatusFilterValue(value)).toBeNull();
    }
  );
});
