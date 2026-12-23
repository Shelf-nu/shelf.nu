// @vitest-environment node
/**
 * Audit overview loader: whose custody the asset search may match.
 *
 * The audit's asset list searches through the shared asset search, which also
 * matches a custodian's name. The loader hands it the viewer's own custody
 * reach, so a member who sees only their own custody cannot find an asset by
 * someone else's name. The list is read only after the assignment gate, so a
 * member refused the audit learns nothing from how its asset search answers.
 *
 * @see {@link file://./../../../app/routes/_layout+/audits.$auditId.overview.tsx}
 */

import { OrganizationRoles } from "@prisma/client";
import { accessFor } from "@helpers/role-access";

const { mockRequirePermission } = vi.hoisted(() => ({
  mockRequirePermission: vi.fn(),
}));
// why: the permission gate reads the session and the database; here it only
// supplies the role whose custody reach the loader forwards.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: mockRequirePermission,
}));

const mocks = vi.hoisted(() => ({
  getAssetsForAuditSession: vi.fn(),
  requireAuditAssigneeForScopedViewer: vi.fn(),
}));
// why: the audit reads hit the database. The asset list is the sink under
// test; the session only has to exist for the loader to finish.
vi.mock("~/modules/audit/service.server", () => ({
  ...mocks,
  getAuditSessionDetails: vi.fn().mockResolvedValue({
    session: { name: "ZZ Test audit", createdById: "user-1", status: "ACTIVE" },
  }),
  requireAuditAssignee: vi.fn(),
}));
// why: the findings queries hit the database and are not what is tested here.
vi.mock("~/modules/audit/findings.server", () => ({
  getAuditFindingsPage: vi.fn().mockResolvedValue({ items: [] }),
  getAuditWideFindings: vi.fn().mockResolvedValue([]),
}));
// why: imported by the route's action; both reach storage and the database.
vi.mock("~/modules/audit/complete-audit-with-images.server", () => ({
  completeAuditWithImages: vi.fn(),
}));
vi.mock("~/database/db.server", () => ({ db: {} }));

import { loader } from "~/routes/_layout+/audits.$auditId.overview";

/** Loads the overview as `userId` holding `role`. */
async function loadAs(role: OrganizationRoles, userId: string) {
  mockRequirePermission.mockResolvedValue({
    organizationId: "org-1",
    userOrganizations: [],
    access: accessFor([role]),
  });
  await loader({
    request: new Request("https://app.shelf.nu/audits/audit-1/overview?s=sam"),
    params: { auditId: "audit-1" },
    context: { getSession: () => ({ userId, email: "test@example.com" }) },
  } as unknown as Parameters<typeof loader>[0]);
  return mocks.getAssetsForAuditSession.mock.calls[0][0] as {
    custodySearchScope: unknown;
  };
}

describe("audit overview loader: custody search scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAssetsForAuditSession.mockResolvedValue({ items: [] });
  });

  it("searches all custody for a member who sees everyone's custody", async () => {
    const args = await loadAs(OrganizationRoles.ADMIN, "user-1");

    expect(args.custodySearchScope).toBe("all");
  });

  it("searches only the viewer's own custody for a member who sees just theirs", async () => {
    const args = await loadAs(OrganizationRoles.BASE, "user-2");

    expect(args.custodySearchScope).toEqual({ userId: "user-2" });
  });
});

describe("audit overview loader: assignment gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAssetsForAuditSession.mockResolvedValue({ items: [] });
  });

  it("does not read the audit's assets for a member the audit refuses", async () => {
    mocks.requireAuditAssigneeForScopedViewer.mockImplementationOnce(() => {
      throw new Error("not assigned");
    });

    await expect(
      loadAs(OrganizationRoles.BASE, "user-2")
    ).rejects.toBeDefined();

    expect(mocks.getAssetsForAuditSession).not.toHaveBeenCalled();
  });
});
