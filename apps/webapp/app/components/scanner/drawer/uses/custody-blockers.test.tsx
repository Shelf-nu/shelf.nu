/**
 * Every blocker the two custody drawers can raise, one case each.
 *
 * A missing blocker is not a missing warning. A scanned row the drawer cannot
 * act on is submitted anyway, skipped by the service, and reported as a
 * success, so the operator is told the hand-over happened when nothing moved.
 * Three of those shipped from these two drawers, all found by hand in a
 * browser, because the list was derived inside a component nothing mounts.
 *
 * The contract these pin: for each blocker id, a row in that state raises it,
 * and a healthy row does not. `EXPECTED_*_IDS` pins the set itself, so adding
 * a blocker without a case here fails rather than passing silently.
 *
 * @see {@link file://./custody-blockers.tsx}
 */

import { describe, expect, it, vi } from "vitest";

import type { ScanListItems } from "~/atoms/qr-scanner";
import type { AssetFromQr } from "~/routes/api+/get-scanned-item.$qrId";

import {
  buildAssignCustodyBlockers,
  buildReleaseCustodyBlockers,
  type CustodyBlockers,
} from "./custody-blockers";

/** Every blocker the assign drawer declares, in order. */
const EXPECTED_ASSIGN_IDS = [
  "qty-nothing-free",
  "qty-source-empty",
  "assets-already-in-custody",
  "assets-checked-out",
  "assets-part-of-kit",
  "kits-in-custody",
  "kits-with-assets-in-custody",
  "kits-checked-out",
  "assets-archived",
  "kits-only-archived",
  "assets-out-of-service",
  "kits-with-out-of-service-assets",
  "invalid-codes",
];

/**
 * Every blocker the release drawer declares, in order. Never an out-of-service
 * one: anything already running on such an asset may end.
 */
const EXPECTED_RELEASE_IDS = [
  "qty-held-via-kit",
  "qty-nothing-held",
  "qty-several-holders",
  "assets-not-in-custody",
  "assets-part-of-kit",
  "kits-not-in-custody",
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
      custody: [],
      ...asset,
    } as unknown as AssetFromQr,
  };
}

/** A quantity-tracked asset row. `pickerMeta` drives the assign ceiling. */
function qtyItem(
  id: string,
  {
    available,
    custody = [],
    quantity = 100,
  }: {
    available?: number;
    custody?: {
      quantity: number;
      kitCustodyId: string | null;
      teamMemberId?: string;
    }[];
    quantity?: number;
  }
) {
  return assetItem({
    id,
    type: "QUANTITY_TRACKED",
    quantity,
    custody,
    ...(available === undefined
      ? {}
      : {
          pickerMeta: {
            maxAllowed: available,
            assetQuantity: quantity,
            unitOfMeasure: null,
          },
        }),
  } as Partial<AssetFromQr> & { id: string });
}

/**
 * A pool placed at two locations, A (nothing left) and B (`bLeft` left), plus
 * Unplaced (`unplacedLeft` left, omitted when undefined). Shows a picker.
 */
function multiSourceQtyItem(
  id: string,
  { bLeft, unplacedLeft }: { bLeft: number; unplacedLeft?: number }
) {
  const option = (value: string, locationId: string | null, left: number) => ({
    value,
    locationId,
    label: value,
    placed: 3,
    inCustody: 3 - left,
    left,
  });
  const options = [
    option("loc-a", "loc-a", 0),
    option("loc-b", "loc-b", bLeft),
    ...(unplacedLeft === undefined
      ? []
      : [option("unplaced", null, unplacedLeft)]),
  ];
  return assetItem({
    id,
    type: "QUANTITY_TRACKED",
    quantity: 10,
    pickerMeta: {
      maxAllowed: 4,
      assetQuantity: 10,
      unitOfMeasure: null,
      sources: { multiSource: true, options, poolAvailable: 4 },
    },
  } as unknown as Partial<AssetFromQr> & { id: string });
}

/** A scanned kit row. */
function kitItem(
  id: string,
  {
    status = "AVAILABLE",
    memberStatuses = [],
    memberArchivedAt = [],
    memberOutOfServiceAt = [],
  }: {
    status?: string;
    memberStatuses?: string[];
    /** Per member, in `memberStatuses` order; missing means active. */
    memberArchivedAt?: (string | null)[];
    /** Per member, in `memberStatuses` order; missing means in service. */
    memberOutOfServiceAt?: (string | null)[];
  } = {}
) {
  return {
    type: "kit" as const,
    data: {
      id,
      status,
      assetKits: memberStatuses.map((s, i) => ({
        asset: {
          id: `${id}-m${i}`,
          title: `${id} member ${i}`,
          status: s,
          archivedAt: memberArchivedAt[i] ?? null,
          outOfServiceAt: memberOutOfServiceAt[i] ?? null,
        },
      })),
    } as never,
  };
}

/** Builds with spies so resolve wiring can be asserted too. */
function build(
  which: "assign" | "release",
  items: ScanListItems,
  pickedSources: Record<string, string> = {}
): CustodyBlockers & {
  removeAssetsFromList: ReturnType<typeof vi.fn>;
  removeItemsFromList: ReturnType<typeof vi.fn>;
} {
  const removeAssetsFromList = vi.fn();
  const removeItemsFromList = vi.fn();
  const args = { items, removeAssetsFromList, removeItemsFromList };
  return {
    ...(which === "assign"
      ? buildAssignCustodyBlockers({ ...args, pickedSources })
      : buildReleaseCustodyBlockers(args)),
    removeAssetsFromList,
    removeItemsFromList,
  };
}

/** Ids of the blockers currently firing. */
function activeIds(built: CustodyBlockers): string[] {
  return built.blockerConfigs.filter((b) => b.condition).map((b) => b.id ?? "");
}

/** Every id a remove spy was asked to drop, across all its calls. */
function removedBy(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.flatMap(([ids]) => ids as string[]);
}

describe("buildAssignCustodyBlockers", () => {
  it("declares exactly the blockers this suite covers", () => {
    // Adding a blocker without a case below fails here rather than shipping
    // untested, which is how three missing blockers reached the browser.
    const built = build("assign", {});
    expect(built.blockerConfigs.map((b) => b.id)).toEqual(EXPECTED_ASSIGN_IDS);
  });

  it("raises nothing for a healthy scan", () => {
    const built = build("assign", {
      qr1: assetItem({ id: "a1" }),
      qr2: qtyItem("a2", { available: 40 }),
      qr3: kitItem("k1"),
    });
    expect(activeIds(built)).toEqual([]);
  });

  it("assets-archived: an archived asset, which still reads AVAILABLE", () => {
    const built = build("assign", {
      qr1: assetItem({ id: "a1", archivedAt: new Date() }),
      qr2: assetItem({ id: "a2" }),
    });
    expect(activeIds(built)).toEqual(["assets-archived"]);
    built.blockerConfigs.find((b) => b.id === "assets-archived")?.onResolve();
    expect(removedBy(built.removeAssetsFromList)).toEqual(["a1"]);
  });

  it("kits-only-archived: a kit whose every member is archived", () => {
    const built = build("assign", {
      qr1: kitItem("k1", {
        memberStatuses: ["AVAILABLE", "AVAILABLE"],
        memberArchivedAt: ["2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z"],
      }),
    });
    expect(activeIds(built)).toEqual(["kits-only-archived"]);
    built.blockerConfigs
      .find((b) => b.id === "kits-only-archived")
      ?.onResolve();
    expect(removedBy(built.removeItemsFromList)).toEqual(["qr1"]);
  });

  it("kits-only-archived: does not fire while one member is active", () => {
    const built = build("assign", {
      qr1: kitItem("k1", {
        memberStatuses: ["AVAILABLE", "AVAILABLE"],
        memberArchivedAt: ["2026-10-01T00:00:00Z", null],
      }),
    });
    expect(activeIds(built)).toEqual([]);
  });

  it("qty-nothing-free: a quantity row with no units left", () => {
    const built = build("assign", { qr1: qtyItem("a1", { available: 0 }) });
    expect(activeIds(built)).toEqual(["qty-nothing-free"]);
    expect(built.blockerConfigs[0].count).toBe(1);
  });

  it("qty-nothing-free: does not fire while units remain", () => {
    const built = build("assign", { qr1: qtyItem("a1", { available: 1 }) });
    expect(activeIds(built)).toEqual([]);
  });

  it("qty-source-empty: the picked location has nothing left", () => {
    const built = build(
      "assign",
      { qr1: multiSourceQtyItem("a1", { bLeft: 2 }) },
      { a1: "loc-a" }
    );
    expect(activeIds(built)).toEqual(["qty-source-empty"]);
    built.blockerConfigs.find((b) => b.id === "qty-source-empty")?.onResolve();
    expect(built.removeAssetsFromList).toHaveBeenCalledWith(["a1"]);
  });

  it("qty-source-empty: does not fire when the source in effect has units left", () => {
    // No pick: the default is B, which has units left.
    expect(
      activeIds(
        build("assign", { qr1: multiSourceQtyItem("a1", { bLeft: 2 }) })
      )
    ).toEqual([]);
    // Every location is empty: the default falls back to Unplaced.
    expect(
      activeIds(
        build("assign", {
          qr1: multiSourceQtyItem("a1", { bLeft: 0, unplacedLeft: 4 }),
        })
      )
    ).toEqual([]);
  });

  it("assets-already-in-custody: an individual asset held by someone", () => {
    const built = build("assign", {
      qr1: assetItem({ id: "a1", status: "IN_CUSTODY" }),
    });
    expect(activeIds(built)).toEqual(["assets-already-in-custody"]);
  });

  it("assets-checked-out: an individual asset out on a booking", () => {
    const built = build("assign", {
      qr1: assetItem({ id: "a1", status: "CHECKED_OUT" }),
    });
    expect(activeIds(built)).toEqual(["assets-checked-out"]);
  });

  it("status blockers never judge a quantity row", () => {
    // `Asset.status` is one flag for the whole row, so a quantity pool reads
    // IN_CUSTODY while a single unit is held and the rest is free stock.
    const built = build("assign", {
      qr1: qtyItem("a1", { available: 40 }),
    });
    const qty = { ...built.blockerConfigs[0] };
    expect(qty.id).toBe("qty-nothing-free");
    expect(activeIds(built)).toEqual([]);
  });

  it("assets-part-of-kit: an individual member of a kit", () => {
    const built = build("assign", {
      qr1: assetItem({ id: "a1", assetKits: [{ kitId: "k1" }] as never }),
    });
    expect(activeIds(built)).toEqual(["assets-part-of-kit"]);
  });

  it("assets-part-of-kit: a quantity member is allowed, its free pool is usable", () => {
    const built = build("assign", {
      qr1: qtyItem("a1", { available: 40 }),
    });
    expect(activeIds(built)).not.toContain("assets-part-of-kit");
  });

  it("kits-in-custody, kits-with-assets-in-custody, kits-checked-out", () => {
    expect(
      activeIds(
        build("assign", { qr1: kitItem("k1", { status: "IN_CUSTODY" }) })
      )
    ).toEqual(["kits-in-custody"]);

    expect(
      activeIds(
        build("assign", {
          qr1: kitItem("k1", { memberStatuses: ["IN_CUSTODY"] }),
        })
      )
    ).toEqual(["kits-with-assets-in-custody"]);

    expect(
      activeIds(
        build("assign", { qr1: kitItem("k1", { status: "CHECKED_OUT" }) })
      )
    ).toEqual(["kits-checked-out"]);
  });

  it("invalid-codes: a code that resolved to nothing", () => {
    const built = build("assign", { qr1: { error: "No such code" } });
    expect(activeIds(built)).toEqual(["invalid-codes"]);
  });

  it("resolve-all drops every blocked row, assets by id and kits by code", () => {
    const built = build("assign", {
      qr1: qtyItem("a1", { available: 0 }),
      qr2: assetItem({ id: "a2", status: "IN_CUSTODY" }),
      qrKit: kitItem("k1", { status: "CHECKED_OUT" }),
      qrBad: { error: "No such code" },
    });

    // What "Resolve all" runs: every shown blocker's own fix.
    built.blockerConfigs
      .filter((b) => b.condition)
      .forEach((b) => b.onResolve());

    expect(removedBy(built.removeAssetsFromList)).toEqual(
      expect.arrayContaining(["a1", "a2"])
    );
    // Kits and unresolved codes are keyed by the CODE, not the kit id.
    expect(removedBy(built.removeItemsFromList)).toEqual(
      expect.arrayContaining(["qrKit", "qrBad"])
    );
  });
});

describe("buildAssignCustodyBlockers: out of service", () => {
  const OUT = "2026-11-20T09:00:00.000Z";

  it("assets-out-of-service: an out-of-service asset, which still reads AVAILABLE", () => {
    const built = build("assign", {
      qr1: assetItem({ id: "a1", outOfServiceAt: new Date(OUT) }),
      qr2: assetItem({ id: "a2" }),
    });
    expect(activeIds(built)).toEqual(["assets-out-of-service"]);
    built.blockerConfigs
      .find((b) => b.id === "assets-out-of-service")
      ?.onResolve();
    expect(removedBy(built.removeAssetsFromList)).toEqual(["a1"]);
  });

  it("assets-out-of-service: an asset that is also archived raises only the archived blocker", () => {
    const built = build("assign", {
      qr1: assetItem({
        id: "a1",
        archivedAt: new Date(OUT),
        outOfServiceAt: new Date(OUT),
      }),
    });
    expect(activeIds(built)).toEqual(["assets-archived"]);
  });

  it("kits-with-out-of-service-assets: one member out of service refuses the whole kit", () => {
    const built = build("assign", {
      qr1: kitItem("k1", {
        memberStatuses: ["AVAILABLE", "AVAILABLE"],
        memberOutOfServiceAt: [null, OUT],
      }),
      qr2: kitItem("k2", { memberStatuses: ["AVAILABLE"] }),
    });
    expect(activeIds(built)).toEqual(["kits-with-out-of-service-assets"]);
    built.blockerConfigs
      .find((b) => b.id === "kits-with-out-of-service-assets")
      ?.onResolve();
    expect(removedBy(built.removeItemsFromList)).toEqual(["qr1"]);
  });

  it("kits-with-out-of-service-assets: an archived out-of-service member is left out, like any archived member", () => {
    const built = build("assign", {
      qr1: kitItem("k1", {
        memberStatuses: ["AVAILABLE", "AVAILABLE"],
        memberArchivedAt: [OUT, null],
        memberOutOfServiceAt: [OUT, null],
      }),
    });
    expect(activeIds(built)).toEqual([]);
  });
});

describe("buildReleaseCustodyBlockers", () => {
  it("declares exactly the blockers this suite covers", () => {
    const built = build("release", {});
    expect(built.blockerConfigs.map((b) => b.id)).toEqual(EXPECTED_RELEASE_IDS);
  });

  it("raises nothing for an out-of-service asset or kit member being released", () => {
    const built = build("release", {
      qr1: assetItem({
        id: "a1",
        status: "IN_CUSTODY",
        outOfServiceAt: new Date("2026-11-20T09:00:00.000Z"),
      }),
      qr2: kitItem("k1", {
        status: "IN_CUSTODY",
        memberStatuses: ["IN_CUSTODY"],
        memberOutOfServiceAt: ["2026-11-20T09:00:00.000Z"],
      }),
    });
    expect(activeIds(built)).toEqual([]);
  });

  it("raises nothing for a healthy scan", () => {
    const built = build("release", {
      qr1: assetItem({ id: "a1", status: "IN_CUSTODY" }),
      qr2: qtyItem("a2", { custody: [{ quantity: 5, kitCustodyId: null }] }),
      qr3: kitItem("k1", { status: "IN_CUSTODY" }),
    });
    expect(activeIds(built)).toEqual([]);
  });

  it("qty-held-via-kit: every unit came from the kit's custody", () => {
    const built = build("release", {
      qr1: qtyItem("a1", { custody: [{ quantity: 30, kitCustodyId: "kc1" }] }),
    });
    expect(activeIds(built)).toEqual(["qty-held-via-kit"]);
  });

  it("qty-nothing-held: nobody holds any units", () => {
    // Distinct from the kit case on purpose: telling an operator to scan a kit
    // for an asset that simply is not in custody sends them looking for one
    // that does not have it.
    const built = build("release", { qr1: qtyItem("a1", { custody: [] }) });
    expect(activeIds(built)).toEqual(["qty-nothing-held"]);
  });

  it("qty-several-holders: a release scan names no custodian", () => {
    const built = build("release", {
      qr1: qtyItem("a1", {
        custody: [
          { quantity: 5, kitCustodyId: null, teamMemberId: "tm-1" },
          { quantity: 3, kitCustodyId: null, teamMemberId: "tm-2" },
        ],
      }),
    });
    expect(activeIds(built)).toEqual(["qty-several-holders"]);
  });

  it("one person holding units from two locations is one holder", () => {
    // One operator row per source location: the same person, not two.
    const built = build("release", {
      qr1: qtyItem("a1", {
        custody: [
          { quantity: 2, kitCustodyId: null, teamMemberId: "tm-1" },
          { quantity: 1, kitCustodyId: null, teamMemberId: "tm-1" },
        ],
      }),
    });
    expect(activeIds(built)).toEqual([]);
  });

  it("a kit holder does not make a single-holder asset look shared", () => {
    const built = build("release", {
      qr1: qtyItem("a1", {
        custody: [
          { quantity: 5, kitCustodyId: null },
          { quantity: 30, kitCustodyId: "kc1" },
        ],
      }),
    });
    expect(activeIds(built)).toEqual([]);
  });

  it("assets-not-in-custody: an individual asset nobody holds", () => {
    const built = build("release", {
      qr1: assetItem({ id: "a1", status: "AVAILABLE" }),
    });
    expect(activeIds(built)).toEqual(["assets-not-in-custody"]);
  });

  it("assets-part-of-kit: an individual member of a kit", () => {
    const built = build("release", {
      qr1: assetItem({
        id: "a1",
        status: "IN_CUSTODY",
        assetKits: [{ kitId: "k1" }] as never,
      }),
    });
    expect(activeIds(built)).toEqual(["assets-part-of-kit"]);
  });

  it("kits-not-in-custody: a kit nobody holds", () => {
    const built = build("release", { qr1: kitItem("k1") });
    expect(activeIds(built)).toEqual(["kits-not-in-custody"]);
  });

  it("invalid-codes: a code that resolved to nothing", () => {
    const built = build("release", { qr1: { error: "No such code" } });
    expect(activeIds(built)).toEqual(["invalid-codes"]);
  });

  it("resolve-all drops every blocked row, assets by id and kits by code", () => {
    const built = build("release", {
      qr1: qtyItem("a1", { custody: [] }),
      qr2: assetItem({ id: "a2", status: "AVAILABLE" }),
      qrKit: kitItem("k1"),
      qrBad: { error: "No such code" },
    });

    // What "Resolve all" runs: every shown blocker's own fix.
    built.blockerConfigs
      .filter((b) => b.condition)
      .forEach((b) => b.onResolve());

    expect(removedBy(built.removeAssetsFromList)).toEqual(
      expect.arrayContaining(["a1", "a2"])
    );
    expect(removedBy(built.removeItemsFromList)).toEqual(
      expect.arrayContaining(["qrKit", "qrBad"])
    );
  });
});
