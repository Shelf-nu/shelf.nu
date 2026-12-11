/**
 * Producer-shape pins for the scanner's Prisma selections.
 *
 * `AssetFromQr` / `KitFromQr` are derived from these objects and then CAST onto
 * `response.json()` in every scanner drawer. A cast is a claim, not a contract:
 * drop a field here and the consumer keeps compiling while the value silently
 * reads `undefined` at runtime. These cases are the only thing standing between
 * a narrowed `select` and a drawer that quietly stops matching.
 *
 * `ASSET_INCLUDE` is a Prisma `include`, so every Asset scalar ships by
 * default. Its nested relation selects still need pins: the kit and location
 * drawers read `assetKits` and `assetLocations` from them.
 *
 * @see {@link file://./scanner-includes.server.ts}
 * @see {@link file://./../components/scanner/drawer/uses/fulfil-reservations-drawer.tsx}
 */

import type { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";

import {
  ASSET_CUSTODY_INCLUDE,
  ASSET_INCLUDE,
  KIT_INCLUDE,
} from "./scanner-includes.server";

describe("KIT_INCLUDE", () => {
  it("carries each member's model id, so kit scans can match reservations", () => {
    // The fulfil drawer decides whether a kit member assigns an outstanding
    // `BookingModelRequest` by comparing this id. Absent, every member reads
    // `assetModelId: undefined` and no kit ever advances the progress strips —
    // with nothing thrown and nothing to typecheck.
    expect(KIT_INCLUDE.assetKits.select.asset.select.assetModelId).toBe(true);
  });

  it("carries the slice quantity of each membership", () => {
    // `AssetKit.quantity` is what a kit-driven `BookingAsset` row is worth.
    expect(KIT_INCLUDE.assetKits.select.quantity).toBe(true);
  });

  it("carries each member's title and out-of-service state, for the kit blockers", () => {
    // A kit with an out-of-service member takes no custody and no booking; the
    // drawers name the member and say why and until when. Absent, every
    // member reads as in service and the drawer reports a success the server
    // refuses.
    expect(KIT_INCLUDE.assetKits.select.asset.select).toMatchObject({
      title: true,
      outOfServiceAt: true,
      outOfServiceReason: true,
      outOfServiceUntil: true,
    });
  });

  it("keeps the fields the other scanner drawers branch on", () => {
    expect(KIT_INCLUDE.assetKits.select.id).toBe(true);
    expect(KIT_INCLUDE.assetKits.select.asset.select).toMatchObject({
      id: true,
      status: true,
      type: true,
      availableToBook: true,
      custody: true,
    });
  });
});

describe("custody selections", () => {
  it("carries which axis each asset-side custody row belongs to", () => {
    // The release scanner's ceiling counts operator-assigned rows only:
    // kit-inherited ones go back with the kit. Without this field every row
    // reads `kitCustodyId: undefined`, the filter keeps all of them, and the
    // input offers units the write refuses.
    expect(ASSET_CUSTODY_INCLUDE.custody.select.kitCustodyId).toBe(true);
  });

  it("carries the units each asset-side custody row holds", () => {
    // The release scanner bounds its quantity input by the sum across rows.
    // Absent, every row reads `quantity: undefined`, the sum is `NaN`, and the
    // input caps at nothing.
    expect(ASSET_CUSTODY_INCLUDE.custody.select.quantity).toBe(true);
  });

  it("carries each custodian's user id on both sides", () => {
    // The scanned-item endpoints redact custodians a restricted viewer may not
    // see and keep the viewer's own by matching this id. Absent, a restricted
    // viewer's own custody reads as someone else's and is redacted too.
    expect(ASSET_CUSTODY_INCLUDE.custody.select.custodian.select.userId).toBe(
      true
    );
    expect(KIT_INCLUDE.custody.select.custodian.select.userId).toBe(true);
  });

  it("refuses an asset-only field on the kit side at compile time", () => {
    // `Kit.custody` is a `KitCustody`, which has no `quantity`. Both scanned-item
    // endpoints resolve the asset and kit branches in one query, so an invalid
    // kit selection fails EVERY scan, and Prisma's error surfaces as "this code
    // doesn't belong to your current organization". Nothing at runtime can
    // catch that earlier than the build, which is what the `satisfies` clause
    // on `KIT_CUSTODY_INCLUDE` is for. If this directive ever reports itself as
    // unused, that clause has been dropped and the guard is gone.
    const withAssetOnlyField = {
      custody: {
        select: {
          // @ts-expect-error `quantity` exists on `Custody`, not `KitCustody`
          quantity: true,
        },
      },
    } satisfies Prisma.KitInclude;

    expect(withAssetOnlyField.custody.select).toBeDefined();
  });
});

describe("ASSET_INCLUDE", () => {
  it("carries each kit membership's kit id and name, for the kit drawer", () => {
    expect(ASSET_INCLUDE.assetKits.select.kitId).toBe(true);
    expect(ASSET_INCLUDE.assetKits.select.kit.select).toMatchObject({
      id: true,
      name: true,
    });
  });

  it("carries each placement's location id and name, for the location drawer", () => {
    expect(ASSET_INCLUDE.assetLocations.select.location.select).toMatchObject({
      id: true,
      name: true,
    });
  });
});
