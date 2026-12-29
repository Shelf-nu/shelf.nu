// @vitest-environment node
/**
 * Unit tests for the shared cross-org ownership guards.
 *
 * These guards are the central IDOR chokepoint — every create/update/bulk path
 * that connects request-supplied IDs relies on them. The tests assert the
 * security-critical behaviors: org-scoped query shape, mismatch rejection,
 * input deduping, empty no-op, and the exact ShelfError status/title.
 *
 * The guards accept an optional Prisma client (tx); we pass a fake client so
 * no database is required and the query args can be asserted directly.
 *
 * @see {@link file://./org-validation.server.ts}
 */
import type { NullableFilter } from "@helpers/out-of-service-booking-world";
import { matchesNullable } from "@helpers/out-of-service-booking-world";
import { db } from "~/database/db.server";
import { ShelfError } from "./error";
import {
  assertAssetsAreInService,
  assertAssetsAreNotArchived,
  assertAssetsBelongToOrg,
  assertAssetKitsBelongToOrg,
  assertAssetModelBelongsToOrg,
  assertAuditAssetBelongsToAudit,
  assertAuditSessionBelongsToOrg,
  assertCategoriesBelongToOrg,
  assertCategoryBelongsToOrg,
  assertCustomFieldsBelongToOrg,
  assertKitsBelongToOrg,
  assertLocationBelongsToOrg,
  assertLocationsBelongToOrg,
  assertTagsBelongToOrg,
  assertTagsAssignableToAssets,
  assertTeamMemberBelongsToOrg,
  assertTeamMembersBelongToOrg,
  assertUserBelongsToOrg,
  assertUsersBelongToOrg,
  filterUsersInOrg,
} from "./org-validation.server";
import { hasPermission } from "./permissions/permission.validator.server";

// why: importing the module pulls in ~/database/db.server (Prisma client
// init). Every call passes an explicit tx, so the global client must stay
// untouched: its one spy exists so a test can assert exactly that.
vitest.mock("~/database/db.server", () => ({
  db: { userOrganization: { findMany: vitest.fn() } },
}));

// why: the archived refusal looks up whether the actor may reinstate, only to
// word the message; the permission matrix has its own suite.
vitest.mock("~/utils/permissions/permission.validator.server", () => ({
  hasPermission: vitest.fn().mockResolvedValue(false),
}));

const ORG = "org-1";

function txWith(overrides: Record<string, any>) {
  return {
    asset: { findMany: vitest.fn().mockResolvedValue([]) },
    tag: { findMany: vitest.fn().mockResolvedValue([]) },
    teamMember: { findFirst: vitest.fn().mockResolvedValue(null) },
    category: { findFirst: vitest.fn().mockResolvedValue(null) },
    location: {
      findFirst: vitest.fn().mockResolvedValue(null),
      findMany: vitest.fn().mockResolvedValue([]),
    },
    kit: { findMany: vitest.fn().mockResolvedValue([]) },
    customField: { findMany: vitest.fn().mockResolvedValue([]) },
    userOrganization: { findFirst: vitest.fn().mockResolvedValue(null) },
    assetKit: { findMany: vitest.fn().mockResolvedValue([]) },
    assetModel: { findFirst: vitest.fn().mockResolvedValue(null) },
    auditAsset: { findFirst: vitest.fn().mockResolvedValue(null) },
    auditSession: { findFirst: vitest.fn().mockResolvedValue(null) },
    $queryRaw: vitest.fn().mockResolvedValue([]),
    ...overrides,
  } as any;
}

describe("assertAssetsBelongToOrg", () => {
  it("is a no-op for an empty list (no query issued)", async () => {
    const tx = txWith({});
    await expect(
      assertAssetsBelongToOrg({ assetIds: [], organizationId: ORG }, tx)
    ).resolves.toBeUndefined();
    expect(tx.asset.findMany).not.toHaveBeenCalled();
  });

  it("resolves when every asset belongs to the org and scopes the query by organizationId", async () => {
    const tx = txWith({
      asset: {
        findMany: vitest.fn().mockResolvedValue([{ id: "a1" }, { id: "a2" }]),
      },
    });

    await expect(
      assertAssetsBelongToOrg(
        { assetIds: ["a1", "a2"], organizationId: ORG },
        tx
      )
    ).resolves.toBeUndefined();

    expect(tx.asset.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["a1", "a2"] }, organizationId: ORG },
      select: { id: true },
    });
  });

  it("dedupes input so duplicate IDs don't inflate the expected count", async () => {
    // why: findMany returns unique rows; without dedupe ["a1","a1"] would
    // expect 2 rows, get 1, and falsely reject a legitimate request.
    const tx = txWith({
      asset: { findMany: vitest.fn().mockResolvedValue([{ id: "a1" }]) },
    });

    await expect(
      assertAssetsBelongToOrg(
        { assetIds: ["a1", "a1"], organizationId: ORG },
        tx
      )
    ).resolves.toBeUndefined();

    expect(tx.asset.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["a1"] }, organizationId: ORG },
      select: { id: true },
    });
  });

  it("rejects with a 400 ShelfError when any ID is foreign/missing", async () => {
    // a2 belongs to another org → findMany (org-scoped) returns only a1
    const tx = txWith({
      asset: { findMany: vitest.fn().mockResolvedValue([{ id: "a1" }]) },
    });

    const err = await assertAssetsBelongToOrg(
      { assetIds: ["a1", "a2"], organizationId: ORG },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.title).toBe("Invalid assets");
  });
});

describe("assertAssetKitsBelongToOrg", () => {
  it("is a no-op for an empty list (no query issued)", async () => {
    const tx = txWith({});
    await expect(
      assertAssetKitsBelongToOrg({ kitSlices: [], organizationId: ORG }, tx)
    ).resolves.toEqual(new Map());
    expect(tx.assetKit.findMany).not.toHaveBeenCalled();
  });

  it("resolves when every AssetKit belongs to the org and scopes by organizationId", async () => {
    const tx = txWith({
      assetKit: {
        findMany: vitest.fn().mockResolvedValue([
          { id: "ak1", kitId: "kit-1", assetId: "a1" },
          { id: "ak2", kitId: "kit-2", assetId: "a2" },
        ]),
      },
    });

    await expect(
      assertAssetKitsBelongToOrg(
        {
          kitSlices: [
            { assetId: "a1", assetKitId: "ak1" },
            { assetId: "a2", assetKitId: "ak2" },
          ],
          organizationId: ORG,
        },
        tx
      )
    ).resolves.toEqual(
      new Map([
        ["ak1", "kit-1"],
        ["ak2", "kit-2"],
      ])
    );

    expect(tx.assetKit.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["ak1", "ak2"] }, organizationId: ORG },
      select: { id: true, kitId: true, assetId: true },
    });
  });

  it("returns the owning kit id per AssetKit so callers never trust a client-supplied one", async () => {
    // `BookingAsset.sourceKitId`'s FK accepts any org's Kit, so the booking
    // write paths must derive it from THIS map — the same org-scoped query
    // that validated `assetKitId` — rather than from the request payload.
    // Two memberships of the SAME kit must both resolve to that kit.
    const tx = txWith({
      assetKit: {
        findMany: vitest.fn().mockResolvedValue([
          { id: "ak1", kitId: "kit-1", assetId: "a1" },
          { id: "ak2", kitId: "kit-1", assetId: "a2" },
        ]),
      },
    });

    const map = await assertAssetKitsBelongToOrg(
      {
        kitSlices: [
          { assetId: "a1", assetKitId: "ak1" },
          { assetId: "a2", assetKitId: "ak2" },
        ],
        organizationId: ORG,
      },
      tx
    );

    expect(map.get("ak1")).toBe("kit-1");
    expect(map.get("ak2")).toBe("kit-1");
  });

  it("dedupes input so duplicate IDs don't inflate the expected count", async () => {
    const tx = txWith({
      assetKit: {
        findMany: vitest
          .fn()
          .mockResolvedValue([{ id: "ak1", kitId: "kit-1", assetId: "a1" }]),
      },
    });

    await expect(
      assertAssetKitsBelongToOrg(
        {
          kitSlices: [
            { assetId: "a1", assetKitId: "ak1" },
            { assetId: "a1", assetKitId: "ak1" },
          ],
          organizationId: ORG,
        },
        tx
      )
    ).resolves.toEqual(new Map([["ak1", "kit-1"]]));

    expect(tx.assetKit.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["ak1"] }, organizationId: ORG },
      select: { id: true, kitId: true, assetId: true },
    });
  });

  it("rejects with a 400 ShelfError when any AssetKit id is foreign/missing", async () => {
    // ak2 belongs to another org → org-scoped findMany returns only ak1
    const tx = txWith({
      assetKit: {
        findMany: vitest
          .fn()
          .mockResolvedValue([{ id: "ak1", kitId: "kit-1", assetId: "a1" }]),
      },
    });

    const err = await assertAssetKitsBelongToOrg(
      {
        kitSlices: [
          { assetId: "a1", assetKitId: "ak1" },
          { assetId: "a2", assetKitId: "ak2" },
        ],
        organizationId: ORG,
      },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
  });

  it("rejects with a 400 when a slice names another asset's kit membership", async () => {
    // ak1 is asset a1's membership; a slice booking a2 must not draw on it.
    const tx = txWith({
      assetKit: {
        findMany: vitest
          .fn()
          .mockResolvedValue([{ id: "ak1", kitId: "kit-1", assetId: "a1" }]),
      },
    });

    const err = await assertAssetKitsBelongToOrg(
      {
        kitSlices: [{ assetId: "a2", assetKitId: "ak1" }],
        organizationId: ORG,
      },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.message).toBe(
      "Some of the selected kit items have changed. Please reload and try again."
    );
  });

  it("rejects one membership named for two different assets", async () => {
    // The membership has one asset, so the slice naming the other is refused.
    const tx = txWith({
      assetKit: {
        findMany: vitest
          .fn()
          .mockResolvedValue([{ id: "ak1", kitId: "kit-1", assetId: "a1" }]),
      },
    });

    const err = await assertAssetKitsBelongToOrg(
      {
        kitSlices: [
          { assetId: "a1", assetKitId: "ak1" },
          { assetId: "a2", assetKitId: "ak1" },
        ],
        organizationId: ORG,
      },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
  });
});

describe("assertKitsBelongToOrg", () => {
  it("is a no-op for an empty list (no query issued)", async () => {
    const tx = txWith({});
    await expect(
      assertKitsBelongToOrg({ kitIds: [], organizationId: ORG }, tx)
    ).resolves.toBeUndefined();
    expect(tx.kit.findMany).not.toHaveBeenCalled();
  });

  it("resolves when every kit belongs to the org and scopes the query by organizationId", async () => {
    const tx = txWith({
      kit: {
        findMany: vitest.fn().mockResolvedValue([{ id: "k1" }, { id: "k2" }]),
      },
    });

    await expect(
      assertKitsBelongToOrg({ kitIds: ["k1", "k2"], organizationId: ORG }, tx)
    ).resolves.toBeUndefined();

    expect(tx.kit.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["k1", "k2"] }, organizationId: ORG },
      select: { id: true },
    });
  });

  it("dedupes input so duplicate IDs don't inflate the expected count", async () => {
    const tx = txWith({
      kit: { findMany: vitest.fn().mockResolvedValue([{ id: "k1" }]) },
    });

    await expect(
      assertKitsBelongToOrg({ kitIds: ["k1", "k1"], organizationId: ORG }, tx)
    ).resolves.toBeUndefined();

    expect(tx.kit.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["k1"] }, organizationId: ORG },
      select: { id: true },
    });
  });

  it("rejects with a 400 ShelfError when any ID is foreign/missing", async () => {
    // k2 belongs to another org → the org-scoped findMany returns only k1
    const tx = txWith({
      kit: { findMany: vitest.fn().mockResolvedValue([{ id: "k1" }]) },
    });

    const err = await assertKitsBelongToOrg(
      { kitIds: ["k1", "k2"], organizationId: ORG },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.title).toBe("Invalid kits");
  });
});

describe("assertLocationsBelongToOrg", () => {
  it("is a no-op for an empty list (no query issued)", async () => {
    const tx = txWith({});
    await expect(
      assertLocationsBelongToOrg({ locationIds: [], organizationId: ORG }, tx)
    ).resolves.toBeUndefined();
    expect(tx.location.findMany).not.toHaveBeenCalled();
  });

  it("resolves when every location belongs to the org and scopes the query by organizationId", async () => {
    const tx = txWith({
      location: {
        findMany: vitest.fn().mockResolvedValue([{ id: "l1" }, { id: "l2" }]),
      },
    });

    await expect(
      assertLocationsBelongToOrg(
        { locationIds: ["l1", "l2"], organizationId: ORG },
        tx
      )
    ).resolves.toBeUndefined();

    expect(tx.location.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["l1", "l2"] }, organizationId: ORG },
      select: { id: true },
    });
  });

  it("dedupes input so duplicate IDs don't inflate the expected count", async () => {
    const tx = txWith({
      location: { findMany: vitest.fn().mockResolvedValue([{ id: "l1" }]) },
    });

    await expect(
      assertLocationsBelongToOrg(
        { locationIds: ["l1", "l1"], organizationId: ORG },
        tx
      )
    ).resolves.toBeUndefined();

    expect(tx.location.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["l1"] }, organizationId: ORG },
      select: { id: true },
    });
  });

  it("rejects with a 400 ShelfError when any ID is foreign/missing", async () => {
    // l2 belongs to another org → the org-scoped findMany returns only l1
    const tx = txWith({
      location: { findMany: vitest.fn().mockResolvedValue([{ id: "l1" }]) },
    });

    const err = await assertLocationsBelongToOrg(
      { locationIds: ["l1", "l2"], organizationId: ORG },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.title).toBe("Invalid locations");
  });
});

describe("assertCategoriesBelongToOrg", () => {
  it("is a no-op for an empty list (no query issued)", async () => {
    const tx = txWith({
      category: { findMany: vitest.fn().mockResolvedValue([]) },
    });
    await expect(
      assertCategoriesBelongToOrg({ categoryIds: [], organizationId: ORG }, tx)
    ).resolves.toBeUndefined();
    expect(tx.category.findMany).not.toHaveBeenCalled();
  });

  it("resolves when every id belongs to the org, deduping and scoping by organizationId", async () => {
    const tx = txWith({
      category: {
        findMany: vitest.fn().mockResolvedValue([{ id: "c1" }, { id: "c2" }]),
      },
    });

    await expect(
      assertCategoriesBelongToOrg(
        { categoryIds: ["c1", "c2", "c1"], organizationId: ORG },
        tx
      )
    ).resolves.toBeUndefined();

    expect(tx.category.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["c1", "c2"] }, organizationId: ORG },
      select: { id: true },
    });
  });

  it("rejects with a 400 ShelfError when any ID is foreign/missing", async () => {
    const tx = txWith({
      category: { findMany: vitest.fn().mockResolvedValue([{ id: "c1" }]) },
    });

    const err = await assertCategoriesBelongToOrg(
      { categoryIds: ["c1", "c9"], organizationId: ORG },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.title).toBe("Invalid categories");
  });
});

describe("assertTeamMembersBelongToOrg", () => {
  it("is a no-op for an empty list (no query issued)", async () => {
    const tx = txWith({
      teamMember: { findMany: vitest.fn().mockResolvedValue([]) },
    });
    await expect(
      assertTeamMembersBelongToOrg(
        { teamMemberIds: [], organizationId: ORG },
        tx
      )
    ).resolves.toBeUndefined();
    expect(tx.teamMember.findMany).not.toHaveBeenCalled();
  });

  it("resolves when every id belongs to the org, deduping, scoping by organizationId and skipping soft-deleted members", async () => {
    const tx = txWith({
      teamMember: {
        findMany: vitest.fn().mockResolvedValue([{ id: "t1" }, { id: "t2" }]),
      },
    });

    await expect(
      assertTeamMembersBelongToOrg(
        { teamMemberIds: ["t1", "t2", "t1"], organizationId: ORG },
        tx
      )
    ).resolves.toBeUndefined();

    expect(tx.teamMember.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["t1", "t2"] }, organizationId: ORG, deletedAt: null },
      select: { id: true },
    });
  });

  it("rejects with a 400 ShelfError when any ID is foreign/missing", async () => {
    const tx = txWith({
      teamMember: { findMany: vitest.fn().mockResolvedValue([{ id: "t1" }]) },
    });

    const err = await assertTeamMembersBelongToOrg(
      { teamMemberIds: ["t1", "t9"], organizationId: ORG },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.title).toBe("Invalid custodians");
  });
});

describe("assertTagsBelongToOrg", () => {
  it("is a no-op for an empty list", async () => {
    const tx = txWith({});
    await expect(
      assertTagsBelongToOrg({ tagIds: [], organizationId: ORG }, tx)
    ).resolves.toBeUndefined();
    expect(tx.tag.findMany).not.toHaveBeenCalled();
  });

  it("rejects with a 400 ShelfError when a tag is foreign/missing", async () => {
    const tx = txWith({
      tag: { findMany: vitest.fn().mockResolvedValue([]) },
    });

    const err = await assertTagsBelongToOrg(
      { tagIds: ["t1"], organizationId: ORG },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.title).toBe("Invalid tags");
  });
});

describe("assertTagsAssignableToAssets", () => {
  it("is a no-op for an empty list", async () => {
    const tx = txWith({});
    await expect(
      assertTagsAssignableToAssets({ tagIds: [], organizationId: ORG }, tx)
    ).resolves.toBeUndefined();
    expect(tx.tag.findMany).not.toHaveBeenCalled();
  });

  it("queries org-scoped AND asset-assignable tags (useFor empty or ASSET)", async () => {
    const tx = txWith({
      tag: { findMany: vitest.fn().mockResolvedValue([{ id: "t1" }]) },
    });

    await assertTagsAssignableToAssets(
      { tagIds: ["t1"], organizationId: ORG },
      tx
    );

    // The where clause must constrain BOTH org and the asset-assignable predicate
    // so a same-org booking-only tag is rejected, not just cross-org ids.
    expect(tx.tag.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ["t1"] },
          organizationId: ORG,
          OR: [{ useFor: { isEmpty: true } }, { useFor: { has: "ASSET" } }],
        }),
      })
    );
  });

  it("rejects with a 400 ShelfError when a tag is not asset-assignable/foreign", async () => {
    // findMany returns fewer rows than requested (the booking-only tag is
    // filtered out by the useFor predicate) -> mismatch -> throw.
    const tx = txWith({
      tag: { findMany: vitest.fn().mockResolvedValue([]) },
    });

    const err = await assertTagsAssignableToAssets(
      { tagIds: ["booking-only"], organizationId: ORG },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.title).toBe("Invalid tags");
  });
});

describe("assertCustomFieldsBelongToOrg", () => {
  it("is a no-op for an empty list (no query issued)", async () => {
    const tx = txWith({});
    await expect(
      assertCustomFieldsBelongToOrg(
        { customFieldIds: [], organizationId: ORG },
        tx
      )
    ).resolves.toBeUndefined();
    expect(tx.customField.findMany).not.toHaveBeenCalled();
  });

  it("resolves and scopes the query by organizationId when all belong to the org", async () => {
    // why: simulate both requested custom fields existing in the caller's org
    // so the count matches and the guard resolves.
    const tx = txWith({
      customField: {
        findMany: vitest.fn().mockResolvedValue([{ id: "cf1" }, { id: "cf2" }]),
      },
    });

    await expect(
      assertCustomFieldsBelongToOrg(
        { customFieldIds: ["cf1", "cf2"], organizationId: ORG },
        tx
      )
    ).resolves.toBeUndefined();

    expect(tx.customField.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["cf1", "cf2"] }, organizationId: ORG },
      select: { id: true },
    });
  });

  it("dedupes input so duplicate IDs don't inflate the expected count", async () => {
    // why: findMany returns unique rows; the duplicated input ["cf1","cf1"]
    // must collapse to one expected row, otherwise the guard would falsely
    // reject a legitimate request.
    const tx = txWith({
      customField: {
        findMany: vitest.fn().mockResolvedValue([{ id: "cf1" }]),
      },
    });

    await expect(
      assertCustomFieldsBelongToOrg(
        { customFieldIds: ["cf1", "cf1"], organizationId: ORG },
        tx
      )
    ).resolves.toBeUndefined();

    expect(tx.customField.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["cf1"] }, organizationId: ORG },
      select: { id: true },
    });
  });

  it("rejects with a 400 ShelfError when a custom field is foreign/missing", async () => {
    // why: cf2 belongs to another org, so the org-scoped findMany returns only
    // cf1 — the count mismatch is what the guard must reject.
    const tx = txWith({
      customField: {
        findMany: vitest.fn().mockResolvedValue([{ id: "cf1" }]),
      },
    });

    const err = await assertCustomFieldsBelongToOrg(
      { customFieldIds: ["cf1", "cf2"], organizationId: ORG },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.title).toBe("Invalid custom fields");
  });
});

// A foreign/missing single ID is an invalid request input (not a gone
// resource), so these guards return 400 — consistent with the bulk guards
// above and the file-level contract.
describe("single-entity guards reject foreign/missing with 400", () => {
  it("assertTeamMemberBelongsToOrg throws 400 when not found in org", async () => {
    const tx = txWith({
      teamMember: { findFirst: vitest.fn().mockResolvedValue(null) },
    });
    const err = await assertTeamMemberBelongsToOrg(
      { teamMemberId: "tm-foreign", organizationId: ORG },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(tx.teamMember.findFirst).toHaveBeenCalledWith({
      where: { id: "tm-foreign", organizationId: ORG },
      select: { id: true, userId: true },
    });
  });

  it("assertTeamMemberBelongsToOrg returns the member with its linked user id", async () => {
    const tx = txWith({
      teamMember: {
        findFirst: vitest
          .fn()
          .mockResolvedValue({ id: "tm-1", userId: "user-1" }),
      },
    });
    await expect(
      assertTeamMemberBelongsToOrg(
        { teamMemberId: "tm-1", organizationId: ORG },
        tx
      )
    ).resolves.toEqual({ id: "tm-1", userId: "user-1" });
  });

  it("assertCategoryBelongsToOrg throws 400 when foreign/missing", async () => {
    const tx = txWith({
      category: { findFirst: vitest.fn().mockResolvedValue(null) },
    });
    const err = await assertCategoryBelongsToOrg(
      { categoryId: "c-foreign", organizationId: ORG },
      tx
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
  });

  it("assertLocationBelongsToOrg throws 400 when foreign/missing", async () => {
    const tx = txWith({
      location: { findFirst: vitest.fn().mockResolvedValue(null) },
    });
    const err = await assertLocationBelongsToOrg(
      { locationId: "l-foreign", organizationId: ORG },
      tx
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.title).toBe("Invalid location");
  });

  it("assertLocationBelongsToOrg resolves when the location is in the org", async () => {
    const tx = txWith({
      location: { findFirst: vitest.fn().mockResolvedValue({ id: "l-1" }) },
    });
    await expect(
      assertLocationBelongsToOrg({ locationId: "l-1", organizationId: ORG }, tx)
    ).resolves.toBeUndefined();
  });

  it("assertAssetModelBelongsToOrg throws 404 when foreign/missing", async () => {
    const tx = txWith({
      assetModel: { findFirst: vitest.fn().mockResolvedValue(null) },
    });
    const err = await assertAssetModelBelongsToOrg(
      { assetModelId: "am-foreign", organizationId: ORG },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(404);
    expect(err.title).toBe("Invalid asset model");
    expect(tx.assetModel.findFirst).toHaveBeenCalledWith({
      where: { id: "am-foreign", organizationId: ORG },
      select: { id: true, name: true },
    });
  });

  it("assertAssetModelBelongsToOrg returns the row so callers skip a second read", async () => {
    const tx = txWith({
      assetModel: {
        findFirst: vitest
          .fn()
          .mockResolvedValue({ id: "am-1", name: "Panasonic PT-VZ580" }),
      },
    });

    // `name` is part of the contract: `bulkUpdateAssetModel` builds its toast
    // label from this row instead of querying the model a second time.
    await expect(
      assertAssetModelBelongsToOrg(
        { assetModelId: "am-1", organizationId: ORG },
        tx
      )
    ).resolves.toEqual({ id: "am-1", name: "Panasonic PT-VZ580" });
  });
});

describe("assertUserBelongsToOrg", () => {
  it("throws 400 when the user is not a member of the org (foreign custodian user)", async () => {
    const tx = txWith({
      userOrganization: { findFirst: vitest.fn().mockResolvedValue(null) },
    });
    const err = await assertUserBelongsToOrg(
      { userId: "u-foreign", organizationId: ORG },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(tx.userOrganization.findFirst).toHaveBeenCalledWith({
      where: { userId: "u-foreign", organizationId: ORG },
      select: { id: true },
    });
  });

  it("resolves when the user is a member of the org", async () => {
    const tx = txWith({
      userOrganization: {
        findFirst: vitest.fn().mockResolvedValue({ id: "uo-1" }),
      },
    });
    await expect(
      assertUserBelongsToOrg({ userId: "u-1", organizationId: ORG }, tx)
    ).resolves.toBeUndefined();
  });
});

describe("assertUsersBelongToOrg", () => {
  /** A tx whose membership table answers with `memberIds`. */
  function membersTx(memberIds: string[]) {
    return txWith({
      // The locking statement is the read inside a transaction.
      $queryRaw: vitest
        .fn()
        .mockResolvedValue(memberIds.map((userId) => ({ userId }))),
    });
  }

  it("passes an empty list without a query", async () => {
    const tx = membersTx([]);

    await expect(
      assertUsersBelongToOrg({ userIds: [], organizationId: ORG }, tx)
    ).resolves.toBeUndefined();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it("queries duplicate ids once, scoped to the org, and passes", async () => {
    const tx = membersTx(["u-1", "u-2"]);

    await expect(
      assertUsersBelongToOrg(
        { userIds: ["u-1", "u-2", "u-1"], organizationId: ORG },
        tx
      )
    ).resolves.toBeUndefined();
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const [, organizationId, ids] = tx.$queryRaw.mock.calls[0];
    expect(organizationId).toBe(ORG);
    expect(ids.values).toEqual(["u-1", "u-2"]);
  });

  it("throws 400 naming the unknown ids when only some are members", async () => {
    const tx = membersTx(["u-1"]);

    const err = await assertUsersBelongToOrg(
      { userIds: ["u-1", "u-foreign", "u-gone"], organizationId: ORG },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.additionalData).toEqual({
      organizationId: ORG,
      unknownUserIds: ["u-foreign", "u-gone"],
    });
  });

  it("reads through the passed tx client, never the global db", async () => {
    const tx = membersTx(["u-1"]);

    await assertUsersBelongToOrg({ userIds: ["u-1"], organizationId: ORG }, tx);

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.userOrganization.findMany).not.toHaveBeenCalled();
  });
});

describe("filterUsersInOrg", () => {
  /** A tx whose membership table answers with `memberIds`. */
  function membersTx(memberIds: string[]) {
    return txWith({
      // The locking statement is the read inside a transaction.
      $queryRaw: vitest
        .fn()
        .mockResolvedValue(memberIds.map((userId) => ({ userId }))),
    });
  }

  it("returns [] for an empty list without a query", async () => {
    const tx = membersTx([]);

    await expect(
      filterUsersInOrg({ userIds: [], organizationId: ORG }, tx)
    ).resolves.toEqual([]);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it("reads the members from the share-locking statement itself", async () => {
    const tx = membersTx(["u-1", "u-2"]);

    await filterUsersInOrg(
      { userIds: ["u-2", "u-1"], organizationId: ORG },
      tx
    );

    // A removal locks the same row FOR UPDATE, so the two queue: an
    // assignment either waits for the removal and reads the member as gone,
    // or commits first and its rows are seen by the removal's cleanup.
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = tx.$queryRaw.mock.calls[0];
    const sql = strings.join("?");
    expect(sql).toContain('SELECT "userId" FROM "UserOrganization"');
    expect(sql).toContain('"organizationId" = ?');
    expect(sql).toContain('"userId" IN (?)');
    expect(sql).toContain("FOR SHARE");
    expect(values[0]).toBe(ORG);
    expect(values[1].values).toEqual(["u-1", "u-2"]);
    // No second read: another statement would take a new snapshot and could
    // see a membership these locks do not hold.
    expect(db.userOrganization.findMany).not.toHaveBeenCalled();
  });

  it("takes no lock outside a transaction", async () => {
    vitest
      .mocked(db.userOrganization.findMany)
      .mockResolvedValueOnce([{ userId: "u-1" }] as never);

    await expect(
      filterUsersInOrg({ userIds: ["u-1"], organizationId: ORG })
    ).resolves.toEqual(["u-1"]);
  });

  it("keeps the members in input order, once each, and drops the rest", async () => {
    const tx = membersTx(["u-3", "u-1"]);

    await expect(
      filterUsersInOrg(
        { userIds: ["u-1", "u-gone", "u-3", "u-1"], organizationId: ORG },
        tx
      )
    ).resolves.toEqual(["u-1", "u-3"]);
    expect(tx.$queryRaw.mock.calls[0][2].values).toEqual([
      "u-1",
      "u-3",
      "u-gone",
    ]);
  });
});

describe("assertAssetsAreNotArchived", () => {
  /** A tx whose asset table holds `archived` (id, title) rows. */
  function archivedTx(archived: { id: string; title: string }[]) {
    return txWith({
      asset: {
        count: vitest.fn().mockResolvedValue(archived.length),
        findMany: vitest.fn().mockResolvedValue(archived),
      },
    });
  }

  it("resolves without reading titles when nothing is archived", async () => {
    const tx = archivedTx([]);
    await expect(
      assertAssetsAreNotArchived(
        { assetIds: ["a1", "a2"], organizationId: ORG },
        tx
      )
    ).resolves.toBeUndefined();
    expect(tx.asset.findMany).not.toHaveBeenCalled();
  });

  it("names the archived assets and carries their ids, in the input's order", async () => {
    const tx = archivedTx([
      { id: "a3", title: "Tripod" },
      { id: "a1", title: "Camera" },
    ]);

    const err = await assertAssetsAreNotArchived(
      { assetIds: ["a1", "a2", "a3"], organizationId: ORG },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    // Several assets: the way out every role has is dropping them.
    expect(err.message).toBe(
      '"Camera" and "Tripod" are archived. Remove them from the list and try again.'
    );
    expect(err.additionalData).toEqual({
      organizationId: ORG,
      archivedAssetIds: ["a1", "a3"],
      archivedAssetTitles: ["Camera", "Tripod"],
    });
  });

  it("tells a member who cannot reinstate to ask an admin", async () => {
    vitest.mocked(hasPermission).mockResolvedValueOnce(false);
    const err = await assertAssetsAreNotArchived(
      { assetIds: ["a1"], organizationId: ORG, actorUserId: "u-base" },
      archivedTx([{ id: "a1", title: "Camera" }])
    ).catch((e) => e);

    expect(err.message).toBe(
      '"Camera" is archived. Ask an admin to reinstate it.'
    );
    expect(hasPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "u-base",
        organizationId: ORG,
        entity: "asset",
        action: "archive",
      })
    );
  });

  it("tells a member who can reinstate to do so", async () => {
    vitest.mocked(hasPermission).mockResolvedValueOnce(true);
    const err = await assertAssetsAreNotArchived(
      { assetIds: ["a1"], organizationId: ORG, actorUserId: "u-admin" },
      archivedTx([{ id: "a1", title: "Camera" }])
    ).catch((e) => e);

    expect(err.message).toBe(
      '"Camera" is archived. Reinstate it to make changes.'
    );
  });

  it("points a booking's holder at removing it or asking an admin", async () => {
    const err = await assertAssetsAreNotArchived(
      {
        assetIds: ["a1"],
        organizationId: ORG,
        fix: "remove-from-booking",
        canReinstate: false,
      },
      archivedTx([{ id: "a1", title: "Camera" }])
    ).catch((e) => e);

    expect(err.message).toBe(
      '"Camera" is archived. Remove it from the booking or ask an admin to reinstate it.'
    );
  });
});

describe("assertAssetsAreInService", () => {
  /** One asset row as the guard's query sees it. */
  type AssetRow = {
    id: string;
    title: string;
    organizationId: string;
    archivedAt: Date | null;
    outOfServiceAt: Date | null;
  };

  const BROKEN_SINCE = new Date("2026-11-30T09:00:00Z");

  /** An asset of ORG, in service and active unless overridden. */
  function row(id: string, title: string, overrides: Partial<AssetRow> = {}) {
    return {
      id,
      title,
      organizationId: ORG,
      archivedAt: null,
      outOfServiceAt: null,
      ...overrides,
    };
  }

  /**
   * A tx whose asset table holds `rows` and answers `findMany` by the filter
   * it is given, so the guard's own predicate decides what it finds.
   */
  function tableTx(rows: AssetRow[]) {
    return txWith({
      asset: {
        findMany: vitest.fn(
          ({
            where,
          }: {
            where: {
              id: { in: string[] };
              organizationId: string;
              archivedAt?: null | { not: null };
              outOfServiceAt?: NullableFilter;
            };
          }) =>
            Promise.resolve(
              rows
                .filter(
                  (r) =>
                    where.id.in.includes(r.id) &&
                    r.organizationId === where.organizationId &&
                    (where.archivedAt !== null || r.archivedAt === null) &&
                    matchesNullable(r.outOfServiceAt, where.outOfServiceAt)
                )
                .map(({ id, title }) => ({ id, title }))
            )
        ),
      },
    });
  }

  it("passes when none of the assets is out of service", async () => {
    const tx = tableTx([row("a1", "Camera"), row("a2", "Tripod")]);

    await expect(
      assertAssetsAreInService(
        { assetIds: ["a1", "a2"], organizationId: ORG, action: "custody" },
        tx
      )
    ).resolves.toBeUndefined();
  });

  it("refuses with a 400 naming the out-of-service assets, in the input's order", async () => {
    const tx = tableTx([
      row("a1", "Camera", { outOfServiceAt: BROKEN_SINCE }),
      row("a2", "Tripod"),
      row("a3", "Light", { outOfServiceAt: BROKEN_SINCE }),
    ]);

    const err = await assertAssetsAreInService(
      { assetIds: ["a3", "a2", "a1"], organizationId: ORG, action: "custody" },
      tx
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.shouldBeCaptured).toBe(false);
    // Several assets: the way out every role has is dropping them.
    expect(err.message).toBe(
      '"Light" and "Camera" are out of service and cannot be put into custody. Remove them from the list and try again.'
    );
    expect(err.additionalData).toEqual({
      organizationId: ORG,
      reason: "out-of-service",
      outOfServiceAssetIds: ["a3", "a1"],
      outOfServiceAssetTitles: ["Light", "Camera"],
    });
  });

  it("leaves archived assets to the archived guard", async () => {
    // Archived AND out of service: the archived guard owns that refusal.
    const tx = tableTx([
      row("a1", "Camera", {
        archivedAt: BROKEN_SINCE,
        outOfServiceAt: BROKEN_SINCE,
      }),
    ]);

    await expect(
      assertAssetsAreInService(
        { assetIds: ["a1"], organizationId: ORG, action: "booking" },
        tx
      )
    ).resolves.toBeUndefined();
  });

  it("ignores an out-of-service asset of another workspace", async () => {
    const tx = tableTx([
      row("a1", "Camera", {
        organizationId: "org-2",
        outOfServiceAt: BROKEN_SINCE,
      }),
    ]);

    await expect(
      assertAssetsAreInService(
        { assetIds: ["a1"], organizationId: ORG, action: "checkout" },
        tx
      )
    ).resolves.toBeUndefined();
  });

  it("names five assets, then says how many more", async () => {
    const titles = ["A", "B", "C", "D", "E", "F", "G"];
    const tx = tableTx(
      titles.map((title) =>
        row(`id-${title}`, title, { outOfServiceAt: BROKEN_SINCE })
      )
    );

    const err = await assertAssetsAreInService(
      {
        assetIds: titles.map((title) => `id-${title}`),
        organizationId: ORG,
        action: "reserve",
        fix: "remove-from-booking",
        canPutBack: true,
      },
      tx
    ).catch((e) => e);

    expect(err.message).toBe(
      '"A", "B", "C", "D", "E" and 2 more are out of service and cannot be reserved. Remove them from the booking or put them back in service.'
    );
    expect(err.additionalData.outOfServiceAssetIds).toHaveLength(7);
  });

  it("words the way out for a reader who may put the asset back", async () => {
    vitest.mocked(hasPermission).mockResolvedValueOnce(true);
    const err = await assertAssetsAreInService(
      {
        assetIds: ["a1"],
        organizationId: ORG,
        action: "custody",
        actorUserId: "u-manager",
      },
      tableTx([row("a1", "Camera", { outOfServiceAt: BROKEN_SINCE })])
    ).catch((e) => e);

    expect(err.message).toBe(
      '"Camera" is out of service and cannot be put into custody. Put it back in service first.'
    );
    expect(hasPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "u-manager",
        organizationId: ORG,
        entity: "asset",
        action: "out-of-service",
      })
    );
  });

  it("tells a reader who may not put it back whom to ask", async () => {
    vitest.mocked(hasPermission).mockResolvedValueOnce(false);
    const err = await assertAssetsAreInService(
      {
        assetIds: ["a1"],
        organizationId: ORG,
        action: "booking",
        actorUserId: "u-base",
      },
      tableTx([row("a1", "Camera", { outOfServiceAt: BROKEN_SINCE })])
    ).catch((e) => e);

    expect(err.message).toBe(
      '"Camera" is out of service and cannot be added to a booking. Ask an admin or manager to put it back in service.'
    );
  });

  it("is a no-op for an empty list", async () => {
    const tx = tableTx([row("a1", "Camera", { outOfServiceAt: BROKEN_SINCE })]);

    await expect(
      assertAssetsAreInService(
        { assetIds: [], organizationId: ORG, action: "custody" },
        tx
      )
    ).resolves.toBeUndefined();
    expect(tx.asset.findMany).not.toHaveBeenCalled();
  });
});

describe("assertAuditAssetBelongsToAudit", () => {
  const args = {
    auditAssetId: "aa-1",
    auditSessionId: "audit-1",
    organizationId: ORG,
  };

  it("resolves when the audit asset is in this audit, in this workspace", async () => {
    const tx = txWith({
      auditAsset: { findFirst: vitest.fn().mockResolvedValue({ id: "aa-1" }) },
    });

    await expect(
      assertAuditAssetBelongsToAudit(args, tx)
    ).resolves.toBeUndefined();

    // Both the audit and the workspace are in the query: an AuditAsset id
    // from another audit, or from another workspace's audit, must not match.
    expect(tx.auditAsset.findFirst).toHaveBeenCalledWith({
      where: {
        id: "aa-1",
        auditSessionId: "audit-1",
        auditSession: { organizationId: ORG },
      },
      select: { id: true },
    });
  });

  it("throws an uncaptured 400 for an audit asset in another audit or workspace", async () => {
    const tx = txWith({});

    const err = await assertAuditAssetBelongsToAudit(args, tx).catch(
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(ShelfError);
    expect(err).toMatchObject({ status: 400, shouldBeCaptured: false });
  });
});

describe("assertAuditSessionBelongsToOrg", () => {
  const args = { auditSessionId: "audit-1", organizationId: ORG };

  it("resolves when the audit is in the caller's workspace", async () => {
    const tx = txWith({
      auditSession: {
        findFirst: vitest.fn().mockResolvedValue({ id: "audit-1" }),
      },
    });

    await expect(
      assertAuditSessionBelongsToOrg(args, tx)
    ).resolves.toBeUndefined();
    expect(tx.auditSession.findFirst).toHaveBeenCalledWith({
      where: { id: "audit-1", organizationId: ORG },
      select: { id: true },
    });
  });

  it("throws an uncaptured 400 for an audit in another workspace", async () => {
    const err = await assertAuditSessionBelongsToOrg(args, txWith({})).catch(
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(ShelfError);
    expect(err).toMatchObject({ status: 400, shouldBeCaptured: false });
  });
});
