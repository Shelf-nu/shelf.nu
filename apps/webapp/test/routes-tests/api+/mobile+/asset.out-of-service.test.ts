// @vitest-environment node
/**
 * /api/mobile/asset/out-of-service: the phone's take-out, and its GET that
 * counts the bookings still holding the asset for the dialog.
 *
 * Pins the server half of the contract the companion mirrors: the request
 * body, the response shape and the refusals. `requireMobilePermission` is
 * real and reads the membership each case sets, so the cases pin who reaches
 * the service: owners, admins and managers, never Base or Self service.
 *
 * @see {@link file://./../../../../app/routes/api+/mobile+/asset.out-of-service.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { createActionArgs, createLoaderArgs } from "@mocks/remix";

import type * as MobileAuthServer from "~/modules/api/mobile-auth.server";
import {
  countActiveBookingsHoldingAsset,
  takeAssetOutOfService,
} from "~/modules/asset/out-of-service.server";
import { ShelfError } from "~/utils/error";

import { action, loader } from "~/routes/api+/mobile+/asset.out-of-service";

/** The caller's roles in the workspace, read by the membership stub. */
const membership = vi.hoisted(() => ({ roles: [] as string[] }));

// why: the permission check reads the caller's membership from the database,
// and the GET looks the asset up in the caller's workspace. The roles are
// what these cases vary; asset a1 lives in org-1 and a2 in another workspace.
vi.mock("~/database/db.server", () => {
  const assets = [
    { id: "a1", organizationId: "org-1" },
    { id: "a2", organizationId: "org-2" },
  ];
  return {
    db: {
      userOrganization: {
        findFirst: vi.fn(async () => ({
          roles: membership.roles,
          organization: { managersCanEditAssets: true },
        })),
      },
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

// why: token auth and workspace access need Supabase; the permission check
// stays real, so who may act is decided by the matrix.
vi.mock("~/modules/api/mobile-auth.server", async (importOriginal) => ({
  requireMobileAuth: vi.fn(async () => ({ user: { id: "user-1" } })),
  requireOrganizationAccess: vi.fn(async () => "org-1"),
  requireMobilePermission: (await importOriginal<typeof MobileAuthServer>())
    .requireMobilePermission,
}));

// why: the take-out and the count are covered by the out-of-service service
// tests; here only what reaches them and what the phone gets back matter. The
// asset lookup stays real, so the GET's 404 is the one the take-out answers.
vi.mock("~/modules/asset/out-of-service.server", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("~/modules/asset/out-of-service.server")
  >()),
  takeAssetOutOfService: vi.fn(),
  countActiveBookingsHoldingAsset: vi.fn(),
}));

// why: rate limiting is infrastructure, not the behaviour under test.
vi.mock("~/utils/rate-limit.server", () => ({
  enforceUserRateLimit: vi.fn(async () => undefined),
}));

const URL_BASE = "http://localhost/api/mobile/asset/out-of-service?orgId=org-1";

/** Posts `body` as JSON, the way the companion sends it. */
async function post(body: unknown) {
  const response = await action(
    createActionArgs({
      request: new Request(URL_BASE, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer t",
        },
        body: JSON.stringify(body),
      }),
    })
  );
  assertIsDataWithResponseInit(response);
  return response;
}

/** Asks how many bookings hold `assetId`. */
async function get(assetId: string | null) {
  const response = await loader(
    createLoaderArgs({
      request: new Request(
        assetId ? `${URL_BASE}&assetId=${assetId}` : URL_BASE,
        { headers: { Authorization: "Bearer t" } }
      ),
    })
  );
  assertIsDataWithResponseInit(response);
  return response;
}

describe("POST /api/mobile/asset/out-of-service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    membership.roles = [OrganizationRoles.MANAGER];
    vi.mocked(takeAssetOutOfService).mockResolvedValue({
      asset: {
        id: "a1",
        title: "Camera",
        outOfServiceAt: new Date("2026-12-01T10:00:00.000Z"),
        outOfServiceReason: "Cracked lens",
        outOfServiceUntil: "2026-12-15",
        outOfServiceById: "user-1",
      },
      modelReservationsShort: 1,
    });
  });

  it("takes the asset out for a manager and answers the new state", async () => {
    const response = await post({
      assetId: "a1",
      reason: " Cracked   lens ",
      until: "2026-12-15",
    });

    expect(response.init?.status ?? 200).toBe(200);
    expect(response.data).toEqual({
      asset: {
        id: "a1",
        outOfServiceAt: "2026-12-01T10:00:00.000Z",
        outOfServiceReason: "Cracked lens",
        outOfServiceUntil: "2026-12-15",
      },
      modelReservationsShort: 1,
    });
    expect(takeAssetOutOfService).toHaveBeenCalledWith({
      assetId: "a1",
      organizationId: "org-1",
      userId: "user-1",
      reason: "Cracked lens",
      until: "2026-12-15",
    });
  });

  it("answers null for the shortfall when it could not be counted after the take-out", async () => {
    vi.mocked(takeAssetOutOfService).mockResolvedValueOnce({
      asset: {
        id: "a1",
        title: "Camera",
        outOfServiceAt: new Date("2026-12-01T10:00:00.000Z"),
        outOfServiceReason: "Broken",
        outOfServiceUntil: null,
        outOfServiceById: "user-1",
      },
      modelReservationsShort: null,
    });

    const response = await post({ assetId: "a1", reason: "Broken" });

    expect(response.init?.status ?? 200).toBe(200);
    expect(response.data).toEqual({
      asset: {
        id: "a1",
        outOfServiceAt: "2026-12-01T10:00:00.000Z",
        outOfServiceReason: "Broken",
        outOfServiceUntil: null,
      },
      modelReservationsShort: null,
    });
  });

  it("accepts a body without an expected-back date", async () => {
    await post({ assetId: "a1", reason: "Broken" });

    expect(takeAssetOutOfService).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "Broken", until: null })
    );
  });

  it.each([OrganizationRoles.BASE, OrganizationRoles.SELF_SERVICE])(
    "refuses %s with a 403 and writes nothing",
    async (role) => {
      membership.roles = [role];

      const response = await post({ assetId: "a1", reason: "Broken" });

      expect(response.init?.status).toBe(403);
      expect(takeAssetOutOfService).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      { assetId: "a1", reason: "ab" },
      "Give a reason of at least 3 characters.",
    ],
    [
      { assetId: "a1", reason: "Broken", until: "2026-02-30" },
      "Enter the expected back date as a real date (YYYY-MM-DD).",
    ],
    [{ reason: "Broken" }, "Asset ID is required"],
    [{ assetId: "a1" }, "Say why the asset is out of service."],
  ])("answers a bad body %j with a 400 message", async (body, message) => {
    const response = await post(body);

    expect(response.init?.status).toBe(400);
    expect(response.data).toEqual({ error: { message } });
    expect(takeAssetOutOfService).not.toHaveBeenCalled();
  });

  it("passes the service's refusal through with its status and a plain message", async () => {
    vi.mocked(takeAssetOutOfService).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: '"Camera" is already out of service.',
        label: "Assets",
        status: 409,
        shouldBeCaptured: false,
      })
    );

    const response = await post({ assetId: "a1", reason: "Broken" });

    expect(response.init?.status).toBe(409);
    expect(response.data).toEqual({
      error: { message: '"Camera" is already out of service.' },
    });
  });
});

describe("GET /api/mobile/asset/out-of-service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    membership.roles = [OrganizationRoles.ADMIN];
    vi.mocked(countActiveBookingsHoldingAsset).mockResolvedValue(2);
  });

  it("answers how many bookings hold the asset", async () => {
    const response = await get("a1");

    expect(response.data).toEqual({ activeBookingCount: 2 });
    expect(countActiveBookingsHoldingAsset).toHaveBeenCalledWith({
      assetId: "a1",
      organizationId: "org-1",
    });
  });

  it("refuses a request without an asset", async () => {
    const response = await get(null);

    expect(response.init?.status).toBe(400);
    expect(response.data).toEqual({
      error: { message: "Asset ID is required" },
    });
  });

  it("answers 404 for an asset outside the workspace and counts nothing", async () => {
    const response = await get("a2");

    expect(response.init?.status).toBe(404);
    expect(response.data).toEqual({
      error: {
        message:
          "This asset does not exist or does not belong to your workspace.",
      },
    });
    expect(countActiveBookingsHoldingAsset).not.toHaveBeenCalled();
  });

  it("refuses a member without the grant", async () => {
    membership.roles = [OrganizationRoles.BASE];

    const response = await get("a1");

    expect(response.init?.status).toBe(403);
    expect(countActiveBookingsHoldingAsset).not.toHaveBeenCalled();
  });
});
