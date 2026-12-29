/**
 * Consumer-side contract for the out-of-service display rule and words in
 * `@shelf/labels`.
 *
 * `@shelf/labels` is plain JavaScript with a hand-written `index.d.ts`, and
 * nothing inside the package checks the declarations against the code. This
 * file pins the documented shape from the side that compiles it: the webapp
 * typecheck fails here when `index.d.ts` drifts (a renamed state, a widened
 * label, a chip flag allowed where it cannot apply, a changed signature), and
 * the runtime assertions fail when `index.js` stops returning what the
 * declarations promise for the Prisma values this app passes in.
 *
 * The rules themselves are tested in the package (`packages/labels/index.test.js`).
 *
 * @see {@link file://../../../../../../packages/labels/index.d.ts}
 * @see {@link file://./asset-status-badge.tsx}
 */

import { AssetStatus, KitStatus } from "@prisma/client";
import {
  ASSET_CHIP_LABELS,
  OUT_OF_SERVICE_ACTION_LABELS,
  OUT_OF_SERVICE_REASON_MAX_LENGTH,
  OUT_OF_SERVICE_REASON_MIN_LENGTH,
  OUT_OF_SERVICE_REFUSAL_REASON,
  assetDisplayState,
  isOutOfService,
  kitDisplayState,
  kitsWithOutOfServiceAssetsRefusal,
  outOfServiceAssetsRefusal,
  outOfServiceIsOverdue,
  toOutOfServiceDateString,
  type AssetDisplayState,
  type KitDisplayState,
} from "@shelf/labels";
import { describe, expect, expectTypeOf, it } from "vitest";

/** The documented states, spelled out so a rename in `index.d.ts` fails here. */
type DocumentedState =
  | "ARCHIVED"
  | "OUT_OF_SERVICE"
  | "AVAILABLE"
  | "IN_CUSTODY"
  | "CHECKED_OUT";

describe("assetDisplayState declarations", () => {
  it("take the Prisma status and the two stamps in either app's shape", () => {
    expectTypeOf(assetDisplayState).parameter(0).toEqualTypeOf<{
      status: AssetStatus;
      archivedAt?: Date | string | null;
      outOfServiceAt?: Date | string | null;
    }>();
  });

  it("return the documented state, label and chip flag", () => {
    expectTypeOf(assetDisplayState).returns.toEqualTypeOf<AssetDisplayState>();
    expectTypeOf<AssetDisplayState["state"]>().toEqualTypeOf<DocumentedState>();
    expectTypeOf<AssetDisplayState["label"]>().toEqualTypeOf<
      "Archived" | "Out of service" | "Available" | "In custody" | "Checked out"
    >();
    expectTypeOf<
      AssetDisplayState["outOfServiceChip"]
    >().toEqualTypeOf<boolean>();
  });

  it("only allow the chip beside a status that says someone holds the asset", () => {
    expectTypeOf<
      Extract<
        AssetDisplayState,
        { state: "ARCHIVED" | "OUT_OF_SERVICE" | "AVAILABLE" }
      >["outOfServiceChip"]
    >().toEqualTypeOf<false>();
    expectTypeOf<
      Extract<
        AssetDisplayState,
        { state: "IN_CUSTODY" | "CHECKED_OUT" }
      >["outOfServiceChip"]
    >().toEqualTypeOf<boolean>();
  });

  it("return what the declarations promise for every Prisma status", () => {
    const outOfServiceAt = new Date("2026-12-01T09:30:00.000Z");

    expect(
      Object.values(AssetStatus).map((status) =>
        assetDisplayState({ status, outOfServiceAt })
      )
    ).toEqual([
      {
        state: "OUT_OF_SERVICE",
        label: "Out of service",
        outOfServiceChip: false,
      },
      { state: "IN_CUSTODY", label: "In custody", outOfServiceChip: true },
      { state: "CHECKED_OUT", label: "Checked out", outOfServiceChip: true },
    ]);
  });
});

describe("kitDisplayState declarations", () => {
  it("take every kit status the badge is drawn for", () => {
    expectTypeOf<KitStatus | "PARTIALLY_CHECKED_IN">().toMatchTypeOf<
      Parameters<typeof kitDisplayState>[0]["status"]
    >();
  });

  it("only allow the chip beside a status that says someone holds the kit", () => {
    expectTypeOf<
      Extract<
        KitDisplayState,
        { state: "OUT_OF_SERVICE" | "AVAILABLE" }
      >["outOfServiceChip"]
    >().toEqualTypeOf<false>();
  });

  it("return what the declarations promise for every Prisma kit status", () => {
    expect(
      Object.values(KitStatus).map((status) =>
        kitDisplayState({ status, outOfServiceMemberCount: 1 })
      )
    ).toEqual([
      {
        state: "OUT_OF_SERVICE",
        label: "Out of service",
        outOfServiceChip: false,
      },
      { state: "IN_CUSTODY", label: "In custody", outOfServiceChip: true },
      { state: "CHECKED_OUT", label: "Checked out", outOfServiceChip: true },
    ]);
  });
});

describe("out-of-service helper declarations", () => {
  it("keep the documented signatures", () => {
    expectTypeOf(isOutOfService)
      .parameter(0)
      .toEqualTypeOf<
        { outOfServiceAt?: Date | string | null } | null | undefined
      >();
    expectTypeOf(isOutOfService).returns.toEqualTypeOf<boolean>();

    expectTypeOf(toOutOfServiceDateString)
      .parameter(0)
      .toEqualTypeOf<Date | string | null | undefined>();
    expectTypeOf(toOutOfServiceDateString).returns.toEqualTypeOf<
      string | null
    >();

    expectTypeOf(outOfServiceIsOverdue).parameter(0).toEqualTypeOf<{
      until: string | null | undefined;
      today: string;
    }>();
    expectTypeOf(outOfServiceIsOverdue).returns.toEqualTypeOf<boolean>();

    expectTypeOf(outOfServiceAssetsRefusal).parameter(0).toEqualTypeOf<{
      titles: string[];
      action: "custody" | "booking" | "reserve" | "checkout";
      fix: "put-back" | "remove-from-list" | "remove-from-booking";
      canPutBack: boolean;
    }>();
    expectTypeOf(outOfServiceAssetsRefusal).returns.toEqualTypeOf<string>();

    expectTypeOf(kitsWithOutOfServiceAssetsRefusal).parameter(0).toEqualTypeOf<{
      kits: { name: string; outOfServiceTitles: string[] }[];
      action: "custody" | "booking" | "reserve" | "checkout";
      canPutBack: boolean;
    }>();
  });

  it("declare the literal values the code holds", () => {
    const reason: "out-of-service" = OUT_OF_SERVICE_REFUSAL_REASON;
    const min: 3 = OUT_OF_SERVICE_REASON_MIN_LENGTH;
    const max: 200 = OUT_OF_SERVICE_REASON_MAX_LENGTH;

    expect({ reason, min, max }).toEqual({
      reason: "out-of-service",
      min: 3,
      max: 200,
    });
    expect({ ...ASSET_CHIP_LABELS }).toEqual({
      OUT_OF_SERVICE: "Out of service",
      NOT_BOOKABLE: "Not bookable",
      KIT_HAS_OUT_OF_SERVICE_ASSET: "Has out-of-service asset",
    });
    expect({ ...OUT_OF_SERVICE_ACTION_LABELS }).toEqual({
      TAKE_OUT: "Take out of service",
      PUT_BACK: "Put back in service",
    });
  });
});
