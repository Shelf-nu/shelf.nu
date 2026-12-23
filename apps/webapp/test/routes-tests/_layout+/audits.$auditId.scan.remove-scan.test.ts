/**
 * Audit scanner: removing a scan asks the server to remove only the caller's
 * own scan when the drawer never saw its save confirmed.
 *
 * The drawer marks such a removal `unconfirmed` (`scanRemovalPlan`, tested in
 * audit-count-flow.test.ts). This pins the receiving side: the scan route's
 * action turns the mark into `onlyOwnScan`, which `removeAuditScan` uses to
 * leave another auditor's scan of the same asset untouched.
 *
 * @see {@link file://./../../../app/routes/_layout+/audits.$auditId.scan.tsx}
 */
import { permissionContext } from "@helpers/role-access";
import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/database/db.server";
import {
  removeAuditScan,
  requireAuditAssignee,
} from "~/modules/audit/service.server";
import { action } from "~/routes/_layout+/audits.$auditId.scan";
import { requirePermission } from "~/utils/roles.server";

// @vitest-environment node

// why: the permission check reads the session and the database; this suite
// is about what the action does with the removal form
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: the action reads the audit's status from the database; an active
// audit is returned here
vi.mock("~/database/db.server", () => ({
  db: { auditSession: { findFirst: vi.fn() } },
}));

// why: the assignee gate and the removal are database writes and reads,
// tested in service.server.test.ts and remove-scan.server.test.ts
vi.mock("~/modules/audit/service.server", () => ({
  getAuditSessionDetails: vi.fn(),
  getAuditScans: vi.fn(),
  requireAuditAssignee: vi.fn(),
  requireAuditAssigneeForScopedViewer: vi.fn(),
  removeAuditScan: vi.fn(),
}));

/** Runs the scan route's action with a removal form. */
async function removeScan(fields: Record<string, string>) {
  const body = new FormData();
  body.append("intent", "remove-scan");
  body.append("assetId", "asset-1");
  body.append("qrId", "qr-1");
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  return action({
    request: new Request("http://localhost/audits/audit-1/scan", {
      method: "POST",
      body,
    }),
    params: { auditId: "audit-1" },
    context: { getSession: () => ({ userId: "caller" }) },
  } as unknown as ActionFunctionArgs);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requirePermission).mockResolvedValue(
    permissionContext({ roles: ["ADMIN"] }) as unknown as Awaited<
      ReturnType<typeof requirePermission>
    >
  );
  vi.mocked(db.auditSession.findFirst).mockResolvedValue({
    status: "ACTIVE",
  } as never);
  vi.mocked(requireAuditAssignee).mockResolvedValue(undefined as never);
  vi.mocked(removeAuditScan).mockResolvedValue({ removed: true } as never);
});

describe("audit scan action: remove-scan", () => {
  it("removes only the caller's own scan when the removal is marked unconfirmed", async () => {
    await removeScan({ unconfirmed: "true" });

    expect(removeAuditScan).toHaveBeenCalledWith({
      auditSessionId: "audit-1",
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "caller",
      onlyOwnScan: true,
    });
  });

  it("removes the asset's scan whoever recorded it when the removal is not marked", async () => {
    await removeScan({});

    expect(removeAuditScan).toHaveBeenCalledWith(
      expect.objectContaining({ assetId: "asset-1", onlyOwnScan: false })
    );
  });
});
