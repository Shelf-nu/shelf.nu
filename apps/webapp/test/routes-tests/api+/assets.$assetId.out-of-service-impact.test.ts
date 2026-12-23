// @vitest-environment node
/**
 * GET /api/assets/:assetId/out-of-service-impact: the take-out dialog's
 * booking count, shown only to members who may take the asset out.
 *
 * Runs the real `requirePermission` over the membership each case sets.
 *
 * @see {@link file://./../../../app/routes/api+/assets.$assetId.out-of-service-impact.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { ALL_TOGGLES_OFF } from "@helpers/role-access";
import { createLoaderArgs } from "@mocks/remix";

import { countActiveBookingsHoldingAsset } from "~/modules/asset/out-of-service.server";
import { getSelectedOrganization } from "~/modules/organization/context.server";

import { loader } from "~/routes/api+/assets.$assetId.out-of-service-impact";

// why: memberships come from the session cookie and the database. They are
// the input these cases vary; `requirePermission`, which reads them, is real.
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: vi.fn(),
}));

// why: the count is a database read with its own where-clause test. The
// asset lookup stays real, so the 404 is the one the take-out answers.
vi.mock("~/modules/asset/out-of-service.server", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("~/modules/asset/out-of-service.server")
  >()),
  countActiveBookingsHoldingAsset: vi.fn().mockResolvedValue(3),
}));

// why: the loader looks the asset up in the caller's workspace. Asset a1
// lives in org-1 and a2 in another workspace.
vi.mock("~/database/db.server", () => {
  const assets = [
    { id: "a1", organizationId: "org-1" },
    { id: "a2", organizationId: "org-2" },
  ];
  return {
    db: {
      asset: {
        findFirst: vi.fn(
          async ({
            where,
          }: {
            where: { id: string; organizationId: string };
          }) =>
            assets.find(
              (asset) =>
                asset.id === where.id &&
                asset.organizationId === where.organizationId
            ) ?? null
        ),
      },
    },
  };
});

// why: the permission check tags the Sentry scope and a refusal is logged
// through it; no reporting is under test.
vi.mock("@sentry/react-router", () => ({
  setUser: vi.fn(),
  setTag: vi.fn(),
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** Signs the caller in with `role`. */
function signInAs(role: OrganizationRoles) {
  const workspace = {
    id: "org-1",
    name: "ZZ Test Workspace",
    type: "TEAM",
    barcodesEnabled: false,
    auditsEnabled: false,
    ...ALL_TOGGLES_OFF,
  };
  vi.mocked(getSelectedOrganization).mockResolvedValue({
    organizationId: "org-1",
    organizations: [workspace],
    currentOrganization: workspace,
    userOrganizations: [{ organization: workspace, roles: [role] }],
  } as never);
}

/** Loads the impact of taking `assetId` out of service. */
async function load(assetId = "a1") {
  const response = await loader(
    createLoaderArgs({
      request: new Request(
        `http://localhost/api/assets/${assetId}/out-of-service-impact`
      ),
      params: { assetId },
      context: { getSession: () => ({ userId: "user-1" }) } as never,
    })
  );
  assertIsDataWithResponseInit(response);
  return response;
}

describe("GET /api/assets/:assetId/out-of-service-impact", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("answers a manager with the number of bookings holding the asset", async () => {
    signInAs(OrganizationRoles.MANAGER);

    const response = await load();

    expect(response.data).toEqual({ error: null, activeBookingCount: 3 });
    expect(countActiveBookingsHoldingAsset).toHaveBeenCalledWith({
      assetId: "a1",
      organizationId: "org-1",
    });
  });

  it("answers 404 for an asset outside the workspace and counts nothing", async () => {
    signInAs(OrganizationRoles.MANAGER);

    const response = await load("a2");

    expect(response.init?.status).toBe(404);
    expect(response.data).toEqual({
      error: expect.objectContaining({
        message:
          "This asset does not exist or does not belong to your workspace.",
      }),
    });
    expect(countActiveBookingsHoldingAsset).not.toHaveBeenCalled();
  });

  it.each([OrganizationRoles.BASE, OrganizationRoles.SELF_SERVICE])(
    "refuses %s with a 403 and counts nothing",
    async (role) => {
      signInAs(role);

      const response = await load();

      expect(response.init?.status).toBe(403);
      expect(countActiveBookingsHoldingAsset).not.toHaveBeenCalled();
    }
  );
});
