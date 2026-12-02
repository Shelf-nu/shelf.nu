/**
 * Every blocker the partial check-out drawer can raise, one case each.
 *
 * A missing blocker is not a missing warning: a scanned row the drawer cannot
 * act on is submitted anyway and the operator is told it went out. The drawer
 * itself is impractical to mount, so the list is pinned here.
 *
 * The contract: for each blocker id, a row in that state raises it, and a
 * healthy row does not. `EXPECTED_IDS` pins the set itself, so adding a
 * blocker without a case here fails rather than passing silently.
 *
 * @see {@link file://./partial-checkout-blockers.tsx}
 */

import { describe, expect, it, vi } from "vitest";

import type { ScanListItems } from "~/atoms/qr-scanner";
import type { AssetFromQr } from "~/routes/api+/get-scanned-item.$qrId";

import {
  buildPartialCheckoutBlockers,
  type PartialCheckoutBlockers,
} from "./partial-checkout-blockers";

/** Every blocker the partial check-out drawer declares, in order. */
const EXPECTED_IDS = [
  "assets-not-in-booking",
  "assets-already-checked-out",
  "assets-in-custody",
  "kits-already-checked-out",
  "kit-in-custody",
  "kits-booked-elsewhere",
  "kit-assets-booked-elsewhere",
  "redundant-kit-assets",
  "kits-not-in-booking",
  "assets-archived",
  "assets-out-of-service",
  "kits-with-out-of-service-assets",
  "invalid-codes",
];

/** A scanned asset row, cut down to the fields the blockers read. */
function assetItem(asset: Partial<AssetFromQr> & { id: string }) {
  return {
    type: "asset" as const,
    data: {
      type: "INDIVIDUAL",
      status: "AVAILABLE",
      assetKits: [],
      ...asset,
    } as unknown as AssetFromQr,
  };
}

/** A kit member as the scanned kit payload carries it. */
type Member = {
  id: string;
  status?: string;
  type?: string;
  archivedAt?: string | null;
  outOfServiceAt?: string | null;
};

/** A scanned kit row. `custody` stands in for the kit's `KitCustody` row. */
function kitItem(
  id: string,
  {
    members = [],
    custody = null,
    status = "AVAILABLE",
  }: {
    members?: Member[];
    custody?: { custodian: { name: string } } | null;
    status?: string;
  } = {}
) {
  return {
    type: "kit" as const,
    data: {
      id,
      status,
      custody,
      assetKits: members.map((m) => ({
        asset: {
          status: "AVAILABLE",
          type: "INDIVIDUAL",
          title: `Member ${m.id}`,
          ...m,
        },
      })),
    } as never,
  };
}

const HELD = { custodian: { name: "Sam" } };

/** When an asset was taken out of service. */
const OUT = "2026-11-20T09:00:00.000Z";

/** Builds with spies so resolve wiring can be asserted too. */
function build(
  items: ScanListItems,
  {
    bookingAssetIds = ["a1", "a2", "m1", "m2"],
    remainingByAssetId = {},
    alreadyCheckedOut = [],
    alreadyReturned = [],
    kitsBookedElsewhere = [],
    assetsInKitsBookedElsewhere = [],
  }: {
    bookingAssetIds?: string[];
    remainingByAssetId?: Record<string, number>;
    alreadyCheckedOut?: string[];
    alreadyReturned?: string[];
    kitsBookedElsewhere?: string[];
    assetsInKitsBookedElsewhere?: string[];
  } = {}
): PartialCheckoutBlockers & {
  removeAssetsFromList: ReturnType<typeof vi.fn>;
  removeItemsFromList: ReturnType<typeof vi.fn>;
} {
  // why: the drawer passes jotai atom setters; a spy records what is dropped
  const removeAssetsFromList = vi.fn();
  const removeItemsFromList = vi.fn();
  return {
    ...buildPartialCheckoutBlockers({
      items,
      bookingAssetIds: new Set(bookingAssetIds),
      remainingByAssetId,
      alreadyCheckedOut: new Set(alreadyCheckedOut),
      alreadyReturned: new Set(alreadyReturned),
      kitsBookedElsewhere: new Set(kitsBookedElsewhere),
      assetsInKitsBookedElsewhere: new Set(assetsInKitsBookedElsewhere),
      removeAssetsFromList,
      removeItemsFromList,
    }),
    removeAssetsFromList,
    removeItemsFromList,
  };
}

/** Ids of the blockers currently firing. */
function activeIds(built: PartialCheckoutBlockers): string[] {
  return built.blockerConfigs.filter((b) => b.condition).map((b) => b.id ?? "");
}

/** Every id a remove spy was asked to drop, across all its calls. */
function removedBy(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.flatMap(([ids]) => ids as string[]);
}

describe("buildPartialCheckoutBlockers", () => {
  it("declares exactly the blockers this suite covers", () => {
    const built = build({});
    expect(built.blockerConfigs.map((b) => b.id)).toEqual(EXPECTED_IDS);
  });

  it("raises nothing for a healthy scan", () => {
    const built = build({
      qr1: assetItem({ id: "a1" }),
      qr2: kitItem("k1", { members: [{ id: "m1" }] }),
    });
    expect(activeIds(built)).toEqual([]);
  });

  it("assets-not-in-booking: an asset this booking does not hold", () => {
    const built = build({ qr1: assetItem({ id: "other" }) });
    expect(activeIds(built)).toEqual(["assets-not-in-booking"]);
    built.blockerConfigs
      .find((b) => b.id === "assets-not-in-booking")
      ?.onResolve();
    expect(built.removeAssetsFromList).toHaveBeenCalledWith(["other"]);
  });

  it("assets-already-checked-out: an individual asset recorded as out", () => {
    const built = build(
      { qr1: assetItem({ id: "a1" }) },
      { alreadyCheckedOut: ["a1"] }
    );
    expect(activeIds(built)).toEqual(["assets-already-checked-out"]);
  });

  it("assets-already-checked-out: a quantity asset with units left stays scannable", () => {
    const built = build(
      { qr1: assetItem({ id: "a1", type: "QUANTITY_TRACKED" } as never) },
      { remainingByAssetId: { a1: 5 } }
    );
    expect(activeIds(built)).toEqual([]);
  });

  it("assets-in-custody: a booked asset someone holds", () => {
    const built = build({ qr1: assetItem({ id: "a1", status: "IN_CUSTODY" }) });
    expect(activeIds(built)).toEqual(["assets-in-custody"]);
  });

  it("assets-in-custody: a quantity-tracked pool with some units held does not block", () => {
    // 14 units, 6 held by two people: the pool reads IN_CUSTODY, and the one
    // unit this booking reserved is still free to go out.
    const built = build(
      {
        qr1: assetItem({
          id: "a1",
          type: "QUANTITY_TRACKED",
          status: "IN_CUSTODY",
        } as never),
      },
      { remainingByAssetId: { a1: 1 } }
    );
    expect(activeIds(built)).toEqual([]);
  });

  it("kits-already-checked-out: every booked member is already out", () => {
    const built = build(
      { qr1: kitItem("k1", { members: [{ id: "m1" }] }) },
      { alreadyCheckedOut: ["m1"] }
    );
    expect(activeIds(built)).toEqual(["kits-already-checked-out"]);
  });

  it("kit-in-custody: a kit with a custodian", () => {
    const built = build({
      qrKit: kitItem("k1", { members: [{ id: "m1" }], custody: HELD }),
    });
    expect(activeIds(built)).toEqual(["kit-in-custody"]);
    built.blockerConfigs.find((b) => b.id === "kit-in-custody")?.onResolve();
    // Kits are dropped by the CODE that scanned them.
    expect(built.removeItemsFromList).toHaveBeenCalledWith(["qrKit"]);
  });

  it("kit-in-custody: a kit of only quantity-tracked members still blocks", () => {
    // A quantity member's status says nothing about the kit: the kit is one
    // unit, and its custody row is what makes it unavailable.
    const built = build(
      {
        qrKit: kitItem("k1", {
          members: [
            { id: "m1", type: "QUANTITY_TRACKED" },
            { id: "m2", type: "QUANTITY_TRACKED" },
          ],
          custody: HELD,
        }),
      },
      { remainingByAssetId: { m1: 10, m2: 4 } }
    );
    expect(activeIds(built)).toEqual(["kit-in-custody"]);
  });

  it("kit-in-custody: a kit with no custodian does not block", () => {
    const built = build({
      qrKit: kitItem("k1", {
        members: [{ id: "m1", type: "QUANTITY_TRACKED" }],
      }),
    });
    expect(activeIds(built)).not.toContain("kit-in-custody");
  });

  it("kits-booked-elsewhere: a kit another booking holds, e.g. still out on an overdue one", () => {
    const built = build(
      {
        qrKit: kitItem("k1", {
          members: [{ id: "m1", type: "QUANTITY_TRACKED" }],
        }),
      },
      { kitsBookedElsewhere: ["k1"], assetsInKitsBookedElsewhere: ["m1"] }
    );
    expect(activeIds(built)).toEqual(["kits-booked-elsewhere"]);
    built.blockerConfigs
      .find((b) => b.id === "kits-booked-elsewhere")
      ?.onResolve();
    expect(built.removeItemsFromList).toHaveBeenCalledWith(["qrKit"]);
  });

  it("kits-booked-elsewhere: a kit no other booking holds does not block", () => {
    const built = build(
      { qrKit: kitItem("k1", { members: [{ id: "m1" }] }) },
      { kitsBookedElsewhere: ["k2"] }
    );
    expect(activeIds(built)).toEqual([]);
  });

  it("kit-assets-booked-elsewhere: a member scanned on its own, from a kit another booking holds", () => {
    // The submit sends every slice of a scanned asset, kit slice included, so
    // the server refuses it as it would the kit.
    const built = build(
      { qrAsset: assetItem({ id: "m1", type: "QUANTITY_TRACKED" } as never) },
      {
        remainingByAssetId: { m1: 2 },
        kitsBookedElsewhere: ["k1"],
        assetsInKitsBookedElsewhere: ["m1"],
      }
    );
    expect(activeIds(built)).toEqual(["kit-assets-booked-elsewhere"]);
    built.blockerConfigs
      .find((b) => b.id === "kit-assets-booked-elsewhere")
      ?.onResolve();
    expect(built.removeItemsFromList).toHaveBeenCalledWith(["qrAsset"]);
  });

  it("kit-assets-booked-elsewhere: a member scanned with its held kit is reported once, on the kit", () => {
    const built = build(
      {
        qrAsset: assetItem({ id: "m1", assetKits: [{ kitId: "k1" }] as never }),
        qrKit: kitItem("k1", { members: [{ id: "m1" }] }),
      },
      { kitsBookedElsewhere: ["k1"], assetsInKitsBookedElsewhere: ["m1"] }
    );
    expect(activeIds(built)).toEqual([
      "kits-booked-elsewhere",
      "redundant-kit-assets",
    ]);
  });

  it("redundant-kit-assets: a member scanned alongside its kit", () => {
    const built = build({
      qrAsset: assetItem({ id: "m1", assetKits: [{ kitId: "k1" }] as never }),
      qrKit: kitItem("k1", { members: [{ id: "m1" }] }),
    });
    expect(activeIds(built)).toEqual(["redundant-kit-assets"]);
    built.blockerConfigs
      .find((b) => b.id === "redundant-kit-assets")
      ?.onResolve();
    expect(built.removeItemsFromList).toHaveBeenCalledWith(["qrAsset"]);
  });

  it("kits-not-in-booking: a kit none of whose members are booked", () => {
    const built = build({
      qrKit: kitItem("k1", { members: [{ id: "elsewhere" }] }),
    });
    expect(activeIds(built)).toEqual(["kits-not-in-booking"]);
  });

  it("assets-archived: an archived booked asset, resolved by dropping it", () => {
    const built = build({
      qr1: assetItem({ id: "a1", archivedAt: new Date() }),
      qr2: assetItem({ id: "a2" }),
    });
    expect(activeIds(built)).toEqual(["assets-archived"]);
    built.blockerConfigs.find((b) => b.id === "assets-archived")?.onResolve?.();
    expect(removedBy(built.removeAssetsFromList)).toEqual(["a1"]);
  });

  it("assets-archived: an active asset does not block", () => {
    const built = build({ qr1: assetItem({ id: "a1", archivedAt: null }) });
    expect(activeIds(built)).not.toContain("assets-archived");
  });

  it("assets-archived: says archived, never out of service", () => {
    const built = build({
      qr1: assetItem({ id: "a1", archivedAt: new Date() }),
    });
    expect(
      built.blockerConfigs.find((b) => b.id === "assets-archived")?.description
    ).toBe(
      "Archived assets cannot be checked out. Remove them from the list to continue."
    );
  });

  it("assets-out-of-service: a booked asset still to go out, resolved by dropping it", () => {
    const built = build({
      qr1: assetItem({ id: "a1", outOfServiceAt: OUT } as never),
      qr2: assetItem({ id: "a2" }),
    });
    expect(activeIds(built)).toEqual(["assets-out-of-service"]);
    built.blockerConfigs
      .find((b) => b.id === "assets-out-of-service")
      ?.onResolve?.();
    expect(removedBy(built.removeAssetsFromList)).toEqual(["a1"]);
  });

  it("assets-out-of-service: one this booking already sent out may end, so it does not block", () => {
    const built = build(
      { qr1: assetItem({ id: "a1", outOfServiceAt: OUT } as never) },
      { alreadyCheckedOut: ["a1"] }
    );
    expect(activeIds(built)).not.toContain("assets-out-of-service");
  });

  it("kits-with-out-of-service-assets: a member still to go out refuses the whole kit", () => {
    // The drawer expands a scanned kit into its eligible members; without
    // this the healthy members would go out and the broken one stay behind.
    const built = build({
      qr1: kitItem("k1", {
        members: [{ id: "m1" }, { id: "m2", outOfServiceAt: OUT }],
      }),
    });
    expect(activeIds(built)).toEqual(["kits-with-out-of-service-assets"]);
    built.blockerConfigs
      .find((b) => b.id === "kits-with-out-of-service-assets")
      ?.onResolve?.();
    expect(removedBy(built.removeItemsFromList)).toEqual(["qr1"]);
  });

  it("kits-with-out-of-service-assets: a member this booking already sent out or took back does not hold the kit", () => {
    const sentOut = build(
      {
        qr1: kitItem("k1", {
          members: [{ id: "m1" }, { id: "m2", outOfServiceAt: OUT }],
        }),
      },
      { alreadyCheckedOut: ["m2"] }
    );
    expect(activeIds(sentOut)).not.toContain("kits-with-out-of-service-assets");

    const returned = build(
      {
        qr1: kitItem("k1", {
          members: [{ id: "m1" }, { id: "m2", outOfServiceAt: OUT }],
        }),
      },
      { alreadyReturned: ["m2"] }
    );
    expect(activeIds(returned)).not.toContain(
      "kits-with-out-of-service-assets"
    );
  });

  it("kits-with-out-of-service-assets: a member the kit gained without a slice on the booking still refuses the kit", () => {
    // The server judges a kit by its current members, so m3 counts although
    // the booking holds no row for it.
    const built = build({
      qr1: kitItem("k1", {
        members: [{ id: "m1" }, { id: "m3", outOfServiceAt: OUT }],
      }),
    });
    expect(activeIds(built)).toEqual(["kits-with-out-of-service-assets"]);
  });

  it("invalid-codes: a code that resolved to nothing", () => {
    const built = build({ qr1: { error: "No such code" } });
    expect(activeIds(built)).toEqual(["invalid-codes"]);
  });

  it("resolve-all drops every blocked row, assets by id and kits by code", () => {
    const built = build({
      qr1: assetItem({ id: "other" }),
      qr2: assetItem({ id: "a1", status: "IN_CUSTODY" }),
      qrKit: kitItem("k1", { members: [{ id: "m1" }], custody: HELD }),
      qrBad: { error: "No such code" },
    });

    // What "Resolve all" runs: every shown blocker's own fix.
    built.blockerConfigs
      .filter((b) => b.condition)
      .forEach((b) => b.onResolve());

    expect(removedBy(built.removeAssetsFromList)).toEqual(["other"]);
    expect(removedBy(built.removeItemsFromList)).toEqual(
      expect.arrayContaining(["qr2", "qrKit", "qrBad"])
    );
  });
});
