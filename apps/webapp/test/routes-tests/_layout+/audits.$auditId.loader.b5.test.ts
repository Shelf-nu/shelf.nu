/**
 * Audit detail loader: who may open an audit, and who may manage it.
 *
 * Opening an unassigned audit needs `audits.seeAll`; managing someone else's
 * audit (cancel, archive, delete) needs `audits.manageOthers`. Both come from
 * the effective role, whatever order the membership lists its roles in.
 *
 * @see {@link file://../../../app/routes/_layout+/audits.$auditId.tsx}
 */
import type { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLoaderArgs } from "@mocks/remix";
import { permissionContext } from "@helpers/role-access";

import {
  getAuditSessionDetails,
  getAuditResult,
} from "~/modules/audit/service.server";
import { db } from "~/database/db.server";
import { loader, shouldRevalidate } from "~/routes/_layout+/audits.$auditId";
import { requirePermission } from "~/utils/roles.server";

// @vitest-environment node

// why: the permission gate is exercised elsewhere; this test feeds the access
// it returns for each membership
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: the audit session read is database work; the session below, assigned
// to someone other than the caller, is the input
vi.mock("~/modules/audit/service.server", () => ({
  updateAuditSession: vi.fn(),
  cancelAuditSession: vi.fn(),
  archiveAuditSession: vi.fn(),
  deleteAuditSession: vi.fn(),
  requireAuditAssignee: vi.fn(),
  getAuditSessionDetails: vi.fn(),
  // why: the result shown by the Complete Audit dialog is a database read
  getAuditResult: vi.fn(),
}));

// why: the route imports completeAuditWithImages for an action intent; stub
// the module so the import graph loads under the node environment
vi.mock("~/modules/audit/complete-audit-with-images.server", () => ({
  completeAuditWithImages: vi.fn(),
}));

// why: who scanned and the team members are database reads the loader performs
vi.mock("~/database/db.server", () => ({
  db: {
    auditScan: { groupBy: vi.fn(async () => []) },
    teamMember: { findMany: vi.fn(async () => []) },
  },
}));

/** An ACTIVE audit created by and assigned to someone other than the caller. */
const SESSION = {
  id: "audit-1",
  name: "Audit",
  description: null,
  createdById: "someone-else",
  status: "ACTIVE",
  assignments: [{ userId: "someone-else" }],
  expectedAssetCount: 0,
  foundAssetCount: 0,
  missingAssetCount: 0,
  unexpectedAssetCount: 0,
};

const context = {
  getSession: () => ({ userId: "caller" }),
} as unknown as Parameters<typeof loader>[0]["context"];

/**
 * Runs the loader as a member holding `roles` and reports the HTTP status,
 * plus the payload when it succeeds.
 */
async function load(roles: OrganizationRoles[]) {
  vi.mocked(requirePermission).mockResolvedValue(
    permissionContext({ roles }) as unknown as Awaited<
      ReturnType<typeof requirePermission>
    >
  );
  try {
    const res = await loader(
      createLoaderArgs({ params: { auditId: "audit-1" }, context })
    );
    return {
      status: 200,
      data: (res as unknown as { data: Record<string, unknown> }).data,
    };
  } catch (e) {
    return { status: (e as { init?: { status?: number } }).init?.status };
  }
}

describe("audits.$auditId loader", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuditSessionDetails).mockResolvedValue({
      session: SESSION,
    } as unknown as Awaited<ReturnType<typeof getAuditSessionDetails>>);
  });

  it.each<[OrganizationRoles[]]>([
    [["ADMIN"]],
    [["OWNER"]],
    [["SELF_SERVICE", "ADMIN"]],
  ])("%j opens an unassigned audit and may manage it", async (roles) => {
    const r = await load(roles);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({
      canSeeAllAudits: true,
      canManageOthersAudits: true,
    });
  });

  it.each<[OrganizationRoles[]]>([
    [["SELF_SERVICE"]],
    [["BASE"]],
    [["BASE", "SELF_SERVICE"]],
  ])("%j may not open an audit it is not assigned to", async (roles) => {
    expect((await load(roles)).status).toBe(403);
  });
});

describe("audits.$auditId loader, audit result", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuditSessionDetails).mockResolvedValue({
      session: { ...SESSION, expectedAssetCount: 1, foundAssetCount: 1 },
    } as unknown as Awaited<ReturnType<typeof getAuditSessionDetails>>);
  });

  it("hands the audit's result to the page (the header dialog and the overview read it)", async () => {
    const result = {
      expected: 1,
      located: 1,
      found: 0,
      countedShort: 1,
      notCounted: 0,
      missing: 0,
      unexpected: 0,
      units: null,
      unitsAtCompletion: null,
      isAuditCompleted: false,
    };
    vi.mocked(getAuditResult).mockResolvedValue(result);

    const r = await load(["ADMIN"]);

    expect(r.status).toBe(200);
    // The result reads the audit's completion state with its rows, in one
    // snapshot, so the loader passes only the organization.
    expect(getAuditResult).toHaveBeenCalledWith("audit-1", {
      organizationId: expect.any(String),
    });
    expect(r.data).toMatchObject({ auditResult: result });
  });

  it("does not read the result for a caller refused the audit", async () => {
    expect((await load(["BASE"])).status).toBe(403);
    expect(getAuditResult).not.toHaveBeenCalled();
  });
});

describe("audits.$auditId loader, who completes the audit", () => {
  /** An assignee with the name fields the loader reads. */
  const assignee = (userId: string, firstName: string) => ({
    userId,
    user: {
      firstName,
      lastName: "ZZ",
      displayName: null,
      email: `${firstName}@example.com`,
    },
  });
  const me = assignee("caller", "Me");
  const ann = assignee("user-ann", "Ann");

  /** Loads an audit with `assignments`, only the caller's scans recorded. */
  function loadAssigned(
    role: OrganizationRoles,
    assignments: (typeof me)[]
  ): ReturnType<typeof load> {
    vi.mocked(getAuditSessionDetails).mockResolvedValue({
      session: { ...SESSION, assignments },
    } as unknown as Awaited<ReturnType<typeof getAuditSessionDetails>>);
    vi.mocked(db.auditScan.groupBy).mockResolvedValue([
      { scannedById: "caller" },
    ] as never);
    return load([role]);
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("tells a caller who manages others' audits who has no recorded scan", async () => {
    expect((await loadAssigned("MANAGER", [me, ann])).data).toMatchObject({
      canComplete: true,
      isShared: true,
      assigneesWithoutScans: ["Ann ZZ"],
    });
  });

  it.each<[OrganizationRoles]>([["SELF_SERVICE"], ["BASE"]])(
    "does not tell %s, who may not complete the shared audit",
    async (role) => {
      expect((await loadAssigned(role, [me, ann])).data).toMatchObject({
        canComplete: false,
        isShared: true,
        assigneesWithoutScans: [],
      });
    }
  );

  it("an audit with one assignee is not shared", async () => {
    expect((await loadAssigned("BASE", [me])).data).toMatchObject({
      canComplete: true,
      isShared: false,
      assigneesWithoutScans: [],
    });
  });
});

describe("audits.$auditId loader, assignment roster", () => {
  const ROSTER = [{ id: "tm-1", name: "Ann", userId: "user-ann" }];

  beforeEach(() => {
    vi.clearAllMocks();
    // The caller is the assignee, so every role may open the audit.
    vi.mocked(getAuditSessionDetails).mockResolvedValue({
      session: { ...SESSION, assignments: [{ userId: "caller" }] },
    } as unknown as Awaited<ReturnType<typeof getAuditSessionDetails>>);
    vi.mocked(db.teamMember.findMany).mockResolvedValue(
      ROSTER as unknown as Awaited<ReturnType<typeof db.teamMember.findMany>>
    );
  });

  it("sends the workspace roster to a caller who manages others' audits", async () => {
    const r = await load(["ADMIN"]);

    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ teamMembers: ROSTER });
  });

  it.each<[OrganizationRoles[]]>([[["SELF_SERVICE"]], [["BASE"]]])(
    "sends %j an empty roster and does not read it",
    async (roles) => {
      const r = await load(roles);

      expect(r.status).toBe(200);
      expect(r.data).toMatchObject({ teamMembers: [] });
      expect(db.teamMember.findMany).not.toHaveBeenCalled();
    }
  );
});

describe("audit layout shouldRevalidate", () => {
  const scan = new URL("http://localhost/audits/audit-1/scan");
  const overview = new URL("http://localhost/audits/audit-1/overview");
  const args = (over: Partial<Parameters<typeof shouldRevalidate>[0]>) =>
    ({
      currentUrl: scan,
      nextUrl: scan,
      defaultShouldRevalidate: true,
      ...over,
    }) as Parameters<typeof shouldRevalidate>[0];

  it("skips the full read after a scan is saved from the scanner", () => {
    expect(
      shouldRevalidate(args({ formAction: "/api/audits/record-scan" }))
    ).toBe(false);
  });

  it("skips it under the scanner too (the asset details overlay)", () => {
    expect(
      shouldRevalidate(
        args({
          formAction: "/api/audits/record-scan",
          currentUrl: new URL(
            "http://localhost/audits/audit-1/scan/asset-1/details"
          ),
        })
      )
    ).toBe(false);
  });

  it("reads again for a scan saved after the scanner was left", () => {
    expect(
      shouldRevalidate(
        args({
          formAction: "/api/audits/record-scan",
          currentUrl: overview,
          nextUrl: overview,
          defaultShouldRevalidate: true,
        })
      )
    ).toBe(true);
  });

  it("reads again when the scanner is left, so the overview is current", () => {
    expect(
      shouldRevalidate(
        args({ nextUrl: overview, defaultShouldRevalidate: false })
      )
    ).toBe(true);
  });

  it("keeps the default for everything else, a removal included", () => {
    expect(
      shouldRevalidate(
        args({ formAction: "/audits/audit-1/scan?intent=remove-scan" })
      )
    ).toBe(true);
    expect(
      shouldRevalidate(
        args({
          currentUrl: overview,
          nextUrl: overview,
          defaultShouldRevalidate: false,
        })
      )
    ).toBe(false);
  });
});
