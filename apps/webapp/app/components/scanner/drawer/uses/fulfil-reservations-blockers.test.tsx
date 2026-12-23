/**
 * Every blocker the fulfil-reservations drawer can raise, one case each.
 *
 * The contract: for each blocker id, a row in that state raises it, and a
 * healthy row does not. `EXPECTED_IDS` pins the set itself, so adding a
 * blocker without a case here fails rather than passing silently.
 *
 * @see {@link file://./fulfil-reservations-blockers.tsx}
 */

import { describe, expect, it, vi } from "vitest";

import type { ScanListItems } from "~/atoms/qr-scanner";
import type { AssetFromQr } from "~/routes/api+/get-scanned-item.$qrId";

import {
  buildFulfilReservationsBlockers,
  sentOutAssetKitIdsOf,
} from "./fulfil-reservations-blockers";
import type { ScanBlockers } from "./scan-blocker-helpers";

/** Every blocker the drawer declares, in order. */
const EXPECTED_IDS = [
  "kit-members",
  "assets-out-of-service",
  "kits-with-out-of-service-assets",
  "invalid-codes",
];

/** When an asset was taken out of service. */
const OUT = "2026-11-20T09:00:00.000Z";

/** A scanned asset row, cut down to the fields the blockers read. */
function assetItem(asset: Partial<AssetFromQr> & { id: string }) {
  return {
    type: "asset" as const,
    data: {
      type: "INDIVIDUAL",
      status: "AVAILABLE",
      archivedAt: null,
      outOfServiceAt: null,
      assetKits: [],
      ...asset,
    } as unknown as AssetFromQr,
  };
}

/**
 * A scanned kit row whose members are in service unless overridden. Member
 * `i` of kit `id` is the asset `${id}-m${i}`, in the membership
 * `ak-${id}-m${i}`.
 */
function kitItem(
  id: string,
  members: { archivedAt?: string | null; outOfServiceAt?: string | null }[]
) {
  return {
    type: "kit" as const,
    data: {
      id,
      status: "AVAILABLE",
      assetKits: members.map((m, i) => ({
        id: `ak-${id}-m${i}`,
        asset: {
          id: `${id}-m${i}`,
          title: `${id} member ${i}`,
          status: "AVAILABLE",
          archivedAt: m.archivedAt ?? null,
          outOfServiceAt: m.outOfServiceAt ?? null,
        },
      })),
    } as never,
  };
}

/** A slice of the booking that has left: standalone, or of a membership. */
const sentOut = (assetKitId: string | null) => ({
  assetKitId,
  checkedOutAt: new Date(OUT),
});

/** Builds with spies so resolve wiring can be asserted too. */
function build(
  items: ScanListItems,
  kitMemberScanIds: string[] = [],
  sentOutSlices: ReturnType<typeof sentOut>[] = []
) {
  // why: the drawer passes jotai atom setters; a spy records what is dropped
  const removeAssetsFromList = vi.fn();
  const removeItemsFromList = vi.fn();
  return {
    ...buildFulfilReservationsBlockers({
      items,
      kitMemberScanIds,
      sentOutAssetKitIds: sentOutAssetKitIdsOf(sentOutSlices),
      removeAssetsFromList,
      removeItemsFromList,
    }),
    removeAssetsFromList,
    removeItemsFromList,
  };
}

/** Ids of the blockers currently firing. */
function activeIds(built: ScanBlockers): string[] {
  return built.blockerConfigs.filter((b) => b.condition).map((b) => b.id ?? "");
}

/** Every id a remove spy was asked to drop, across all its calls. */
function removedBy(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.flatMap(([ids]) => ids as string[]);
}

describe("buildFulfilReservationsBlockers", () => {
  it("declares exactly the blockers this suite covers", () => {
    expect(build({}).blockerConfigs.map((b) => b.id)).toEqual(EXPECTED_IDS);
  });

  it("raises nothing for a healthy scan", () => {
    const built = build({
      qr1: assetItem({ id: "a1" }),
      qr2: kitItem("k1", [{}, {}]),
    });
    expect(activeIds(built)).toEqual([]);
  });

  it("kit-members: a member scanned without its kit, resolved by dropping it", () => {
    const built = build({ qr1: assetItem({ id: "a1" }) }, ["a1"]);
    expect(activeIds(built)).toEqual(["kit-members"]);
    built.blockerConfigs.find((b) => b.id === "kit-members")?.onResolve();
    expect(removedBy(built.removeAssetsFromList)).toEqual(["a1"]);
  });

  it("assets-out-of-service: an out-of-service asset, resolved by dropping it", () => {
    const built = build({
      qr1: assetItem({ id: "a1", outOfServiceAt: new Date(OUT) }),
      qr2: assetItem({ id: "a2" }),
    });
    expect(activeIds(built)).toEqual(["assets-out-of-service"]);
    built.blockerConfigs
      .find((b) => b.id === "assets-out-of-service")
      ?.onResolve();
    expect(removedBy(built.removeAssetsFromList)).toEqual(["a1"]);
  });

  it("assets-out-of-service: an archived asset is not reported as out of service", () => {
    const built = build({
      qr1: assetItem({
        id: "a1",
        archivedAt: new Date(OUT),
        outOfServiceAt: new Date(OUT),
      }),
    });
    expect(activeIds(built)).toEqual([]);
  });

  it("kits-with-out-of-service-assets: one member out of service refuses the whole kit", () => {
    const built = build({
      qr1: kitItem("k1", [{}, { outOfServiceAt: OUT }]),
      qr2: kitItem("k2", [{}]),
    });
    expect(activeIds(built)).toEqual(["kits-with-out-of-service-assets"]);
    built.blockerConfigs
      .find((b) => b.id === "kits-with-out-of-service-assets")
      ?.onResolve();
    expect(removedBy(built.removeItemsFromList)).toEqual(["qr1"]);
  });

  it("kits-with-out-of-service-assets: a member the booking already sent out with the kit does not hold it back", () => {
    // Sent out (and since returned) as a slice of this kit, before it went
    // out of service. The other member is in service.
    const built = build(
      { qr1: kitItem("k1", [{}, { outOfServiceAt: OUT }]) },
      [],
      [sentOut("ak-k1-m1")]
    );
    expect(activeIds(built)).toEqual([]);
  });

  it("kits-with-out-of-service-assets: a member the booking sent out only on its own still holds the kit back", () => {
    // The member went out on a standalone slice before it joined the kit; its
    // slice of the kit has not gone out, and the check-out refuses it.
    const built = build(
      { qr1: kitItem("k1", [{}, { outOfServiceAt: OUT }]) },
      [],
      [sentOut(null)]
    );
    expect(activeIds(built)).toEqual(["kits-with-out-of-service-assets"]);
  });

  it("kits-with-out-of-service-assets: a member sent out with another kit still holds this one back", () => {
    const built = build(
      { qr1: kitItem("k1", [{}, { outOfServiceAt: OUT }]) },
      [],
      [sentOut("ak-k2-m1")]
    );
    expect(activeIds(built)).toEqual(["kits-with-out-of-service-assets"]);
  });

  it("kits-with-out-of-service-assets: a sent-out member does not excuse another one still to go", () => {
    const built = build(
      {
        qr1: kitItem("k1", [{ outOfServiceAt: OUT }, { outOfServiceAt: OUT }]),
      },
      [],
      [sentOut("ak-k1-m1")]
    );
    expect(activeIds(built)).toEqual(["kits-with-out-of-service-assets"]);
  });

  it("kits-with-out-of-service-assets: an archived out-of-service member is left out", () => {
    const built = build({
      qr1: kitItem("k1", [{}, { archivedAt: OUT, outOfServiceAt: OUT }]),
    });
    expect(activeIds(built)).toEqual([]);
  });

  it("invalid-codes: a code that resolved to nothing", () => {
    const built = build({ qr1: { error: "No such code" } } as never);
    expect(activeIds(built)).toEqual(["invalid-codes"]);
    built.blockerConfigs.find((b) => b.id === "invalid-codes")?.onResolve();
    expect(removedBy(built.removeItemsFromList)).toEqual(["qr1"]);
  });
});
