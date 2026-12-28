// @vitest-environment node
/**
 * "Select all" in a location's kit picker adds the kits the picker lists: the
 * status filter reaches the query with the meaning the list gives it.
 *
 * @see {@link file://./service.server.ts} `updateLocationKits`
 * @see {@link file://./../kit/utils.server.test.ts} every filter value
 */
import { describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import { OUT_OF_SERVICE_KIT_MEMBER } from "~/modules/kit/out-of-service-members";
import { ALL_SELECTED_KEY } from "~/utils/list";
import { updateLocationKits } from "./service.server";

// why: no database in unit tests; no kit matches, so the update stops after
// the query under test
vi.mock("~/database/db.server", () => ({
  db: {
    location: {
      findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "loc-1", kits: [] }),
    },
    kit: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

describe("updateLocationKits, select all", () => {
  it("under the Out of service filter, takes every kit with an out-of-service member", async () => {
    await updateLocationKits({
      locationId: "loc-1",
      kitIds: [ALL_SELECTED_KEY],
      removedKitIds: [],
      organizationId: "org-1",
      userId: "user-1",
      request: new Request(
        "http://localhost/locations/loc-1/kits/manage-kits?status=OUT_OF_SERVICE"
      ),
    });

    expect(db.kit.findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: {
          organizationId: "org-1",
          assetKits: { some: OUT_OF_SERVICE_KIT_MEMBER },
        },
      })
    );
  });
});
