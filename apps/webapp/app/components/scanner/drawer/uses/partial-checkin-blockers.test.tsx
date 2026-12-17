/**
 * Pins the partial check-in drawer's blocker list: every id, the rows each
 * one counts, and the rows its "Resolve" removes.
 *
 * @see {@link file://./partial-checkin-blockers.tsx}
 */

import type {
  BlockerGroup,
  PartialCheckinBlockerArgs,
} from "./partial-checkin-blockers";
import { buildPartialCheckinBlockers } from "./partial-checkin-blockers";

const EXPECTED_IDS = [
  "not-in-booking",
  "already-checked-in",
  "never-checked-out",
  "pool-nothing-out",
  "kit-already-checked-in",
  "covered-by-scanned-kit",
  "kit-not-in-booking",
  "invalid-codes",
  "qty-nothing-entered",
  "qty-over-units-out",
] as const;

const none: BlockerGroup = { ids: [], qrIds: [] };

/** A drawer state with nothing to block, plus spies for the removers. */
function healthyArgs(): PartialCheckinBlockerArgs {
  return {
    assetIdsNotInBooking: [],
    alreadyCheckedInAssets: none,
    neverCheckedOutAssets: none,
    poolsWithNothingOut: none,
    alreadyCheckedInKits: none,
    assetsCoveredByScannedKits: none,
    kitsNotInBooking: none,
    invalidQrIds: [],
    slicesWithNothingEntered: none,
    slicesOverUnitsOut: none,
    removeAssetsFromList: vi.fn(),
    removeItemsFromList: vi.fn(),
  };
}

/** The groups keyed by the blocker id they raise. */
const GROUP_FOR_ID: Record<
  Exclude<(typeof EXPECTED_IDS)[number], "not-in-booking" | "invalid-codes">,
  keyof PartialCheckinBlockerArgs
> = {
  "already-checked-in": "alreadyCheckedInAssets",
  "never-checked-out": "neverCheckedOutAssets",
  "pool-nothing-out": "poolsWithNothingOut",
  "kit-already-checked-in": "alreadyCheckedInKits",
  "covered-by-scanned-kit": "assetsCoveredByScannedKits",
  "kit-not-in-booking": "kitsNotInBooking",
  "qty-nothing-entered": "slicesWithNothingEntered",
  "qty-over-units-out": "slicesOverUnitsOut",
};

describe("buildPartialCheckinBlockers", () => {
  it("lists every blocker with a stable id", () => {
    expect(buildPartialCheckinBlockers(healthyArgs()).map((b) => b.id)).toEqual(
      EXPECTED_IDS
    );
  });

  it("raises nothing for a healthy scan", () => {
    expect(
      buildPartialCheckinBlockers(healthyArgs()).filter((b) => b.condition)
    ).toEqual([]);
  });

  it.each(Object.entries(GROUP_FOR_ID))(
    "raises %s for its rows and resolves by removing their scans",
    (id, group) => {
      const args = {
        ...healthyArgs(),
        [group]: { ids: ["a", "b"], qrIds: ["qr-a", "qr-b"] },
      };
      const raised = buildPartialCheckinBlockers(args).filter(
        (b) => b.condition
      );
      expect(raised.map((b) => b.id)).toEqual([id]);
      expect(raised[0].count).toBe(2);
      raised[0].onResolve();
      expect(args.removeItemsFromList).toHaveBeenCalledWith(["qr-a", "qr-b"]);
    }
  );

  it("raises not-in-booking and removes those assets", () => {
    const args = { ...healthyArgs(), assetIdsNotInBooking: ["x"] };
    const raised = buildPartialCheckinBlockers(args).filter((b) => b.condition);
    expect(raised.map((b) => b.id)).toEqual(["not-in-booking"]);
    raised[0].onResolve();
    expect(args.removeAssetsFromList).toHaveBeenCalledWith(["x"]);
  });

  it("raises invalid-codes and removes those codes", () => {
    const args = { ...healthyArgs(), invalidQrIds: ["qr-bad"] };
    const raised = buildPartialCheckinBlockers(args).filter((b) => b.condition);
    expect(raised.map((b) => b.id)).toEqual(["invalid-codes"]);
    raised[0].onResolve();
    expect(args.removeItemsFromList).toHaveBeenCalledWith(["qr-bad"]);
  });
});
