/**
 * resolveAssignCustodyDisabledReason: why bulk "Assign custody" is disabled,
 * every reason that applies named at once.
 *
 * @see {@link file://./bulk-assign-custody-disabled-reason.ts}
 */
import { KIT_MEMBERS_CUSTODY_BLOCKED_REASON } from "@shelf/labels";
import { describe, expect, it } from "vitest";
import {
  CUSTODY_VIA_KIT_REASON,
  NOT_AVAILABLE_FOR_CUSTODY_REASON,
  resolveAssignCustodyDisabledReason,
} from "./bulk-assign-custody-disabled-reason";

const OUT_OF_SERVICE_AT = "2026-12-01T09:30:00.000Z";

const LENS_REFUSAL =
  '"ZZ Lens" is out of service and cannot be put into custody. Remove it from the list and try again.';

/** No kit or status reason applies. */
const CLEAR = {
  allAvailable: true,
  someCustodyViaKit: false,
  someIndividualKitMember: false,
};

describe("resolveAssignCustodyDisabledReason", () => {
  it("is enabled for available assets in service", () => {
    expect(
      resolveAssignCustodyDisabledReason({
        ...CLEAR,
        selectedRows: [{ id: "a", title: "ZZ Drill" }],
      })
    ).toBe(false);
  });

  it("names an out-of-service asset", () => {
    expect(
      resolveAssignCustodyDisabledReason({
        ...CLEAR,
        selectedRows: [
          { id: "a", title: "ZZ Drill" },
          { id: "b", title: "ZZ Lens", outOfServiceAt: OUT_OF_SERVICE_AT },
        ],
      })
    ).toEqual({ reason: LENS_REFUSAL });
  });

  it("leaves an archived out-of-service asset to the archived reason", () => {
    expect(
      resolveAssignCustodyDisabledReason({
        ...CLEAR,
        selectedRows: [
          {
            id: "b",
            title: "ZZ Lens",
            outOfServiceAt: OUT_OF_SERVICE_AT,
            archivedAt: OUT_OF_SERVICE_AT,
          },
        ],
      })
    ).toBe(false);
  });

  it("names the out-of-service asset beside the kit-member reason", () => {
    expect(
      resolveAssignCustodyDisabledReason({
        ...CLEAR,
        someIndividualKitMember: true,
        selectedRows: [
          { id: "b", title: "ZZ Lens", outOfServiceAt: OUT_OF_SERVICE_AT },
        ],
      })
    ).toEqual({
      reason: `${KIT_MEMBERS_CUSTODY_BLOCKED_REASON} ${LENS_REFUSAL}`,
    });
  });

  it("says custody comes from the kit, without the not-available reason it implies", () => {
    expect(
      resolveAssignCustodyDisabledReason({
        ...CLEAR,
        allAvailable: false,
        someCustodyViaKit: true,
        someIndividualKitMember: true,
        selectedRows: [{ id: "a", title: "ZZ Drill" }],
      })
    ).toEqual({ reason: CUSTODY_VIA_KIT_REASON });
  });

  it("says an asset is not available, and names one out of service too", () => {
    expect(
      resolveAssignCustodyDisabledReason({
        ...CLEAR,
        allAvailable: false,
        selectedRows: [
          { id: "b", title: "ZZ Lens", outOfServiceAt: OUT_OF_SERVICE_AT },
        ],
      })
    ).toEqual({
      reason: `${LENS_REFUSAL} ${NOT_AVAILABLE_FOR_CUSTODY_REASON}`,
    });
  });
});
