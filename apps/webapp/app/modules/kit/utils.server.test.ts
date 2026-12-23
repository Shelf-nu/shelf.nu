/**
 * The kits list where-clause: the status filter, which follows the display
 * rule, and the custodian filter.
 *
 * The custodian control is a multi-select: `DynamicDropdown` defaults to
 * `selectionMode: "append"` and seeds itself from `searchParams.getAll`, so the
 * URL carries one `teamMember` value per chosen custodian. Reading only the first
 * silently narrows the filter to one of them while the UI shows several as
 * active.
 *
 * The allow-list half matters as much: `?teamMember=` is raw request input, and a
 * viewer who may not see all custody must not be able to filter by a colleague's
 * id and read back what that person holds.
 *
 * @see {@link file://./utils.server.ts}
 * @see {@link file://./../asset/utils.server.ts} getAssetsWhereInput, the twin
 */
import { AssetType } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { CUSTODY_FILTER_REFUSED } from "~/utils/custody-filter";

import {
  buildKitStatusWhere,
  getKitAnAssetLeaves,
  getKitsWhereInput,
  isOwnKitImagePath,
} from "./utils.server";

/** The members that mark a kit: out of service, archived ones left out. */
const OUT_OF_SERVICE_MEMBER = {
  asset: { archivedAt: null, outOfServiceAt: { not: null } },
};

describe("getKitsWhereInput", () => {
  const organizationId = "org-1";

  it("scopes to the organization with no params", () => {
    expect(
      getKitsWhereInput({
        organizationId,
        currentSearchParams: null,
        allowedTeamMemberIds: "all",
      })
    ).toEqual({ organizationId });
  });

  it("applies every selected custodian, not just the first", () => {
    const where = getKitsWhereInput({
      organizationId,
      currentSearchParams: "teamMember=tm-1&teamMember=tm-2",
      allowedTeamMemberIds: "all",
    });

    expect(where.custody).toEqual({
      custodianId: { in: ["tm-1", "tm-2"] },
    });
  });

  it("applies a single selected custodian", () => {
    const where = getKitsWhereInput({
      organizationId,
      currentSearchParams: "teamMember=tm-1",
      allowedTeamMemberIds: "all",
    });

    expect(where.custody).toEqual({ custodianId: { in: ["tm-1"] } });
  });

  it("adds no custody clause when no custodian was chosen", () => {
    const where = getKitsWhereInput({
      organizationId,
      currentSearchParams: "s=camera",
      allowedTeamMemberIds: "all",
    });

    expect(where.custody).toBeUndefined();
  });

  it("keeps only the custodians the viewer is allowed to filter by", () => {
    const where = getKitsWhereInput({
      organizationId,
      currentSearchParams: "teamMember=tm-self&teamMember=tm-colleague",
      allowedTeamMemberIds: ["tm-self"],
    });

    expect(where.custody).toEqual({ custodianId: { in: ["tm-self"] } });
  });

  it("refuses the filter when none of the chosen custodians is allowed", () => {
    // Refused rather than dropped: an empty list would read as "no filter" and
    // widen the query back to every kit in the workspace, which is the opposite
    // of what a refusal should do.
    const where = getKitsWhereInput({
      organizationId,
      currentSearchParams: "teamMember=tm-colleague",
      allowedTeamMemberIds: ["tm-self"],
    });

    expect(where.custody).toEqual({
      custodianId: { in: [CUSTODY_FILTER_REFUSED] },
    });
  });

  it("treats a blank teamMember value as no selection", () => {
    // `?teamMember=` reaches here as `[""]`, from a cleared filter or a stale
    // link. An unmatchable id would answer "no kits" where the operator asked
    // for no filter at all.
    const where = getKitsWhereInput({
      organizationId,
      currentSearchParams: "teamMember=",
      allowedTeamMemberIds: "all",
    });

    expect(where.custody).toBeUndefined();
  });

  it("ignores a blank value alongside a real custodian", () => {
    const where = getKitsWhereInput({
      organizationId,
      currentSearchParams: "teamMember=&teamMember=tm-1",
      allowedTeamMemberIds: "all",
    });

    expect(where.custody).toEqual({ custodianId: { in: ["tm-1"] } });
  });

  it("does not refuse a blank value for a restricted viewer", () => {
    // Refusal is for asking after someone else's custody. A blank asks for
    // nobody, so it must fall through rather than return an empty list.
    const where = getKitsWhereInput({
      organizationId,
      currentSearchParams: "teamMember=",
      allowedTeamMemberIds: ["tm-self"],
    });

    expect(where.custody).toBeUndefined();
  });

  it("still applies the search and status filters", () => {
    const where = getKitsWhereInput({
      organizationId,
      currentSearchParams: "s=Camera&status=AVAILABLE",
      allowedTeamMemberIds: "all",
    });

    // Name or barcode value, the same predicate the kits index lists by.
    expect(where.OR).toEqual([
      { name: { contains: "camera", mode: "insensitive" } },
      {
        barcodes: {
          some: { value: { contains: "camera", mode: "insensitive" } },
        },
      },
    ]);
    expect(where.status).toBe("AVAILABLE");
    expect(where.assetKits).toEqual({ none: OUT_OF_SERVICE_MEMBER });
  });

  it("lists the kits with an out-of-service member for the Out of service filter", () => {
    const where = getKitsWhereInput({
      organizationId,
      currentSearchParams: "status=OUT_OF_SERVICE",
      allowedTeamMemberIds: "all",
    });

    expect(where).toEqual({
      organizationId,
      assetKits: { some: OUT_OF_SERVICE_MEMBER },
    });
  });

  it.each(["ALL", "", "is:AVAILABLE"])(
    "narrows nothing for the status value %j",
    (status) => {
      expect(
        getKitsWhereInput({
          organizationId,
          currentSearchParams: new URLSearchParams({ status }).toString(),
          allowedTeamMemberIds: "all",
        })
      ).toEqual({ organizationId });
    }
  );
});

describe("buildKitStatusWhere", () => {
  it("leaves kits with an out-of-service member out of Available", () => {
    expect(buildKitStatusWhere("AVAILABLE")).toEqual({
      status: "AVAILABLE",
      assetKits: { none: OUT_OF_SERVICE_MEMBER },
    });
  });

  it("matches a kit with an out-of-service member whatever its status", () => {
    // The pseudo value is no `KitStatus`: Prisma refuses it as one.
    expect(buildKitStatusWhere("OUT_OF_SERVICE")).toEqual({
      assetKits: { some: OUT_OF_SERVICE_MEMBER },
    });
  });

  it.each(["IN_CUSTODY", "CHECKED_OUT"] as const)(
    "keeps a held kit in %s, as its badge does",
    (status) => {
      expect(buildKitStatusWhere(status)).toEqual({ status });
    }
  );
});

describe("isOwnKitImagePath", () => {
  const kitId = "cmkitcamera0001";
  const uploader = "5f0c6a2e-1111-4222-8333-444455556666";

  it("accepts a file directly inside the kit's own folder", () => {
    expect(isOwnKitImagePath(`${uploader}/${kitId}/image-1.jpg`, kitId)).toBe(
      true
    );
  });

  it.each([
    ["another kit's folder", `${uploader}/cmotherkit0002/image-1.jpg`],
    ["a nested folder", `${uploader}/${kitId}/sub/image-1.jpg`],
    ["the kit folder itself", `${uploader}/${kitId}`],
    ["an empty uploader segment", `/${kitId}/image-1.jpg`],
    ["an empty file name", `${uploader}/${kitId}/`],
    ["a parent-directory file name", `${uploader}/${kitId}/..`],
    ["the kit id in the uploader position", `${kitId}/${uploader}/image-1.jpg`],
  ])("refuses %s", (_label, path) => {
    expect(isOwnKitImagePath(path, kitId)).toBe(false);
  });
});

describe("getKitAnAssetLeaves", () => {
  const BOX_A = { id: "kit-a", name: "Box A" };

  it("names the kit an individual asset leaves when it joins another kit", () => {
    expect(
      getKitAnAssetLeaves(
        {
          type: AssetType.INDIVIDUAL,
          assetKits: [{ kitId: BOX_A.id, kit: BOX_A }],
        },
        "kit-b"
      )
    ).toEqual(BOX_A);
  });

  it("names none for a quantity-tracked asset, which keeps its other kits", () => {
    expect(
      getKitAnAssetLeaves(
        {
          type: AssetType.QUANTITY_TRACKED,
          assetKits: [{ kitId: BOX_A.id, kit: BOX_A }],
        },
        "kit-b"
      )
    ).toBeNull();
  });

  it("names none for an asset in no kit or already in this kit", () => {
    expect(
      getKitAnAssetLeaves(
        { type: AssetType.INDIVIDUAL, assetKits: [] },
        "kit-b"
      )
    ).toBeNull();
    expect(
      getKitAnAssetLeaves(
        {
          type: AssetType.INDIVIDUAL,
          assetKits: [{ kitId: "kit-b", kit: { id: "kit-b", name: "Box B" } }],
        },
        "kit-b"
      )
    ).toBeNull();
  });
});
