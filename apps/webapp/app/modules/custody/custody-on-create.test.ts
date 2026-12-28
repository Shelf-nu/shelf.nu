/**
 * Tests for the records written for custody given at asset creation.
 *
 * @see {@link file://./custody-on-create.ts}
 */
import { AssetType } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { custodyOnCreateRecords } from "./custody-on-create";

describe("custodyOnCreateRecords", () => {
  it("logs no hand-out for a custody of no units", () => {
    const { events, checkoutLogs } = custodyOnCreateRecords({
      organizationId: "org-1",
      userId: "user-1",
      custodies: [
        {
          assetId: "pool-1",
          type: AssetType.QUANTITY_TRACKED,
          teamMemberId: "tm-1",
          quantity: 0,
          locationId: null,
        },
      ],
    });

    expect(checkoutLogs).toEqual([]);
    expect(events).toHaveLength(1);
  });
});
