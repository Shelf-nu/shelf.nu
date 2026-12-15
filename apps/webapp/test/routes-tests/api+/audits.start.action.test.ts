// @vitest-environment node
/**
 * Round-trip timezone regression test for the "start audit" action.
 *
 * Guards the fix for the confirmed timezone bug: the submitted wall-clock due
 * date MUST be parsed against the acting user's stored `timeZone` PREFERENCE
 * (the same zone date DISPLAY uses) — NOT the browser hint. When the two
 * differ, parsing against the browser hint offsets the stored UTC instant.
 *
 * The test wires a deliberate mismatch — browser hint `Europe/Moscow` (UTC+3,
 * no DST) vs preference `Europe/London` (BST / UTC+1 in July) — and asserts the
 * persisted `dueDate` is the LONDON instant. Against the old behavior (parse
 * with `hints.timeZone`) this assertion FAILS because it would produce the
 * Moscow instant.
 *
 * The `.action` infix distinguishes this from `audits.start.test.ts` (the
 * `StartAuditSchema` unit tests) — both cover the same route.
 *
 * @see {@link file://../../../app/routes/api+/audits.start.ts}
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { action } from "~/routes/api+/audits.start";
import { requirePermission } from "~/utils/roles.server";
import { resolveRoleAccess } from "~/utils/permissions/role-access";

// why: assert on the UTC instant handed to the persistence layer; also lets us
// short-circuit the reminder-scheduling / email branches with a null dueDate on
// the returned session (those are unrelated to the parse under test).
const {
  createAuditSession,
  resolveAssetIdsForAudit,
  resolveAssetIdsForLocationSelection,
  resolveUserFormatPrefsById,
  sendAuditAssignedEmails,
  resolveAssetIdsForBulkOperation,
  scheduleNextAuditJob,
} = vi.hoisted(() => ({
  scheduleNextAuditJob: vi.fn(),
  resolveAssetIdsForBulkOperation: vi.fn(),
  createAuditSession: vi.fn(),
  resolveAssetIdsForAudit: vi.fn(),
  resolveAssetIdsForLocationSelection: vi.fn(),
  resolveUserFormatPrefsById: vi.fn(),
  sendAuditAssignedEmails: vi.fn(),
}));

// why: the action gates on permission; mock to grant it without hitting auth/DB.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn().mockResolvedValue({
    organizationId: "org-1",
    canUseBarcodes: false,
    role: "ADMIN",
  }),
}));

// why: browser hint zone — deliberately DIFFERENT from the user's preference so
// a parse that (incorrectly) uses the hint diverges from one that uses the pref.
vi.mock("~/utils/client-hints", () => ({
  getClientHint: vi.fn().mockReturnValue({
    timeZone: "Europe/Moscow",
    locale: "en-US",
  }),
}));

// why: the user's RESOLVED format preference — the source the parse must use.
vi.mock("~/utils/date-format.server", () => ({
  resolveUserFormatPrefsById,
}));

// why: asset resolution is orthogonal to the date parse under test.
vi.mock("~/modules/audit/context-helpers.server", () => ({
  // why: the resolvers read assets and their scope from the database; each
  // case sets the assets and the scope it needs.
  resolveAssetIdsForAudit,
  resolveAssetIdsForLocationSelection,
  resolveAssetIdsForKitSelection: vi.fn(),
}));

// why: capture the persisted dueDate; return a session with a null dueDate so
// the downstream reminder-scheduling branch is skipped.
vi.mock("~/modules/audit/service.server", () => ({
  createAuditSession,
  scheduleNextAuditJob,
}));

// why: a select-all resolves through the bulk helper, which reads the asset
// index from the database; the select-all case asserts how it is called.
vi.mock("~/modules/asset/bulk-operations-helper.server", () => ({
  resolveAssetIdsForBulkOperation,
}));
vi.mock("~/modules/asset-index-settings/service.server", () => ({
  getAssetIndexSettings: vi.fn(),
}));

// why: the assignment email fan-out loads the audit from the DB; stub it so
// the tests can assert WHO gets emailed without a database.
vi.mock("~/modules/audit/assignment-emails.server", () => ({
  sendAuditAssignedEmails,
}));

// why: modules on the route's import graph touch the global Prisma client at
// module load; nothing in these tests reaches the DB.
vi.mock("~/database/db.server", () => ({
  db: { auditSession: { findFirst: vi.fn() } },
}));

/**
 * Build a POST request + fake context carrying the acting user id.
 */
function buildArgs(dueDate?: string, extra: Record<string, string> = {}) {
  const formData = new FormData();
  formData.set("name", "Quarterly warehouse audit");
  formData.set("assetIds[0]", "asset-1");
  if (dueDate) formData.set("dueDate", dueDate);
  for (const [key, value] of Object.entries(extra)) {
    formData.set(key, value);
  }

  const request = new Request("https://app.shelf.nu/api/audits/start", {
    method: "POST",
    body: formData,
  });

  const context = { getSession: () => ({ userId: "user-1" }) };

  // The action only reads `request` and `context` from its args.
  return { request, context } as unknown as Parameters<typeof action>[0];
}

describe("start-audit action — dueDate timezone round-trip", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveAssetIdsForAudit.mockResolvedValue({
      assetIds: ["asset-1"],
      unitScope: null,
    });
    createAuditSession.mockResolvedValue({
      session: { id: "session-1", dueDate: null },
    });
    // Acting user's preference: Europe/London (BST / UTC+1 in July).
    resolveUserFormatPrefsById.mockResolvedValue({ timeZone: "Europe/London" });
  });

  it("parses the submitted wall-clock against the user's PREFERENCE zone, not the browser hint", async () => {
    // User types 15:48 on 2099-07-20 intending London time (BST, UTC+1).
    await action(buildArgs("2099-07-20T15:48"));

    expect(createAuditSession).toHaveBeenCalledTimes(1);
    const persistedDueDate = createAuditSession.mock.calls[0][0]
      .dueDate as Date;

    // London BST (UTC+1): 15:48 local → 14:48 UTC.
    expect(persistedDueDate.toISOString()).toBe("2099-07-20T14:48:00.000Z");

    // Regression guard: the browser hint is Europe/Moscow (UTC+3), which would
    // have produced 12:48Z under the old (buggy) parse. Must NOT be that.
    expect(persistedDueDate.toISOString()).not.toBe("2099-07-20T12:48:00.000Z");

    // The parse zone came from the user preference resolver, not the hint.
    expect(resolveUserFormatPrefsById).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({ timeZone: "Europe/Moscow" })
    );
  });
});

const blob = (userId: string) =>
  JSON.stringify({ id: `tm-${userId}`, name: userId, userId });

/**
 * Who gets assigned and who gets told. The creator is "user-1" (see buildArgs).
 */
describe("start-audit action: assignees", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveAssetIdsForAudit.mockResolvedValue({
      assetIds: ["asset-1"],
      unitScope: null,
    });
    createAuditSession.mockResolvedValue({
      session: { id: "session-1", dueDate: null },
    });
    resolveUserFormatPrefsById.mockResolvedValue({ timeZone: "Europe/London" });
  });

  it("forwards every selected assignee, deduplicated, and emails all but the creator", async () => {
    const response = await action(
      buildArgs(undefined, {
        "assignees[0]": blob("user-2"),
        "assignees[1]": blob("user-3"),
        "assignees[2]": blob("user-2"),
        "assignees[3]": blob("user-1"),
      })
    );

    expect(createAuditSession).toHaveBeenCalledWith(
      expect.objectContaining({ assigneeIds: ["user-2", "user-3", "user-1"] })
    );
    expect(sendAuditAssignedEmails).toHaveBeenCalledWith(
      expect.objectContaining({
        auditId: "session-1",
        organizationId: "org-1",
        recipientUserIds: ["user-2", "user-3"],
      })
    );
    // The creator is among the assignees, so they land on the scanner.
    expect((response as any).data.redirectTo).toBe("/audits/session-1/scan");
  });

  it("sends the creator to the overview when the audit is assigned only to others", async () => {
    const response = await action(
      buildArgs(undefined, { "assignees[0]": blob("user-2") })
    );

    expect((response as any).data.redirectTo).toBe(
      "/audits/session-1/overview"
    );
  });

  it("still accepts the singular field from older clients", async () => {
    await action(buildArgs(undefined, { assignee: blob("user-5") }));

    expect(createAuditSession).toHaveBeenCalledWith(
      expect.objectContaining({ assigneeIds: ["user-5"] })
    );
    expect(sendAuditAssignedEmails).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserIds: ["user-5"] })
    );
  });

  it("emails nobody and opens the scanner when no one is assigned", async () => {
    const response = await action(buildArgs());

    expect(createAuditSession).toHaveBeenCalledWith(
      expect.objectContaining({ assigneeIds: [] })
    );
    expect(sendAuditAssignedEmails).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserIds: [] })
    );
    expect((response as any).data.redirectTo).toBe("/audits/session-1/scan");
  });
});

describe("start-audit action, location scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveAssetIdsForAudit.mockResolvedValue({
      assetIds: ["asset-1"],
      unitScope: null,
    });
    createAuditSession.mockResolvedValue({
      session: { id: "session-1", dueDate: null },
    });
  });

  /** A start request from one location page. */
  function locationPageArgs() {
    const formData = new FormData();
    formData.set("name", "Camera Room check");
    formData.set("contextType", "location");
    formData.set("contextId", "loc-1");
    formData.set("contextName", "Camera Room");
    const request = new Request("https://app.shelf.nu/api/audits/start", {
      method: "POST",
      body: formData,
    });
    const context = { getSession: () => ({ userId: "user-1" }) };
    return { request, context } as unknown as Parameters<typeof action>[0];
  }

  it("hands the audited locations to the new audit", async () => {
    resolveAssetIdsForAudit.mockResolvedValue({
      assetIds: ["asset-1"],
      unitScope: { locationIds: ["loc-1"] },
    });

    await action(locationPageArgs());

    expect(resolveAssetIdsForAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-1",
        contextType: "location",
        contextId: "loc-1",
      })
    );
    expect(createAuditSession).toHaveBeenCalledWith(
      expect.objectContaining({ scopeMeta: { locationIds: ["loc-1"] } })
    );
  });

  it("keeps the locations the selection resolver found, with no second lookup", async () => {
    resolveAssetIdsForLocationSelection.mockResolvedValue({
      assetIds: ["asset-1", "asset-2"],
      locationIds: ["loc-1"],
    });
    const formData = new FormData();
    formData.set("name", "Selected locations check");
    formData.set("contextType", "location");
    formData.set("locationIds[0]", "loc-1");
    formData.set("locationIds[1]", "loc-empty");
    const request = new Request("https://app.shelf.nu/api/audits/start", {
      method: "POST",
      body: formData,
    });
    const context = { getSession: () => ({ userId: "user-1" }) };

    await action({ request, context } as unknown as Parameters<
      typeof action
    >[0]);

    expect(createAuditSession).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: ["asset-1", "asset-2"],
        scopeMeta: { locationIds: ["loc-1"] },
      })
    );
    expect(resolveAssetIdsForAudit).not.toHaveBeenCalled();
  });

  it("starts an audit without a location scope as unscoped", async () => {
    await action(buildArgs("2099-07-20T15:48"));

    expect(createAuditSession).toHaveBeenCalledWith(
      expect.objectContaining({ scopeMeta: null })
    );
  });
});

describe("start-audit action, select all", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveAssetIdsForBulkOperation.mockResolvedValue(["asset-1", "asset-2"]);
    createAuditSession.mockResolvedValue({
      session: { id: "session-1", dueDate: null },
    });
    resolveUserFormatPrefsById.mockResolvedValue({ timeZone: "Europe/London" });
  });

  it("resolves every matching asset, past the select-all limit", async () => {
    // The select-all branch reads the admin's real reach.
    const workspace = {
      id: "org-1",
      auditsEnabled: true,
      managersCanEditAssets: false,
      selfServiceCanSeeBookings: false,
      baseUserCanSeeBookings: false,
      selfServiceCanSeeCustody: false,
      baseUserCanSeeCustody: false,
    };
    vi.mocked(requirePermission).mockResolvedValueOnce({
      organizationId: "org-1",
      canUseBarcodes: false,
      role: "ADMIN",
      currentOrganization: workspace,
      access: resolveRoleAccess({ roles: ["ADMIN"], workspace }),
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);

    await action(buildArgs(undefined, { "assetIds[0]": "all-selected" }));

    // An audit is expected to cover a whole workspace.
    expect(resolveAssetIdsForBulkOperation).toHaveBeenCalledWith(
      expect.objectContaining({ unbounded: true })
    );
    expect(createAuditSession).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["asset-1", "asset-2"] })
    );
  });
});

describe("start-audit action, reminder queue down", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveAssetIdsForAudit.mockResolvedValue({
      assetIds: ["asset-1"],
      unitScope: null,
    });
    resolveUserFormatPrefsById.mockResolvedValue({ timeZone: "Europe/London" });
  });

  it("still reports the started audit when its first reminder cannot be queued", async () => {
    createAuditSession.mockResolvedValue({
      session: {
        id: "session-1",
        dueDate: new Date(Date.now() + 48 * 60 * 60 * 1000),
      },
    });
    // scheduleNextAuditJob logs its own failure before rethrowing.
    scheduleNextAuditJob.mockRejectedValue(new Error("queue down"));

    const response = await action(buildArgs());

    expect(scheduleNextAuditJob).toHaveBeenCalledTimes(1);
    expect(response.data).toEqual(
      expect.objectContaining({
        success: true,
        redirectTo: "/audits/session-1/scan",
      })
    );
  });
});

describe("start-audit action, first reminder", () => {
  const HOUR = 60 * 60 * 1000;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2099-06-01T12:00:00Z"));
    resolveAssetIdsForAudit.mockResolvedValue({
      assetIds: ["asset-1"],
      unitScope: null,
    });
    resolveUserFormatPrefsById.mockResolvedValue({ timeZone: "Europe/London" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Starts an audit whose saved session is due `hoursAway` from now. */
  async function startAuditDueIn(hoursAway: number) {
    const dueDate = new Date(Date.now() + hoursAway * HOUR);
    createAuditSession.mockResolvedValue({
      session: { id: "session-1", dueDate },
    });
    await action(buildArgs());
    return dueDate;
  }

  it.each([
    ["more than a day away", 48, "audit-reminder-24h", 24],
    ["under a day away", 10, "audit-reminder-4h", 4],
    ["under 4 hours away", 2, "audit-reminder-1h", 1],
  ])(
    "queues the reminder for a due date %s",
    async (_label, hoursAway, eventType, hoursBefore) => {
      const dueDate = await startAuditDueIn(hoursAway);

      expect(scheduleNextAuditJob).toHaveBeenCalledTimes(1);
      expect(scheduleNextAuditJob).toHaveBeenCalledWith({
        data: expect.objectContaining({ id: "session-1", eventType }),
        when: new Date(dueDate.getTime() - hoursBefore * HOUR),
      });
    }
  );

  it("queues the overdue notice at the due date when it is under an hour away", async () => {
    const dueDate = await startAuditDueIn(0.5);

    expect(scheduleNextAuditJob).toHaveBeenCalledWith({
      data: expect.objectContaining({ eventType: "audit-overdue-notice" }),
      when: dueDate,
    });
  });

  it("queues nothing for an audit without a due date", async () => {
    createAuditSession.mockResolvedValue({
      session: { id: "session-1", dueDate: null },
    });
    await action(buildArgs());

    expect(scheduleNextAuditJob).not.toHaveBeenCalled();
  });
});
