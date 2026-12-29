/**
 * resolveKitAssignCustodyDisabledReason: why the kits index's bulk "Assign
 * custody" is disabled, the out-of-service members named as the server and the
 * kit page's own menu name them.
 *
 * @see {@link file://./bulk-assign-custody-disabled-reason.ts}
 */
import type { AssetStatus, AssetType } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { ALL_SELECTED_KEY } from "~/utils/list";
import type { AssignCustodyKitRow } from "./bulk-assign-custody-disabled-reason";
import {
  KIT_MEMBER_HELD_REASON,
  KIT_NOT_AVAILABLE_REASON,
  KIT_WITHOUT_ACTIVE_ASSETS_REASON,
  resolveKitAssignCustodyDisabledReason,
} from "./bulk-assign-custody-disabled-reason";

/** A kit member as the kits index loads it, available and in service. */
function member(
  title: string,
  overrides: {
    status?: AssetStatus;
    type?: AssetType;
    outOfServiceAt?: string;
    archivedAt?: string;
  } = {}
) {
  return {
    asset: {
      id: title,
      title,
      status: "AVAILABLE" as AssetStatus,
      type: "INDIVIDUAL" as AssetType,
      archivedAt: null,
      outOfServiceAt: null,
      ...overrides,
    },
  };
}

const BROKEN = { outOfServiceAt: "2026-12-01T09:30:00.000Z" };

const READY_KIT: AssignCustodyKitRow = {
  id: "kit-ready",
  name: "ZZ Ready Kit",
  status: "AVAILABLE",
  assetKits: [member("ZZ Tripod")],
};

const CAMERA_KIT: AssignCustodyKitRow = {
  id: "kit-camera",
  name: "ZZ Camera Kit",
  status: "AVAILABLE",
  assetKits: [member("ZZ Body"), member("ZZ Lens", BROKEN)],
};

const CAMERA_KIT_REFUSAL =
  'Kit "ZZ Camera Kit" cannot be put into custody because "ZZ Lens" is out of service. Put it back in service or remove it from the kit first.';

/** The reason for a selection, read by a member who may put assets back. */
function reasonFor(selectedKits: AssignCustodyKitRow[], canPutBack = true) {
  const disabled = resolveKitAssignCustodyDisabledReason({
    selectedKits,
    canPutBack,
  });
  return disabled ? disabled.reason : false;
}

describe("resolveKitAssignCustodyDisabledReason", () => {
  it("is enabled for available kits whose members are in service", () => {
    expect(reasonFor([READY_KIT])).toBe(false);
  });

  it("names the kit and its out-of-service member", () => {
    expect(reasonFor([READY_KIT, CAMERA_KIT])).toBe(CAMERA_KIT_REFUSAL);
  });

  it("tells a reader who can't put an asset back whom to ask", () => {
    expect(reasonFor([CAMERA_KIT], false)).toBe(
      'Kit "ZZ Camera Kit" cannot be put into custody because "ZZ Lens" is out of service. Ask an admin or manager to put it back in service.'
    );
  });

  it("ignores an archived out-of-service member, which takes no custody", () => {
    expect(
      reasonFor([
        {
          ...CAMERA_KIT,
          assetKits: [
            member("ZZ Body"),
            member("ZZ Lens", {
              ...BROKEN,
              archivedAt: "2026-12-02T09:30:00.000Z",
            }),
          ],
        },
      ])
    ).toBe(false);
  });

  it("names a held kit and an out-of-service member together", () => {
    const heldKit = { ...READY_KIT, status: "IN_CUSTODY" };

    expect(reasonFor([heldKit, CAMERA_KIT])).toBe(
      `${KIT_NOT_AVAILABLE_REASON} ${CAMERA_KIT_REFUSAL}`
    );
  });

  it("gives the held-member reason instead of the kit one when both apply", () => {
    expect(
      reasonFor([
        {
          ...READY_KIT,
          status: "CHECKED_OUT",
          assetKits: [member("ZZ Tripod", { status: "CHECKED_OUT" })],
        },
      ])
    ).toBe(KIT_MEMBER_HELD_REASON);
  });

  it("is enabled for a kit whose held member is quantity-tracked", () => {
    expect(
      reasonFor([
        {
          ...READY_KIT,
          assetKits: [
            member("ZZ Batteries", {
              type: "QUANTITY_TRACKED",
              status: "IN_CUSTODY",
            }),
          ],
        },
      ])
    ).toBe(false);
  });

  it("says a kit without an active asset has nothing to put into custody", () => {
    const emptyKit = { ...READY_KIT, id: "kit-empty", assetKits: [] };

    expect(reasonFor([READY_KIT, emptyKit])).toBe(
      KIT_WITHOUT_ACTIVE_ASSETS_REASON
    );
    expect(reasonFor([emptyKit, CAMERA_KIT])).toBe(
      `${KIT_WITHOUT_ACTIVE_ASSETS_REASON} ${CAMERA_KIT_REFUSAL}`
    );
  });

  it("does not call a kit empty when its row carries no members", () => {
    expect(
      reasonFor([{ id: "kit-unloaded", name: "ZZ Kit", status: "AVAILABLE" }])
    ).toBe(false);
  });

  it("judges this page's kits under select all, leaving their status to the server", () => {
    const marker: AssignCustodyKitRow = { id: ALL_SELECTED_KEY };

    expect(reasonFor([{ ...READY_KIT, status: "IN_CUSTODY" }, marker])).toBe(
      false
    );
    expect(reasonFor([CAMERA_KIT, marker])).toBe(CAMERA_KIT_REFUSAL);
  });
});
