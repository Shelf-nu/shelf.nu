// @vitest-environment node
/**
 * `POST /api/audits/add-assets`: who may add assets to an existing audit.
 *
 * Adding assets sets an audit up, so it needs `audit: create`, the grant that
 * creating an audit needs. Base and Self-service hold only `audit: read` and
 * `audit: update` (enough to scan in their audits) and are refused before any
 * asset is read or written.
 *
 * @see {@link file://./../../../app/routes/api+/audits.add-assets.ts}
 */
import { ShelfError } from "~/utils/error";
import { resolveRoleAccess } from "~/utils/permissions/role-access";
import {
  PermissionAction,
  PermissionEntity,
  roleHasPermission,
} from "~/utils/permissions/permission.data";

const {
  mockRequirePermission,
  mockAddAssetsToAudit,
  mockResolveAssetIdsForBulkOperation,
} = vi.hoisted(() => ({
  mockRequirePermission: vi.fn(),
  mockAddAssetsToAudit: vi.fn(),
  mockResolveAssetIdsForBulkOperation: vi.fn(),
}));

// why: the session and membership lookups need a database; each case sets the
// caller's role, and the gate answers from the real permission matrix
vi.mock("~/utils/roles.server", () => ({
  requirePermission: mockRequirePermission,
}));

// why: adding assets writes audit rows; the assertions check none were written
vi.mock("~/modules/audit/service.server", () => ({
  addAssetsToAudit: mockAddAssetsToAudit,
  requireAuditAssignee: vi.fn(async () => undefined),
}));

// why: a select-all resolves through the bulk helper, which reads the asset
// index from the database; the select-all case asserts how it is called.
vi.mock("~/modules/asset/bulk-operations-helper.server", () => ({
  resolveAssetIdsForBulkOperation: mockResolveAssetIdsForBulkOperation,
}));

// why: the select-all branch reads the caller's index settings and time zone
// from the database; neither is under test.
vi.mock("~/modules/asset-index-settings/service.server", () => ({
  getAssetIndexSettings: vi.fn(async () => ({})),
}));
vi.mock("~/utils/date-format.server", () => ({
  resolveUserFormatPrefsById: vi.fn(async () => ({ timeZone: "UTC" })),
}));

import { action } from "~/routes/api+/audits.add-assets";

type Role = "OWNER" | "ADMIN" | "MANAGER" | "BASE" | "SELF_SERVICE";

/** A workspace with audits on and every visibility switch off. */
const workspace = {
  id: "org-1",
  auditsEnabled: true,
  managersCanEditAssets: false,
  selfServiceCanSeeBookings: false,
  baseUserCanSeeBookings: false,
  selfServiceCanSeeCustody: false,
  baseUserCanSeeCustody: false,
};

/** Resolves like `requirePermission` for `role`, refusing what it lacks. */
function gateAs(role: Role) {
  mockRequirePermission.mockImplementation(
    async ({
      entity,
      action: permissionAction,
    }: {
      entity: PermissionEntity;
      action: PermissionAction;
    }) => {
      if (
        !roleHasPermission({ roles: [role], entity, action: permissionAction })
      ) {
        throw new ShelfError({
          cause: null,
          message: "You have no permission to perform this action",
          status: 403,
          label: "Permission",
          shouldBeCaptured: false,
        });
      }
      return {
        organizationId: "org-1",
        canUseBarcodes: false,
        role,
        // The role's real reach, as `requirePermission` resolves it.
        access: resolveRoleAccess({ roles: [role], workspace }),
        currentOrganization: workspace,
      };
    }
  );
}

function actionArgs(assetId = "asset-1") {
  const formData = new FormData();
  formData.append("auditId", "audit-1");
  formData.append("assetIds[0]", assetId);
  return {
    request: new Request("https://app.shelf.nu/api/audits/add-assets", {
      method: "POST",
      body: formData,
    }),
    params: {},
    context: { getSession: () => ({ userId: "user-1" }) },
  } as unknown as Parameters<typeof action>[0];
}

describe("adding assets to an audit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAddAssetsToAudit.mockResolvedValue({ addedCount: 1, skippedCount: 0 });
  });

  it("asks for the grant that creating an audit needs", async () => {
    gateAs("ADMIN");

    await action(actionArgs());

    expect(mockRequirePermission).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: PermissionEntity.audit,
        action: PermissionAction.create,
      })
    );
  });

  it.each(["BASE", "SELF_SERVICE"] as const)(
    "refuses %s and adds nothing",
    async (role) => {
      gateAs(role);

      const response = await action(actionArgs());

      expect(response.init?.status).toBe(403);
      expect(mockAddAssetsToAudit).not.toHaveBeenCalled();
    }
  );

  it.each(["OWNER", "ADMIN", "MANAGER"] as const)(
    "lets %s add assets",
    async (role) => {
      gateAs(role);

      const response = await action(actionArgs());

      expect(response.init?.status ?? 200).toBe(200);
      expect(mockAddAssetsToAudit).toHaveBeenCalledWith(
        expect.objectContaining({ auditId: "audit-1", assetIds: ["asset-1"] })
      );
    }
  );

  it("resolves every matching asset on a select-all, past its limit", async () => {
    gateAs("ADMIN");
    mockResolveAssetIdsForBulkOperation.mockResolvedValue([
      "asset-1",
      "asset-2",
    ]);

    await action(actionArgs("all-selected"));

    // Adding a whole workspace to an audit is expected.
    expect(mockResolveAssetIdsForBulkOperation).toHaveBeenCalledWith(
      expect.objectContaining({ unbounded: true })
    );
    expect(mockAddAssetsToAudit).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["asset-1", "asset-2"] })
    );
  });
});
