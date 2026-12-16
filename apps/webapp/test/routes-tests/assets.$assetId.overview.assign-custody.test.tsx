import { OrganizationRoles, AssetStatus } from "@prisma/client";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  action,
  loader,
} from "~/routes/_layout+/assets.$assetId.overview.assign-custody";
import { db } from "~/database/db.server";
import { ShelfError } from "~/utils/error";
import { requirePermission } from "~/utils/roles.server";
import { getAsset } from "~/modules/asset/service.server";
import { getUserByID } from "~/modules/user/service.server";
import { createNote } from "~/modules/note/service.server";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { createTeamMember } from "@factories";
import { accessFor } from "@helpers/role-access";

const dbMocks = vi.hoisted(() => {
  return {
    asset: {
      findUnique: vi.fn(),
      update: vi.fn(),
      // why: action counts archived assets to block custody on them (issue #382).
      count: vi.fn().mockResolvedValue(0),
      // why: the action reads which assets are out of service, before and
      // inside its transaction, to refuse custody on them; none here.
      findMany: vi.fn().mockResolvedValue([]),
      // why: the status guard rides on the UPDATE itself
      // (`status: AVAILABLE`), so the action claims the asset with
      // `updateMany` and branches on the returned count. Default to a hit.
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      // why: the action reads the asset's live status inside the tx and
      // refuses the assignment when it is CHECKED_OUT, so a custody claim can
      // never overwrite the "off the shelf" signal. Default to AVAILABLE so
      // the pre-existing cases still exercise the happy path.
      findFirst: vi.fn().mockResolvedValue({
        status: "AVAILABLE",
        title: "Test Asset",
      }),
    },
    teamMember: {
      findMany: vi.fn(),
      count: vi.fn(),
    },
    assetKit: {
      // why: the loader and the action refuse an individually tracked kit
      // member, and read its kit membership here. Defaults to [] (in no kit)
      // so every other case exercises the ordinary assignment path.
      findMany: vi.fn().mockResolvedValue([]),
    },
    // why: the client-level raw query, so the loader case can assert that
    // opening the page takes no row lock.
    queryRaw: vi.fn().mockResolvedValue([]),
    custody: {
      // why: action now clears stale custody before assignment
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      // why: the action refuses to assign over custody a KIT put on the asset,
      // and reads this to detect it. Defaults to null — no kit-derived row —
      // so every existing case exercises the ordinary assignment path.
      findFirst: vi.fn().mockResolvedValue(null),
    },
  };
});

const teamMemberServiceMocks = vi.hoisted(() => ({
  getTeamMember: vi.fn(),
}));

// why: testing route handler without executing actual database operations
vi.mock("~/database/db.server", () => ({
  db: {
    asset: {
      findUnique: dbMocks.asset.findUnique,
      update: dbMocks.asset.update,
      count: dbMocks.asset.count,
      findFirst: dbMocks.asset.findFirst,
      findMany: dbMocks.asset.findMany,
      updateMany: dbMocks.asset.updateMany,
    },
    teamMember: {
      findMany: dbMocks.teamMember.findMany,
      count: dbMocks.teamMember.count,
    },
    custody: {
      deleteMany: dbMocks.custody.deleteMany,
      findFirst: dbMocks.custody.findFirst,
    },
    assetKit: { findMany: dbMocks.assetKit.findMany },
    // why: the action's kit-member guard locks the asset row with a raw
    // `SELECT ... FOR UPDATE`; the loader must never reach this one.
    $queryRaw: dbMocks.queryRaw,
    // why: action wraps custody cleanup + assignment in a transaction
    $transaction: vi.fn((cb: (tx: unknown) => unknown) =>
      cb({
        $queryRaw: vi.fn().mockResolvedValue([]),
        assetKit: { findMany: dbMocks.assetKit.findMany },
        custody: {
          deleteMany: dbMocks.custody.deleteMany,
          findFirst: dbMocks.custody.findFirst,
        },
        asset: {
          update: dbMocks.asset.update,
          // why: `findFirst` runs only on the rejection path, to name the
          // asset in the conflict message.
          findFirst: dbMocks.asset.findFirst,
          findMany: dbMocks.asset.findMany,
          updateMany: dbMocks.asset.updateMany,
        },
      })
    ),
  },
}));

// why: testing authorization logic without executing actual permission checks
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: testing custody assignment without executing actual asset service operations
vi.mock("~/modules/asset/service.server", () => ({
  getAsset: vi.fn(),
}));

// why: testing custody assignment without fetching actual user data
vi.mock("~/modules/user/service.server", () => ({
  getUserByID: vi.fn(),
}));

// why: testing team member organization validation without database lookups
vi.mock("~/modules/team-member/service.server", () => ({
  getTeamMember: teamMemberServiceMocks.getTeamMember,
}));

// why: testing custody assignment without creating actual notes
vi.mock("~/modules/note/service.server", () => ({
  createNote: vi.fn(),
}));

// why: testing custody assignment without executing actual activity event recording
vi.mock("~/modules/activity-event/service.server", () => ({
  recordEvent: vi.fn().mockResolvedValue(undefined),
  recordEvents: vi.fn().mockResolvedValue(undefined),
}));

// why: preventing actual notification sending during route tests
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

// why: mocking redirect, json, and data response helpers for testing route handler status codes
vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  const mockResponse = (data: any, init?: { status?: number }) =>
    new Response(JSON.stringify(data), {
      status: init?.status || 200,
      headers: { "Content-Type": "application/json" },
    });
  return {
    ...actual,
    redirect: vi.fn(() => new Response(null, { status: 302 })),
    json: vi.fn(mockResponse),
    data: vi.fn(mockResponse),
  };
});

const mockAssetFindUnique = dbMocks.asset.findUnique;
const mockAssetUpdate = dbMocks.asset.update;
const mockTeamMemberFindMany = dbMocks.teamMember.findMany;
const mockTeamMemberCount = dbMocks.teamMember.count;
const mockGetTeamMember = teamMemberServiceMocks.getTeamMember;

const requirePermissionMock = vi.mocked(requirePermission);
const getAssetMock = vi.mocked(getAsset);
const getUserByIdMock = vi.mocked(getUserByID);
const createNoteMock = vi.mocked(createNote);
const sendNotificationMock = vi.mocked(sendNotification);

function createLoaderArgs(
  overrides: Partial<LoaderFunctionArgs> = {}
): LoaderFunctionArgs {
  return {
    context: {
      getSession: () => ({ userId: "user-123" }),
    },
    params: { assetId: "asset-123" },
    request: new Request(
      "https://example.com/assets/asset-123/overview/assign-custody"
    ),
    ...overrides,
  } as LoaderFunctionArgs;
}

function createActionArgs(
  overrides: Partial<ActionFunctionArgs> = {}
): ActionFunctionArgs {
  return {
    context: {
      getSession: () => ({ userId: "user-123" }),
    },
    params: { assetId: "asset-123" },
    request: new Request(
      "https://example.com/assets/asset-123/overview/assign-custody",
      { method: "POST" }
    ),
    ...overrides,
  } as ActionFunctionArgs;
}

beforeEach(() => {
  vi.clearAllMocks();

  mockAssetFindUnique.mockReset();
  mockAssetUpdate.mockReset();
  mockTeamMemberFindMany.mockReset();
  mockTeamMemberCount.mockReset();
  mockGetTeamMember.mockReset();

  // `clearAllMocks` keeps implementations, so a test that models a kit-derived
  // row would leave it answering every test after it. Re-establish the default
  // — no kit custody — the same way the other mocks above are reset.
  dbMocks.custody.findFirst.mockReset();
  dbMocks.custody.findFirst.mockResolvedValue(null);
  dbMocks.assetKit.findMany.mockReset();
  dbMocks.assetKit.findMany.mockResolvedValue([]);
  dbMocks.custody.deleteMany.mockReset();
  dbMocks.custody.deleteMany.mockResolvedValue({ count: 0 });
  // The action reads the asset's `type` before the transaction and the same
  // mock answers the in-tx title read, so a test that overrides it must not
  // leak into the next one. Default: an existing individual asset.
  dbMocks.asset.findFirst.mockReset();
  dbMocks.asset.findFirst.mockResolvedValue({
    type: "INDIVIDUAL",
    status: "AVAILABLE",
    title: "Test Asset",
  });

  // Reset service mocks
  getAssetMock.mockReset();
  requirePermissionMock.mockReset();

  getUserByIdMock.mockResolvedValue({
    id: "user-123",
    firstName: "Test",
    lastName: "User",
  } as any);
  createNoteMock.mockResolvedValue(undefined as any);
  sendNotificationMock.mockReturnValue(undefined as any);
});

describe("assets.$assetId.overview.assign-custody loader", () => {
  it("rejects when the asset belongs to a different organization", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: "org-1",
      role: OrganizationRoles.ADMIN,
      access: accessFor([OrganizationRoles.ADMIN]),
      userOrganizations: [{ organizationId: "org-1" }],
    } as any);

    const unauthorizedError = new ShelfError({
      cause: null,
      label: "Assets",
      message: "Asset not found",
      status: 404,
    });

    getAssetMock.mockRejectedValue(unauthorizedError);

    await expect(loader(createLoaderArgs())).rejects.toMatchObject({
      status: 404,
    });

    expect(getAssetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "asset-123",
        organizationId: "org-1",
      })
    );
    expect(mockAssetFindUnique).not.toHaveBeenCalled();
    expect(mockTeamMemberFindMany).not.toHaveBeenCalled();
  });
});

describe("assets.$assetId.overview.assign-custody action", () => {
  it("does not allow assigning custody for foreign organization assets", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: "org-1",
      role: OrganizationRoles.ADMIN,
      access: accessFor([OrganizationRoles.ADMIN]),
    } as any);

    // Valid custodian from same org
    mockGetTeamMember.mockResolvedValue({
      id: "team-123",
      userId: "user-456",
    });

    // Mock asset update to fail due to organization mismatch
    const unauthorizedError = new ShelfError({
      cause: null,
      label: "Assets",
      message: "Asset not found",
      status: 404,
    });

    mockAssetUpdate.mockRejectedValue(unauthorizedError);

    const formData = new FormData();
    formData.set(
      "custodian",
      JSON.stringify({ id: "team-123", name: "Team Member" })
    );

    const request = new Request(
      "https://example.com/assets/asset-123/overview/assign-custody",
      { method: "POST", body: formData }
    );

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(404);

    expect(mockAssetUpdate).toHaveBeenCalledWith({
      where: { id: "asset-123", organizationId: "org-1" },
      data: expect.any(Object),
      select: { id: true, title: true },
    });
    expect(createNoteMock).not.toHaveBeenCalled();
  });

  it("does not allow assigning custody to team members from different organizations", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: "org-1",
      role: OrganizationRoles.ADMIN,
      access: accessFor([OrganizationRoles.ADMIN]),
      userOrganizations: [{ organizationId: "org-1" }],
    } as any);

    // Custodian validation fails (different org)
    mockGetTeamMember.mockRejectedValue(new Error("Not found"));

    const formData = new FormData();
    formData.set(
      "custodian",
      JSON.stringify({
        id: "foreign-team-member-123",
        name: "Foreign Team Member",
      })
    );

    const request = new Request(
      "https://example.com/assets/asset-123/overview/assign-custody",
      { method: "POST", body: formData }
    );

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(404);

    expect(mockGetTeamMember).toHaveBeenCalledWith({
      id: "foreign-team-member-123",
      organizationId: "org-1",
      select: {
        id: true,
        name: true,
        userId: true,
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            displayName: true,
          },
        },
      },
    });

    expect(mockAssetUpdate).not.toHaveBeenCalled();
    expect(createNoteMock).not.toHaveBeenCalled();
  });

  it("refuses to assign over custody that a kit put on the asset", async () => {
    // why this is a route test and not a service one: the guard lives in the
    // action, and the hole it closes is reachable ONLY by posting here. The
    // page hides itself when the asset already has custody, but the action is
    // the boundary — a direct POST skips the page entirely, which is the same
    // argument that made a disabled button insufficient for the release path.
    requirePermissionMock.mockResolvedValue({
      organizationId: "org-1",
      role: OrganizationRoles.ADMIN,
      access: accessFor([OrganizationRoles.ADMIN]),
      userOrganizations: [{ organizationId: "org-1" }],
    } as any);

    mockGetTeamMember.mockResolvedValue({
      id: "team-member-123",
      userId: "user-456",
    });

    // The asset's kit is in custody, so the asset carries a kit-derived row.
    dbMocks.custody.findFirst.mockResolvedValue({ assetId: "asset-123" });

    const formData = new FormData();
    formData.set(
      "custodian",
      JSON.stringify({ id: "team-member-123", name: "Valid Team Member" })
    );

    const response = await action(
      createActionArgs({
        request: new Request(
          "https://example.com/assets/asset-123/overview/assign-custody",
          { method: "POST", body: formData }
        ),
      })
    );

    // 400, not a redirect: the assignment is refused outright.
    expect((response as Response).status).toBe(400);

    // The delete must never have been able to reach the kit's row — the scope
    // is what keeps it alive for the guard to find.
    expect(dbMocks.custody.deleteMany).toHaveBeenCalledWith({
      where: {
        assetId: "asset-123",
        asset: { organizationId: "org-1" },
        kitCustodyId: null,
      },
    });

    // ...and nothing downstream ran: no custodian written, no note.
    expect(mockAssetUpdate).not.toHaveBeenCalled();
    expect(createNoteMock).not.toHaveBeenCalled();
  });

  it("allows assigning custody to team members from the same organization", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: "org-1",
      role: OrganizationRoles.ADMIN,
      access: accessFor([OrganizationRoles.ADMIN]),
      userOrganizations: [{ organizationId: "org-1" }],
    } as any);

    // Custodian validation passes (same org)
    mockGetTeamMember.mockResolvedValue({
      id: "team-member-123",
      userId: "user-456",
    });

    // Asset update succeeds
    mockAssetUpdate.mockResolvedValue({
      id: "asset-123",
      title: "Test Asset",
      status: "IN_CUSTODY",
      user: {
        firstName: "Test",
        lastName: "User",
      },
    } as any);

    const formData = new FormData();
    formData.set(
      "custodian",
      JSON.stringify({ id: "team-member-123", name: "Valid Team Member" })
    );

    const request = new Request(
      "https://example.com/assets/asset-123/overview/assign-custody",
      { method: "POST", body: formData }
    );

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(302); // Redirect on success

    expect(mockGetTeamMember).toHaveBeenCalledWith({
      id: "team-member-123",
      organizationId: "org-1",
      select: {
        id: true,
        name: true,
        userId: true,
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            displayName: true,
          },
        },
      },
    });

    // The status write is its own guarded `updateMany` (`status: AVAILABLE`),
    // so it is atomic against a concurrent assignment or checkout; the
    // `update` below only creates the custody row.
    expect(dbMocks.asset.updateMany).toHaveBeenCalledWith({
      where: {
        id: "asset-123",
        organizationId: "org-1",
        status: AssetStatus.AVAILABLE,
        // The archived guard rides the claim itself, so an archive that lands
        // between the pre-check and this write cannot slip through (issue #382).
        archivedAt: null,
      },
      data: { status: AssetStatus.IN_CUSTODY },
    });

    expect(mockAssetUpdate).toHaveBeenCalledWith({
      where: { id: "asset-123", organizationId: "org-1" },
      data: expect.objectContaining({
        custody: {
          create: {
            custodian: { connect: { id: "team-member-123" } },
          },
        },
      }),
      select: { id: true, title: true },
    });

    expect(createNoteMock).toHaveBeenCalled();
  });

  it("prevents self-service users from assigning custody to other team members", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: "org-1",
      role: OrganizationRoles.SELF_SERVICE,
      access: accessFor([OrganizationRoles.SELF_SERVICE]),
      userOrganizations: [{ organizationId: "org-1" }],
    } as any);

    // Valid team member from same org, but different user
    mockGetTeamMember.mockResolvedValue({
      id: "team-member-456",
      userId: "other-user-456", // Different from current user
    });

    const formData = new FormData();
    formData.set(
      "custodian",
      JSON.stringify({ id: "team-member-456", name: "Other Team Member" })
    );

    const request = new Request(
      "https://example.com/assets/asset-123/overview/assign-custody",
      { method: "POST", body: formData }
    );

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(500); // ShelfError defaults to 500

    expect(mockAssetUpdate).not.toHaveBeenCalled();
    expect(createNoteMock).not.toHaveBeenCalled();
  });
});

/**
 * A custody claim succeeds only on an AVAILABLE asset, and when it is refused
 * the operator is told why.
 *
 * The guard rides on the UPDATE (`status: AVAILABLE`) rather than a preceding
 * `findFirst`: Postgres runs at READ COMMITTED, so a plain SELECT takes no row
 * lock and an assignment or checkout committing between read and write would
 * be overwritten. These tests therefore drive the `updateMany` count, which is
 * what the database would actually return, instead of stubbing a status read.
 */
/** Ids shared by this suite, so a rename cannot silently desync an assertion. */
const TEST_ORG_ID = "org-1";
const TEST_ASSET_ID = "asset-123";
const TEST_TEAM_MEMBER_ID = "team-member-123";

describe("assign-custody — CHECKED_OUT conflict", () => {
  beforeEach(() => {
    // why: the action reads `organizationId` off the permission result to
    // org-scope every query. `requirePermission` resolves a wider context
    // object than these tests exercise, so `Pick` documents the fields under
    // test instead of casting the whole shape away.
    requirePermissionMock.mockResolvedValue({
      organizationId: TEST_ORG_ID,
      role: OrganizationRoles.ADMIN,
      access: accessFor([OrganizationRoles.ADMIN]),
      userOrganizations: [{ organizationId: TEST_ORG_ID }],
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);

    // why: custodian validation runs before the transaction; the factory keeps
    // this row consistent with the rest of the suite. `user` is added on top
    // because the route selects the custodian's linked user for the activity
    // event, and that relation is outside the base `TeamMember` model.
    mockGetTeamMember.mockResolvedValue({
      ...createTeamMember({
        id: TEST_TEAM_MEMBER_ID,
        organizationId: TEST_ORG_ID,
      }),
      user: { id: "user-456", firstName: "Test", lastName: "User" },
    });

    // why: the custody-creating `update` runs with `select: { id, title }`, so
    // its resolved value is that narrow row — not a full Asset. Typing it as
    // the actual selection is more honest than widening it with a factory.
    mockAssetUpdate.mockResolvedValue({
      id: TEST_ASSET_ID,
      title: "Test Asset",
    } satisfies { id: string; title: string });
  });

  it("refuses the claim and keeps the specific message when the row is filtered out", async () => {
    // why: `count: 0` is what Postgres returns when the `status: AVAILABLE`
    // predicate excludes the row, the signal the action branches on.
    dbMocks.asset.updateMany.mockResolvedValue({ count: 0 });
    // why: the rejection path re-reads the row to say what took the asset.
    dbMocks.asset.findFirst.mockResolvedValue({
      title: "Drill",
      archivedAt: null,
      status: AssetStatus.CHECKED_OUT,
      custody: [],
    });

    const formData = new FormData();
    formData.set(
      "custodian",
      JSON.stringify({ id: TEST_TEAM_MEMBER_ID, name: "Test Team Member" })
    );

    const response = await action(
      createActionArgs({
        request: new Request(
          "https://example.com/assets/asset-123/overview/assign-custody",
          { method: "POST", body: formData }
        ),
      })
    );

    expect((response as Response).status).toBe(400);

    // The `.catch` around the transaction must re-throw ShelfError causes
    // unchanged. ShelfError never inherits `message`, so wrapping would swap
    // this for the generic "Something went wrong" text the form renders.
    const body = await (response as Response).json();
    expect(body.error.message).toContain("currently checked out on a booking");

    // No custody row is written when the claim is refused.
    expect(dbMocks.asset.update).not.toHaveBeenCalled();
  });

  /** Posts the assignment form for `custodianId` and returns the response. */
  async function postAssignment(custodianId = TEST_TEAM_MEMBER_ID) {
    const formData = new FormData();
    formData.set(
      "custodian",
      JSON.stringify({ id: custodianId, name: "Test Team Member" })
    );
    return (await action(
      createActionArgs({
        request: new Request(
          "https://example.com/assets/asset-123/overview/assign-custody",
          { method: "POST", body: formData }
        ),
      })
    )) as Response;
  }

  it("refuses an asset another custodian already holds and names them", async () => {
    // why: `count: 0`, the row is IN_CUSTODY so the claim matched nothing.
    dbMocks.asset.updateMany.mockResolvedValue({ count: 0 });
    // why: the rejection path re-reads the row to say who holds the asset.
    dbMocks.asset.findFirst.mockResolvedValue({
      title: "Standby Pump",
      archivedAt: null,
      status: AssetStatus.IN_CUSTODY,
      custody: [{ custodian: { name: "ZZ First Borrower", user: null } }],
    });

    const response = await postAssignment();

    expect(response.status).toBe(409);
    expect((await response.json()).error.message).toBe(
      '"Standby Pump" is already in the custody of ZZ First Borrower. Release it first to give it to someone else.'
    );
    expect(dbMocks.custody.deleteMany).not.toHaveBeenCalled();
    expect(dbMocks.asset.update).not.toHaveBeenCalled();
  });

  it("does not name the holder to a caller who may not see others' custody", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: TEST_ORG_ID,
      role: OrganizationRoles.SELF_SERVICE,
      access: accessFor([OrganizationRoles.SELF_SERVICE]),
      userOrganizations: [{ organizationId: TEST_ORG_ID }],
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);
    // why: a self-service caller may only assign to their own team member.
    mockGetTeamMember.mockResolvedValue({
      ...createTeamMember({
        id: TEST_TEAM_MEMBER_ID,
        organizationId: TEST_ORG_ID,
      }),
      userId: "user-123",
      user: { id: "user-123", firstName: "Self", lastName: "Service" },
    });
    // why: `count: 0`, the row is IN_CUSTODY so the claim matched nothing.
    dbMocks.asset.updateMany.mockResolvedValue({ count: 0 });
    // why: the rejection path re-reads the row to say who holds the asset.
    dbMocks.asset.findFirst.mockResolvedValue({
      title: "Standby Pump",
      archivedAt: null,
      status: AssetStatus.IN_CUSTODY,
      custody: [
        {
          custodian: {
            name: "ZZ First Borrower",
            user: { id: "user-999", firstName: "ZZ", lastName: "First" },
          },
        },
      ],
    });

    const response = await postAssignment();

    expect(response.status).toBe(409);
    expect((await response.json()).error.message).toBe(
      '"Standby Pump" is already in the custody of another team member. Release it first to give it to someone else.'
    );
  });

  it("names a self-service caller's own custody back to them", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: TEST_ORG_ID,
      role: OrganizationRoles.SELF_SERVICE,
      access: accessFor([OrganizationRoles.SELF_SERVICE]),
      userOrganizations: [{ organizationId: TEST_ORG_ID }],
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);
    // why: a self-service caller may only assign to their own team member.
    mockGetTeamMember.mockResolvedValue({
      ...createTeamMember({
        id: TEST_TEAM_MEMBER_ID,
        organizationId: TEST_ORG_ID,
      }),
      userId: "user-123",
      user: { id: "user-123", firstName: "Self", lastName: "Service" },
    });
    // why: `count: 0`, the row is IN_CUSTODY so the claim matched nothing.
    dbMocks.asset.updateMany.mockResolvedValue({ count: 0 });
    // why: the rejection path re-reads the row; the caller holds it.
    dbMocks.asset.findFirst.mockResolvedValue({
      title: "Standby Pump",
      archivedAt: null,
      status: AssetStatus.IN_CUSTODY,
      custody: [
        {
          custodian: {
            name: "ZZ Self Service",
            user: { id: "user-123", firstName: "ZZ", lastName: "Self" },
          },
        },
      ],
    });

    const response = await postAssignment();

    expect(response.status).toBe(409);
    expect((await response.json()).error.message).toBe(
      '"Standby Pump" is already in the custody of ZZ Self. Release it first to give it to someone else.'
    );
  });

  it("assigns an asset marked in custody that nobody holds", async () => {
    // why: `count: 0`, the row's status is IN_CUSTODY, not AVAILABLE.
    dbMocks.asset.updateMany.mockResolvedValue({ count: 0 });
    // why: the re-read finds no custody row at all, so nobody holds it.
    dbMocks.asset.findFirst.mockResolvedValue({
      title: "Standby Pump",
      archivedAt: null,
      status: AssetStatus.IN_CUSTODY,
      custody: [],
    });

    const response = await postAssignment();

    expect(response.status).not.toBe(409);
    expect(dbMocks.asset.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          custody: {
            create: { custodian: { connect: { id: TEST_TEAM_MEMBER_ID } } },
          },
        },
      })
    );
  });

  it("writes the custody note inside the assignment's transaction", async () => {
    // why: `count: 1` means the claim landed.
    dbMocks.asset.updateMany.mockResolvedValue({ count: 1 });

    await postAssignment();

    // The second argument is the transaction client the claim ran on, so the
    // note commits or rolls back with the custody row.
    expect(createNoteMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: "UPDATE", assetId: TEST_ASSET_ID }),
      expect.objectContaining({ custody: expect.anything() })
    );
  });

  it("fails the assignment when its note cannot be written", async () => {
    // why: `count: 1` means the claim landed.
    dbMocks.asset.updateMany.mockResolvedValue({ count: 1 });
    // why: a note write failing inside the transaction rolls the claim back.
    createNoteMock.mockRejectedValueOnce(new Error("note write failed"));

    const response = await postAssignment();

    expect(response.status).toBe(500);
    // No "now in custody" success toast for an assignment that rolled back.
    expect(sendNotificationMock).not.toHaveBeenCalledWith(
      expect.objectContaining({
        icon: { name: "success", variant: "success" },
      })
    );
  });

  it("claims the asset atomically rather than reading its status first", async () => {
    // why: `count: 1` means the guard matched and the claim landed.
    dbMocks.asset.updateMany.mockResolvedValue({ count: 1 });

    const formData = new FormData();
    formData.set(
      "custodian",
      JSON.stringify({ id: TEST_TEAM_MEMBER_ID, name: "Test Team Member" })
    );

    await action(
      createActionArgs({
        request: new Request(
          "https://example.com/assets/asset-123/overview/assign-custody",
          { method: "POST", body: formData }
        ),
      })
    );

    expect(dbMocks.asset.updateMany).toHaveBeenCalledWith({
      where: {
        id: TEST_ASSET_ID,
        organizationId: TEST_ORG_ID,
        status: AssetStatus.AVAILABLE,
        archivedAt: null,
      },
      data: { status: AssetStatus.IN_CUSTODY },
    });

    // The happy path reads only the asset's type, before the transaction. The
    // title read runs only when the claim is refused.
    expect(dbMocks.asset.findFirst).toHaveBeenCalledTimes(1);
    expect(dbMocks.asset.findFirst).toHaveBeenCalledWith({
      where: { id: TEST_ASSET_ID, organizationId: TEST_ORG_ID },
      select: { type: true },
    });
  });
});

/**
 * Quantity-tracked assets never reach this route's custody write.
 *
 * The route gives the whole asset to one custodian; quantity custody is held
 * per unit and has its own routes. The refusal must land before the
 * transaction opens, for every role that holds `asset:custody`, including a
 * SELF_SERVICE user naming their own team member.
 */
describe("assign-custody — quantity-tracked assets", () => {
  const QT_MESSAGE = "Quantity-tracked assets use the quantity custody dialog";

  function postCustodian(custodian: { id: string; name: string }) {
    const formData = new FormData();
    formData.set("custodian", JSON.stringify(custodian));
    return createActionArgs({
      request: new Request(
        "https://example.com/assets/asset-123/overview/assign-custody",
        { method: "POST", body: formData }
      ),
    });
  }

  function expectNoCustodyWrites() {
    expect(vi.mocked(db.$transaction)).not.toHaveBeenCalled();
    expect(dbMocks.custody.deleteMany).not.toHaveBeenCalled();
    expect(dbMocks.asset.updateMany).not.toHaveBeenCalled();
    expect(mockAssetUpdate).not.toHaveBeenCalled();
    expect(createNoteMock).not.toHaveBeenCalled();
    // The only toast is the refusal itself, never the "now in custody" one.
    expect(sendNotificationMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ icon: { name: "success", variant: "success" } })
    );
  }

  it("refuses an admin's POST against a quantity-tracked asset with a 400", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: TEST_ORG_ID,
      role: OrganizationRoles.ADMIN,
      access: accessFor([OrganizationRoles.ADMIN]),
      userOrganizations: [{ organizationId: TEST_ORG_ID }],
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);
    dbMocks.asset.findFirst.mockResolvedValue({ type: "QUANTITY_TRACKED" });
    mockGetTeamMember.mockResolvedValue({
      id: TEST_TEAM_MEMBER_ID,
      userId: "user-456",
    });

    const response = (await action(
      postCustodian({ id: TEST_TEAM_MEMBER_ID, name: "Test Team Member" })
    )) as Response;

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.message).toContain(QT_MESSAGE);

    // The type is read org-scoped.
    expect(dbMocks.asset.findFirst).toHaveBeenCalledWith({
      where: { id: TEST_ASSET_ID, organizationId: TEST_ORG_ID },
      select: { type: true },
    });
    expectNoCustodyWrites();
  });

  it("refuses a self-service user taking custody of a quantity-tracked asset for themselves", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: TEST_ORG_ID,
      role: OrganizationRoles.SELF_SERVICE,
      access: accessFor([OrganizationRoles.SELF_SERVICE]),
      userOrganizations: [{ organizationId: TEST_ORG_ID }],
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);
    dbMocks.asset.findFirst.mockResolvedValue({ type: "QUANTITY_TRACKED" });
    // Their own team member: the self-service check alone would let this pass.
    mockGetTeamMember.mockResolvedValue({
      id: "own-team-member",
      userId: "user-123",
      user: { id: "user-123", firstName: "Test", lastName: "User" },
    });

    const response = (await action(
      postCustodian({ id: "own-team-member", name: "Test User" })
    )) as Response;

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.message).toContain(QT_MESSAGE);
    expectNoCustodyWrites();
  });

  it("assigns an individual asset exactly as before", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: TEST_ORG_ID,
      role: OrganizationRoles.ADMIN,
      access: accessFor([OrganizationRoles.ADMIN]),
      userOrganizations: [{ organizationId: TEST_ORG_ID }],
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);
    dbMocks.asset.findFirst.mockResolvedValue({ type: "INDIVIDUAL" });
    mockGetTeamMember.mockResolvedValue({
      id: TEST_TEAM_MEMBER_ID,
      userId: "user-456",
    });
    dbMocks.asset.updateMany.mockResolvedValue({ count: 1 });
    mockAssetUpdate.mockResolvedValue({
      id: TEST_ASSET_ID,
      title: "Test Asset",
    });

    const response = (await action(
      postCustodian({ id: TEST_TEAM_MEMBER_ID, name: "Test Team Member" })
    )) as Response;

    expect(response.status).toBe(302);
    expect(dbMocks.custody.deleteMany).toHaveBeenCalledWith({
      where: {
        assetId: TEST_ASSET_ID,
        asset: { organizationId: TEST_ORG_ID },
        kitCustodyId: null,
      },
    });
    expect(mockAssetUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          custody: {
            create: {
              custodian: { connect: { id: TEST_TEAM_MEMBER_ID } },
            },
          },
        },
      })
    );
    expect(createNoteMock).toHaveBeenCalled();
  });

  it("answers 404 when the asset is not in the workspace", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: TEST_ORG_ID,
      role: OrganizationRoles.ADMIN,
      access: accessFor([OrganizationRoles.ADMIN]),
      userOrganizations: [{ organizationId: TEST_ORG_ID }],
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);
    // why: null is what the org-scoped read returns for a deleted asset or one
    // in another workspace.
    dbMocks.asset.findFirst.mockResolvedValue(null);

    const response = (await action(
      postCustodian({ id: TEST_TEAM_MEMBER_ID, name: "Test Team Member" })
    )) as Response;

    expect(response.status).toBe(404);
    const body = await response.json();
    expect(body.error.message).toContain("could not be found");
    expectNoCustodyWrites();
  });

  it("does not serve the page for a quantity-tracked asset", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: TEST_ORG_ID,
      role: OrganizationRoles.ADMIN,
      access: accessFor([OrganizationRoles.ADMIN]),
      userOrganizations: [{ organizationId: TEST_ORG_ID }],
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);
    // No custody yet, so without the guard the loader would render the modal.
    getAssetMock.mockResolvedValue({
      id: TEST_ASSET_ID,
      organizationId: TEST_ORG_ID,
      type: "QUANTITY_TRACKED",
      custody: [],
      bookingAssets: [],
    } as any);

    const thrown = await loader(createLoaderArgs()).catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(400);
    const body = await (thrown as Response).json();
    expect(body.error.message).toContain(QT_MESSAGE);
    expect(mockTeamMemberFindMany).not.toHaveBeenCalled();
  });

  it("still serves the page for an individual asset", async () => {
    requirePermissionMock.mockResolvedValue({
      organizationId: TEST_ORG_ID,
      role: OrganizationRoles.ADMIN,
      access: accessFor([OrganizationRoles.ADMIN]),
      userOrganizations: [{ organizationId: TEST_ORG_ID }],
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);
    getAssetMock.mockResolvedValue({
      id: TEST_ASSET_ID,
      organizationId: TEST_ORG_ID,
      type: "INDIVIDUAL",
      custody: [],
      bookingAssets: [],
    } as any);
    mockTeamMemberFindMany.mockResolvedValue([]);
    mockTeamMemberCount.mockResolvedValue(0);

    const result = await loader(createLoaderArgs());

    expect(result).toMatchObject({ showModal: true });
    expect(mockTeamMemberFindMany).toHaveBeenCalled();
  });
});

/**
 * An individually tracked asset that belongs to a kit cannot be put into
 * custody on its own: custody of it comes from the kit. The page refuses to
 * open for such an asset, and the action refuses a direct POST, because a POST
 * does not have to come from the rendered page.
 */
describe("assign-custody: kit members", () => {
  const KIT_MEMBER_MESSAGE =
    '"Tripod" is part of kit "Camera Kit". Assign custody to the kit, or remove the asset from the kit first.';

  /** The membership row the guard reads for an individual kit member. */
  const TRIPOD_IN_CAMERA_KIT = {
    asset: { id: TEST_ASSET_ID, title: "Tripod" },
    kit: { id: "kit-camera", name: "Camera Kit" },
  };

  function postCustodian() {
    const formData = new FormData();
    formData.set(
      "custodian",
      JSON.stringify({ id: TEST_TEAM_MEMBER_ID, name: "Test Team Member" })
    );
    return createActionArgs({
      request: new Request(
        "https://example.com/assets/asset-123/overview/assign-custody",
        { method: "POST", body: formData }
      ),
    });
  }

  beforeEach(() => {
    requirePermissionMock.mockResolvedValue({
      organizationId: TEST_ORG_ID,
      role: OrganizationRoles.ADMIN,
      access: accessFor([OrganizationRoles.ADMIN]),
      userOrganizations: [{ organizationId: TEST_ORG_ID }],
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);
    mockGetTeamMember.mockResolvedValue({
      id: TEST_TEAM_MEMBER_ID,
      userId: "user-456",
    });
    mockAssetUpdate.mockResolvedValue({
      id: TEST_ASSET_ID,
      title: "Tripod",
    });
  });

  it("does not serve the page for a kit member", async () => {
    // No custody yet, so without the guard the loader would render the modal.
    getAssetMock.mockResolvedValue({
      id: TEST_ASSET_ID,
      organizationId: TEST_ORG_ID,
      type: "INDIVIDUAL",
      custody: [],
      bookingAssets: [],
    } as any);
    dbMocks.assetKit.findMany.mockResolvedValue([TRIPOD_IN_CAMERA_KIT]);
    // A picker to render, so the only thing standing between this request and
    // the modal is the kit-member guard.
    mockTeamMemberFindMany.mockResolvedValue([]);
    mockTeamMemberCount.mockResolvedValue(0);

    const thrown = await loader(createLoaderArgs()).catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(400);
    const body = await (thrown as Response).json();
    expect(body.error.message).toBe(KIT_MEMBER_MESSAGE);
    expect(mockTeamMemberFindMany).not.toHaveBeenCalled();
    // Opening a page reads membership without locking the asset row.
    expect(dbMocks.queryRaw).not.toHaveBeenCalled();
  });

  it("refuses a direct POST for a kit member and writes nothing", async () => {
    dbMocks.assetKit.findMany.mockResolvedValue([TRIPOD_IN_CAMERA_KIT]);

    const response = (await action(postCustodian())) as Response;

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.message).toBe(KIT_MEMBER_MESSAGE);
    // The guard runs first in the transaction, before the status claim: its
    // row lock has to come before this transaction writes the asset, or it can
    // deadlock with a concurrent "add to kit".
    expect(dbMocks.asset.updateMany).not.toHaveBeenCalled();
    expect(mockAssetUpdate).not.toHaveBeenCalled();
    expect(createNoteMock).not.toHaveBeenCalled();
  });

  it("still assigns an asset that is in no kit", async () => {
    // `assetKit.findMany` keeps its [] default: the asset is in no kit.
    const response = (await action(postCustodian())) as Response;

    expect(response.status).toBe(302);
    expect(mockAssetUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          custody: {
            create: {
              custodian: { connect: { id: TEST_TEAM_MEMBER_ID } },
            },
          },
        },
      })
    );
  });
});
