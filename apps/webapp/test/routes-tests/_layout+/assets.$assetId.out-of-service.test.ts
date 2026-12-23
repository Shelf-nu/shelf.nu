// @vitest-environment node
/**
 * The asset detail action's `take-out-of-service` and `put-back-in-service`
 * intents, and the reinstate toast for an asset still out of service.
 *
 * Every case runs the real `requirePermission` over the membership the case
 * sets, so it pins who reaches the services: owners, admins and managers
 * (the `asset: out-of-service` grant), never Base or Self service, whatever
 * the "Managers can edit assets" switch says. Only the membership lookup and
 * the services behind the gate are stubbed.
 *
 * @see {@link file://./../../../app/routes/_layout+/assets.$assetId.tsx}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { ALL_TOGGLES_OFF } from "@helpers/role-access";
import { createActionArgs } from "@mocks/remix";

import {
  putAssetBackInService,
  takeAssetOutOfService,
} from "~/modules/asset/out-of-service.server";
import { unarchiveAsset } from "~/modules/asset/service.server";
import { getSelectedOrganization } from "~/modules/organization/context.server";
import { sendNotification } from "~/utils/emitter/send-notification.server";

// why: memberships come from the session cookie and the database. They are
// the input these cases vary; `requirePermission`, which reads them, is real.
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: vi.fn(),
}));

// why: the take-out and put-back writes; their rules, notes and events are
// covered by the out-of-service service tests. Here only who reaches them,
// and with what, matters.
vi.mock("~/modules/asset/out-of-service.server", () => ({
  takeAssetOutOfService: vi.fn(),
  putAssetBackInService: vi.fn(),
}));

// why: the other writes behind the detail action; only reinstate runs here.
vi.mock("~/modules/asset/service.server", () => ({
  archiveAsset: vi.fn(),
  unarchiveAsset: vi.fn(),
  deleteAsset: vi.fn(),
  assertAssetDeleteConfirmed: vi.fn(),
  getAsset: vi.fn(),
  relinkAssetQrCode: vi.fn(),
}));

// why: pushes to a server-sent-events emitter with no test transport.
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

// why: importing the route reaches `db.server`, which connects at module
// scope; every write here goes through the mocked services above.
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: the permission check tags the Sentry scope; no reporting is under test.
vi.mock("@sentry/react-router", () => ({
  setUser: vi.fn(),
  setTag: vi.fn(),
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// why: the route transitively imports the scanner success animation, and
// lottie-web touches canvas APIs at import that happy-dom does not provide.
vi.mock("lottie-react", () => ({ default: () => null }));

const { action } = await import("~/routes/_layout+/assets.$assetId");

/** Signs the caller in with `role`, the edit switch set as given. */
function signInAs(role: OrganizationRoles, managersCanEditAssets = false) {
  const workspace = {
    id: "org-1",
    name: "ZZ Test Workspace",
    type: "TEAM",
    barcodesEnabled: false,
    auditsEnabled: false,
    ...ALL_TOGGLES_OFF,
    managersCanEditAssets,
  };
  vi.mocked(getSelectedOrganization).mockResolvedValue({
    organizationId: "org-1",
    organizations: [workspace],
    currentOrganization: workspace,
    userOrganizations: [{ organization: workspace, roles: [role] }],
  } as never);
}

/** Posts `fields` to the detail action for asset `a1`. */
async function submit(fields: Record<string, string>) {
  const response = await action(
    createActionArgs({
      request: new Request("http://localhost/assets/a1", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields),
      }),
      params: { assetId: "a1" },
      context: { getSession: () => ({ userId: "user-1" }) } as never,
    })
  );
  return response;
}

const TAKE_OUT = {
  intent: "take-out-of-service",
  reason: "  Cracked   lens ",
  until: "2026-12-15",
};

describe("asset detail action: out of service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(takeAssetOutOfService).mockResolvedValue({
      asset: {
        id: "a1",
        title: "Camera",
        outOfServiceAt: new Date("2026-12-01T10:00:00Z"),
        outOfServiceReason: "Cracked lens",
        outOfServiceUntil: "2026-12-15",
        outOfServiceById: "user-1",
      },
      modelReservationsShort: 1,
    });
    vi.mocked(putAssetBackInService).mockResolvedValue({
      asset: { id: "a1", title: "Camera" },
    });
  });

  it("lets a manager take the asset out with the parsed reason and date", async () => {
    signInAs(OrganizationRoles.MANAGER);

    const response = await submit(TAKE_OUT);

    expect(response).toEqual({ error: null, success: true });
    expect(takeAssetOutOfService).toHaveBeenCalledWith({
      assetId: "a1",
      organizationId: "org-1",
      userId: "user-1",
      reason: "Cracked lens",
      until: "2026-12-15",
    });
    expect(sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Asset out of service",
        message:
          "Nothing new can start on it until it is put back in service. 1 model reservation is now short of units.",
      })
    );
  });

  it("lets a manager put the asset back", async () => {
    signInAs(OrganizationRoles.MANAGER);

    await submit({ intent: "put-back-in-service" });

    expect(putAssetBackInService).toHaveBeenCalledWith({
      assetId: "a1",
      organizationId: "org-1",
      userId: "user-1",
    });
    expect(sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Asset back in service",
        message: "Its reason and expected-back date are cleared.",
      })
    );
  });

  it.each([OrganizationRoles.OWNER, OrganizationRoles.ADMIN])(
    "lets %s take an asset out",
    async (role) => {
      signInAs(role);
      await submit(TAKE_OUT);
      expect(takeAssetOutOfService).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    [OrganizationRoles.BASE, "take-out-of-service"],
    [OrganizationRoles.SELF_SERVICE, "take-out-of-service"],
    [OrganizationRoles.BASE, "put-back-in-service"],
    [OrganizationRoles.SELF_SERVICE, "put-back-in-service"],
  ])("refuses %s on %s with a 403 and writes nothing", async (role, intent) => {
    signInAs(role, true);

    const response = await submit({ ...TAKE_OUT, intent });

    assertIsDataWithResponseInit(response);
    expect(response.init?.status).toBe(403);
    expect(takeAssetOutOfService).not.toHaveBeenCalled();
    expect(putAssetBackInService).not.toHaveBeenCalled();
  });

  it("surfaces a bad reason and date as field errors, and writes nothing", async () => {
    signInAs(OrganizationRoles.MANAGER);

    const response = await submit({
      intent: "take-out-of-service",
      reason: "ab",
      until: "2026-02-30",
    });

    assertIsDataWithResponseInit(response);
    expect(response.init?.status).toBe(400);
    expect(
      (
        response.data as {
          error: {
            additionalData: {
              validationErrors: Record<string, { message: string }>;
            };
          };
        }
      ).error.additionalData.validationErrors
    ).toMatchObject({
      reason: { message: "Give a reason of at least 3 characters." },
      until: {
        message: "Enter the expected back date as a real date (YYYY-MM-DD).",
      },
    });
    expect(takeAssetOutOfService).not.toHaveBeenCalled();
  });

  it("says a reinstated asset is still out of service", async () => {
    signInAs(OrganizationRoles.ADMIN);
    vi.mocked(unarchiveAsset).mockResolvedValue({
      id: "a1",
      availableToBook: true,
      outOfServiceAt: new Date("2026-11-30T09:00:00Z"),
    });

    await submit({ intent: "reinstate" });

    expect(sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Asset reinstated",
        message:
          "The asset is active again. It is still out of service: put it back in service to book it or give custody.",
      })
    );
  });
});
