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
import {
  PermissionAction,
  PermissionEntity,
  roleHasPermission,
} from "~/utils/permissions/permission.data";

const { mockRequirePermission, mockAddAssetsToAudit } = vi.hoisted(() => ({
  mockRequirePermission: vi.fn(),
  mockAddAssetsToAudit: vi.fn(),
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

import { action } from "~/routes/api+/audits.add-assets";

type Role = "OWNER" | "ADMIN" | "MANAGER" | "BASE" | "SELF_SERVICE";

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
        access: { audits: { seeAll: true }, custody: { seeAll: true } },
        currentOrganization: {},
      };
    }
  );
}

function actionArgs() {
  const formData = new FormData();
  formData.append("auditId", "audit-1");
  formData.append("assetIds[0]", "asset-1");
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
});
