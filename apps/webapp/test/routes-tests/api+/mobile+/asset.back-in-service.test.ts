// @vitest-environment node
/**
 * POST /api/mobile/asset/back-in-service: the phone's put-back.
 *
 * Pins the server half of the contract the companion mirrors: the request
 * body, the response shape and the refusals. `requireMobilePermission` is
 * real and reads the membership each case sets.
 *
 * @see {@link file://./../../../../app/routes/api+/mobile+/asset.back-in-service.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { createActionArgs } from "@mocks/remix";

import type * as MobileAuthServer from "~/modules/api/mobile-auth.server";
import { putAssetBackInService } from "~/modules/asset/out-of-service.server";
import { ShelfError } from "~/utils/error";

import { action } from "~/routes/api+/mobile+/asset.back-in-service";

/** The caller's roles in the workspace, read by the membership stub. */
const membership = vi.hoisted(() => ({ roles: [] as string[] }));

// why: the permission check reads the caller's membership from the database;
// the roles are what these cases vary.
vi.mock("~/database/db.server", () => ({
  db: {
    userOrganization: {
      findFirst: vi.fn(async () => ({
        roles: membership.roles,
        organization: { managersCanEditAssets: false },
      })),
    },
  },
}));

// why: token auth and workspace access need Supabase; the permission check
// stays real, so who may act is decided by the matrix.
vi.mock("~/modules/api/mobile-auth.server", async (importOriginal) => ({
  requireMobileAuth: vi.fn(async () => ({ user: { id: "user-1" } })),
  requireOrganizationAccess: vi.fn(async () => "org-1"),
  requireMobilePermission: (await importOriginal<typeof MobileAuthServer>())
    .requireMobilePermission,
}));

// why: the put-back is covered by the out-of-service service tests; here only
// what reaches it and what the phone gets back matter.
vi.mock("~/modules/asset/out-of-service.server", () => ({
  putAssetBackInService: vi.fn(),
}));

// why: rate limiting is infrastructure, not the behaviour under test.
vi.mock("~/utils/rate-limit.server", () => ({
  enforceUserRateLimit: vi.fn(async () => undefined),
}));

/** Posts `body` as JSON, the way the companion sends it. */
async function post(body: unknown) {
  const response = await action(
    createActionArgs({
      request: new Request(
        "http://localhost/api/mobile/asset/back-in-service?orgId=org-1",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer t",
          },
          body: JSON.stringify(body),
        }
      ),
    })
  );
  assertIsDataWithResponseInit(response);
  return response;
}

describe("POST /api/mobile/asset/back-in-service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    membership.roles = [OrganizationRoles.MANAGER];
    vi.mocked(putAssetBackInService).mockResolvedValue({
      asset: { id: "a1", title: "Camera" },
    });
  });

  it("puts the asset back for a manager and answers the new state", async () => {
    const response = await post({ assetId: "a1" });

    expect(response.init?.status ?? 200).toBe(200);
    expect(response.data).toEqual({
      asset: { id: "a1", outOfServiceAt: null },
    });
    expect(putAssetBackInService).toHaveBeenCalledWith({
      assetId: "a1",
      organizationId: "org-1",
      userId: "user-1",
    });
  });

  it.each([OrganizationRoles.BASE, OrganizationRoles.SELF_SERVICE])(
    "refuses %s with a 403 and writes nothing",
    async (role) => {
      membership.roles = [role];

      const response = await post({ assetId: "a1" });

      expect(response.init?.status).toBe(403);
      expect(putAssetBackInService).not.toHaveBeenCalled();
    }
  );

  it("answers a body without an asset with a 400 message", async () => {
    const response = await post({});

    expect(response.init?.status).toBe(400);
    expect(response.data).toEqual({
      error: { message: "Asset ID is required" },
    });
    expect(putAssetBackInService).not.toHaveBeenCalled();
  });

  it("passes the service's refusal through with its status and a plain message", async () => {
    vi.mocked(putAssetBackInService).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: '"Camera" is already in service.',
        label: "Assets",
        status: 409,
        shouldBeCaptured: false,
      })
    );

    const response = await post({ assetId: "a1" });

    expect(response.init?.status).toBe(409);
    expect(response.data).toEqual({
      error: { message: '"Camera" is already in service.' },
    });
  });
});
