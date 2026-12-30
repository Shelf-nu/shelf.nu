/**
 * resolveAssignCustodyDisabledReason: why bulk "Assign custody" is disabled,
 * every reason that applies named at once, each row judged on its own.
 *
 * @see {@link file://./bulk-assign-custody-disabled-reason.ts}
 */
import { KIT_MEMBERS_CUSTODY_BLOCKED_REASON } from "@shelf/labels";
import { describe, expect, it } from "vitest";
import { ALL_SELECTED_KEY } from "~/utils/list";
import type { AssignCustodyRow } from "./bulk-assign-custody-disabled-reason";
import {
  CUSTODY_VIA_KIT_REASON,
  NOT_AVAILABLE_FOR_CUSTODY_REASON,
  ONLY_QUANTITY_TRACKED_REASON,
  resolveAssignCustodyDisabledReason,
} from "./bulk-assign-custody-disabled-reason";

const OUT_OF_SERVICE_AT = "2026-12-01T09:30:00.000Z";

const LENS_IN_LIST_REFUSAL =
  '"ZZ Lens" is out of service and cannot be put into custody. Remove it from the list and try again.';

/** An available, individually tracked asset in no kit and in service. */
const DRILL: AssignCustodyRow = {
  id: "drill",
  title: "ZZ Drill",
  type: "INDIVIDUAL",
  status: "AVAILABLE",
  assetKits: [],
};

/** Available, and out of service. */
const LENS: AssignCustodyRow = {
  ...DRILL,
  id: "lens",
  title: "ZZ Lens",
  outOfServiceAt: OUT_OF_SERVICE_AT,
};

/** In no kit, out on a booking. */
const CHECKED_OUT_SAW: AssignCustodyRow = {
  ...DRILL,
  id: "saw",
  title: "ZZ Saw",
  status: "CHECKED_OUT",
};

/** A member of an available kit. */
const TRIPOD_IN_FREE_KIT: AssignCustodyRow = {
  ...DRILL,
  id: "tripod",
  title: "ZZ Tripod",
  assetKits: [{ kit: { status: "AVAILABLE" } }],
};

/** A member of a kit in custody, held with it. */
const CAMERA_IN_HELD_KIT: AssignCustodyRow = {
  ...DRILL,
  id: "camera",
  title: "ZZ Camera",
  status: "IN_CUSTODY",
  assetKits: [{ kit: { status: "IN_CUSTODY" } }],
};

/** A pool with units in custody, some of them through a kit that is held. */
const BATTERIES: AssignCustodyRow = {
  ...DRILL,
  id: "batteries",
  title: "ZZ Batteries",
  type: "QUANTITY_TRACKED",
  status: "IN_CUSTODY",
  assetKits: [{ kit: { status: "IN_CUSTODY" } }],
};

/** The reason for a selection, read by a member who may put assets back. */
function reasonFor(selectedRows: AssignCustodyRow[], canPutBack = true) {
  const disabled = resolveAssignCustodyDisabledReason({
    selectedRows,
    canPutBack,
  });
  return disabled ? disabled.reason : false;
}

describe("resolveAssignCustodyDisabledReason", () => {
  it("is enabled for available assets in service", () => {
    expect(reasonFor([DRILL])).toBe(false);
  });

  it("names an out-of-service asset among others and asks to drop it from the list", () => {
    expect(reasonFor([DRILL, LENS])).toBe(LENS_IN_LIST_REFUSAL);
    expect(reasonFor([DRILL, LENS], false)).toBe(LENS_IN_LIST_REFUSAL);
  });

  it("asks to put a single out-of-service asset back, or who can", () => {
    expect(reasonFor([LENS])).toBe(
      '"ZZ Lens" is out of service and cannot be put into custody. Put it back in service first.'
    );
    expect(reasonFor([LENS], false)).toBe(
      '"ZZ Lens" is out of service and cannot be put into custody. Ask an admin or manager to put it back in service.'
    );
  });

  it("leaves an archived out-of-service asset to the archived reason", () => {
    expect(reasonFor([{ ...LENS, archivedAt: OUT_OF_SERVICE_AT }])).toBe(false);
  });

  it("names the out-of-service asset beside the kit-member reason", () => {
    expect(reasonFor([TRIPOD_IN_FREE_KIT, LENS])).toBe(
      `${KIT_MEMBERS_CUSTODY_BLOCKED_REASON} ${LENS_IN_LIST_REFUSAL}`
    );
  });

  it("gives one reason for an asset its kit holds, which is why it is not available", () => {
    expect(reasonFor([CAMERA_IN_HELD_KIT])).toBe(CUSTODY_VIA_KIT_REASON);
  });

  it("names a checked-out asset beside one its kit holds", () => {
    expect(reasonFor([CAMERA_IN_HELD_KIT, CHECKED_OUT_SAW])).toBe(
      `${CUSTODY_VIA_KIT_REASON} ${NOT_AVAILABLE_FOR_CUSTODY_REASON}`
    );
  });

  it("names a member of an available kit beside one of a held kit", () => {
    expect(reasonFor([CAMERA_IN_HELD_KIT, TRIPOD_IN_FREE_KIT])).toBe(
      `${CUSTODY_VIA_KIT_REASON} ${KIT_MEMBERS_CUSTODY_BLOCKED_REASON}`
    );
  });

  it("says each reason once, however many rows it applies to", () => {
    expect(
      reasonFor([
        CHECKED_OUT_SAW,
        { ...CHECKED_OUT_SAW, id: "saw-2", status: "IN_CUSTODY" },
      ])
    ).toBe(NOT_AVAILABLE_FOR_CUSTODY_REASON);
  });

  it("says an asset is not available, and names one out of service too", () => {
    expect(reasonFor([CHECKED_OUT_SAW, LENS])).toBe(
      `${LENS_IN_LIST_REFUSAL} ${NOT_AVAILABLE_FOR_CUSTODY_REASON}`
    );
  });

  it("lets a quantity-tracked asset through beside others, whatever its status and kits", () => {
    const inAvailableKit = {
      ...BATTERIES,
      id: "tape",
      assetKits: [{ kit: { status: "AVAILABLE" } }],
    };

    expect(reasonFor([DRILL, BATTERIES, inAvailableKit])).toBe(false);
    expect(reasonFor([CHECKED_OUT_SAW, BATTERIES])).toBe(
      NOT_AVAILABLE_FOR_CUSTODY_REASON
    );
  });

  it("names a quantity-tracked asset that is out of service", () => {
    expect(
      reasonFor([DRILL, { ...BATTERIES, outOfServiceAt: OUT_OF_SERVICE_AT }])
    ).toBe(
      '"ZZ Batteries" is out of service and cannot be put into custody. Remove it from the list and try again.'
    );
  });

  it("refuses a selection of quantity-tracked assets alone, except under select all", () => {
    expect(reasonFor([BATTERIES])).toBe(ONLY_QUANTITY_TRACKED_REASON);
    expect(reasonFor([BATTERIES, { ...BATTERIES, id: "tape" }])).toBe(
      ONLY_QUANTITY_TRACKED_REASON
    );
    expect(reasonFor([BATTERIES, { id: ALL_SELECTED_KEY }])).toBe(false);
  });

  it("judges this page's rows under select all, leaving their status to the server", () => {
    const marker: AssignCustodyRow = { id: ALL_SELECTED_KEY };

    expect(reasonFor([CHECKED_OUT_SAW, marker])).toBe(false);
    expect(reasonFor([LENS, marker])).toBe(LENS_IN_LIST_REFUSAL);
  });
});
