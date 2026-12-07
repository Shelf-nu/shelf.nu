// @vitest-environment node
/**
 * Asset overview loader: who is sent the asset's open problem reports.
 *
 * Every role can open the asset page, so the gate has to be in the loader:
 * a card hidden in the browser would still have the report text in the page
 * payload. Each case runs the real permission check against the real matrix
 * for one role and reads whether the loader fetched the reports.
 *
 * This asserts the WIRING only. The loader goes on to read a dozen other
 * things, so the read made alongside the reports (the reminders) rejects on
 * purpose and the loader stops there.
 *
 * @see {@link file://./../../../app/routes/_layout+/assets.$assetId.overview.tsx}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requirePermission: vi.fn(),
  getAsset: vi.fn(),
  getLastScanForViewer: vi.fn(),
  generateQrObj: vi.fn(),
  getOpenProblemReportsForAsset: vi.fn(),
  getRemindersForOverviewPage: vi.fn(),
}));

// why: importing the route pulls in `db.server`, whose initialization would
// otherwise open a real PostgreSQL connection
vi.mock("~/database/db.server", () => ({ db: { $connect: vi.fn() } }));

// why: the page's own gate (`asset: read`) passes for every role; it hands
// back the viewer whose role each case picks
vi.mock("~/utils/roles.server", () => ({
  requirePermission: mocks.requirePermission,
}));

// why: the asset read hits the database; only its id matters here
vi.mock("~/modules/asset/service.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/asset/service.server")>()),
  getAsset: mocks.getAsset,
}));

// why: earlier reads of the loader that hit the database; not under test
vi.mock("~/modules/scan/service.server", () => ({
  getLastScanForViewer: mocks.getLastScanForViewer,
}));
vi.mock("~/modules/qr/utils.server", () => ({
  generateQrObj: mocks.generateQrObj,
}));

// why: the read under test; the question is whether the loader makes it
vi.mock("~/modules/problem-report/list.server", () => ({
  getOpenProblemReportsForAsset: mocks.getOpenProblemReportsForAsset,
}));

// why: the read the loader makes alongside the reports. It rejects on
// purpose so the loader stops there, and the test can tell it got that far.
vi.mock("~/modules/asset-reminder/service.server", () => ({
  getRemindersForOverviewPage: mocks.getRemindersForOverviewPage,
}));

import { loader } from "~/routes/_layout+/assets.$assetId.overview";
import { resolveRoleAccess } from "~/utils/permissions/role-access";

// Audits off: the last audit card stays out of this test's way.
const currentOrganization = {
  id: "org-1",
  auditsEnabled: false,
  managersCanEditAssets: false,
  // Every visibility switch off: the roles' own reach, nothing widened.
  selfServiceCanSeeBookings: false,
  baseUserCanSeeBookings: false,
  selfServiceCanSeeCustody: false,
  baseUserCanSeeCustody: false,
};

function signInAs(role: OrganizationRoles) {
  mocks.requirePermission.mockResolvedValue({
    organizationId: "org-1",
    userOrganizations: [{ organization: { id: "org-1" }, roles: [role] }],
    currentOrganization,
    canUseBarcodes: true,
    // The role's real reach, as `requirePermission` resolves it.
    access: resolveRoleAccess({
      roles: [role],
      workspace: currentOrganization,
    }),
  });
}

async function load() {
  await expect(
    loader({
      request: new Request("http://localhost/assets/asset-1/overview"),
      params: { assetId: "asset-1" },
      context: { getSession: () => ({ userId: "user-1" }) },
    } as unknown as Parameters<typeof loader>[0])
  ).rejects.toBeDefined();

  // The loader reached the step that reads the reports.
  expect(mocks.getRemindersForOverviewPage).toHaveBeenCalledTimes(1);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAsset.mockResolvedValue({ id: "asset-1" });
  mocks.getLastScanForViewer.mockResolvedValue(null);
  mocks.generateQrObj.mockResolvedValue({});
  mocks.getOpenProblemReportsForAsset.mockResolvedValue({
    reports: [],
    total: 0,
  });
  mocks.getRemindersForOverviewPage.mockRejectedValue(
    new Error("stop after the problem reports read")
  );
});

describe("asset overview loader: open problem reports", () => {
  it.each([
    OrganizationRoles.OWNER,
    OrganizationRoles.ADMIN,
    OrganizationRoles.MANAGER,
  ])("reads the asset's open reports for %s", async (role) => {
    signInAs(role);

    await load();

    expect(mocks.getOpenProblemReportsForAsset).toHaveBeenCalledWith({
      assetId: "asset-1",
      organizationId: "org-1",
    });
  });

  it.each([OrganizationRoles.SELF_SERVICE, OrganizationRoles.BASE])(
    "sends %s a page with no reports in it",
    async (role) => {
      signInAs(role);
      // The whole loader runs for this one: what matters is the payload the
      // member's browser receives, not only which reads were skipped.
      mocks.getRemindersForOverviewPage.mockResolvedValue([]);

      const result = (await loader({
        request: new Request("http://localhost/assets/asset-1/overview"),
        params: { assetId: "asset-1" },
        context: { getSession: () => ({ userId: "user-1" }) },
      } as unknown as Parameters<typeof loader>[0])) as unknown as {
        asset: { id: string };
        openProblemReports: unknown;
      };

      expect(result.asset.id).toBe("asset-1");
      expect(result.openProblemReports).toBeNull();
      expect(mocks.getOpenProblemReportsForAsset).not.toHaveBeenCalled();
    }
  );
});
