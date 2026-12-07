// @vitest-environment node
/**
 * POST /api/assets/bulk-out-of-service: who reaches the bulk services, what
 * each intent sends them, and how a bad form is answered.
 *
 * Every case runs the real `requirePermission` over the membership the case
 * sets. Only the membership lookup and the work behind the gate are stubbed.
 *
 * @see {@link file://./../../../app/routes/api+/assets.bulk-out-of-service.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { ALL_TOGGLES_OFF } from "@helpers/role-access";
import { createActionArgs } from "@mocks/remix";

import {
  bulkPutAssetsBackInService,
  bulkTakeAssetsOutOfService,
} from "~/modules/asset/out-of-service.server";
import { getSelectedOrganization } from "~/modules/organization/context.server";
import { sendNotification } from "~/utils/emitter/send-notification.server";

import { action } from "~/routes/api+/assets.bulk-out-of-service";

// why: memberships come from the session cookie and the database. They are
// the input these cases vary; `requirePermission`, which reads them, is real.
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: vi.fn(),
}));

// why: the bulk writes; their eligibility, notes and events are covered by
// the out-of-service service tests. Here only what reaches them matters.
vi.mock("~/modules/asset/out-of-service.server", () => ({
  bulkTakeAssetsOutOfService: vi.fn(),
  bulkPutAssetsBackInService: vi.fn(),
}));

// why: reads the caller's column preferences from the database; the route
// only passes them through to resolve a "select all".
vi.mock("~/modules/asset-index-settings/service.server", () => ({
  getAssetIndexSettings: vi.fn().mockResolvedValue({ mode: "SIMPLE" }),
}));

// why: reads the acting user's date preferences from the database.
vi.mock("~/utils/date-format.server", () => ({
  resolveUserFormatPrefsById: vi.fn().mockResolvedValue({ timeZone: "UTC" }),
}));

// why: narrowing a select-all custodian filter reads team members.
vi.mock("~/modules/team-member/service.server", () => ({
  scopeCustodianFilterIds: vi.fn().mockResolvedValue([]),
}));

// why: pushes to a server-sent-events emitter with no test transport.
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

// why: importing the route reaches `db.server`, which connects at module
// scope; every read and write here goes through the stubs above.
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: the permission check tags the Sentry scope and a refusal is logged
// through it; no reporting is under test.
vi.mock("@sentry/react-router", () => ({
  setUser: vi.fn(),
  setTag: vi.fn(),
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** Signs the caller in with `role`, the edit switch on. */
function signInAs(role: OrganizationRoles) {
  const workspace = {
    id: "org-1",
    name: "ZZ Test Workspace",
    type: "TEAM",
    barcodesEnabled: false,
    auditsEnabled: false,
    ...ALL_TOGGLES_OFF,
    managersCanEditAssets: true,
  };
  vi.mocked(getSelectedOrganization).mockResolvedValue({
    organizationId: "org-1",
    organizations: [workspace],
    currentOrganization: workspace,
    userOrganizations: [{ organization: workspace, roles: [role] }],
  } as never);
}

/** Posts the bulk form with `fields` and the selection `assetIds`. */
async function submit(fields: Record<string, string>, assetIds: string[]) {
  const body = new URLSearchParams(fields);
  // Indexed names, as the bulk dialogs emit them.
  assetIds.forEach((id, i) => body.append(`assetIds[${i}]`, id));

  const response = await action(
    createActionArgs({
      request: new Request("http://localhost/api/assets/bulk-out-of-service", {
        method: "POST",
        body,
      }),
      context: { getSession: () => ({ userId: "user-1" }) } as never,
    })
  );
  assertIsDataWithResponseInit(response);
  return response;
}

const SKIPPED = { quantityTracked: 1, archived: 0, unchanged: 2, deleted: 0 };

describe("POST /api/assets/bulk-out-of-service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(bulkTakeAssetsOutOfService).mockResolvedValue({
      changed: 3,
      skipped: SKIPPED,
      modelReservationsShort: 0,
    });
    vi.mocked(bulkPutAssetsBackInService).mockResolvedValue({
      changed: 2,
      skipped: SKIPPED,
    });
  });

  it("lets a manager take the selection out with one reason and date", async () => {
    signInAs(OrganizationRoles.MANAGER);

    const response = await submit(
      {
        intent: "take-out-of-service",
        reason: "Annual inspection",
        until: "2026-12-15",
        currentSearchParams: "status=AVAILABLE",
      },
      ["a1", "a2"]
    );

    expect(response.init?.status ?? 200).toBe(200);
    expect(response.data).toEqual({
      error: null,
      success: true,
      changed: 3,
      skipped: SKIPPED,
    });
    expect(bulkTakeAssetsOutOfService).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-1",
        userId: "user-1",
        assetIds: ["a1", "a2"],
        currentSearchParams: "status=AVAILABLE",
        reason: "Annual inspection",
        until: "2026-12-15",
        // A manager sees every custody, so a search by custodian name is not
        // narrowed.
        custodySearchScope: "all",
        bookableScope: null,
      })
    );
    expect(sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Assets out of service",
        message:
          "3 assets taken out of service. 3 skipped (1 quantity-tracked and 2 already out of service).",
      })
    );
  });

  it("puts the selection back with the put-back intent", async () => {
    signInAs(OrganizationRoles.ADMIN);

    await submit({ intent: "put-back-in-service" }, ["a1"]);

    expect(bulkPutAssetsBackInService).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "org-1", assetIds: ["a1"] })
    );
    expect(bulkTakeAssetsOutOfService).not.toHaveBeenCalled();
  });

  it.each([OrganizationRoles.BASE, OrganizationRoles.SELF_SERVICE])(
    "refuses %s with a 403 and writes nothing",
    async (role) => {
      signInAs(role);

      const response = await submit({ intent: "put-back-in-service" }, ["a1"]);

      expect(response.init?.status).toBe(403);
      expect(bulkPutAssetsBackInService).not.toHaveBeenCalled();
    }
  );

  it("refuses a take-out without a reason as a field error", async () => {
    signInAs(OrganizationRoles.MANAGER);

    const response = await submit(
      { intent: "take-out-of-service", reason: "  " },
      ["a1"]
    );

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
    });
    expect(bulkTakeAssetsOutOfService).not.toHaveBeenCalled();
  });
});
