import { AuditStatus } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import {
  AUDIT_CLOSED_TO_SCANS_MESSAGE,
  AUDIT_SCAN_ASSET_NOT_FOUND_MESSAGE,
} from "@shelf/labels";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/database/db.server";
import {
  recordEvent,
  recordEvents,
} from "~/modules/activity-event/service.server";
import {
  ASSET_SEARCH_CEILING_MESSAGE,
  MAX_MATCHED_ASSET_SEARCH_IDS,
} from "~/modules/asset/search.server";
import {
  createAssetNotesForAuditAddition,
  createAssetNotesForAuditRemoval,
} from "~/modules/note/service.server";
import { recordAuditScanNonFatal } from "~/modules/scan/service.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { ALL_SELECTED_KEY } from "~/utils/list";
import { Logger } from "~/utils/logger";
import { scheduler } from "~/utils/scheduler.server";
import { createSignedUrl } from "~/utils/storage.server";
import {
  sendAuditCancelledEmails,
  sendAuditCompletedEmail,
} from "./email-helpers";
import {
  createAssetsAddedToAuditNote,
  createAssigneesChangedNote,
  createAssetScanNote,
  createAuditCompletedNote,
  createAuditCountUpdatedNote,
  createAuditResumedNote,
  createAuditStartedNote,
} from "./helpers.server";
import { auditDrawerResult, MAX_AUDIT_FOUND_QUANTITY } from "./quantity";
import {
  createAuditSession,
  scheduleNextAuditJob,
  updateAuditSession,
  addAssetsToAudit,
  removeAssetFromAudit,
  AUDIT_LOCK_BULK_TRANSACTION_OPTIONS,
  AUDIT_LOCK_TRANSACTION_OPTIONS,
  removeAssetsFromAudit,
  getAuditsForOrganization,
  getAuditSessionDetails,
  getPendingAuditsForOrganization,
  getAuditWhereInput,
  archiveAuditSession,
  bulkArchiveAudits,
  cancelAuditSession,
  deleteAuditSession,
  bulkDeleteAudits,
  duplicateAuditSession,
  getAuditScans,
  getAuditResult,
  getAssetsForAuditSession,
  recordAuditScan,
  requireAuditAssignee,
  completeAuditSession,
  createWhileAuditAcceptsComments,
} from "./service.server";

// why: storage.server calls Supabase over HTTP; mock so delete tests stay offline
vi.mock("~/utils/storage.server", () => ({
  removePublicFile: vi.fn(),
  // why: the expected-asset photo re-sign signs through Supabase Storage; the
  // getAuditSessionDetails tests count these calls.
  createSignedUrl: vi.fn(),
}));

// why: Mock the helper functions that create automatic notes to avoid database dependencies in unit tests
vi.mock("./helpers.server", () => ({
  createAuditCreationNote: vi.fn(),
  createAuditStartedNote: vi.fn(),
  createAuditResumedNote: vi.fn(),
  createAssetScanNote: vi.fn(),
  createAssetsAddedToAuditNote: vi.fn(),
  createAssetRemovedFromAuditNote: vi.fn(),
  createAssetsRemovedFromAuditNote: vi.fn(),
  createAssigneesChangedNote: vi.fn(),
  createAuditUpdateNote: vi.fn(),
  createDueDateChangedNote: vi.fn(),
  createAuditCountUpdatedNote: vi.fn(),
  createAuditCompletedNote: vi.fn(),
}));

// why: deterministic note content for assertions; real impl returns markdoc syntax
vi.mock("~/utils/markdoc-wrappers", () => ({
  wrapUserLinkForNote: vi.fn(
    ({ firstName, lastName }) => `@${firstName ?? ""}-${lastName ?? ""}`
  ),
}));

// why: testing audit service without executing actual activity event recording
vi.mock("~/modules/activity-event/service.server", () => ({
  recordEvent: vi.fn().mockResolvedValue(undefined),
  recordEvents: vi.fn().mockResolvedValue(undefined),
}));

// why: the asset's scan record writes to the database; what it records is
// covered in modules/scan/record-scan.test.ts. Here we assert the audit asks.
// why: the asset-note helpers have their own suite; these tests check that
// each audit change hands them its transaction client.
vi.mock("~/modules/note/service.server", () => ({
  createAssetNotesForAuditAddition: vi.fn(),
  createAssetNotesForAuditRemoval: vi.fn(),
}));

vi.mock("~/modules/scan/service.server", () => ({
  recordAuditScanNonFatal: vi.fn().mockResolvedValue(null),
}));

// why: cancellation triggers email + scheduler side effects we don't exercise in service unit tests
vi.mock("./email-helpers", () => ({
  sendAuditCancelledEmails: vi.fn(),
  sendAuditCompletedEmail: vi.fn(),
}));

// why: cancelAuditReminders calls scheduler.cancel via QueueNames; mock the whole module to avoid pg-boss.
// Keys mirror the real enum at apps/webapp/app/utils/scheduler.server.ts so tests touching
// scheduleNextAuditJob (which references QueueNames.auditQueue) don't diverge from production shape.
vi.mock("~/utils/scheduler.server", () => ({
  scheduler: {
    cancel: vi.fn().mockResolvedValue(undefined),
    sendAfter: vi.fn(),
  },
  QueueNames: {
    emailQueue: "email-queue",
    bookingQueue: "booking-queue",
    auditQueue: "audit-queue",
    assetsQueue: "assets-queue",
    addonTrialQueue: "addon-trial-queue",
  },
}));

vi.mock("~/database/db.server", () => {
  const mockDb = {
    auditSession: {
      create: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      findFirst: vi.fn(),
      findFirstOrThrow: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      // why: recordAuditScan claims the audit's first start with a guarded
      // updateMany inside the tx, and reactivates a previously-started audit
      // with a second one. Both tests below assert on these calls.
      updateMany: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
      // why: getAuditsForOrganization runs findMany + count in parallel
      // for pagination; without this mock the Promise.all rejects with
      // "count is not a function" and the test crashes before assertions.
      count: vi.fn(),
    },
    auditNote: {
      create: vi.fn(),
      createMany: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
    auditAsset: {
      createMany: vi.fn(),
      findMany: vi.fn(),
      // why: recordAuditScan reads the (auditSessionId, assetId) row to decide
      // whether the asset was expected, then marks it FOUND. Without these the
      // transaction rejects partway, and a test that only inspects earlier
      // calls would still pass.
      findUnique: vi.fn(),
      // why: the unexpected-asset insert is idempotent — createMany with
      // skipDuplicates, then a re-read — so both are on the scan hot path.
      findUniqueOrThrow: vi.fn(),
      // why: a recount reads the row it corrects inside the transaction.
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
      // why: completing an audit counts found/missing/unexpected rows inside
      // its transaction before the session write.
      count: vi.fn(),
      // why: the unit totals are summed in the database, grouped by row kind.
      groupBy: vi.fn(),
    },
    auditAssignment: {
      createMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    // why: assignees are checked against workspace membership before they
    // are written; the default below makes every id a member.
    userOrganization: {
      findMany: vi.fn(),
    },
    auditImage: {
      findMany: vi.fn(),
    },
    auditScan: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    asset: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      // why: a re-signed photo is written back with a guarded updateMany.
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    // why: a scoped audit snapshots the units in its scope: placed at its
    // locations, held in its kits, or held by its person.
    assetLocation: { findMany: vi.fn().mockResolvedValue([]) },
    assetKit: { groupBy: vi.fn().mockResolvedValue([]) },
    custody: { groupBy: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(),
    // why: audit writes lock the audit's session row with a raw SELECT ...
    // FOR (NO KEY) UPDATE, which answers the audit's status; it finds an
    // active audit unless a test says otherwise. Other raw queries answer [].
    $queryRaw: vi.fn((strings: TemplateStringsArray) =>
      Promise.resolve(
        strings.join("").includes('FROM "AuditSession"')
          ? [{ id: "audit-1", status: "ACTIVE" }]
          : []
      )
    ),
  };

  // why: the interactive form runs its callback on the mock; the batch form
  // (a read snapshot) awaits its queries.
  mockDb.$transaction.mockImplementation(
    (cb: ((tx: typeof mockDb) => unknown) | Promise<unknown>[]) =>
      Array.isArray(cb) ? Promise.all(cb) : cb(mockDb)
  );

  // why: the audit asset chunks insert with `createManyAndReturn` to learn
  // which rows they wrote. Answer through the `createMany` mock so each test
  // sets one insert result: a `count` below the rows sent means the later
  // ones conflicted with a row written in between.
  Object.assign(mockDb.auditAsset, {
    createManyAndReturn: vi.fn(
      async ({
        select: _select,
        ...args
      }: {
        data: Array<{ assetId: string }>;
        select?: unknown;
      }) => {
        const result = (await mockDb.auditAsset.createMany(args)) as
          | { count?: number }
          | undefined;
        const count =
          typeof result?.count === "number" ? result.count : args.data.length;
        return args.data
          .slice(0, count)
          .map((row) => ({ assetId: row.assetId }));
      }
    ),
  });
  return { db: mockDb };
});

const mockDb = db as unknown as {
  auditSession: {
    create: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    findUniqueOrThrow: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    findFirstOrThrow: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  auditNote: {
    create: ReturnType<typeof vi.fn>;
    createMany: ReturnType<typeof vi.fn>;
  };
  user: {
    findUnique: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
  };
  auditAsset: {
    createMany: ReturnType<typeof vi.fn>;
    createManyAndReturn: ReturnType<typeof vi.fn>;
    findUniqueOrThrow: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
    groupBy: ReturnType<typeof vi.fn>;
  };
  auditAssignment: {
    createMany: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  userOrganization: {
    findMany: ReturnType<typeof vi.fn>;
  };
  auditImage: {
    findMany: ReturnType<typeof vi.fn>;
  };
  auditScan: {
    findFirst: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  asset: {
    findMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
  };
  assetLocation: { findMany: ReturnType<typeof vi.fn> };
  assetKit: { groupBy: ReturnType<typeof vi.fn> };
  custody: { groupBy: ReturnType<typeof vi.fn> };
  $transaction: ReturnType<typeof vi.fn>;
  $queryRaw: ReturnType<typeof vi.fn>;
};

/** Narrows a scan result to a recorded scan, failing the test otherwise. */
function expectRecorded(
  result: Awaited<ReturnType<typeof recordAuditScan>>
): Extract<typeof result, { status: "recorded" }> {
  if (result.status !== "recorded") {
    throw new Error(`expected a recorded scan, got ${result.status}`);
  }
  return result;
}

/**
 * Inside a transaction the membership guards read members from their
 * `SELECT "userId" ... FOR SHARE` statement. Route that statement to
 * `mockDb.userOrganization.findMany`, the membership fixture these tests set
 * per case, so one mock describes who is a member. The audit's session lock
 * finds an active audit unless a test says otherwise; every other raw query
 * answers `[]`.
 */
function answerMembershipLockFromFixture() {
  mockDb.$queryRaw.mockImplementation(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("");
      if (sql.includes('FROM "AuditSession"')) {
        return Promise.resolve([{ id: "audit-1", status: "ACTIVE" }]);
      }
      if (!sql.includes('FROM "UserOrganization"')) {
        return Promise.resolve([]);
      }
      const [organizationId, ids] = values as [string, { values: string[] }];
      // The mock is typed as a bare vi.fn(); call it through its signature.
      const findMembers = mockDb.userOrganization.findMany as unknown as (
        args: unknown
      ) => Promise<{ userId: string }[]>;
      return findMembers({
        where: { organizationId, userId: { in: ids.values } },
        select: { userId: true },
      });
    }
  );
}

/**
 * When the audit's session row was locked, as an invocation order comparable
 * with the other mocks' `invocationCallOrder`. Fails the test when no lock ran.
 */
function sessionLockCallOrder(): number {
  const lockIndex = mockDb.$queryRaw.mock.calls.findIndex((call) =>
    /FROM "AuditSession"\s+WHERE id = .* FOR NO KEY UPDATE/s.test(
      (call[0] as string[]).join("")
    )
  );
  expect(lockIndex).toBeGreaterThanOrEqual(0);
  return mockDb.$queryRaw.mock.invocationCallOrder[lockIndex];
}

/** Every asset read finds exactly the ids it asked for, all in the workspace. */
function answerAssetReadsByIds() {
  mockDb.asset.findMany.mockImplementation(
    ({ where }: { where: { id: { in: string[] } } }) =>
      Promise.resolve(
        where.id.in.map((id) => ({ id, title: id, type: "INDIVIDUAL" }))
      )
  );
}

describe("audit service", () => {
  const defaultInput = {
    name: "Quarterly warehouse audit",
    description: "Check top 10 cameras",
    assetIds: ["asset-1", "asset-2"],
    organizationId: "org-1",
    createdById: "user-1",
    assigneeIds: ["user-2"],
    scopeMeta: {
      contextType: "SELECTION",
      contextName: "Quarterly warehouse audit",
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Every requested assignee is a workspace member unless a test says otherwise.
    mockDb.userOrganization.findMany.mockImplementation(
      ({ where }: { where: { userId: { in: string[] } } }) =>
        Promise.resolve(where.userId.in.map((userId) => ({ userId })))
    );
    answerMembershipLockFromFixture();
    mockDb.asset.findMany.mockResolvedValue([
      {
        id: "asset-1",
        title: "Camera A",
        type: "INDIVIDUAL",
        quantity: null,
        unitOfMeasure: null,
      },
      {
        id: "asset-2",
        title: "Camera B",
        type: "INDIVIDUAL",
        quantity: null,
        unitOfMeasure: null,
      },
    ]);
    mockDb.auditSession.create.mockResolvedValue({
      id: "audit-1",
      name: defaultInput.name,
      description: defaultInput.description,
      organizationId: defaultInput.organizationId,
      createdById: defaultInput.createdById,
      expectedAssetCount: 2,
      foundAssetCount: 0,
      missingAssetCount: 2,
      unexpectedAssetCount: 0,
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      status: "PENDING",
      scopeMeta: defaultInput.scopeMeta,
      targetId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    // createAuditSession re-fetches the new session via org-scoped findFirst
    // (was findUnique); stub both so the value resolves regardless of which
    // read path the code uses.
    const createdSession = {
      id: "audit-1",
      name: defaultInput.name,
      description: defaultInput.description,
      organizationId: defaultInput.organizationId,
      createdById: defaultInput.createdById,
      expectedAssetCount: 2,
      foundAssetCount: 0,
      missingAssetCount: 2,
      unexpectedAssetCount: 0,
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      status: "PENDING",
      scopeMeta: defaultInput.scopeMeta,
      targetId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      assignments: [
        {
          id: "assignment-1",
          auditSessionId: "audit-1",
          userId: "user-2",
          role: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      assets: [],
    };
    mockDb.auditSession.findUnique.mockResolvedValue(createdSession);
    mockDb.auditSession.findFirst.mockResolvedValue(createdSession);
    mockDb.auditAsset.createMany.mockResolvedValue({ count: 2 });
    mockDb.auditAssignment.createMany.mockResolvedValue({ count: 1 });
    mockDb.auditAsset.findMany.mockResolvedValue([
      {
        id: "audit-asset-1",
        assetId: "asset-1",
        auditSessionId: "audit-1",
        expected: true,
      },
      {
        id: "audit-asset-2",
        assetId: "asset-2",
        auditSessionId: "audit-1",
        expected: true,
      },
    ]);
  });

  it("creates an audit session with expected assets and assignments", async () => {
    const result = await createAuditSession(defaultInput);

    expect(mockDb.asset.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["asset-1", "asset-2"] },
        organizationId: "org-1",
      },
      select: {
        id: true,
        title: true,
        type: true,
        quantity: true,
        unitOfMeasure: true,
      },
    });

    expect(mockDb.auditSession.create).toHaveBeenCalledWith({
      data: {
        name: defaultInput.name,
        description: defaultInput.description,
        organizationId: defaultInput.organizationId,
        createdById: defaultInput.createdById,
        expectedAssetCount: 2,
        missingAssetCount: 2,
        scopeMeta: defaultInput.scopeMeta,
      },
    });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        {
          auditSessionId: "audit-1",
          assetId: "asset-1",
          expected: true,
          expectedQuantity: null,
        },
        {
          auditSessionId: "audit-1",
          assetId: "asset-2",
          expected: true,
          expectedQuantity: null,
        },
      ],
    });

    expect(mockDb.auditAssignment.createMany).toHaveBeenCalledWith({
      data: [{ auditSessionId: "audit-1", userId: "user-2", role: undefined }],
      skipDuplicates: true,
    });

    expect(result.expectedAssets).toEqual([
      {
        id: "asset-1",
        name: "Camera A",
        auditAssetId: "audit-asset-1",
        expectedQuantity: null,
        foundQuantity: null,
        unitOfMeasure: null,
        status: "PENDING",
      },
      {
        id: "asset-2",
        name: "Camera B",
        auditAssetId: "audit-asset-2",
        expectedQuantity: null,
        foundQuantity: null,
        unitOfMeasure: null,
        status: "PENDING",
      },
    ]);
    expect(result.session.assignments).toHaveLength(1);

    // The asset notes commit with the audit: mockDb is the transaction client.
    expect(createAssetNotesForAuditAddition).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: ["asset-1", "asset-2"],
        userId: "user-1",
        organizationId: "org-1",
      }),
      mockDb
    );
  });

  it("refuses an assignee who is not a member of the workspace", async () => {
    mockDb.userOrganization.findMany.mockResolvedValueOnce([]);

    await expect(createAuditSession(defaultInput)).rejects.toMatchObject({
      status: 400,
    });
    expect(mockDb.userOrganization.findMany).toHaveBeenCalledWith({
      where: { organizationId: "org-1", userId: { in: ["user-2"] } },
      select: { userId: true },
    });
    expect(mockDb.auditSession.create).not.toHaveBeenCalled();
    expect(mockDb.auditAssignment.createMany).not.toHaveBeenCalled();
  });

  it("throws when no assets are provided", async () => {
    await expect(
      createAuditSession({ ...defaultInput, assetIds: [] })
    ).rejects.toBeInstanceOf(ShelfError);
  });

  it("throws when assets are missing", async () => {
    mockDb.asset.findMany.mockResolvedValue([
      { id: "asset-1", title: "Camera A" },
    ]);
    await expect(createAuditSession(defaultInput)).rejects.toBeInstanceOf(
      ShelfError
    );
  });

  it("deduplicates asset and assignee ids", async () => {
    mockDb.asset.findMany.mockResolvedValue([
      { id: "asset-1", title: "Camera A" },
    ]);

    await createAuditSession({
      ...defaultInput,
      assetIds: ["asset-1", "asset-1"],
    });

    expect(mockDb.asset.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["asset-1"] },
        organizationId: "org-1",
      },
      select: {
        id: true,
        title: true,
        type: true,
        quantity: true,
        unitOfMeasure: true,
      },
    });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        {
          auditSessionId: "audit-1",
          assetId: "asset-1",
          expected: true,
          expectedQuantity: null,
        },
      ],
    });

    expect(mockDb.auditAssignment.createMany).toHaveBeenCalledWith({
      data: [{ auditSessionId: "audit-1", userId: "user-2", role: undefined }],
      skipDuplicates: true,
    });
  });

  it("assigns every selected member once, in order", async () => {
    await createAuditSession({
      ...defaultInput,
      assigneeIds: ["user-2", "user-3", "user-2", "user-4"],
    });

    expect(mockDb.userOrganization.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        userId: { in: ["user-2", "user-3", "user-4"] },
      },
      select: { userId: true },
    });
    expect(mockDb.auditAssignment.createMany).toHaveBeenCalledWith({
      data: [
        { auditSessionId: "audit-1", userId: "user-2", role: undefined },
        { auditSessionId: "audit-1", userId: "user-3", role: undefined },
        { auditSessionId: "audit-1", userId: "user-4", role: undefined },
      ],
      skipDuplicates: true,
    });
  });

  it("records one AUDIT_ASSIGNEE_ADDED event per assignee inside the transaction", async () => {
    await createAuditSession({
      ...defaultInput,
      assigneeIds: ["user-2", "user-3", "user-2"],
    });

    const assigneeEvent = (targetUserId: string) => ({
      organizationId: "org-1",
      actorUserId: "user-1",
      action: "AUDIT_ASSIGNEE_ADDED",
      entityType: "AUDIT",
      entityId: "audit-1",
      auditSessionId: "audit-1",
      targetUserId,
    });
    expect(recordEvents).toHaveBeenCalledTimes(1);
    // The second argument is the transaction client: the events commit or
    // roll back with the assignment rows.
    expect(recordEvents).toHaveBeenCalledWith(
      [assigneeEvent("user-2"), assigneeEvent("user-3")],
      mockDb
    );
  });

  it("gives the create transaction a 15s budget", async () => {
    await createAuditSession(defaultInput);

    // The asset rows, membership check, assignee events and notes share one
    // transaction; the 5s default is too short for a large audit.
    expect(mockDb.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 15_000,
    });
  });

  it("creates a large audit and all its asset rows in one transaction", async () => {
    const assetIds = Array.from({ length: 2_500 }, (_, i) => `asset-${i}`);
    mockDb.asset.findMany.mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          (where?.id?.in ?? []).map((id) => ({
            id,
            title: id,
            type: "INDIVIDUAL",
            quantity: null,
            unitOfMeasure: null,
          }))
        )
    );

    await createAuditSession({ ...defaultInput, assetIds });

    // Nobody can see, scan or start an audit whose scope is still being
    // written, so the audit and every row commit together.
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    expect(mockDb.auditAsset.createMany).toHaveBeenCalledTimes(1);
    expect(
      (mockDb.auditAsset.createMany.mock.calls[0][0] as { data: unknown[] })
        .data
    ).toHaveLength(2_500);
  });

  it("creates no assignments, no assignee events and skips the membership check when nobody is assigned", async () => {
    await createAuditSession({ ...defaultInput, assigneeIds: [] });

    expect(mockDb.userOrganization.findMany).not.toHaveBeenCalled();
    expect(mockDb.auditAssignment.createMany).not.toHaveBeenCalled();
    expect(recordEvents).not.toHaveBeenCalled();
  });

  it("rejects an assignee who is not a member of the workspace with a 400", async () => {
    mockDb.userOrganization.findMany.mockResolvedValueOnce([
      { userId: "user-2" },
    ]);

    await expect(
      createAuditSession({
        ...defaultInput,
        assigneeIds: ["user-2", "user-from-another-org"],
      })
    ).rejects.toMatchObject({ status: 400 });

    expect(mockDb.auditSession.create).not.toHaveBeenCalled();
  });

  describe("updateAuditSession: assignees as a set", () => {
    const currentAudit = {
      name: "Q4 audit",
      description: null,
      status: AuditStatus.PENDING,
      dueDate: null,
      assignments: [{ userId: "user-2" }, { userId: "user-3" }],
    };

    beforeEach(() => {
      mockDb.auditSession.findUnique.mockResolvedValue(currentAudit);
      mockDb.auditSession.update.mockResolvedValue({
        id: "audit-1",
        name: "Q4 audit",
      });
      mockDb.auditAssignment.deleteMany.mockResolvedValue({ count: 1 });
      mockDb.auditAssignment.createMany.mockResolvedValue({ count: 1 });
    });

    it("adds the newcomers, removes the departed, keeps the rest, and reports both", async () => {
      const result = await updateAuditSession({
        id: "audit-1",
        organizationId: "org-1",
        userId: "user-1",
        data: {
          name: "Q4 audit",
          assigneeUserIds: ["user-3", "user-4", "user-4"],
        },
      });

      expect(result.addedAssigneeIds).toEqual(["user-4"]);
      expect(result.removedAssigneeIds).toEqual(["user-2"]);
      expect(mockDb.auditAssignment.deleteMany).toHaveBeenCalledWith({
        where: { auditSessionId: "audit-1", userId: { in: ["user-2"] } },
      });
      expect(mockDb.auditAssignment.createMany).toHaveBeenCalledWith({
        data: [{ auditSessionId: "audit-1", userId: "user-4" }],
        skipDuplicates: true,
      });
      expect(createAssigneesChangedNote).toHaveBeenCalledWith(
        expect.objectContaining({
          auditSessionId: "audit-1",
          userId: "user-1",
          addedUserIds: ["user-4"],
          removedUserIds: ["user-2"],
        })
      );
      // One batched call, with the transaction client: one event per person.
      const assigneeEvent = (action: string, targetUserId: string) => ({
        organizationId: "org-1",
        actorUserId: "user-1",
        action,
        entityType: "AUDIT",
        entityId: "audit-1",
        auditSessionId: "audit-1",
        targetUserId,
      });
      expect(recordEvents).toHaveBeenCalledTimes(1);
      expect(recordEvents).toHaveBeenCalledWith(
        [
          assigneeEvent("AUDIT_ASSIGNEE_ADDED", "user-4"),
          assigneeEvent("AUDIT_ASSIGNEE_REMOVED", "user-2"),
        ],
        mockDb
      );
    });

    it("only checks membership for the people being added", async () => {
      await updateAuditSession({
        id: "audit-1",
        organizationId: "org-1",
        userId: "user-1",
        data: { assigneeUserIds: ["user-2", "user-3", "user-5"] },
      });

      expect(mockDb.userOrganization.findMany).toHaveBeenCalledWith({
        where: { organizationId: "org-1", userId: { in: ["user-5"] } },
        select: { userId: true },
      });
    });

    it("removes everyone when the set is empty", async () => {
      const result = await updateAuditSession({
        id: "audit-1",
        organizationId: "org-1",
        userId: "user-1",
        data: { assigneeUserIds: [] },
      });

      expect(result.removedAssigneeIds).toEqual(["user-2", "user-3"]);
      expect(mockDb.auditAssignment.deleteMany).toHaveBeenCalledWith({
        where: {
          auditSessionId: "audit-1",
          userId: { in: ["user-2", "user-3"] },
        },
      });
      expect(mockDb.auditAssignment.createMany).not.toHaveBeenCalled();
    });

    it("leaves assignments untouched when the field is omitted", async () => {
      const result = await updateAuditSession({
        id: "audit-1",
        organizationId: "org-1",
        userId: "user-1",
        data: { name: "Renamed" },
      });

      expect(result.addedAssigneeIds).toEqual([]);
      expect(result.removedAssigneeIds).toEqual([]);
      expect(mockDb.auditAssignment.deleteMany).not.toHaveBeenCalled();
      expect(mockDb.auditAssignment.createMany).not.toHaveBeenCalled();
      expect(createAssigneesChangedNote).not.toHaveBeenCalled();
    });

    it("writes nothing for the assignees when the same set is submitted again", async () => {
      await updateAuditSession({
        id: "audit-1",
        organizationId: "org-1",
        userId: "user-1",
        data: { assigneeUserIds: ["user-3", "user-2"] },
      });

      expect(mockDb.auditAssignment.deleteMany).not.toHaveBeenCalled();
      expect(mockDb.auditAssignment.createMany).not.toHaveBeenCalled();
      expect(createAssigneesChangedNote).not.toHaveBeenCalled();
      expect(recordEvent).not.toHaveBeenCalled();
      expect(recordEvents).not.toHaveBeenCalled();
    });

    it("refuses a newcomer who is not a workspace member", async () => {
      mockDb.userOrganization.findMany.mockResolvedValueOnce([]);

      await expect(
        updateAuditSession({
          id: "audit-1",
          organizationId: "org-1",
          userId: "user-1",
          data: { assigneeUserIds: ["user-2", "user-3", "outsider"] },
        })
      ).rejects.toMatchObject({ status: 400 });

      expect(mockDb.auditAssignment.createMany).not.toHaveBeenCalled();
    });
  });

  describe("getPendingAuditsForOrganization", () => {
    it("returns pending audits for organization", async () => {
      const mockAudits = [
        {
          id: "audit-1",
          name: "Warehouse Audit Q1",
          createdAt: new Date("2025-01-15"),
          expectedAssetCount: 50,
          createdBy: { firstName: "John", lastName: "Doe" },
          assignments: [{ user: { firstName: "Jane", lastName: "Smith" } }],
        },
        {
          id: "audit-2",
          name: "Office Audit",
          createdAt: new Date("2025-01-20"),
          expectedAssetCount: 25,
          createdBy: { firstName: "Bob", lastName: "Wilson" },
          assignments: [],
        },
      ];

      mockDb.auditSession.findMany.mockResolvedValue(mockAudits);

      const result = await getPendingAuditsForOrganization({
        organizationId: "org-1",
        userId: "user-1",
        assignedOnly: false,
      });

      expect(mockDb.auditSession.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: "org-1",
          status: "PENDING",
        },
        select: {
          id: true,
          name: true,
          createdAt: true,
          expectedAssetCount: true,
          createdBy: {
            select: {
              firstName: true,
              lastName: true,
              displayName: true,
            },
          },
          assignments: {
            select: {
              user: {
                select: {
                  firstName: true,
                  lastName: true,
                  displayName: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: "desc" },
      });

      expect(result).toEqual(mockAudits);
    });

    it("limits a member who sees only assigned audits to their own", async () => {
      mockDb.auditSession.findMany.mockResolvedValue([]);

      await getPendingAuditsForOrganization({
        organizationId: "org-1",
        userId: "user-1",
        assignedOnly: true,
      });

      expect(mockDb.auditSession.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: "org-1",
            status: "PENDING",
            assignments: { some: { userId: "user-1" } },
          },
        })
      );
    });
  });

  describe("addAssetsToAudit", () => {
    beforeEach(() => {
      vi.clearAllMocks();
      // why: the counter write is guarded on the audit still being pending and
      // refuses unless it matched the one audit.
      mockDb.auditSession.updateMany.mockResolvedValue({ count: 1 });
    });

    it("locks the audit before writing its rows", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findMany.mockResolvedValue([]);
      // why: the org guard reads the assets; this one belongs to the org.
      mockDb.asset.findMany.mockResolvedValueOnce([{ id: "asset-1" }]);

      await addAssetsToAudit({
        auditId: "audit-1",
        assetIds: ["asset-1"],
        organizationId: "org-1",
        userId: "user-1",
      });

      // Session row first, as completion takes it: a completion in flight
      // either finishes first (then the pending guard refuses this) or waits.
      const lockIndex = mockDb.$queryRaw.mock.calls.findIndex((call) =>
        /FROM "AuditSession"\s+WHERE id = .* FOR NO KEY UPDATE/s.test(
          call[0].join("")
        )
      );
      expect(lockIndex).toBeGreaterThanOrEqual(0);
      expect(mockDb.$queryRaw.mock.invocationCallOrder[lockIndex]).toBeLessThan(
        mockDb.auditAsset.createMany.mock.invocationCallOrder[0]
      );
      // Waiting for that lock counts toward the chunk's timeout; web only, it
      // keeps the longer wait for a pooled connection.
      expect(mockDb.$transaction).toHaveBeenCalledWith(
        expect.any(Function),
        AUDIT_LOCK_BULK_TRANSACTION_OPTIONS
      );
    });

    it("adds new assets to pending audit", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findMany.mockResolvedValue([]);

      const result = await addAssetsToAudit({
        auditId: "audit-1",
        assetIds: ["asset-1", "asset-2"],
        organizationId: "org-1",
        userId: "user-1",
      });

      expect(mockDb.auditSession.findUnique).toHaveBeenCalledWith({
        where: { id: "audit-1", organizationId: "org-1" },
        select: { id: true, name: true, status: true, scopeMeta: true },
      });

      expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
        data: [
          {
            auditSessionId: "audit-1",
            assetId: "asset-1",
            expected: true,
            status: "PENDING",
            expectedQuantity: null,
          },
          {
            auditSessionId: "audit-1",
            assetId: "asset-2",
            expected: true,
            status: "PENDING",
            expectedQuantity: null,
          },
        ],
        skipDuplicates: true,
      });

      expect(mockDb.auditSession.updateMany).toHaveBeenCalledWith({
        where: {
          id: "audit-1",
          organizationId: "org-1",
          status: { in: ["PENDING"] },
        },
        data: {
          expectedAssetCount: { increment: 2 },
          missingAssetCount: { increment: 2 },
        },
      });

      expect(result).toEqual({
        addedCount: 2,
        skippedCount: 0,
      });

      // The asset notes are written in the transaction that adds the assets.
      expect(createAssetNotesForAuditAddition).toHaveBeenCalledWith(
        expect.objectContaining({ userId: "user-1", organizationId: "org-1" }),
        mockDb
      );

      // Rows are written in chunks, so each transaction stays short.
      expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    });

    it("adds a large selection in bounded transactions under one note", async () => {
      const assetIds = Array.from({ length: 2_001 }, (_, i) => `asset-${i}`);
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findMany.mockResolvedValue([]);
      answerAssetReadsByIds();

      // Every row sent is inserted.
      mockDb.auditAsset.createMany.mockImplementation(
        ({ data }: { data: unknown[] }) =>
          Promise.resolve({ count: data.length })
      );

      const result = await addAssetsToAudit({
        auditId: "audit-1",
        assetIds,
        organizationId: "org-1",
        userId: "user-1",
      });

      const rowsPerWrite = mockDb.auditAsset.createMany.mock.calls.map(
        ([args]) => (args as { data: unknown[] }).data.length
      );
      expect(rowsPerWrite).toEqual([1_000, 1_000, 1]);
      expect(mockDb.$transaction).toHaveBeenCalledTimes(3);
      expect(createAssetsAddedToAuditNote).toHaveBeenCalledTimes(1);
      expect(createAssetsAddedToAuditNote).toHaveBeenCalledWith(
        expect.objectContaining({ addedAssetIds: assetIds, skippedCount: 0 })
      );
      expect(result).toEqual({ addedCount: 2_001, skippedCount: 0 });
    });

    it("adds a repeated id once and counts it once", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findMany.mockResolvedValue([]);
      answerAssetReadsByIds();

      const result = await addAssetsToAudit({
        auditId: "audit-1",
        assetIds: ["asset-1", "asset-1"],
        organizationId: "org-1",
        userId: "user-1",
      });

      expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: [expect.objectContaining({ assetId: "asset-1" })],
        })
      );
      expect(mockDb.auditSession.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            expectedAssetCount: { increment: 1 },
            missingAssetCount: { increment: 1 },
          },
        })
      );
      // The repeat was not already in the audit, so nothing was skipped.
      expect(result).toEqual({ addedCount: 1, skippedCount: 0 });
    });

    it("counts nothing for rows a concurrent add wrote first", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      // The duplicate check sees nothing; a concurrent add then writes both
      // rows as expected, so this insert conflicts on both and none is a stray.
      mockDb.auditAsset.findMany.mockResolvedValue([]);
      answerAssetReadsByIds();
      mockDb.auditAsset.createMany.mockResolvedValue({ count: 0 });

      const result = await addAssetsToAudit({
        auditId: "audit-1",
        assetIds: ["asset-1", "asset-2"],
        organizationId: "org-1",
        userId: "user-1",
      });

      expect(mockDb.auditSession.updateMany).not.toHaveBeenCalled();
      expect(createAssetNotesForAuditAddition).not.toHaveBeenCalled();
      expect(result).toEqual({ addedCount: 0, skippedCount: 2 });
    });

    it("keeps and records the chunks added before a failure", async () => {
      const assetIds = Array.from({ length: 1_500 }, (_, i) => `asset-${i}`);
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      // asset-0 is already in the audit; the rest are new.
      mockDb.auditAsset.findMany.mockImplementation(
        ({ where }: { where: { assetId: { in: string[] } } }) =>
          Promise.resolve(
            where.assetId.in.includes("asset-0")
              ? [{ assetId: "asset-0", expected: true }]
              : []
          )
      );
      answerAssetReadsByIds();
      mockDb.auditAsset.createMany
        .mockResolvedValueOnce({ count: 999 })
        .mockRejectedValueOnce(new Error("connection lost"));

      await expect(
        addAssetsToAudit({
          auditId: "audit-1",
          assetIds,
          organizationId: "org-1",
          userId: "user-1",
        })
      ).rejects.toMatchObject({
        message: expect.stringContaining("999 of 1500 assets were added"),
      });

      // The audit's note names the assets that did go in, and counts as
      // skipped only those found already in the audit, not the ones the
      // failure left out.
      expect(createAssetsAddedToAuditNote).toHaveBeenCalledWith(
        expect.objectContaining({
          addedAssetIds: assetIds.slice(1, 1_000),
          skippedCount: 1,
        })
      );
    });

    it("does not offer a retry when the audit started during the add", async () => {
      const assetIds = Array.from({ length: 1_500 }, (_, i) => `asset-${i}`);
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findMany.mockResolvedValue([]);
      answerAssetReadsByIds();
      mockDb.auditAsset.createMany.mockResolvedValue({ count: 1_000 });
      // A scan starts the audit after the first chunk commits.
      mockDb.auditSession.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      const error = await addAssetsToAudit({
        auditId: "audit-1",
        assetIds,
        organizationId: "org-1",
        userId: "user-1",
      }).catch((e: unknown) => e);

      expect(error).toMatchObject({
        message: expect.stringContaining("1000 of 1500 assets were added"),
      });
      expect((error as Error).message).toContain("no longer pending");
      expect((error as Error).message).not.toContain("Add the assets again");
    });

    it("keeps the added count when a later chunk loses the database", async () => {
      const assetIds = Array.from({ length: 1_500 }, (_, i) => `asset-${i}`);
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findMany.mockResolvedValue([]);
      answerAssetReadsByIds();
      mockDb.auditAsset.createMany
        .mockResolvedValueOnce({ count: 1_000 })
        .mockRejectedValueOnce(
          Object.assign(new Error("pool timeout"), { code: "P2024" })
        );

      const error = await addAssetsToAudit({
        auditId: "audit-1",
        assetIds,
        organizationId: "org-1",
        userId: "user-1",
      }).catch((e: unknown) => e);

      // The route turns the error into its response with makeShelfError; a
      // connection failure must not replace the count the user needs.
      expect(makeShelfError(error).message).toContain(
        "1000 of 1500 assets were added"
      );
    });

    it("keeps a later chunk's refusal as a client error without retry advice", async () => {
      const assetIds = Array.from({ length: 1_500 }, (_, i) => `asset-${i}`);
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findMany.mockResolvedValue([]);
      // asset-1200 was deleted after it was picked, so the second chunk's
      // workspace check does not find it.
      mockDb.asset.findMany.mockImplementation(
        ({ where }: { where: { id: { in: string[] } } }) =>
          Promise.resolve(
            where.id.in
              .filter((id) => id !== "asset-1200")
              .map((id) => ({ id, title: id, type: "INDIVIDUAL" }))
          )
      );
      mockDb.auditAsset.createMany.mockImplementation(
        ({ data }: { data: unknown[] }) =>
          Promise.resolve({ count: data.length })
      );

      const error = await addAssetsToAudit({
        auditId: "audit-1",
        assetIds,
        organizationId: "org-1",
        userId: "user-1",
      }).catch((e: unknown) => e);

      // A retry would be refused the same way, so none is offered.
      expect(error).toMatchObject({ status: 400 });
      const { message } = makeShelfError(error);
      expect(message).toContain("1000 of 1500 assets were added");
      expect(message).toContain("do not exist in your workspace");
      expect(message).not.toContain("Add the assets again");
    });

    it("still reports the added assets when the summary note fails", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findMany.mockResolvedValue([]);
      answerAssetReadsByIds();
      vi.mocked(createAssetsAddedToAuditNote).mockRejectedValueOnce(
        new Error("note write failed")
      );

      const result = await addAssetsToAudit({
        auditId: "audit-1",
        assetIds: ["asset-1", "asset-2"],
        organizationId: "org-1",
        userId: "user-1",
      });

      // The rows, their events and asset notes committed with their chunk.
      expect(result).toEqual({ addedCount: 2, skippedCount: 0 });
    });

    it("filters out duplicate assets", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findMany.mockResolvedValue([
        { assetId: "asset-1", expected: true },
      ]);

      const result = await addAssetsToAudit({
        auditId: "audit-1",
        assetIds: ["asset-1", "asset-2", "asset-3"],
        organizationId: "org-1",
        userId: "user-1",
      });

      expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
        data: [
          {
            auditSessionId: "audit-1",
            assetId: "asset-2",
            expected: true,
            status: "PENDING",
            expectedQuantity: null,
          },
          {
            auditSessionId: "audit-1",
            assetId: "asset-3",
            expected: true,
            status: "PENDING",
            expectedQuantity: null,
          },
        ],
        skipDuplicates: true,
      });

      expect(result).toEqual({
        addedCount: 2,
        skippedCount: 1,
      });
    });

    it("throws error when audit not found", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue(null);

      await expect(
        addAssetsToAudit({
          auditId: "nonexistent-audit",
          assetIds: ["asset-1"],
          organizationId: "org-1",
          userId: "user-1",
        })
      ).rejects.toThrow(ShelfError);
    });

    it("throws error when audit is not PENDING", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "COMPLETED",
      });

      await expect(
        addAssetsToAudit({
          auditId: "audit-1",
          assetIds: ["asset-1"],
          organizationId: "org-1",
          userId: "user-1",
        })
      ).rejects.toThrow(ShelfError);
    });
  });

  describe("removeAssetFromAudit", () => {
    beforeEach(() => {
      vi.clearAllMocks();
      // why: the removal paths check the affected-row count, because
      // `deleteMany` reports a vanished row as `{ count: 0 }` rather than
      // throwing. `clearAllMocks` wipes implementations set in an earlier
      // describe, so this has to be re-established per test.
      mockDb.auditAsset.deleteMany.mockResolvedValue({ count: 1 });
      // why: the counter write is guarded on the audit still being pending.
      mockDb.auditSession.updateMany.mockResolvedValue({ count: 1 });
    });

    it("removes expected asset from pending audit", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findFirst.mockResolvedValue({
        assetId: "asset-1",
        expected: true,
      });

      await removeAssetFromAudit({
        auditId: "audit-1",
        auditAssetId: "audit-asset-1",
        organizationId: "org-1",
        userId: "user-1",
      });

      expect(mockDb.auditSession.findUnique).toHaveBeenCalledWith({
        where: { id: "audit-1", organizationId: "org-1" },
        select: { id: true, name: true, status: true },
      });

      // Scoped delete: `auditSessionId` is the tenant boundary, since
      // AuditAsset has no organizationId of its own. `deleteMany` rather than
      // `delete` because Prisma's unique-where cannot carry the extra filter.
      expect(mockDb.auditAsset.deleteMany).toHaveBeenCalledWith({
        where: { id: "audit-asset-1", auditSessionId: "audit-1" },
      });

      expect(mockDb.auditSession.updateMany).toHaveBeenCalledWith({
        where: {
          id: "audit-1",
          organizationId: "org-1",
          status: { in: ["PENDING"] },
        },
        data: {
          expectedAssetCount: { decrement: 1 },
          missingAssetCount: { decrement: 1 },
        },
      });

      expect(createAssetNotesForAuditRemoval).toHaveBeenCalledWith(
        expect.objectContaining({ userId: "user-1", organizationId: "org-1" }),
        mockDb
      );
    });

    it("locks the audit's session row before reading the audit", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findFirst.mockResolvedValue({
        assetId: "asset-1",
        expected: true,
      });

      await removeAssetFromAudit({
        auditId: "audit-1",
        auditAssetId: "audit-asset-1",
        organizationId: "org-1",
        userId: "user-1",
      });

      expect(sessionLockCallOrder()).toBeLessThan(
        mockDb.auditSession.findUnique.mock.invocationCallOrder[0]
      );
      expect(mockDb.$transaction).toHaveBeenCalledWith(
        expect.any(Function),
        AUDIT_LOCK_TRANSACTION_OPTIONS
      );
    });

    it("removes unexpected asset without decrementing counts", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findFirst.mockResolvedValue({
        assetId: "asset-1",
        expected: false,
      });

      await removeAssetFromAudit({
        auditId: "audit-1",
        auditAssetId: "audit-asset-1",
        organizationId: "org-1",
        userId: "user-1",
      });

      expect(mockDb.auditAsset.deleteMany).toHaveBeenCalled();
      // The counts do not move for an unexpected asset, but the write still
      // runs with a zero delta: it is what refuses a removal from an audit
      // that stopped being pending.
      expect(mockDb.auditSession.updateMany).toHaveBeenCalledWith({
        where: {
          id: "audit-1",
          organizationId: "org-1",
          status: { in: ["PENDING"] },
        },
        data: {
          expectedAssetCount: { decrement: 0 },
          missingAssetCount: { decrement: 0 },
        },
      });
    });

    it("throws error when audit not found", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue(null);

      await expect(
        removeAssetFromAudit({
          auditId: "nonexistent-audit",
          auditAssetId: "audit-asset-1",
          organizationId: "org-1",
          userId: "user-1",
        })
      ).rejects.toThrow(ShelfError);
    });

    it("throws error when audit is not PENDING", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        status: "ACTIVE",
      });

      await expect(
        removeAssetFromAudit({
          auditId: "audit-1",
          auditAssetId: "audit-asset-1",
          organizationId: "org-1",
          userId: "user-1",
        })
      ).rejects.toThrow(ShelfError);
    });

    it("throws error when audit asset not found", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        status: "PENDING",
      });
      mockDb.auditAsset.findFirst.mockResolvedValue(null);

      await expect(
        removeAssetFromAudit({
          auditId: "audit-1",
          auditAssetId: "nonexistent-asset",
          organizationId: "org-1",
          userId: "user-1",
        })
      ).rejects.toThrow(ShelfError);
    });
  });

  describe("removeAssetsFromAudit", () => {
    beforeEach(() => {
      vi.clearAllMocks();
      // why: see the singular describe — the bulk path aborts unless the
      // delete count matches the ids it just proved were in this audit.
      mockDb.auditAsset.deleteMany.mockResolvedValue({ count: 3 });
      // why: the counter write is guarded on the audit still being pending.
      mockDb.auditSession.updateMany.mockResolvedValue({ count: 1 });
    });

    it("removes multiple assets from pending audit", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findMany.mockResolvedValue([
        { id: "audit-asset-1", assetId: "asset-1", expected: true },
        { id: "audit-asset-2", assetId: "asset-2", expected: true },
        { id: "audit-asset-3", assetId: "asset-3", expected: false },
      ]);

      const result = await removeAssetsFromAudit({
        auditId: "audit-1",
        auditAssetIds: ["audit-asset-1", "audit-asset-2", "audit-asset-3"],
        organizationId: "org-1",
        userId: "user-1",
      });

      // `auditSessionId` is the tenant boundary: AuditAsset has no
      // organizationId column, so an id-only delete reaches every workspace.
      expect(mockDb.auditAsset.deleteMany).toHaveBeenCalledWith({
        where: {
          id: { in: ["audit-asset-1", "audit-asset-2", "audit-asset-3"] },
          auditSessionId: "audit-1",
        },
      });

      expect(mockDb.auditSession.updateMany).toHaveBeenCalledWith({
        where: {
          id: "audit-1",
          organizationId: "org-1",
          status: { in: ["PENDING"] },
        },
        data: {
          expectedAssetCount: { decrement: 2 },
          missingAssetCount: { decrement: 2 },
        },
      });

      expect(result).toEqual({ removedCount: 3 });

      expect(createAssetNotesForAuditRemoval).toHaveBeenCalledWith(
        expect.objectContaining({ userId: "user-1", organizationId: "org-1" }),
        mockDb
      );

      // It takes the session lock, so it gets the lock-waiting budget; web
      // only, it keeps the longer wait for a pooled connection.
      expect(mockDb.$transaction).toHaveBeenCalledWith(
        expect.any(Function),
        AUDIT_LOCK_BULK_TRANSACTION_OPTIONS
      );
    });

    it("locks the audit's session row before reading the audit", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findMany.mockResolvedValue([
        { id: "audit-asset-1", assetId: "asset-1", expected: true },
        { id: "audit-asset-2", assetId: "asset-2", expected: true },
        { id: "audit-asset-3", assetId: "asset-3", expected: false },
      ]);

      await removeAssetsFromAudit({
        auditId: "audit-1",
        auditAssetIds: ["audit-asset-1", "audit-asset-2", "audit-asset-3"],
        organizationId: "org-1",
        userId: "user-1",
      });

      expect(sessionLockCallOrder()).toBeLessThan(
        mockDb.auditSession.findUnique.mock.invocationCallOrder[0]
      );
    });

    it("returns zero when no assets found", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "PENDING",
      });
      mockDb.auditAsset.findMany.mockResolvedValue([]);

      const result = await removeAssetsFromAudit({
        auditId: "audit-1",
        auditAssetIds: ["nonexistent-1", "nonexistent-2"],
        organizationId: "org-1",
        userId: "user-1",
      });

      expect(mockDb.auditAsset.deleteMany).not.toHaveBeenCalled();
      expect(result).toEqual({ removedCount: 0 });
    });

    it("throws error when audit not found", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue(null);

      await expect(
        removeAssetsFromAudit({
          auditId: "nonexistent-audit",
          auditAssetIds: ["audit-asset-1"],
          organizationId: "org-1",
          userId: "user-1",
        })
      ).rejects.toThrow(ShelfError);
    });

    it("throws error when audit is not PENDING", async () => {
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-1",
        name: "Test Audit",
        status: "COMPLETED",
      });

      await expect(
        removeAssetsFromAudit({
          auditId: "audit-1",
          auditAssetIds: ["audit-asset-1"],
          organizationId: "org-1",
          userId: "user-1",
        })
      ).rejects.toThrow(ShelfError);
    });
  });

  describe("bulk archive", () => {
    describe("getAuditWhereInput", () => {
      it("excludes ARCHIVED by default when no params are provided", () => {
        const where = getAuditWhereInput({ organizationId: "org-1" });

        expect(where).toEqual({
          organizationId: "org-1",
          status: { notIn: [AuditStatus.ARCHIVED] },
        });
      });

      it("applies an explicit status when provided", () => {
        const where = getAuditWhereInput({
          organizationId: "org-1",
          currentSearchParams: "status=COMPLETED",
        });

        expect(where).toEqual({
          organizationId: "org-1",
          status: "COMPLETED",
        });
      });

      it("normalizes lowercase status values to uppercase", () => {
        const where = getAuditWhereInput({
          organizationId: "org-1",
          currentSearchParams: "status=completed",
        });

        expect(where.status).toBe("COMPLETED");
      });

      it("falls through to default when status=ALL", () => {
        const where = getAuditWhereInput({
          organizationId: "org-1",
          currentSearchParams: "status=ALL",
        });

        expect(where.status).toEqual({ notIn: [AuditStatus.ARCHIVED] });
      });

      it("falls back to default for an unknown status value", () => {
        const where = getAuditWhereInput({
          organizationId: "org-1",
          currentSearchParams: "status=garbage",
        });

        expect(where.status).toEqual({ notIn: [AuditStatus.ARCHIVED] });
      });

      it("applies a case-insensitive OR search for the `s` param", () => {
        const where = getAuditWhereInput({
          organizationId: "org-1",
          currentSearchParams: "s=camera",
        });

        expect(where.OR).toEqual([
          { name: { contains: "camera", mode: "insensitive" } },
          { description: { contains: "camera", mode: "insensitive" } },
        ]);
      });

      it("scopes to the user's assignments when assignedOnly with userId", () => {
        const where = getAuditWhereInput({
          organizationId: "org-1",
          userId: "user-1",
          assignedOnly: true,
        });

        expect(where.assignments).toEqual({ some: { userId: "user-1" } });
      });

      it("does not apply the assignments filter when assignedOnly is false", () => {
        const where = getAuditWhereInput({
          organizationId: "org-1",
          userId: "user-1",
          assignedOnly: false,
        });

        expect(where.assignments).toBeUndefined();
      });

      it("does not apply the assignments filter when userId is missing", () => {
        const where = getAuditWhereInput({
          organizationId: "org-1",
          assignedOnly: true,
        });

        expect(where.assignments).toBeUndefined();
      });
    });

    describe("bulkArchiveAudits", () => {
      const matchingAudits = [
        { id: "a1", status: AuditStatus.COMPLETED },
        { id: "a2", status: AuditStatus.CANCELLED },
      ];

      beforeEach(() => {
        vi.clearAllMocks();
        // why: re-install the $transaction behavior after clearAllMocks wipes it
        mockDb.$transaction.mockImplementation((cb: any) => cb(mockDb));
        // why: default selection is all-terminal so the happy path works without per-test setup
        mockDb.auditSession.findMany.mockResolvedValue(matchingAudits);
        // why: updateMany.count must match findMany length to satisfy the TOCTOU guard
        mockDb.auditSession.updateMany.mockResolvedValue({
          count: matchingAudits.length,
        });
        // why: note generation reads user display name; return a deterministic identity
        mockDb.user.findFirst.mockResolvedValue({
          firstName: "Jane",
          lastName: "Doe",
        });
        mockDb.auditNote.createMany.mockResolvedValue({
          count: matchingAudits.length,
        });
      });

      it("writes the audits' session rows on the shared lock budget", async () => {
        await bulkArchiveAudits({
          auditIds: ["a1", "a2"],
          organizationId: "org-1",
          userId: "user-1",
        });

        expect(mockDb.$transaction).toHaveBeenCalledWith(
          expect.any(Function),
          AUDIT_LOCK_TRANSACTION_OPTIONS
        );
      });

      it("archives explicit terminal audits and writes an activity note per audit", async () => {
        await bulkArchiveAudits({
          auditIds: ["a1", "a2"],
          organizationId: "org-1",
          userId: "user-1",
        });

        expect(mockDb.auditSession.updateMany).toHaveBeenCalledWith({
          where: {
            id: { in: ["a1", "a2"] },
            // Write is org-scoped as defense-in-depth
            organizationId: "org-1",
            status: {
              in: [AuditStatus.COMPLETED, AuditStatus.CANCELLED],
            },
          },
          data: { status: AuditStatus.ARCHIVED },
        });

        expect(mockDb.auditNote.createMany).toHaveBeenCalledWith({
          data: [
            {
              content: "@Jane-Doe archived the audit",
              type: "UPDATE",
              userId: "user-1",
              auditSessionId: "a1",
            },
            {
              content: "@Jane-Doe archived the audit",
              type: "UPDATE",
              userId: "user-1",
              auditSessionId: "a2",
            },
          ],
        });
      });

      it("rejects with ShelfError when no archivable audits are found", async () => {
        mockDb.auditSession.findMany.mockResolvedValue([]);

        await expect(
          bulkArchiveAudits({
            auditIds: ["a1"],
            organizationId: "org-1",
            userId: "user-1",
          })
        ).rejects.toThrow(/No archivable audits were found/);
      });

      it("rejects when any selected audit is not in a terminal state", async () => {
        mockDb.auditSession.findMany.mockResolvedValue([
          { id: "a1", status: AuditStatus.COMPLETED },
          { id: "a2", status: AuditStatus.PENDING },
        ]);

        await expect(
          bulkArchiveAudits({
            auditIds: ["a1", "a2"],
            organizationId: "org-1",
            userId: "user-1",
          })
        ).rejects.toThrow(/not in a completed or cancelled state/);
      });

      it("resolves selection from filters when ALL_SELECTED_KEY is present", async () => {
        await bulkArchiveAudits({
          auditIds: [ALL_SELECTED_KEY],
          currentSearchParams: "status=COMPLETED",
          organizationId: "org-1",
          userId: "user-1",
          assignedOnly: true,
        });

        const expectedWhere = getAuditWhereInput({
          organizationId: "org-1",
          currentSearchParams: "status=COMPLETED",
          userId: "user-1",
          assignedOnly: true,
        });

        expect(mockDb.auditSession.findMany.mock.calls[0][0].where).toEqual(
          expectedWhere
        );
      });

      it("rejects with 409 when updateMany.count does not match the pre-read", async () => {
        mockDb.auditSession.findMany.mockResolvedValue([
          { id: "a1", status: AuditStatus.COMPLETED },
          { id: "a2", status: AuditStatus.CANCELLED },
          { id: "a3", status: AuditStatus.COMPLETED },
        ]);
        mockDb.auditSession.updateMany.mockResolvedValue({ count: 2 });

        await expect(
          bulkArchiveAudits({
            auditIds: ["a1", "a2", "a3"],
            organizationId: "org-1",
            userId: "user-1",
          })
        ).rejects.toMatchObject({
          status: 409,
          message: expect.stringMatching(/status changed/),
        });
      });

      it("reads the user before opening the transaction", async () => {
        await bulkArchiveAudits({
          auditIds: ["a1", "a2"],
          organizationId: "org-1",
          userId: "user-1",
        });

        const userCallOrder = mockDb.user.findFirst.mock.invocationCallOrder[0];
        const transactionCallOrder =
          mockDb.$transaction.mock.invocationCallOrder[0];

        expect(userCallOrder).toBeLessThan(transactionCallOrder);
      });

      it("wraps unknown causes in a 500 ShelfError", async () => {
        mockDb.auditSession.findMany.mockRejectedValue(new Error("boom"));

        await expect(
          bulkArchiveAudits({
            auditIds: ["a1"],
            organizationId: "org-1",
            userId: "user-1",
          })
        ).rejects.toMatchObject({
          status: 500,
          message: expect.stringMatching(/Failed to bulk archive audits/),
        });
      });
    });
  });

  describe("delete", () => {
    describe("deleteAuditSession", () => {
      // Shared happy-path input — tests override individual fields as needed.
      const baseInput = {
        auditSessionId: "audit-1",
        organizationId: "org-1",
        userId: "user-1",
        expectedName: "Q4 Audit",
      };

      beforeEach(() => {
        vi.clearAllMocks();
        // why: default to an archived audit so happy-path tests don't need per-test findFirst setup
        mockDb.auditSession.findFirst.mockResolvedValue({
          id: "audit-1",
          status: AuditStatus.ARCHIVED,
          name: "Q4 Audit",
        });
        mockDb.auditImage.findMany.mockResolvedValue([]);
        mockDb.auditSession.deleteMany.mockResolvedValue({ count: 1 });
      });

      it("deletes an archived audit via deleteMany with an ARCHIVED guard", async () => {
        await deleteAuditSession(baseInput);

        expect(mockDb.auditSession.findFirst).toHaveBeenCalledWith({
          where: { id: "audit-1", organizationId: "org-1" },
          select: { id: true, status: true, name: true },
        });

        expect(mockDb.auditSession.deleteMany).toHaveBeenCalledWith({
          where: {
            id: "audit-1",
            organizationId: "org-1",
            status: AuditStatus.ARCHIVED,
          },
        });
      });

      it("accepts the confirmation after trim + NFC + case-insensitive compare", async () => {
        // DB name is NFC-composed "Résumé Q4"; user types a lowercase,
        // whitespace-padded, NFD-decomposed variant. All three get normalized
        // away before the compare.
        mockDb.auditSession.findFirst.mockResolvedValue({
          id: "audit-1",
          status: AuditStatus.ARCHIVED,
          name: "Résumé Q4".normalize("NFC"),
        });

        await expect(
          deleteAuditSession({
            ...baseInput,
            expectedName: "  résumé q4  ".normalize("NFD"),
          })
        ).resolves.toBeUndefined();

        expect(mockDb.auditSession.deleteMany).toHaveBeenCalled();
      });

      it("rejects with 400 when the confirmation doesn't match the audit name", async () => {
        await expect(
          deleteAuditSession({ ...baseInput, expectedName: "Wrong Name" })
        ).rejects.toMatchObject({
          status: 400,
          message: expect.stringMatching(/Confirmation did not match/),
        });

        expect(mockDb.auditSession.deleteMany).not.toHaveBeenCalled();
      });

      it("runs storage cleanup for each image AFTER the DB delete commits", async () => {
        mockDb.auditImage.findMany.mockResolvedValue([
          {
            id: "img-1",
            imageUrl: "https://s.example.com/i1.jpg",
            thumbnailUrl: "https://s.example.com/i1-thumb.jpg",
          },
          {
            id: "img-2",
            imageUrl: "https://s.example.com/i2.jpg",
            thumbnailUrl: null,
          },
        ]);

        // why: import inside the test so the mocked module is bound correctly
        const { removePublicFile } = await import("~/utils/storage.server");

        await deleteAuditSession(baseInput);

        expect(removePublicFile).toHaveBeenCalledWith({
          publicUrl: "https://s.example.com/i1.jpg",
        });
        expect(removePublicFile).toHaveBeenCalledWith({
          publicUrl: "https://s.example.com/i1-thumb.jpg",
        });
        expect(removePublicFile).toHaveBeenCalledWith({
          publicUrl: "https://s.example.com/i2.jpg",
        });
        // thumbnailUrl was null on img-2; only the main URL should be attempted
        expect(removePublicFile).toHaveBeenCalledTimes(3);

        // Ordering matters: the DB delete must have happened before the
        // first storage call. A zombie DB row pointing at deleted files is
        // strictly worse than a stale file pointing at a deleted row.
        const deleteOrder =
          mockDb.auditSession.deleteMany.mock.invocationCallOrder[0];
        const firstStorageOrder =
          vi.mocked(removePublicFile).mock.invocationCallOrder[0];
        expect(deleteOrder).toBeLessThan(firstStorageOrder);
      });

      it("swallows storage failures and still deletes the DB row", async () => {
        mockDb.auditImage.findMany.mockResolvedValue([
          {
            id: "img-1",
            imageUrl: "https://s.example.com/i1.jpg",
            thumbnailUrl: null,
          },
        ]);

        const { removePublicFile } = await import("~/utils/storage.server");
        vi.mocked(removePublicFile).mockRejectedValueOnce(new Error("s3 down"));

        await expect(deleteAuditSession(baseInput)).resolves.toBeUndefined();

        expect(mockDb.auditSession.deleteMany).toHaveBeenCalled();
      });

      it("rejects with 404 when the audit is not found", async () => {
        mockDb.auditSession.findFirst.mockResolvedValue(null);

        await expect(
          deleteAuditSession({ ...baseInput, auditSessionId: "missing" })
        ).rejects.toMatchObject({
          status: 404,
          message: expect.stringMatching(/Audit not found/),
        });

        expect(mockDb.auditSession.deleteMany).not.toHaveBeenCalled();
      });

      it.each([
        AuditStatus.PENDING,
        AuditStatus.ACTIVE,
        AuditStatus.COMPLETED,
        AuditStatus.CANCELLED,
      ])(
        "rejects with 409 when status is %s (not ARCHIVED)",
        async (status) => {
          mockDb.auditSession.findFirst.mockResolvedValue({
            id: "audit-1",
            status,
            name: "Q4 Audit",
          });

          await expect(deleteAuditSession(baseInput)).rejects.toMatchObject({
            status: 409,
            message: expect.stringMatching(
              /Only archived audits can be deleted/
            ),
          });

          expect(mockDb.auditSession.deleteMany).not.toHaveBeenCalled();
        }
      );

      it("rejects with 409 when the atomic deleteMany finds nothing (TOCTOU race)", async () => {
        mockDb.auditSession.deleteMany.mockResolvedValue({ count: 0 });

        await expect(deleteAuditSession(baseInput)).rejects.toMatchObject({
          status: 409,
          message: expect.stringMatching(/status may have changed/),
        });
      });

      it("does NOT touch storage when the guarded deleteMany finds nothing", async () => {
        // Regression guard: an earlier version cleaned storage BEFORE the
        // guarded DB delete, which orphaned files whenever a concurrent
        // status change turned the deleteMany into a no-op. Files now must
        // survive the race.
        mockDb.auditImage.findMany.mockResolvedValue([
          {
            id: "img-1",
            imageUrl: "https://s.example.com/i1.jpg",
            thumbnailUrl: "https://s.example.com/i1-thumb.jpg",
          },
        ]);
        mockDb.auditSession.deleteMany.mockResolvedValue({ count: 0 });

        const { removePublicFile } = await import("~/utils/storage.server");

        await expect(deleteAuditSession(baseInput)).rejects.toMatchObject({
          status: 409,
        });

        expect(removePublicFile).not.toHaveBeenCalled();
      });

      it("wraps unknown causes in a 500 ShelfError", async () => {
        mockDb.auditSession.findFirst.mockRejectedValue(new Error("boom"));

        await expect(deleteAuditSession(baseInput)).rejects.toMatchObject({
          status: 500,
          message: expect.stringMatching(/Failed to delete audit session/),
        });
      });
    });

    describe("bulkDeleteAudits", () => {
      const archivedAudits = [
        { id: "a1", status: AuditStatus.ARCHIVED },
        { id: "a2", status: AuditStatus.ARCHIVED },
      ];

      beforeEach(() => {
        vi.clearAllMocks();
        // why: re-install the $transaction behavior after clearAllMocks wipes it
        mockDb.$transaction.mockImplementation((cb: any) => cb(mockDb));
        mockDb.auditSession.findMany.mockResolvedValue(archivedAudits);
        mockDb.auditImage.findMany.mockResolvedValue([]);
        mockDb.auditSession.deleteMany.mockResolvedValue({
          count: archivedAudits.length,
        });
      });

      it("deletes the audits' session rows on the shared lock budget", async () => {
        await bulkDeleteAudits({
          auditIds: ["a1", "a2"],
          confirmation: "2",
          organizationId: "org-1",
          userId: "user-1",
        });

        expect(mockDb.$transaction).toHaveBeenCalledWith(
          expect.any(Function),
          AUDIT_LOCK_TRANSACTION_OPTIONS
        );
      });

      it("deletes archived audits narrowed by ARCHIVED status on the write", async () => {
        const result = await bulkDeleteAudits({
          auditIds: ["a1", "a2"],
          confirmation: "2",
          organizationId: "org-1",
          userId: "user-1",
        });

        expect(mockDb.auditSession.findMany).toHaveBeenCalledWith({
          where: {
            id: { in: ["a1", "a2"] },
            organizationId: "org-1",
            status: AuditStatus.ARCHIVED,
          },
          select: { id: true, status: true },
        });

        expect(mockDb.auditSession.deleteMany).toHaveBeenCalledWith({
          where: {
            id: { in: ["a1", "a2"] },
            organizationId: "org-1",
            status: AuditStatus.ARCHIVED,
          },
        });

        expect(result).toEqual({ count: 2 });
      });

      it("rejects with 400 when no archivable audits are found", async () => {
        mockDb.auditSession.findMany.mockResolvedValue([]);

        await expect(
          bulkDeleteAudits({
            auditIds: ["a1"],
            confirmation: "1",
            organizationId: "org-1",
            userId: "user-1",
          })
        ).rejects.toMatchObject({
          status: 400,
          message: expect.stringMatching(/No deletable audits were found/),
        });
      });

      it("rejects when the explicit selection includes non-archived audit ids", async () => {
        // Pre-read only returns the subset that's actually ARCHIVED — "a2"
        // is missing, which means the user selected something non-archived.
        mockDb.auditSession.findMany.mockResolvedValue([
          { id: "a1", status: AuditStatus.ARCHIVED },
        ]);

        await expect(
          bulkDeleteAudits({
            auditIds: ["a1", "a2"],
            confirmation: "2",
            organizationId: "org-1",
            userId: "user-1",
          })
        ).rejects.toMatchObject({
          status: 409,
          message: expect.stringMatching(/are not archived/),
        });

        expect(mockDb.auditSession.deleteMany).not.toHaveBeenCalled();
      });

      it.each([
        ["status=COMPLETED", "COMPLETED"],
        ["status=PENDING", "PENDING"],
        ["status=ALL", "ALL"],
        ["", undefined],
      ])(
        "rejects select-all (ALL_SELECTED_KEY) when params status=%s",
        async (params, _paramStatus) => {
          await expect(
            bulkDeleteAudits({
              auditIds: [ALL_SELECTED_KEY],
              currentSearchParams: params,
              organizationId: "org-1",
              userId: "user-1",
              confirmation: "2",
            })
          ).rejects.toMatchObject({
            status: 400,
            message: expect.stringMatching(
              /Select-all delete requires.*Archived/
            ),
          });

          // Must fail fast — before the findMany pre-read runs.
          expect(mockDb.auditSession.findMany).not.toHaveBeenCalled();
        }
      );

      it("accepts select-all when params explicitly narrow to ARCHIVED (case-insensitive)", async () => {
        await bulkDeleteAudits({
          auditIds: [ALL_SELECTED_KEY],
          currentSearchParams: "status=archived",
          organizationId: "org-1",
          userId: "user-1",
          // The two archived audits the pre-read resolves to.
          confirmation: "2",
        });

        const whereArg = mockDb.auditSession.findMany.mock.calls[0][0].where;
        // Force-narrow to ARCHIVED must survive even when the caller sends
        // lowercase, and the org scope is always present.
        expect(whereArg.status).toBe(AuditStatus.ARCHIVED);
        expect(whereArg.organizationId).toBe("org-1");
        // PermissionAction.delete is ADMIN/OWNER-only, so assignments-based
        // scoping has no place here — guard against re-introduction.
        expect(whereArg.assignments).toBeUndefined();
      });

      it("refuses a select-all whose typed count is not what it resolves to", async () => {
        await expect(
          bulkDeleteAudits({
            auditIds: [ALL_SELECTED_KEY],
            currentSearchParams: "status=ARCHIVED",
            organizationId: "org-1",
            userId: "user-1",
            confirmation: "1",
          })
        ).rejects.toMatchObject({
          status: 400,
          additionalData: { expectedConfirmation: 2 },
        });

        expect(mockDb.auditSession.deleteMany).not.toHaveBeenCalled();
      });

      it("refuses an explicit selection posted without the typed count", async () => {
        await expect(
          bulkDeleteAudits({
            auditIds: ["a1", "a2"],
            organizationId: "org-1",
            userId: "user-1",
            confirmation: undefined,
          })
        ).rejects.toMatchObject({ status: 400 });

        expect(mockDb.auditSession.deleteMany).not.toHaveBeenCalled();
      });

      it("calls removePublicFile for every image AFTER the DB transaction commits", async () => {
        mockDb.auditImage.findMany.mockResolvedValue([
          {
            id: "img-1",
            imageUrl: "https://s.example.com/a1.jpg",
            thumbnailUrl: null,
          },
          {
            id: "img-2",
            imageUrl: "https://s.example.com/a2.jpg",
            thumbnailUrl: "https://s.example.com/a2-thumb.jpg",
          },
        ]);

        const { removePublicFile } = await import("~/utils/storage.server");

        await bulkDeleteAudits({
          auditIds: ["a1", "a2"],
          confirmation: "2",
          organizationId: "org-1",
          userId: "user-1",
        });

        expect(removePublicFile).toHaveBeenCalledTimes(3);

        // Cleanup must happen after the $transaction has resolved — never
        // before, and never during a rollback.
        const txOrder = mockDb.$transaction.mock.invocationCallOrder[0];
        const firstStorageOrder =
          vi.mocked(removePublicFile).mock.invocationCallOrder[0];
        expect(txOrder).toBeLessThan(firstStorageOrder);
      });

      it("rolls back and skips storage cleanup when deleteMany count mismatches pre-read", async () => {
        // Three archived audits found in pre-read...
        mockDb.auditSession.findMany.mockResolvedValue([
          { id: "a1", status: AuditStatus.ARCHIVED },
          { id: "a2", status: AuditStatus.ARCHIVED },
          { id: "a3", status: AuditStatus.ARCHIVED },
        ]);
        // ...but by the time deleteMany runs, one slipped out of ARCHIVED.
        mockDb.auditSession.deleteMany.mockResolvedValue({ count: 2 });
        mockDb.auditImage.findMany.mockResolvedValue([
          {
            id: "img-1",
            imageUrl: "https://s.example.com/a1.jpg",
            thumbnailUrl: null,
          },
        ]);

        const { removePublicFile } = await import("~/utils/storage.server");

        await expect(
          bulkDeleteAudits({
            auditIds: ["a1", "a2", "a3"],
            confirmation: "3",
            organizationId: "org-1",
            userId: "user-1",
          })
        ).rejects.toMatchObject({
          status: 409,
          message: expect.stringMatching(/status changed/),
        });

        // Transaction threw — no storage side-effect is allowed.
        expect(removePublicFile).not.toHaveBeenCalled();
      });

      it("wraps unknown causes in a 500 ShelfError", async () => {
        mockDb.auditSession.findMany.mockRejectedValue(new Error("boom"));

        await expect(
          bulkDeleteAudits({
            auditIds: ["a1"],
            confirmation: "1",
            organizationId: "org-1",
            userId: "user-1",
          })
        ).rejects.toMatchObject({
          status: 500,
          message: expect.stringMatching(/Failed to bulk delete audits/),
        });
      });
    });
  });

  describe("duplicateAuditSession", () => {
    const baseInput = {
      auditSessionId: "audit-original",
      organizationId: "org-1",
      userId: "user-duplicator",
    };

    const originalAudit = {
      id: "audit-original",
      name: "Hull PC Bank Audit",
      description: "Quarterly check",
      organizationId: "org-1",
      createdById: "user-1",
      status: AuditStatus.COMPLETED,
      scopeMeta: { contextType: "tag", contextName: "Canary PCs" },
      targetId: null,
      // Prisma's `where: { expected: true }` filter is applied at query time;
      // the mock returns only the expected rows the service is meant to see.
      assets: [
        { assetId: "asset-1" },
        { assetId: "asset-2" },
        { assetId: "asset-3" },
      ],
      assignments: [] as Array<{ userId: string }>,
    };

    beforeEach(() => {
      // Match the clearAllMocks pattern every other nested suite uses, so
      // mock state can't leak in either direction. clearAllMocks resets
      // call history; mockResolvedValue assignments below re-establish what
      // each test relies on.
      vi.clearAllMocks();

      // duplicateAuditSession reads the original via findFirst; the nested
      // createAuditSession re-fetches the NEW session via the same org-scoped
      // findFirst (was findUnique). Discriminate by where.id so per-test
      // mockResolvedValueOnce overrides on the original lookup still work,
      // while the create re-fetch ("audit-copy") always returns the copy.
      const copySession = {
        id: "audit-copy",
        name: `${originalAudit.name} (Copy)`,
        description: originalAudit.description,
        organizationId: "org-1",
        createdById: baseInput.userId,
        expectedAssetCount: 3,
        foundAssetCount: 0,
        missingAssetCount: 3,
        unexpectedAssetCount: 0,
        status: AuditStatus.PENDING,
        scopeMeta: originalAudit.scopeMeta,
        targetId: null,
        startedAt: null,
        completedAt: null,
        cancelledAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        assignments: [],
      };
      mockDb.auditSession.findFirst.mockImplementation((args: any) =>
        Promise.resolve(
          args?.where?.id === "audit-copy" ? copySession : originalAudit
        )
      );

      // Default: all assets still exist.
      mockDb.asset.findMany.mockResolvedValue([
        { id: "asset-1", title: "PC #1" },
        { id: "asset-2", title: "PC #2" },
        { id: "asset-3", title: "PC #3" },
      ]);

      // createAuditSession internals (called by duplicateAuditSession).
      mockDb.auditSession.create.mockResolvedValue({
        id: "audit-copy",
        name: `${originalAudit.name} (Copy)`,
        description: originalAudit.description,
        organizationId: "org-1",
        createdById: baseInput.userId,
        expectedAssetCount: 3,
        foundAssetCount: 0,
        missingAssetCount: 3,
        unexpectedAssetCount: 0,
        startedAt: null,
        completedAt: null,
        cancelledAt: null,
        status: AuditStatus.PENDING,
        scopeMeta: originalAudit.scopeMeta,
        targetId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      mockDb.auditSession.findUnique.mockResolvedValue({
        id: "audit-copy",
        name: `${originalAudit.name} (Copy)`,
        description: originalAudit.description,
        organizationId: "org-1",
        createdById: baseInput.userId,
        expectedAssetCount: 3,
        foundAssetCount: 0,
        missingAssetCount: 3,
        unexpectedAssetCount: 0,
        status: AuditStatus.PENDING,
        scopeMeta: originalAudit.scopeMeta,
        targetId: null,
        startedAt: null,
        completedAt: null,
        cancelledAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        assignments: [],
      });
      mockDb.auditAsset.createMany.mockResolvedValue({ count: 3 });
      // The new audit holds no rows when its chunk checks for duplicates (a
      // read by `assetId`); the read after the writes returns what was made.
      mockDb.auditAsset.findMany.mockImplementation(
        ({ where }: { where: { assetId?: unknown } }) =>
          Promise.resolve(
            where.assetId
              ? []
              : [
                  { id: "aa-1", assetId: "asset-1" },
                  { id: "aa-2", assetId: "asset-2" },
                  { id: "aa-3", assetId: "asset-3" },
                ]
          )
      );
    });

    it("creates a (Copy) audit and reports zero dropped assets when all assets still exist", async () => {
      const result = await duplicateAuditSession(baseInput);

      // The include must filter to expected:true so unexpected scan rows
      // don't get promoted into the duplicate's scope.
      expect(mockDb.auditSession.findFirst).toHaveBeenCalledWith({
        where: { id: "audit-original", organizationId: "org-1" },
        include: {
          assets: { where: { expected: true }, select: { assetId: true } },
          assignments: { select: { userId: true } },
        },
      });

      // The validateExistingAssetIds query — drives dropped-asset counting.
      expect(mockDb.asset.findMany).toHaveBeenCalledWith({
        where: {
          id: { in: ["asset-1", "asset-2", "asset-3"] },
          organizationId: "org-1",
        },
        select: { id: true },
      });

      // createAuditSession received the (Copy) name and scopeMeta as-is.
      expect(mockDb.auditSession.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          name: "Hull PC Bank Audit (Copy)",
          description: "Quarterly check",
          organizationId: "org-1",
          createdById: baseInput.userId,
          scopeMeta: originalAudit.scopeMeta,
        }),
      });

      // The due date must NOT carry over (PRD); an unassigned source stays
      // unassigned.
      const createCall = mockDb.auditSession.create.mock.calls[0][0];
      expect(createCall.data.dueDate).toBeUndefined();
      expect(mockDb.auditAssignment.createMany).not.toHaveBeenCalled();

      expect(result).toEqual({
        newSession: expect.objectContaining({ id: "audit-copy" }),
        droppedAssetCount: 0,
        originalAssetCount: 3,
        carriedOverAssigneeIds: [],
      });
    });

    it("carries the team over, minus anyone who has left the workspace", async () => {
      mockDb.auditSession.findFirst.mockImplementation(
        ({ where }: { where: { id: string } }) =>
          Promise.resolve(
            where.id === "audit-original"
              ? {
                  ...originalAudit,
                  assignments: [{ userId: "user-2" }, { userId: "user-gone" }],
                }
              : {
                  id: "audit-copy",
                  name: "Hull PC Bank Audit (Copy)",
                  // The rows the create wrote, which the result reports.
                  assignments: [
                    { auditSessionId: "audit-copy", userId: "user-2" },
                  ],
                }
          )
      );
      // user-gone is not a member of org-1.
      mockDb.userOrganization.findMany.mockResolvedValueOnce([
        { userId: "user-2" },
      ]);

      const result = await duplicateAuditSession(baseInput);

      // One membership read, inside the create transaction (mockDb is the
      // transaction client): a departed member is dropped, not refused.
      expect(mockDb.userOrganization.findMany).toHaveBeenCalledTimes(1);
      expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
      // The mock runs the callback against mockDb, so only the call order
      // tells a read inside the transaction from one before it.
      const [transactionOrder] = mockDb.$transaction.mock.invocationCallOrder;
      expect(
        mockDb.userOrganization.findMany.mock.invocationCallOrder[0]
      ).toBeGreaterThan(transactionOrder);
      expect(mockDb.userOrganization.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: "org-1",
          userId: { in: ["user-2", "user-gone"] },
        },
        select: { userId: true },
      });
      expect(recordEvents).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            action: "AUDIT_ASSIGNEE_ADDED",
            auditSessionId: "audit-copy",
            actorUserId: baseInput.userId,
            targetUserId: "user-2",
          }),
        ],
        mockDb
      );
      expect(mockDb.auditAssignment.createMany).toHaveBeenCalledWith({
        data: [
          { auditSessionId: "audit-copy", userId: "user-2", role: undefined },
        ],
        skipDuplicates: true,
      });
      expect(result.carriedOverAssigneeIds).toEqual(["user-2"]);
    });

    it("succeeds with a non-zero droppedAssetCount when some assets no longer exist", async () => {
      // Only 2 of 3 assets still exist in the org.
      mockDb.asset.findMany.mockResolvedValueOnce([
        { id: "asset-1", title: "PC #1" },
        { id: "asset-2", title: "PC #2" },
      ]);
      // createAuditSession's own asset existence check — must match the
      // filtered list it's called with.
      mockDb.asset.findMany.mockResolvedValueOnce([
        { id: "asset-1", title: "PC #1" },
        { id: "asset-2", title: "PC #2" },
      ]);

      const result = await duplicateAuditSession(baseInput);

      expect(result.droppedAssetCount).toBe(1);
      expect(result.originalAssetCount).toBe(3);
      expect(result.newSession).toMatchObject({ id: "audit-copy" });
    });

    it("throws a 400 ShelfError when no original assets remain", async () => {
      mockDb.asset.findMany.mockResolvedValueOnce([]);

      await expect(duplicateAuditSession(baseInput)).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(/None of the original assets/),
      });

      // Must not have attempted to create anything.
      expect(mockDb.auditSession.create).not.toHaveBeenCalled();
    });

    it("throws a 404 ShelfError when the source audit is not found", async () => {
      mockDb.auditSession.findFirst.mockResolvedValueOnce(null);

      await expect(duplicateAuditSession(baseInput)).rejects.toMatchObject({
        status: 404,
        message: expect.stringMatching(/Audit not found/),
      });

      expect(mockDb.auditSession.create).not.toHaveBeenCalled();
    });

    it("preserves scopeMeta as-is even when it is null", async () => {
      mockDb.auditSession.findFirst.mockResolvedValueOnce({
        ...originalAudit,
        scopeMeta: null,
      });

      await duplicateAuditSession(baseInput);

      expect(mockDb.auditSession.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ scopeMeta: undefined }),
      });
    });

    it("wraps unknown causes in a 500 ShelfError", async () => {
      mockDb.auditSession.findFirst.mockRejectedValueOnce(
        new Error("DB exploded")
      );

      await expect(duplicateAuditSession(baseInput)).rejects.toMatchObject({
        status: 500,
        message: expect.stringMatching(/Something went wrong/),
      });
    });

    it.each([
      ["PENDING", AuditStatus.PENDING],
      ["ACTIVE", AuditStatus.ACTIVE],
    ])(
      "rejects duplication of a %s audit with a 400 (server-side guard)",
      async (_label, status) => {
        mockDb.auditSession.findFirst.mockResolvedValueOnce({
          ...originalAudit,
          status,
        });

        await expect(duplicateAuditSession(baseInput)).rejects.toMatchObject({
          status: 400,
          message: expect.stringMatching(
            /completed, cancelled, or archived audits can be duplicated/
          ),
        });

        expect(mockDb.auditSession.create).not.toHaveBeenCalled();
      }
    );

    it.each([
      ["COMPLETED", AuditStatus.COMPLETED],
      ["CANCELLED", AuditStatus.CANCELLED],
      ["ARCHIVED", AuditStatus.ARCHIVED],
    ])("allows duplication of a %s audit", async (_label, status) => {
      mockDb.auditSession.findFirst.mockResolvedValueOnce({
        ...originalAudit,
        status,
      });

      await expect(duplicateAuditSession(baseInput)).resolves.toMatchObject({
        newSession: expect.objectContaining({ id: "audit-copy" }),
      });
    });
  });

  describe("cancelAuditSession permission", () => {
    const auditSessionId = "audit-1";
    const organizationId = "org-1";
    const creatorId = "user-creator";
    const adminId = "user-admin";
    const stranger = "user-stranger";
    const hints = {
      timeZone: "UTC",
      hourFormat: "24",
      locale: "en-US",
    } as unknown as Parameters<typeof cancelAuditSession>[0]["hints"];

    const baseAudit = {
      id: auditSessionId,
      name: "Floor 2 PC Audit",
      organizationId,
      createdById: creatorId,
      status: AuditStatus.PENDING,
      activeSchedulerReference: null,
      createdBy: {
        email: "creator@example.com",
        firstName: "Created",
        lastName: "By",
        displayName: "Created By",
      },
      organization: { owner: { email: "owner@example.com" } },
      assignments: [],
      _count: { assets: 5 },
    };

    beforeEach(() => {
      // Default: audit exists, has no scheduler ref so cancelAuditReminders no-ops.
      mockDb.auditSession.findUnique.mockResolvedValue(baseAudit);
      // Atomic transition succeeds (count: 1) and the post-update re-fetch
      // returns the cancelled row.
      mockDb.auditSession.updateMany.mockResolvedValue({ count: 1 });
      // cancelAuditSession re-fetches the cancelled row via org-scoped
      // findFirstOrThrow (was findUniqueOrThrow); stub both.
      const cancelledRow = {
        ...baseAudit,
        status: AuditStatus.CANCELLED,
        cancelledAt: new Date(),
      };
      mockDb.auditSession.findUniqueOrThrow.mockResolvedValue(cancelledRow);
      mockDb.auditSession.findFirstOrThrow.mockResolvedValue(cancelledRow);
      mockDb.user.findFirst.mockResolvedValue({
        firstName: "Acting",
        lastName: "User",
        displayName: null,
      });
      mockDb.auditNote.create.mockResolvedValue({ id: "note-1" });
    });

    it("lets the creator cancel their own audit (legacy behavior)", async () => {
      await expect(
        cancelAuditSession({
          auditSessionId,
          organizationId,
          userId: creatorId,
          canManageOthers: false,
          hints,
        })
      ).resolves.toMatchObject({ status: AuditStatus.CANCELLED });

      // Atomic transition: status guard prevents overwriting a row that
      // raced into a terminal state between the read-check and the write.
      expect(mockDb.auditSession.updateMany).toHaveBeenCalledWith({
        where: {
          id: auditSessionId,
          organizationId,
          status: {
            notIn: [
              AuditStatus.COMPLETED,
              AuditStatus.CANCELLED,
              AuditStatus.ARCHIVED,
            ],
          },
        },
        data: { status: AuditStatus.CANCELLED, cancelledAt: expect.any(Date) },
      });
    });

    it("lets an admin/owner cancel an audit they did not create", async () => {
      await expect(
        cancelAuditSession({
          auditSessionId,
          organizationId,
          userId: adminId,
          canManageOthers: true,
          hints,
        })
      ).resolves.toMatchObject({ status: AuditStatus.CANCELLED });
    });

    it("rejects a non-creator non-admin with 403", async () => {
      await expect(
        cancelAuditSession({
          auditSessionId,
          organizationId,
          userId: stranger,
          canManageOthers: false,
          hints,
        })
      ).rejects.toMatchObject({
        status: 403,
        message: expect.stringMatching(/creator or a workspace admin/),
      });

      expect(mockDb.auditSession.updateMany).not.toHaveBeenCalled();
    });

    it("still rejects when the audit is already COMPLETED, even for an admin", async () => {
      mockDb.auditSession.findUnique.mockResolvedValueOnce({
        ...baseAudit,
        status: AuditStatus.COMPLETED,
      });

      await expect(
        cancelAuditSession({
          auditSessionId,
          organizationId,
          userId: adminId,
          canManageOthers: true,
          hints,
        })
      ).rejects.toMatchObject({ status: 400 });
    });

    it("attributes the cancellation email to the actual canceller, not the creator", async () => {
      await cancelAuditSession({
        auditSessionId,
        organizationId,
        userId: adminId,
        canManageOthers: true,
        hints,
      });

      expect(sendAuditCancelledEmails).toHaveBeenCalledWith(
        expect.objectContaining({ cancelledByName: "Acting User" })
      );
    });

    it("notifies the creator when an admin cancels their audit", async () => {
      // Audit has one assignee (other than the admin or creator) so we can
      // assert both the assignee and the creator end up in the notify list.
      const assigneeUser = {
        email: "assignee@example.com",
        firstName: "Assigned",
        lastName: "Person",
        displayName: null,
      };
      mockDb.auditSession.findUnique.mockResolvedValueOnce({
        ...baseAudit,
        assignments: [{ userId: "user-assignee", user: assigneeUser }],
      });

      await cancelAuditSession({
        auditSessionId,
        organizationId,
        userId: adminId,
        canManageOthers: true,
        hints,
      });

      const call = (
        sendAuditCancelledEmails as unknown as ReturnType<typeof vi.fn>
      ).mock.calls.at(-1)?.[0];
      const recipientIds = call.assigneesToNotify.map(
        (a: { userId: string }) => a.userId
      );

      expect(recipientIds).toContain("user-assignee");
      expect(recipientIds).toContain(creatorId);
      expect(recipientIds).not.toContain(adminId);
    });

    it("does not double-notify the creator when they are also an assignee", async () => {
      const creatorAsAssignee = {
        email: "creator@example.com",
        firstName: "Created",
        lastName: "By",
        displayName: "Created By",
      };
      mockDb.auditSession.findUnique.mockResolvedValueOnce({
        ...baseAudit,
        assignments: [{ userId: creatorId, user: creatorAsAssignee }],
      });

      await cancelAuditSession({
        auditSessionId,
        organizationId,
        userId: adminId,
        canManageOthers: true,
        hints,
      });

      const call = (
        sendAuditCancelledEmails as unknown as ReturnType<typeof vi.fn>
      ).mock.calls.at(-1)?.[0];
      const creatorEntries = call.assigneesToNotify.filter(
        (a: { userId: string }) => a.userId === creatorId
      );

      expect(creatorEntries).toHaveLength(1);
    });

    it("does not notify the creator when the creator cancels their own audit", async () => {
      await cancelAuditSession({
        auditSessionId,
        organizationId,
        userId: creatorId,
        canManageOthers: false,
        hints,
      });

      const call = (
        sendAuditCancelledEmails as unknown as ReturnType<typeof vi.fn>
      ).mock.calls.at(-1)?.[0];
      const recipientIds = call.assigneesToNotify.map(
        (a: { userId: string }) => a.userId
      );

      expect(recipientIds).not.toContain(creatorId);
    });

    it("throws 409 when a concurrent transition wins the race (transition.count === 0)", async () => {
      // Simulate: status read passed (PENDING), but between then and the
      // updateMany call, another request flipped the audit to COMPLETED.
      // The atomic where-clause guard refuses to overwrite, count returns 0.
      mockDb.auditSession.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        cancelAuditSession({
          auditSessionId,
          organizationId,
          userId: creatorId,
          canManageOthers: false,
          hints,
        })
      ).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(/Audit status changed/),
      });

      // Side effects must not fire on a failed transition.
      expect(mockDb.auditNote.create).not.toHaveBeenCalled();
      expect(sendAuditCancelledEmails).not.toHaveBeenCalled();
    });

    it("falls back to 'a workspace admin' when an admin with no resolvable name cancels", async () => {
      mockDb.user.findFirst.mockResolvedValueOnce({
        firstName: null,
        lastName: null,
        displayName: null,
      });

      await cancelAuditSession({
        auditSessionId,
        organizationId,
        userId: adminId,
        canManageOthers: true,
        hints,
      });

      expect(sendAuditCancelledEmails).toHaveBeenCalledWith(
        expect.objectContaining({ cancelledByName: "a workspace admin" })
      );
    });

    it("falls back to 'the audit creator' when the creator has no resolvable name", async () => {
      mockDb.user.findFirst.mockResolvedValueOnce({
        firstName: null,
        lastName: null,
        displayName: null,
      });

      await cancelAuditSession({
        auditSessionId,
        organizationId,
        userId: creatorId,
        canManageOthers: false,
        hints,
      });

      expect(sendAuditCancelledEmails).toHaveBeenCalledWith(
        expect.objectContaining({ cancelledByName: "the audit creator" })
      );
    });
  });

  describe("getAuditsForOrganization", () => {
    // why: the shared `mockDb` above declares `auditSession.count` as a
    // `vi.fn()` returning `unknown` — that's enough for vi.mocked to
    // surface it as a typed mock here without resorting to `as any`,
    // which silenced the very type signal these tests should provide.
    const mockDb = vi.mocked(db, true);

    beforeEach(() => {
      mockDb.auditSession.findMany.mockResolvedValue([]);
      mockDb.auditSession.count.mockResolvedValue(0);
    });

    it("scopes to the caller's assignments when assignedToUserId is set (admin opt-in)", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        userId: "admin-user",
        assignedOnly: false,
        assignedToUserId: "admin-user",
      });

      const findManyArgs = mockDb.auditSession.findMany.mock.calls[0]?.[0];
      expect(findManyArgs).toBeDefined();
      if (!findManyArgs) return;
      expect(findManyArgs.where).toMatchObject({
        organizationId: "org-1",
        assignments: { some: { userId: "admin-user" } },
      });
    });

    it("does NOT scope to assignments for admin/owner when assignedToUserId is null", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        userId: "admin-user",
        assignedOnly: false,
        assignedToUserId: null,
      });

      const findManyArgs = mockDb.auditSession.findMany.mock.calls[0]?.[0];
      expect(findManyArgs).toBeDefined();
      if (!findManyArgs) return;
      // why: the toggle is OFF — admin/owner sees all audits, not just theirs.
      expect(findManyArgs.where).toBeDefined();
      expect(findManyArgs.where!.assignments).toBeUndefined();
    });

    it("auto-scopes for BASE/SELF_SERVICE even when assignedToUserId is unset", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        userId: "base-user",
        assignedOnly: true,
      });

      const findManyArgs = mockDb.auditSession.findMany.mock.calls[0]?.[0];
      expect(findManyArgs).toBeDefined();
      if (!findManyArgs) return;
      expect(findManyArgs.where).toBeDefined();
      expect(findManyArgs.where!.assignments).toEqual({
        some: { userId: "base-user" },
      });
    });

    it("throws when assignedOnly is true but userId is missing", async () => {
      // why: silently falling back to assignedToUserId (or null) when a
      // caller signals role-scoping but forgets the userId would leak
      // the whole org list to a BASE/SELF_SERVICE user. The guard fails
      // loud so the bug surfaces in dev/tests, not in customers' hands.
      await expect(
        getAuditsForOrganization({
          organizationId: "org-1",
          assignedOnly: true,
          // userId intentionally omitted
        })
      ).rejects.toThrow(/Missing user context/);
      expect(mockDb.auditSession.findMany).not.toHaveBeenCalled();
    });

    it("applies (dueDate asc nulls last, createdAt desc) when prioritizeDeadlines is true", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        prioritizeDeadlines: true,
      });

      const findManyArgs = mockDb.auditSession.findMany.mock.calls[0]?.[0];
      expect(findManyArgs).toBeDefined();
      if (!findManyArgs) return;
      expect(findManyArgs.orderBy).toEqual([
        { dueDate: { sort: "asc", nulls: "last" } },
        { createdAt: "desc" },
        { id: "asc" },
      ]);
    });

    it("breaks ties on the chosen column by id, so offset pages never repeat or skip", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        orderBy: "dueDate",
        orderDirection: "asc",
      });

      // Audits sharing a due date stay in one order across pages.
      expect(mockDb.auditSession.findMany.mock.calls[0]?.[0]?.orderBy).toEqual([
        { dueDate: "asc" },
        { id: "asc" },
      ]);
    });

    it("falls back to the creation date for a column outside the sort options", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        orderBy: "activeSchedulerReference",
        orderDirection: "asc",
      });

      // An unknown column from the URL sorts the default way instead of
      // reaching Prisma, where it would fail the request.
      expect(mockDb.auditSession.findMany.mock.calls[0]?.[0]?.orderBy).toEqual([
        { createdAt: "asc" },
        { id: "asc" },
      ]);
    });

    it("sorts descending for any direction other than asc", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        orderBy: "name",
        orderDirection: "sideways" as never,
      });

      expect(mockDb.auditSession.findMany.mock.calls[0]?.[0]?.orderBy).toEqual([
        { name: "desc" },
        { id: "asc" },
      ]);
    });

    it("filters a list of statuses in the database and counts the same rows", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        status: [AuditStatus.PENDING, AuditStatus.ACTIVE],
        page: 2,
        perPage: 20,
      });

      const findManyArgs = mockDb.auditSession.findMany.mock.calls[0]?.[0];
      const countArgs = mockDb.auditSession.count.mock.calls[0]?.[0];
      expect(findManyArgs?.where?.status).toEqual({
        in: [AuditStatus.PENDING, AuditStatus.ACTIVE],
      });
      expect(findManyArgs).toMatchObject({ skip: 20, take: 20 });
      expect(countArgs?.where).toEqual(findManyArgs?.where);
    });

    it("treats an empty status list like no status (archived hidden)", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        status: [],
      });

      const findManyArgs = mockDb.auditSession.findMany.mock.calls[0]?.[0];
      expect(findManyArgs?.where?.status).toEqual({
        notIn: [AuditStatus.ARCHIVED],
      });
    });

    it("keeps a listed ARCHIVED status instead of hiding archived audits", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        status: [AuditStatus.PENDING, AuditStatus.ARCHIVED],
      });

      const findManyArgs = mockDb.auditSession.findMany.mock.calls[0]?.[0];
      expect(findManyArgs?.where?.status).toEqual({
        in: [AuditStatus.PENDING, AuditStatus.ARCHIVED],
      });
    });

    it("filters a one-item status list by plain equality", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        status: [AuditStatus.ACTIVE],
      });

      const findManyArgs = mockDb.auditSession.findMany.mock.calls[0]?.[0];
      expect(findManyArgs?.where?.status).toBe(AuditStatus.ACTIVE);
    });

    it("filters to audits containing the asset when assetId is set", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        assetId: "asset-1",
      });

      const findManyArgs = mockDb.auditSession.findMany.mock.calls[0]?.[0];
      expect(findManyArgs?.where).toMatchObject({
        assets: { some: { assetId: "asset-1" } },
      });
    });

    it("leaves status unset when includeArchived is true and no status is given", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        includeArchived: true,
      });

      const findManyArgs = mockDb.auditSession.findMany.mock.calls[0]?.[0];
      expect(findManyArgs?.where?.status).toBeUndefined();
    });

    it("hides ARCHIVED audits by default", async () => {
      await getAuditsForOrganization({ organizationId: "org-1" });

      const findManyArgs = mockDb.auditSession.findMany.mock.calls[0]?.[0];
      expect(findManyArgs?.where?.status).toEqual({ notIn: ["ARCHIVED"] });
    });

    it("keeps an explicit status even when includeArchived is true", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        status: "ACTIVE",
        includeArchived: true,
      });

      const findManyArgs = mockDb.auditSession.findMany.mock.calls[0]?.[0];
      expect(findManyArgs?.where?.status).toBe("ACTIVE");
    });

    it("sorts by the chosen column, then id, when prioritizeDeadlines is false", async () => {
      await getAuditsForOrganization({
        organizationId: "org-1",
        orderBy: "createdAt",
        orderDirection: "desc",
      });

      const findManyArgs = mockDb.auditSession.findMany.mock.calls[0]?.[0];
      expect(findManyArgs).toBeDefined();
      if (!findManyArgs) return;
      expect(findManyArgs.orderBy).toEqual([
        { createdAt: "desc" },
        { id: "asc" },
      ]);
    });
  });

  describe("recordAuditScan asset guard", () => {
    const scanInput = {
      auditSessionId: "audit-1",
      qrId: "qr-1",
      assetId: "asset-1",
      isExpected: true,
      userId: "user-1",
      organizationId: "org-1",
    };

    beforeEach(() => {
      // Valid, org-owned, non-archived session; no prior scan recorded.
      mockDb.auditSession.findFirst.mockResolvedValue({
        id: "audit-1",
        organizationId: "org-1",
        status: AuditStatus.ACTIVE,
        foundAssetCount: 0,
        unexpectedAssetCount: 0,
        missingAssetCount: 0,
      });
      mockDb.auditScan.findFirst.mockResolvedValue(null);
      mockDb.user.findUnique.mockResolvedValue({
        id: "user-1",
        firstName: "Scan",
        lastName: "User",
        displayName: "Scan User",
      });
    });

    it("returns a non-captured 404 when the scanned asset does not exist", async () => {
      mockDb.asset.findUnique.mockResolvedValue(null);

      await expect(recordAuditScan(scanInput)).rejects.toMatchObject({
        // The phone reads this exact text as "the asset is gone".
        message: AUDIT_SCAN_ASSET_NOT_FOUND_MESSAGE,
        status: 404,
        shouldBeCaptured: false,
      });
      // The FK-violating create must never be reached.
      expect(mockDb.auditScan.create).not.toHaveBeenCalled();
    });

    it("returns a non-captured 404 when the asset belongs to another org", async () => {
      mockDb.asset.findUnique.mockResolvedValue({
        id: "asset-1",
        title: "Cross-org camera",
        organizationId: "org-2",
      });

      await expect(recordAuditScan(scanInput)).rejects.toMatchObject({
        // The phone reads this exact text as "the asset is gone".
        message: AUDIT_SCAN_ASSET_NOT_FOUND_MESSAGE,
        status: 404,
        shouldBeCaptured: false,
      });
      expect(mockDb.auditScan.create).not.toHaveBeenCalled();
    });

    it("validates the asset before the duplicate-scan short-circuit", async () => {
      // A stale AuditScan row exists for a now-cross-org asset (legacy data
      // from the previously unguarded path). The org guard must win over the
      // duplicate-scan early return so the retry cannot report success.
      mockDb.asset.findUnique.mockResolvedValue({
        id: "asset-1",
        title: "Cross-org camera",
        organizationId: "org-2",
      });
      mockDb.auditScan.findFirst.mockResolvedValue({
        id: "stale-scan-1",
        auditAssetId: "stale-audit-asset-1",
      });

      await expect(recordAuditScan(scanInput)).rejects.toMatchObject({
        // The phone reads this exact text as "the asset is gone".
        message: AUDIT_SCAN_ASSET_NOT_FOUND_MESSAGE,
        status: 404,
        shouldBeCaptured: false,
      });
    });

    it("refuses the scan when the audit was archived before the lock was granted", async () => {
      mockDb.asset.findUnique.mockResolvedValue({
        id: "asset-1",
        title: "Valid camera",
        organizationId: "org-1",
      });
      // The pre-transaction read saw ACTIVE (beforeEach); the session row lock
      // returns the status committed since, ARCHIVED.
      mockDb.$queryRaw.mockImplementation((strings: TemplateStringsArray) =>
        Promise.resolve(
          strings.join("").includes('FROM "AuditSession"')
            ? [{ id: "audit-1", status: AuditStatus.ARCHIVED }]
            : []
        )
      );

      await expect(recordAuditScan(scanInput)).rejects.toMatchObject({
        message: "Archived audits are read-only.",
      });
      expect(mockDb.auditScan.create).not.toHaveBeenCalled();
      expect(mockDb.auditAsset.updateMany).not.toHaveBeenCalled();
    });

    it.each([AuditStatus.COMPLETED, AuditStatus.CANCELLED])(
      "refuses a scan that waited on the audit becoming %s, writing nothing",
      async (closedStatus) => {
        // why: the completion note, email and event report the figures as
        // they stood; a scan that reached the server late must not move them.
        mockDb.asset.findUnique.mockResolvedValue({
          id: "asset-1",
          title: "Valid camera",
          organizationId: "org-1",
        });
        // The pre-transaction read saw ACTIVE (beforeEach); the session row
        // lock returns the status committed since.
        mockDb.$queryRaw.mockImplementation((strings: TemplateStringsArray) =>
          Promise.resolve(
            strings.join("").includes('FROM "AuditSession"')
              ? [{ id: "audit-1", status: closedStatus }]
              : []
          )
        );

        await expect(recordAuditScan(scanInput)).rejects.toMatchObject({
          // The phone reads this exact text as a final refusal.
          message: AUDIT_CLOSED_TO_SCANS_MESSAGE,
          status: 400,
          shouldBeCaptured: false,
        });
        expect(mockDb.auditScan.create).not.toHaveBeenCalled();
        expect(mockDb.auditAsset.updateMany).not.toHaveBeenCalled();
        expect(mockDb.auditSession.update).not.toHaveBeenCalled();
      }
    );

    it("refuses the scan when the audit is gone by the time the lock is granted", async () => {
      mockDb.asset.findUnique.mockResolvedValue({
        id: "asset-1",
        title: "Valid camera",
        organizationId: "org-1",
      });
      // The pre-transaction read found the audit; the lock finds no row (it
      // was archived and deleted in between).
      mockDb.$queryRaw.mockImplementation(() => Promise.resolve([]));

      await expect(recordAuditScan(scanInput)).rejects.toMatchObject({
        message: "Audit session not found",
        status: 404,
        shouldBeCaptured: false,
      });
      expect(mockDb.auditScan.create).not.toHaveBeenCalled();
      expect(mockDb.auditSession.updateMany).not.toHaveBeenCalled();
      expect(mockDb.auditAsset.updateMany).not.toHaveBeenCalled();
    });

    it("converts a TOCTOU asset-FK violation into a non-captured 404", async () => {
      // Guard passes (asset valid at check time)...
      mockDb.asset.findUnique.mockResolvedValue({
        id: "asset-1",
        title: "Valid camera",
        organizationId: "org-1",
      });
      // ...but the asset is deleted before the insert, so the create inside
      // the transaction throws a Prisma P2003 on AuditScan_assetId_fkey.
      mockDb.auditScan.create.mockRejectedValue({
        code: "P2003",
        meta: { modelName: "AuditScan", constraint: "AuditScan_assetId_fkey" },
        name: "PrismaClientKnownRequestError",
      });

      await expect(recordAuditScan(scanInput)).rejects.toMatchObject({
        // The phone reads this exact text as "the asset is gone".
        message: AUDIT_SCAN_ASSET_NOT_FOUND_MESSAGE,
        status: 404,
        shouldBeCaptured: false,
      });
    });
  });

  describe("recordAuditScan start stamping", () => {
    /** The shape of an `auditSession.updateMany` call this block asserts on. */
    type AuditSessionUpdateManyCall = [
      {
        where?: {
          status?: AuditStatus;
          startedAt?: Date | null;
          organizationId?: string;
        };
        data?: { status?: AuditStatus; startedAt?: Date };
      },
    ];

    /** Runs the callback straight against the mock db, as $transaction would. */
    type TransactionCallback = (tx: typeof mockDb) => unknown;

    const scanInput = {
      auditSessionId: "audit-1",
      qrId: "qr-1",
      assetId: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
    };

    /**
     * Wires the FULL transaction path so `recordAuditScan` resolves. Awaiting
     * a rejected call and asserting on writes that happened before the failure
     * would let these tests pass on a broken scan.
     *
     * The two session `updateMany` calls are stubbed per-call, in the order the
     * service issues them, because that ORDER is what the tests distinguish:
     * a lost first-start claim followed by a won reactivation is a resume, and
     * two lost claims mean another scanner got there first.
     *
     * @param claims - `first` = does the guarded first-start claim match a row;
     *   `resume` = does the follow-up PENDING -> ACTIVE update match one
     * @param startedAt - the audit's existing start time, if it has one
     */
    function mockPendingSession({
      first,
      resume = 0,
      startedAt = null,
    }: {
      first: 0 | 1;
      resume?: 0 | 1;
      startedAt?: Date | null;
    }) {
      mockDb.auditSession.findFirst.mockResolvedValue({
        id: "audit-1",
        organizationId: "org-1",
        status: AuditStatus.PENDING,
        startedAt,
        foundAssetCount: 0,
        unexpectedAssetCount: 0,
        missingAssetCount: 0,
      });
      mockDb.auditScan.findFirst.mockResolvedValue(null);
      mockDb.user.findUnique.mockResolvedValue({
        id: "user-1",
        firstName: "Scan",
        lastName: "User",
        displayName: "Scan User",
      });
      mockDb.asset.findUnique.mockResolvedValue({
        id: "asset-1",
        title: "Camera",
        organizationId: "org-1",
      });
      // why: `vi.clearAllMocks()` clears recorded calls but NOT queued
      // `mockResolvedValueOnce` values, so an unconsumed one from the previous
      // test would answer this test's first claim. Reset drains the queue.
      mockDb.auditSession.updateMany.mockReset();
      mockDb.auditSession.updateMany
        .mockResolvedValueOnce({ count: first })
        .mockResolvedValueOnce({ count: resume });
      mockDb.auditScan.create.mockResolvedValue({ id: "scan-1" });
      // The asset IS expected in this audit — the service derives that from
      // this row rather than from the request body.
      mockDb.auditAsset.findUnique.mockResolvedValue({
        id: "audit-asset-1",
        expected: true,
        status: "PENDING",
      });
      mockDb.auditAsset.updateMany.mockResolvedValue({ count: 1 });
      mockDb.auditSession.update.mockResolvedValue({
        foundAssetCount: 1,
        unexpectedAssetCount: 0,
      });
    }

    /** The guarded claim — the update that stamps the first start. */
    function firstStartClaim() {
      return (
        mockDb.auditSession.updateMany.mock
          .calls as AuditSessionUpdateManyCall[]
      ).find((call) => call[0]?.data?.startedAt !== undefined);
    }

    /** The follow-up update that brings a started audit back to ACTIVE. */
    function reactivation() {
      return (
        mockDb.auditSession.updateMany.mock
          .calls as AuditSessionUpdateManyCall[]
      ).find(
        (call) =>
          call[0]?.data?.status === AuditStatus.ACTIVE &&
          call[0]?.data?.startedAt === undefined
      );
    }

    beforeEach(() => {
      vi.clearAllMocks();
      mockDb.$transaction.mockImplementation((cb: TransactionCallback) =>
        cb(mockDb)
      );
    });

    it("stamps startedAt and records the start once, on a genuine first scan", async () => {
      mockPendingSession({ first: 1 });

      // Not caught: a rejection here must fail the test.
      const result = expectRecorded(await recordAuditScan(scanInput));

      expect(result.scanId).toBe("scan-1");
      const claim = firstStartClaim();
      expect(claim?.[0].data?.startedAt).toBeInstanceOf(Date);
      // The claim can only match an audit that has never been started.
      expect(claim?.[0].where).toMatchObject({
        status: AuditStatus.PENDING,
        startedAt: null,
        organizationId: "org-1",
      });
      expect(createAuditStartedNote).toHaveBeenCalledTimes(1);
      // A first start is not also a resume.
      expect(createAuditResumedNote).not.toHaveBeenCalled();
    });

    it("locks the audit's session row before the scan writes anything", async () => {
      mockPendingSession({ first: 1 });

      expectRecorded(await recordAuditScan(scanInput));

      // The first write of a first scan is the start claim; the scan row and
      // the audit row come after it. The lock precedes all of them.
      const lockOrder = sessionLockCallOrder();
      const firstWrites = [
        mockDb.auditSession.updateMany,
        mockDb.auditScan.create,
        mockDb.auditAsset.updateMany,
        mockDb.auditSession.update,
      ].flatMap((write) => write.mock.invocationCallOrder);
      expect(firstWrites.length).toBeGreaterThan(0);
      expect(lockOrder).toBeLessThan(Math.min(...firstWrites));
      // The lock is scoped to the workspace: another one's audit locks
      // nothing and reads no status.
      const lockCall = mockDb.$queryRaw.mock.calls.find((call) =>
        (call[0] as string[]).join("").includes('FROM "AuditSession"')
      ) as [TemplateStringsArray, ...unknown[]];
      expect(lockCall[0].join("?").replace(/\s+/g, " ").trim()).toBe(
        'SELECT id, status FROM "AuditSession" WHERE id = ? AND "organizationId" = ? FOR NO KEY UPDATE'
      );
      expect(lockCall.slice(1)).toEqual(["audit-1", "org-1"]);
      // Waiting for that lock counts toward the scan's timeout.
      expect(mockDb.$transaction).toHaveBeenCalledWith(
        expect.any(Function),
        AUDIT_LOCK_TRANSACTION_OPTIONS
      );
    });

    it("keeps the original startedAt when a started audit is scanned again", async () => {
      // why: production data showed one audit with three "started the audit"
      // entries, its Started field moving to the latest each time. The moment
      // an audit actually began must not be rewritten.
      mockPendingSession({
        first: 0,
        resume: 1,
        startedAt: new Date("2026-06-15T09:19:00.000Z"),
      });

      const result = expectRecorded(await recordAuditScan(scanInput));

      expect(result.scanId).toBe("scan-1");
      // It is still re-activated, but without a timestamp...
      expect(reactivation()).toBeDefined();
      expect(reactivation()?.[0].data?.startedAt).toBeUndefined();
      // ...and it reads as a resume, not a second start.
      expect(createAuditStartedNote).not.toHaveBeenCalled();
      expect(createAuditResumedNote).toHaveBeenCalledTimes(1);
      // A PENDING -> ACTIVE transition is tracked state, so it leaves an event.
      expect(recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "AUDIT_UPDATED",
          field: "status",
          fromValue: AuditStatus.PENDING,
          toValue: AuditStatus.ACTIVE,
        }),
        expect.anything()
      );
    });

    it("records neither a start nor a resume when another scanner won the claim", async () => {
      // why: two scanners hitting the same audit at once both saw PENDING in
      // their pre-transaction snapshot. The loser's first-start claim AND its
      // reactivation both match zero rows — the audit is already ACTIVE — so it
      // must stay silent rather than add a duplicate feed entry.
      mockPendingSession({ first: 0, resume: 0 });

      await recordAuditScan(scanInput);

      expect(createAuditStartedNote).not.toHaveBeenCalled();
      expect(createAuditResumedNote).not.toHaveBeenCalled();
    });

    it("issues no session-status writes at all for an already-ACTIVE audit", async () => {
      // why: the activation block is gated on the snapshot status. Ungated,
      // both updates match zero rows on EVERY scan after the first, so a
      // 500-asset audit paid 1000 wasted round-trips inside a 15s transaction.
      mockPendingSession({ first: 0, resume: 0 });
      mockDb.auditSession.findFirst.mockResolvedValue({
        id: "audit-1",
        organizationId: "org-1",
        status: AuditStatus.ACTIVE,
        startedAt: new Date("2026-06-15T09:19:00.000Z"),
        foundAssetCount: 0,
        unexpectedAssetCount: 0,
        missingAssetCount: 0,
      });

      await recordAuditScan(scanInput);

      expect(mockDb.auditSession.updateMany).not.toHaveBeenCalled();
    });

    it("records the audit scan on the asset's scan record once it commits", async () => {
      mockPendingSession({ first: 1 });
      mockDb.asset.findUnique.mockResolvedValue({
        id: "asset-1",
        title: "Camera",
        organizationId: "org-1",
        sequentialId: "SAM-0001",
      });

      await recordAuditScan({ ...scanInput, userAgent: "Mozilla/5.0" });

      expect(recordAuditScanNonFatal).toHaveBeenCalledWith({
        code: "qr-1",
        asset: expect.objectContaining({
          id: "asset-1",
          sequentialId: "SAM-0001",
        }),
        organizationId: "org-1",
        userId: "user-1",
        userAgent: "Mozilla/5.0",
      });
    });

    it("does not record a repeat of an asset this audit already scanned", async () => {
      mockPendingSession({ first: 1 });
      mockDb.auditScan.findFirst.mockResolvedValue({
        id: "scan-0",
        auditAssetId: "audit-asset-1",
      });
      // why: the repeat returns before the transaction, so the claims queued
      // above are never consumed; drain them so they cannot answer a later
      // test's updateMany.
      mockDb.auditSession.updateMany.mockReset();

      await recordAuditScan(scanInput);

      expect(recordAuditScanNonFatal).not.toHaveBeenCalled();
    });
  });

  describe("recordAuditScan expectedness and counts", () => {
    /** Runs the callback straight against the mock db, as $transaction would. */
    type TransactionCallback = (tx: typeof mockDb) => unknown;

    const scanInput = {
      auditSessionId: "audit-1",
      qrId: "qr-1",
      assetId: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
    };

    /** The count-moving update on the session (increments only). */
    function countUpdateData() {
      return mockDb.auditSession.update.mock.calls[0]?.[0]?.data;
    }

    beforeEach(() => {
      vi.clearAllMocks();
      mockDb.$transaction.mockImplementation((cb: TransactionCallback) =>
        cb(mockDb)
      );
      // An ACTIVE audit mid-scan, with counts already moved by earlier scans —
      // the snapshot values that used to be written back verbatim.
      mockDb.auditSession.findFirst.mockResolvedValue({
        id: "audit-1",
        organizationId: "org-1",
        status: AuditStatus.ACTIVE,
        startedAt: new Date("2026-06-15T09:19:00.000Z"),
        expectedAssetCount: 10,
        foundAssetCount: 4,
        missingAssetCount: 6,
        unexpectedAssetCount: 3,
      });
      mockDb.auditScan.findFirst.mockResolvedValue(null);
      mockDb.user.findUnique.mockResolvedValue({
        id: "user-1",
        firstName: "Scan",
        lastName: "User",
        displayName: "Scan User",
      });
      mockDb.asset.findUnique.mockResolvedValue({
        id: "asset-1",
        title: "Camera",
        organizationId: "org-1",
      });
      mockDb.auditScan.create.mockResolvedValue({ id: "scan-1" });
      mockDb.auditSession.update.mockResolvedValue({
        foundAssetCount: 5,
        unexpectedAssetCount: 3,
      });
    });

    it("never writes a snapshot count back — every field is a relative increment", async () => {
      // why: `session` is read OUTSIDE the transaction, so writing its absolute
      // values back for the fields this scan does not move let two concurrent
      // scanners clobber each other: an unexpected scan's committed
      // `unexpectedAssetCount` 3 -> 4 was undone by an expected scan writing
      // its own stale 3 back.
      mockDb.auditAsset.findUnique.mockResolvedValue({
        id: "audit-asset-1",
        expected: true,
        status: "PENDING",
      });
      mockDb.auditAsset.updateMany.mockResolvedValue({ count: 1 });

      await recordAuditScan(scanInput);

      expect(countUpdateData()).toEqual({
        foundAssetCount: { increment: 1 },
        missingAssetCount: { increment: -1 },
        // The untouched field is a no-op increment, NOT the stale literal 3.
        unexpectedAssetCount: { increment: 0 },
      });
    });

    it("writes nothing for a scan of the asset recorded while it waited for the lock", async () => {
      // The early check finds no scan; the read under the lock finds one.
      mockDb.auditScan.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: "scan-first",
          auditAssetId: "audit-asset-1",
          auditAsset: { expectedQuantity: 10, foundQuantity: 3 },
        });
      mockDb.asset.findUnique.mockResolvedValue({
        id: "asset-1",
        title: "Pool",
        organizationId: "org-1",
        type: "QUANTITY_TRACKED",
      });
      mockDb.auditSession.findFirstOrThrow.mockResolvedValue({
        foundAssetCount: 5,
        unexpectedAssetCount: 3,
      });

      const result = await recordAuditScan({ ...scanInput, foundQuantity: 4 });

      // The first scan's count stays and is what the client is told, with the
      // session's counts read under the lock (5), not the earlier snapshot (4).
      expect(result).toEqual({
        status: "recorded",
        scanId: "scan-first",
        auditAssetId: "audit-asset-1",
        foundAssetCount: 5,
        unexpectedAssetCount: 3,
        expectedQuantity: 10,
        foundQuantity: 3,
      });
      expect(mockDb.auditScan.create).not.toHaveBeenCalled();
      expect(mockDb.auditAsset.updateMany).not.toHaveBeenCalled();
      expect(mockDb.auditAsset.update).not.toHaveBeenCalled();
      expect(mockDb.auditSession.update).not.toHaveBeenCalled();
      expect(mockDb.auditNote.create).not.toHaveBeenCalled();
      expect(recordEvent).not.toHaveBeenCalled();
      expect(recordAuditScanNonFatal).not.toHaveBeenCalled();
      // The read under the lock comes after the lock.
      expect(mockDb.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        mockDb.auditScan.findFirst.mock.invocationCallOrder[1]
      );
    });

    it.each([AuditStatus.COMPLETED, AuditStatus.CANCELLED])(
      "answers a scan recorded while it waited as recorded, even once the audit is %s",
      async (closedStatus) => {
        // why: the audit holds this asset's scan, so the client is told so; a
        // closed-audit refusal would mark a counted asset as not synced.
        mockDb.auditScan.findFirst
          .mockReset()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({
            id: "scan-first",
            auditAssetId: "audit-asset-1",
            auditAsset: { expectedQuantity: null, foundQuantity: null },
          });
        // The session row lock returns the status committed since the early
        // read saw ACTIVE.
        mockDb.$queryRaw.mockImplementation((strings: TemplateStringsArray) =>
          Promise.resolve(
            strings.join("").includes('FROM "AuditSession"')
              ? [{ id: "audit-1", status: closedStatus }]
              : []
          )
        );
        mockDb.auditSession.findFirstOrThrow.mockResolvedValue({
          foundAssetCount: 5,
          unexpectedAssetCount: 3,
        });

        const result = await recordAuditScan(scanInput);

        expect(result).toMatchObject({
          status: "recorded",
          scanId: "scan-first",
          foundAssetCount: 5,
        });
        expect(mockDb.auditScan.create).not.toHaveBeenCalled();
        expect(mockDb.auditSession.update).not.toHaveBeenCalled();
      }
    );

    it("refuses a new scan of a closed audit before asking for a count", async () => {
      // why: a count prompt on an audit that is already closed only ends in
      // the refusal once the operator has typed the count.
      mockDb.auditSession.findFirst.mockResolvedValue({
        id: "audit-1",
        organizationId: "org-1",
        status: AuditStatus.COMPLETED,
        startedAt: new Date("2026-06-15T09:19:00.000Z"),
        expectedAssetCount: 10,
        foundAssetCount: 4,
        missingAssetCount: 6,
        unexpectedAssetCount: 3,
      });
      mockDb.asset.findUnique.mockResolvedValue({
        id: "asset-1",
        title: "Pool",
        organizationId: "org-1",
        type: "QUANTITY_TRACKED",
      });

      await expect(recordAuditScan(scanInput)).rejects.toMatchObject({
        message: AUDIT_CLOSED_TO_SCANS_MESSAGE,
        status: 400,
      });
      expect(mockDb.$transaction).not.toHaveBeenCalled();
    });

    it("treats an asset with no audit row as unexpected, whatever the client believed", async () => {
      // why: an admin can remove an asset from a still-PENDING audit after a
      // device cached the expected list. The device then posts isExpected:true,
      // which used to match zero rows — the scan got no AuditAsset row while
      // the counts still moved, driving missingAssetCount negative.
      mockDb.auditAsset.findUnique.mockResolvedValue(null);
      // why: the insert is idempotent (ON CONFLICT DO NOTHING) and the row is
      // re-read afterwards, so both mocks are needed. count 1 = we inserted it.
      mockDb.auditAsset.createMany.mockResolvedValue({ count: 1 });
      mockDb.auditAsset.findUniqueOrThrow.mockResolvedValue({
        id: "audit-asset-new",
        expected: false,
        status: "UNEXPECTED",
      });

      const result = expectRecorded(await recordAuditScan(scanInput));

      // It becomes a real unexpected row, so notes and photos can attach.
      expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: [expect.objectContaining({ expected: false })],
          skipDuplicates: true,
        })
      );
      expect(result.auditAssetId).toBe("audit-asset-new");
      expect(countUpdateData()).toEqual({
        foundAssetCount: { increment: 0 },
        // Crucially NOT decremented — the asset is not missing, it is not part
        // of the audit at all.
        missingAssetCount: { increment: 0 },
        unexpectedAssetCount: { increment: 1 },
      });
    });

    it("records the scan instead of a 500 when a concurrent scanner inserted the row first", async () => {
      // why: the read and the insert are not atomic and the duplicate-scan
      // short-circuit runs outside the transaction, so two scanners can both
      // find no row. A plain create made the loser fail with Prisma P2002,
      // which neither isLikeShelfError nor isAuditAssetFkViolation (P2003 only)
      // recognises — a captured 500 that rolled the loser's whole scan back.
      mockDb.auditAsset.findUnique.mockResolvedValue(null);
      // count 0 = ON CONFLICT DO NOTHING skipped our row; the winner's persisted.
      mockDb.auditAsset.createMany.mockResolvedValue({ count: 0 });
      mockDb.auditAsset.findUniqueOrThrow.mockResolvedValue({
        id: "audit-asset-winner",
        expected: false,
        status: "UNEXPECTED",
      });

      const result = expectRecorded(await recordAuditScan(scanInput));

      // The loser's scan still lands, attached to the winner's row...
      expect(result.scanId).toBe("scan-1");
      expect(result.auditAssetId).toBe("audit-asset-winner");
      expect(mockDb.auditScan.update).toHaveBeenCalledWith(
        expect.objectContaining({
          // why the exact object: the scan snapshots expectedness alongside the
          // link, and it must take that from the row it actually attached to.
          // The winner here is unexpected, so a scan that later outlives the
          // deleted asset can still say so.
          data: { auditAssetId: "audit-asset-winner", wasExpected: false },
        })
      );
      // ...and contributes NO count movement: the winner already counted it.
      expect(countUpdateData()).toEqual({
        foundAssetCount: { increment: 0 },
        missingAssetCount: { increment: 0 },
        unexpectedAssetCount: { increment: 0 },
      });
    });

    it("marks the asset FOUND when the insert lost to an admin adding it as expected", async () => {
      // why: addAssetsToAudit inserts expected rows and only requires the audit
      // to be PENDING, so it can commit between this scan's read and its insert.
      // The scanned asset must not be left PENDING — completion would then
      // report an asset that was physically scanned as missing.
      mockDb.auditAsset.findUnique.mockResolvedValue(null);
      mockDb.auditAsset.createMany.mockResolvedValue({ count: 0 });
      mockDb.auditAsset.findUniqueOrThrow.mockResolvedValue({
        id: "audit-asset-expected",
        expected: true,
        status: "PENDING",
      });
      mockDb.auditAsset.updateMany.mockResolvedValue({ count: 1 });

      await recordAuditScan(scanInput);

      expect(mockDb.auditAsset.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: "FOUND" }),
        })
      );
      // why: the sibling case above snapshots wasExpected: false. Pinning the
      // true case here is what stops the snapshot being a constant — it has to
      // follow the expectedness resolved from the row the scan attached to.
      expect(mockDb.auditScan.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { auditAssetId: "audit-asset-expected", wasExpected: true },
        })
      );
      expect(countUpdateData()).toEqual({
        foundAssetCount: { increment: 1 },
        missingAssetCount: { increment: -1 },
        unexpectedAssetCount: { increment: 0 },
      });
    });

    it("snapshots the asset title onto the scan row at create", async () => {
      // why this is pinned separately from `wasExpected`: the title is the half
      // of the snapshot nothing else can reconstruct. Every other assertion in
      // this file feeds `assetTitle` in as mock INPUT to the read path, so
      // deleting the write leaves the whole suite green while the column it
      // fills silently stays null — and the gap only becomes visible once an
      // asset is deleted, which no test with live data can reach.
      mockDb.auditAsset.findUnique.mockResolvedValue({
        id: "audit-asset-1",
        expected: true,
        status: "PENDING",
      });
      mockDb.auditAsset.updateMany.mockResolvedValue({ count: 1 });

      await recordAuditScan(scanInput);

      expect(mockDb.auditScan.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ assetTitle: "Camera" }),
        })
      );
    });

    it("takes the snapshotted title from the org-verified asset, not the request", async () => {
      // why: the title is written by value and outlives every check that could
      // later contradict it, so it has to come from the row this scan already
      // proved belongs to the caller's organization. `recordAuditScan` takes no
      // title argument at all — this pins that it stays that way.
      mockDb.asset.findUnique.mockResolvedValue({
        id: "asset-1",
        title: "Arri Fresnel 650 Plus",
        organizationId: "org-1",
      });
      mockDb.auditAsset.findUnique.mockResolvedValue({
        id: "audit-asset-1",
        expected: true,
        status: "PENDING",
      });
      mockDb.auditAsset.updateMany.mockResolvedValue({ count: 1 });

      await recordAuditScan(scanInput);

      expect(mockDb.auditScan.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            assetTitle: "Arri Fresnel 650 Plus",
          }),
        })
      );
    });

    it("refreshes a surviving unexpected row and counts it when its status drifted", async () => {
      // why: removing a scan can leave the AuditAsset row behind. Re-scanning
      // must reuse that row (the unique constraint rules out a second one) and
      // re-count it, because the recompute on scan removal only counts rows
      // whose status is still UNEXPECTED.
      mockDb.auditAsset.findUnique.mockResolvedValue({
        id: "audit-asset-stale",
        expected: false,
        status: "PENDING",
      });

      const result = expectRecorded(await recordAuditScan(scanInput));

      expect(mockDb.auditAsset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "audit-asset-stale" },
          data: expect.objectContaining({ status: "UNEXPECTED" }),
        })
      );
      expect(result.auditAssetId).toBe("audit-asset-stale");
      expect(countUpdateData()).toEqual({
        foundAssetCount: { increment: 0 },
        missingAssetCount: { increment: 0 },
        unexpectedAssetCount: { increment: 1 },
      });
    });

    it("does not re-count an unexpected asset that is already UNEXPECTED", async () => {
      // why: the counterpart to the test above. A rescan of an already-counted
      // unexpected asset refreshes its scan metadata but must not inflate
      // unexpectedAssetCount a second time.
      mockDb.auditAsset.findUnique.mockResolvedValue({
        id: "audit-asset-unexpected",
        expected: false,
        status: "UNEXPECTED",
      });

      await recordAuditScan(scanInput);

      expect(mockDb.auditAsset.update).toHaveBeenCalledTimes(1);
      expect(countUpdateData()).toEqual({
        foundAssetCount: { increment: 0 },
        missingAssetCount: { increment: 0 },
        unexpectedAssetCount: { increment: 0 },
      });
    });

    it("does not move the counts twice when a concurrent scan already marked the asset FOUND", async () => {
      // why: the duplicate-scan short-circuit runs OUTSIDE the transaction, so
      // two scanners can both reach the FOUND update for the same asset. The
      // status-guarded updateMany matches for only one of them.
      mockDb.auditAsset.findUnique.mockResolvedValue({
        id: "audit-asset-1",
        expected: true,
        status: "PENDING",
      });
      mockDb.auditAsset.updateMany.mockResolvedValue({ count: 0 });

      await recordAuditScan(scanInput);

      expect(countUpdateData()).toEqual({
        foundAssetCount: { increment: 0 },
        missingAssetCount: { increment: 0 },
        unexpectedAssetCount: { increment: 0 },
      });
    });
  });

  describe("requireAuditAssignee", () => {
    const baseArgs = {
      auditSessionId: "session-1",
      organizationId: "org-1",
      userId: "user-1",
    };

    /** Slim shape returned by requireAuditAssignee's assignment lookup */
    function mockSessionWithAssignments(assignments: { userId: string }[]) {
      mockDb.auditSession.findFirst.mockResolvedValue({ assignments });
    }

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("allows ADMIN/OWNER even when the audit has other assignees", async () => {
      await expect(
        requireAuditAssignee({ ...baseArgs, assignedOnly: false })
      ).resolves.toBeUndefined();

      // why: the admin path must not depend on the assignee list at all —
      // the pre-fix rule blocked admins as soon as an audit had assignees,
      // which locked audit creators out of their own audits.
      expect(mockDb.auditSession.findFirst).not.toHaveBeenCalled();
    });

    it("allows a BASE/SELF_SERVICE user who is an assignee", async () => {
      mockSessionWithAssignments([{ userId: "user-1" }]);

      await expect(
        requireAuditAssignee({ ...baseArgs, assignedOnly: true })
      ).resolves.toBeUndefined();
    });

    it("rejects a BASE/SELF_SERVICE user who is not an assignee with 403", async () => {
      mockSessionWithAssignments([{ userId: "user-2" }]);

      await expect(
        requireAuditAssignee({ ...baseArgs, assignedOnly: true })
      ).rejects.toMatchObject({ status: 403 });
    });

    it("returns 404 for a BASE/SELF_SERVICE user when the session is not in the org", async () => {
      mockDb.auditSession.findFirst.mockResolvedValue(null);

      await expect(
        requireAuditAssignee({ ...baseArgs, assignedOnly: true })
      ).rejects.toMatchObject({ status: 404 });
    });
  });
});

describe("getAuditScans — a scan whose asset was deleted", () => {
  /**
   * why this suite exists: the write side snapshots `wasExpected` onto the
   * scan, and this is the read side that gives it back. Between them sits the
   * whole point of the change — a deleted asset's row must still say whether
   * it belonged to the audit. The phone renders straight off this payload and
   * has no test harness of its own, so if the restore is wrong here, nothing
   * catches it before a user sees a found asset labelled "Unexpected".
   */
  const ARGS = { auditSessionId: "audit-1", organizationId: "org-1" };

  beforeEach(() => {
    vi.clearAllMocks();
    // why: getAuditScans org-scopes through the session lookup first; every
    // test here needs it to resolve so the assertion lands on the scan
    // mapping rather than a 404.
    mockDb.auditSession.findFirst.mockResolvedValue({ id: "audit-1" });
  });

  it("restores expectedness from the scan's own snapshot", async () => {
    // why: the asset and its AuditAsset row are both gone — Cascade took the
    // AuditAsset, SetNull emptied AuditScan.assetId. Only the snapshot is
    // left; this pins that the mapping still stands the row up from it.
    mockDb.auditScan.findMany.mockResolvedValue([
      {
        id: "scan-1",
        code: "mg1be33uew",
        assetId: null,
        asset: null,
        auditAsset: null,
        assetTitle: "Arri Fresnel 650 Plus",
        wasExpected: true,
        scannedAt: new Date("2026-08-19T10:00:00Z"),
      },
    ]);

    const [scan] = await getAuditScans(ARGS);

    // The row id is the identity that survives asset deletion; the client
    // keys deleted rows on it.
    expect(scan.id).toBe("scan-1");
    expect(scan.isExpected).toBe(true);
    expect(scan.assetDeleted).toBe(true);
    expect(scan.assetTitle).toBe("Arri Fresnel 650 Plus");
  });

  it("reports a deleted UNEXPECTED scan as unexpected, not as expected", async () => {
    // why the pair: without this, "always true" would pass the test above.
    mockDb.auditScan.findMany.mockResolvedValue([
      {
        id: "scan-2",
        code: "zz9",
        assetId: null,
        asset: null,
        auditAsset: null,
        assetTitle: "Some stray thing",
        wasExpected: false,
        scannedAt: new Date("2026-08-19T10:00:00Z"),
      },
    ]);

    const [scan] = await getAuditScans(ARGS);

    expect(scan.isExpected).toBe(false);
    expect(scan.assetDeleted).toBe(true);
  });

  it("prefers the live AuditAsset over the snapshot while the asset exists", async () => {
    // why: the snapshot is a survival mechanism, not a cache. An asset moved
    // onto the audit after the scan must read as expected NOW, even though the
    // scan was snapshotted as unexpected.
    mockDb.auditScan.findMany.mockResolvedValue([
      {
        id: "scan-3",
        code: "abc",
        assetId: "asset-1",
        asset: { id: "asset-1", title: "Live title", assetLocations: [] },
        auditAsset: {
          id: "aa-1",
          expected: true,
          _count: { notes: 0, images: 0 },
        },
        assetTitle: "Stale snapshot title",
        wasExpected: false,
        scannedAt: new Date("2026-08-19T10:00:00Z"),
      },
    ]);

    const [scan] = await getAuditScans(ARGS);

    expect(scan.isExpected).toBe(true);
    expect(scan.assetTitle).toBe("Live title");
    expect(scan.assetDeleted).toBe(false);
  });

  it("does not resurrect an asset REMOVED from the audit as expected", async () => {
    // why: `AuditScan.auditAsset` is SetNull, not Cascade, so removing an asset
    // from a pending audit deletes the AuditAsset row and leaves the scan
    // behind with its asset intact. A missing AuditAsset therefore does not
    // mean "deleted" — it can equally mean "no longer part of this audit", and
    // that row must not read as expected off a snapshot taken when it still
    // was. The fallback keys on the asset being gone, which only deletion
    // causes.
    mockDb.auditScan.findMany.mockResolvedValue([
      {
        id: "scan-4",
        code: "abc",
        assetId: "asset-1",
        asset: { id: "asset-1", title: "Still here", assetLocations: [] },
        auditAsset: null,
        assetTitle: "Still here",
        wasExpected: true,
        scannedAt: new Date("2026-08-19T10:00:00Z"),
      },
    ]);
    // The AuditAsset row is gone, so the by-assetId rescue lookup finds nothing.
    mockDb.auditAsset.findMany.mockResolvedValue([]);

    const [scan] = await getAuditScans(ARGS);

    expect(scan.assetDeleted).toBe(false);
    expect(scan.isExpected).toBe(false);
  });
});

/**
 * A status change that commits first wins.
 *
 * Each of these functions checks the audit's status and then, later in the same
 * transaction, writes its counters or its own transition. Under READ COMMITTED a
 * complete, cancel or archive can commit in between, so the write carries the
 * status in its own predicate. When that matches nothing the function refuses
 * with a 409, which rolls back everything the transaction did.
 */
describe("audit status guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // why: the transition this write races already committed, so the guarded
    // write matches no row.
    mockDb.auditSession.updateMany.mockResolvedValue({ count: 0 });
  });

  it("does not complete an audit that was cancelled after the check", async () => {
    mockDb.auditSession.findUnique.mockResolvedValue({
      id: "audit-1",
      status: "ACTIVE",
    });
    // why: marking unscanned assets missing and reading the rows for the
    // result precede the write.
    mockDb.auditAsset.updateMany.mockResolvedValue({ count: 0 });
    mockDb.auditAsset.findMany.mockResolvedValue([]);

    await expect(
      completeAuditSession({
        sessionId: "audit-1",
        organizationId: "org-1",
        userId: "user-1",
        hints: { locale: "en-US", timeZone: "UTC" } as never,
      })
    ).rejects.toMatchObject({ status: 409 });

    expect(mockDb.auditSession.updateMany).toHaveBeenCalledWith({
      where: {
        id: "audit-1",
        organizationId: "org-1",
        status: { in: ["PENDING", "ACTIVE"] },
      },
      data: expect.objectContaining({ status: "COMPLETED" }),
    });
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it("fills the expected units of pool rows that have none, one write per value, before completing", async () => {
    // Rows written without a snapshot (old code during a deploy). The
    // completion then races a cancel and refuses, which is irrelevant here.
    mockDb.auditSession.findUnique.mockResolvedValue({
      id: "audit-1",
      status: "ACTIVE",
      scopeMeta: null,
    });
    mockDb.auditAsset.findMany.mockResolvedValueOnce([
      {
        id: "audit-asset-pool",
        asset: { id: "pool-1", type: "QUANTITY_TRACKED", quantity: 14 },
      },
      {
        id: "audit-asset-pool-2",
        asset: { id: "pool-2", type: "QUANTITY_TRACKED", quantity: 14 },
      },
      {
        id: "audit-asset-pool-3",
        asset: { id: "pool-3", type: "QUANTITY_TRACKED", quantity: 5 },
      },
    ]);
    mockDb.auditAsset.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      completeAuditSession({
        sessionId: "audit-1",
        organizationId: "org-1",
        userId: "user-1",
        hints: { locale: "en-US", timeZone: "UTC" } as never,
      })
    ).rejects.toMatchObject({ status: 409 });

    expect(mockDb.auditAsset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          auditSessionId: "audit-1",
          expectedQuantity: null,
          asset: { type: "QUANTITY_TRACKED" },
        },
      })
    );
    expect(mockDb.auditAsset.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["audit-asset-pool", "audit-asset-pool-2"] } },
      data: { expectedQuantity: 14 },
    });
    expect(mockDb.auditAsset.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["audit-asset-pool-3"] } },
      data: { expectedQuantity: 5 },
    });
    expect(mockDb.auditAsset.update).not.toHaveBeenCalled();
  });

  it("does not add assets to an audit that stopped being pending", async () => {
    mockDb.auditSession.findUnique.mockResolvedValue({
      id: "audit-1",
      name: "Test Audit",
      status: "PENDING",
    });
    mockDb.auditAsset.findMany.mockResolvedValue([]);
    // why: the org-ownership check reads the assets before they are attached.
    mockDb.asset.findMany.mockResolvedValue([{ id: "asset-1" }]);

    await expect(
      addAssetsToAudit({
        auditId: "audit-1",
        assetIds: ["asset-1"],
        organizationId: "org-1",
        userId: "user-1",
      })
    ).rejects.toMatchObject({ status: 409 });
  });

  it("does not remove an unexpected asset from an audit that stopped being pending", async () => {
    // An unexpected asset moves no counters, which is exactly the case an
    // "only write when the counts change" guard would let through.
    mockDb.auditSession.findUnique.mockResolvedValue({
      id: "audit-1",
      name: "Test Audit",
      status: "PENDING",
    });
    mockDb.auditAsset.findFirst.mockResolvedValue({
      assetId: "asset-1",
      expected: false,
    });
    mockDb.auditAsset.deleteMany.mockResolvedValue({ count: 1 });

    await expect(
      removeAssetFromAudit({
        auditId: "audit-1",
        auditAssetId: "audit-asset-1",
        organizationId: "org-1",
        userId: "user-1",
      })
    ).rejects.toMatchObject({ status: 409 });
  });
});

/**
 * Comments are written against the locked audit row.
 *
 * Reading the status and then inserting leaves room for a completion to commit
 * in between. The write takes the audit row with FOR UPDATE and reads the status
 * from it, so a finished audit refuses the comment whichever commits first.
 */
describe("createWhileAuditAcceptsComments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const run = (write = vi.fn().mockResolvedValue("note")) =>
    createWhileAuditAcceptsComments(
      { auditSessionId: "audit-1", organizationId: "org-1" },
      write
    );

  it("locks the audit row before reading its status", async () => {
    mockDb.$queryRaw.mockResolvedValue([{ status: "ACTIVE" }]);

    await run();

    const sql = (mockDb.$queryRaw.mock.calls[0][0] as string[]).join("?");
    expect(sql).toContain('FROM "AuditSession"');
    expect(sql).toContain("FOR UPDATE");
  });

  it("waits for the audit's session row on the shared lock budget", async () => {
    mockDb.$queryRaw.mockResolvedValue([{ status: "ACTIVE" }]);

    await run();

    // A writer holding the row may run for its whole budget; a comment queued
    // behind it gets the same one, not Prisma's 5 s default.
    expect(mockDb.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      AUDIT_LOCK_TRANSACTION_OPTIONS
    );
  });

  it("writes through the transaction while the audit is open", async () => {
    mockDb.$queryRaw.mockResolvedValue([{ status: "PENDING" }]);
    const write = vi.fn().mockResolvedValue("note");

    await expect(run(write)).resolves.toBe("note");
    expect(write).toHaveBeenCalledWith(mockDb);
  });

  it("refuses without writing once the audit is finished", async () => {
    mockDb.$queryRaw.mockResolvedValue([{ status: "COMPLETED" }]);
    const write = vi.fn();

    await expect(run(write)).rejects.toMatchObject({ status: 400 });
    expect(write).not.toHaveBeenCalled();
  });

  it("answers 404 for an audit outside the organization", async () => {
    mockDb.$queryRaw.mockResolvedValue([]);
    const write = vi.fn();

    await expect(run(write)).rejects.toMatchObject({ status: 404 });
    expect(write).not.toHaveBeenCalled();
  });
});

describe("archiveAuditSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.$transaction.mockImplementation(
      (cb: (tx: typeof mockDb) => unknown) => cb(mockDb)
    );
    mockDb.auditSession.updateMany.mockResolvedValue({ count: 1 });
    // why: the activity note names the archiving user; any identity will do.
    mockDb.user.findFirst.mockResolvedValue({
      firstName: "ZZ",
      lastName: "Owner",
      displayName: null,
    });
  });

  it("writes the audit's session row on the shared lock budget", async () => {
    await archiveAuditSession({
      auditSessionId: "audit-1",
      organizationId: "org-1",
      userId: "user-1",
    });

    // A scan or recount holding the row may run for its whole budget; the
    // archive queued behind it gets the same one.
    expect(mockDb.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      AUDIT_LOCK_TRANSACTION_OPTIONS
    );
  });
});

/**
 * `getAuditSessionDetails` serves five loaders, and only the web scan tab and
 * the mobile audit screen render the expected-asset photos. Signing is opt-in so
 * the other callers make no storage calls, and it covers expected rows only.
 */
describe("getAuditSessionDetails photo re-sign", () => {
  const lapsedAsset = (id: string) => ({
    id,
    title: `Asset ${id}`,
    mainImage: `https://storage.test/storage/v1/object/sign/assets/org-owner/${id}/photo.png?token=old`,
    thumbnailImage: null,
    mainImageExpiration: new Date("2020-01-01T00:00:00.000Z"),
    assetModel: null,
    category: null,
    custody: [],
    assetLocations: [],
  });
  const sessionRow = {
    id: "audit-1",
    organizationId: "org-owner",
    assets: [
      {
        id: "audit-asset-1",
        assetId: "asset-expected",
        expected: true,
        asset: lapsedAsset("asset-expected"),
        _count: { notes: 0, images: 0 },
      },
      {
        id: "audit-asset-2",
        assetId: "asset-unexpected",
        expected: false,
        asset: lapsedAsset("asset-unexpected"),
        _count: { notes: 0, images: 0 },
      },
    ],
  };

  beforeEach(() => {
    mockDb.auditSession.findFirst.mockResolvedValue(sessionRow);
    vi.mocked(createSignedUrl)
      .mockReset()
      .mockResolvedValue("https://storage.test/fresh.png?token=new");
  });

  it("reads every audit row column and the asset's unit for the expected list", async () => {
    // Producer side of the mobile audit payload: rows come through `include`,
    // so `expectedQuantity` and `foundQuantity` arrive with every column, and
    // the unit must be in the asset select.
    await getAuditSessionDetails({
      id: "audit-1",
      organizationId: "org-owner",
      refreshExpectedAssetImages: false,
      custodyVisibility: { canSeeAllCustody: true, userId: "user-1" },
    });

    const { include } = mockDb.auditSession.findFirst.mock.calls[0][0];
    expect(include.assets.select).toBeUndefined();
    expect(include.assets.include.asset.select).toMatchObject({
      unitOfMeasure: true,
    });
  });

  it("maps the counts and unit onto each expected row", async () => {
    mockDb.auditSession.findFirst.mockResolvedValue({
      ...sessionRow,
      assets: [
        {
          ...sessionRow.assets[0],
          status: "FOUND",
          expectedQuantity: 14,
          foundQuantity: 8,
          asset: { ...lapsedAsset("asset-expected"), unitOfMeasure: "pcs" },
        },
      ],
    });

    const { expectedAssets } = await getAuditSessionDetails({
      id: "audit-1",
      organizationId: "org-owner",
      refreshExpectedAssetImages: false,
      custodyVisibility: { canSeeAllCustody: true, userId: "user-1" },
    });

    expect(expectedAssets[0]).toMatchObject({
      expectedQuantity: 14,
      foundQuantity: 8,
      unitOfMeasure: "pcs",
      status: "FOUND",
    });
  });

  it("signs nothing for a caller that reads the session only", async () => {
    await getAuditSessionDetails({
      id: "audit-1",
      organizationId: "org-owner",
      refreshExpectedAssetImages: false,
      custodyVisibility: { canSeeAllCustody: true, userId: "user-1" },
    });

    expect(createSignedUrl).not.toHaveBeenCalled();
  });

  it("re-signs the expected rows only, for a caller that renders them", async () => {
    const { expectedAssets } = await getAuditSessionDetails({
      id: "audit-1",
      organizationId: "org-owner",
      refreshExpectedAssetImages: true,
      custodyVisibility: { canSeeAllCustody: true, userId: "user-1" },
    });

    expect(expectedAssets).toHaveLength(1);
    expect(expectedAssets[0].mainImage).toBe(
      "https://storage.test/fresh.png?token=new"
    );
    // One call, for the expected row's photo; the unexpected row is not signed.
    expect(createSignedUrl).toHaveBeenCalledTimes(1);
  });
});

describe("updateAuditSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Every requested assignee is a workspace member unless a test says otherwise.
    mockDb.userOrganization.findMany.mockImplementation(
      ({ where }: { where: { userId: { in: string[] } } }) =>
        Promise.resolve(where.userId.in.map((userId) => ({ userId })))
    );
    answerMembershipLockFromFixture();
    mockDb.auditSession.findUnique.mockResolvedValue({
      name: "Warehouse audit",
      description: null,
      status: "PENDING",
      dueDate: null,
      assignments: [{ userId: "user-2" }],
    });
    mockDb.auditSession.update.mockResolvedValue({ id: "audit-1" });
  });

  it("refuses a new assignee who is not a member of the workspace", async () => {
    mockDb.userOrganization.findMany.mockResolvedValueOnce([]);

    await expect(
      updateAuditSession({
        id: "audit-1",
        organizationId: "org-1",
        userId: "user-1",
        data: { assigneeUserIds: ["user-2", "foreign-user"] },
      })
    ).rejects.toMatchObject({ status: 400 });
    // Only the newly added id is checked; user-2 is already assigned.
    expect(mockDb.userOrganization.findMany).toHaveBeenCalledWith({
      where: { organizationId: "org-1", userId: { in: ["foreign-user"] } },
      select: { userId: true },
    });
    expect(mockDb.auditAssignment.createMany).not.toHaveBeenCalled();
  });

  it("waits for the audit's session row on the shared lock budget", async () => {
    await updateAuditSession({
      id: "audit-1",
      organizationId: "org-1",
      userId: "user-1",
      data: { assigneeUserIds: ["user-2"] },
    });

    expect(mockDb.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      AUDIT_LOCK_TRANSACTION_OPTIONS
    );
  });

  it("locks the audit row, scoped to the workspace, before reading it", async () => {
    await updateAuditSession({
      id: "audit-1",
      organizationId: "org-1",
      userId: "user-1",
      data: { assigneeUserIds: ["user-2", "user-3"] },
    });

    // The audit lock, then the share lock on the added members' memberships.
    expect(mockDb.$queryRaw).toHaveBeenCalledTimes(2);
    const [sqlParts, ...values] = mockDb.$queryRaw.mock.calls[0] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    const sql = sqlParts.join("?").replace(/\s+/g, " ").trim();
    expect(sql).toBe(
      'SELECT id, status FROM "AuditSession" WHERE id = ? AND "organizationId" = ? FOR NO KEY UPDATE'
    );
    expect(values).toEqual(["audit-1", "org-1"]);
    // The lock comes first: a second editor must wait before it reads the
    // assignee list, or both would diff against the same stale set.
    expect(mockDb.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mockDb.auditSession.findUnique.mock.invocationCallOrder[0]
    );
  });
});

describe("audit unit counts on quantity-tracked assets", () => {
  /** Runs the callback straight against the mock db, as $transaction would. */
  type TransactionCallback = (tx: typeof mockDb) => unknown;

  const scanInput = {
    auditSessionId: "audit-1",
    qrId: "qr-1",
    assetId: "pool-1",
    userId: "user-1",
    organizationId: "org-1",
  };

  /** A 14-unit sandbag pool, the shape `recordAuditScan` reads. */
  const pool = {
    id: "pool-1",
    title: "Sandbag",
    organizationId: "org-1",
    sequentialId: "SAM-0001",
    type: "QUANTITY_TRACKED",
    quantity: 14,
    unitOfMeasure: "pcs",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.$transaction.mockImplementation((cb: TransactionCallback) =>
      cb(mockDb)
    );
    mockDb.auditSession.findFirst.mockResolvedValue({
      id: "audit-1",
      organizationId: "org-1",
      status: AuditStatus.ACTIVE,
      startedAt: new Date("2026-11-04T09:00:00.000Z"),
      expectedAssetCount: 2,
      foundAssetCount: 0,
      missingAssetCount: 2,
      unexpectedAssetCount: 0,
    });
    mockDb.user.findUnique.mockResolvedValue({
      id: "user-1",
      firstName: "Scan",
      lastName: "User",
      displayName: "Scan User",
    });
    mockDb.asset.findUnique.mockResolvedValue(pool);
    mockDb.auditScan.findFirst.mockResolvedValue(null);
    mockDb.auditScan.create.mockResolvedValue({ id: "scan-1" });
    mockDb.auditSession.update.mockResolvedValue({
      foundAssetCount: 1,
      unexpectedAssetCount: 0,
    });
    mockDb.auditAsset.findUnique.mockResolvedValue({
      id: "audit-asset-pool",
      expected: true,
      status: "PENDING",
      expectedQuantity: 14,
      foundQuantity: null,
    });
    mockDb.auditAsset.updateMany.mockResolvedValue({ count: 1 });
  });

  it("snapshots the stock of a quantity-tracked asset when the audit is created", async () => {
    // why: with no user the asset-note helper returns early; notes are not
    // under test here.
    mockDb.user.findUnique.mockResolvedValue(null);
    // why Once: the asset-note helper reads assets again afterwards; it is
    // not under test here and gets none.
    mockDb.asset.findMany
      .mockResolvedValueOnce([
        {
          id: "pool-1",
          title: "Sandbag",
          type: "QUANTITY_TRACKED",
          quantity: 14,
        },
        { id: "camera-1", title: "Camera", type: "INDIVIDUAL", quantity: null },
      ])
      .mockResolvedValue([]);
    mockDb.auditSession.create.mockResolvedValue({ id: "audit-1" });
    mockDb.auditSession.findFirst.mockResolvedValue({
      id: "audit-1",
      assignments: [],
    });
    mockDb.auditAsset.createMany.mockResolvedValue({ count: 2 });
    mockDb.auditAsset.findMany.mockResolvedValue([]);

    await createAuditSession({
      name: "Sandbag check",
      assetIds: ["pool-1", "camera-1"],
      organizationId: "org-1",
      createdById: "user-1",
    });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "pool-1", expectedQuantity: 14 }),
        expect.objectContaining({
          assetId: "camera-1",
          expectedQuantity: null,
        }),
      ],
    });
  });

  it("snapshots the stock of quantity-tracked assets added to a pending audit", async () => {
    // why: with no user the asset-note helper returns early.
    mockDb.user.findUnique.mockResolvedValue(null);
    mockDb.auditSession.findUnique.mockResolvedValue({
      id: "audit-1",
      name: "Sandbag check",
      status: "PENDING",
    });
    mockDb.auditSession.updateMany.mockResolvedValue({ count: 1 });
    mockDb.auditAsset.findMany.mockResolvedValue([]);
    // First read: the org guard. Second: the unit snapshot. The asset-note
    // helper after them is not under test and gets none.
    mockDb.asset.findMany
      .mockResolvedValueOnce([{ id: "pool-1" }, { id: "camera-1" }])
      .mockResolvedValueOnce([
        { id: "pool-1", type: "QUANTITY_TRACKED", quantity: 14 },
        { id: "camera-1", type: "INDIVIDUAL", quantity: null },
      ])
      .mockResolvedValue([]);

    await addAssetsToAudit({
      auditId: "audit-1",
      assetIds: ["pool-1", "camera-1"],
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "pool-1", expectedQuantity: 14 }),
        expect.objectContaining({
          assetId: "camera-1",
          expectedQuantity: null,
        }),
      ],
      skipDuplicates: true,
    });
  });

  it("asks for a count instead of marking a quantity-tracked asset found", async () => {
    const result = await recordAuditScan(scanInput);

    expect(result).toEqual({
      status: "count-required",
      assetId: "pool-1",
      assetTitle: "Sandbag",
      expectedQuantity: 14,
      foundQuantity: null,
      unitOfMeasure: "pcs",
    });
    // Nothing is written: no scan, no status change, no counter move.
    expect(mockDb.auditScan.create).not.toHaveBeenCalled();
    expect(mockDb.auditAsset.updateMany).not.toHaveBeenCalled();
    expect(mockDb.auditSession.update).not.toHaveBeenCalled();
  });

  it("answers a count-less rescan of a found pool with its stored count, not a first-count prompt", async () => {
    // The client took the scan for a first one (its list missed the earlier
    // scan) and sent no count. The server already holds the scan as Found.
    mockDb.auditScan.findFirst.mockResolvedValue({
      id: "scan-1",
      auditAssetId: "audit-asset-pool",
      auditAsset: { expectedQuantity: 14, foundQuantity: 8 },
    });

    const result = await recordAuditScan(scanInput);

    expect(result).toMatchObject({
      status: "recorded",
      scanId: "scan-1",
      auditAssetId: "audit-asset-pool",
      expectedQuantity: 14,
      foundQuantity: 8,
    });
    expect(mockDb.auditScan.create).not.toHaveBeenCalled();
    expect(mockDb.auditAsset.updateMany).not.toHaveBeenCalled();
  });

  it("records the count with the scan and leaves the asset counters as they were", async () => {
    const result = expectRecorded(
      await recordAuditScan({ ...scanInput, foundQuantity: 8 })
    );

    expect(mockDb.auditAsset.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "FOUND",
          expectedQuantity: 14,
          foundQuantity: 8,
        }),
      })
    );
    // A short pool is still one found asset: the gap is in the numbers.
    expect(mockDb.auditSession.update.mock.calls[0][0].data).toEqual({
      foundAssetCount: { increment: 1 },
      missingAssetCount: { increment: -1 },
      unexpectedAssetCount: { increment: 0 },
    });
    expect(createAssetScanNote).toHaveBeenCalledWith(
      expect.objectContaining({ count: { found: 8, expected: 14 } })
    );
    expect(result).toMatchObject({ expectedQuantity: 14, foundQuantity: 8 });
  });

  it("keeps the first count when two first scans of a pool race", async () => {
    // The other scanner's first scan claimed the row with 8; this one sends 10.
    mockDb.auditAsset.updateMany.mockResolvedValue({ count: 0 });
    mockDb.auditAsset.findUnique
      .mockResolvedValueOnce({
        id: "audit-asset-pool",
        expected: true,
        status: "PENDING",
        expectedQuantity: 14,
        foundQuantity: null,
      })
      .mockResolvedValueOnce({ expectedQuantity: 14, foundQuantity: 8 });

    const result = expectRecorded(
      await recordAuditScan({ ...scanInput, foundQuantity: 10 })
    );

    expect(result).toMatchObject({ expectedQuantity: 14, foundQuantity: 8 });
    expect(createAssetScanNote).toHaveBeenCalledWith(
      expect.objectContaining({ count: { found: 8, expected: 14 } })
    );
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "AUDIT_ASSET_SCANNED",
        meta: { isExpected: true, expectedQuantity: 14, foundQuantity: 8 },
      }),
      mockDb
    );
    // The counters already moved for the first scan.
    expect(mockDb.auditSession.update.mock.calls[0][0].data).toEqual({
      foundAssetCount: { increment: 0 },
      missingAssetCount: { increment: 0 },
      unexpectedAssetCount: { increment: 0 },
    });
  });

  it("keeps the first count when two first scans of an unlisted pool race", async () => {
    // The other scanner inserted the UNEXPECTED row with 5; this one sends 3.
    mockDb.auditAsset.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ expectedQuantity: 14, foundQuantity: 5 });
    mockDb.auditAsset.createMany.mockResolvedValue({ count: 0 });
    mockDb.auditAsset.findUniqueOrThrow.mockResolvedValue({
      id: "audit-asset-pool",
      expected: false,
      status: "UNEXPECTED",
      expectedQuantity: 14,
    });

    const result = expectRecorded(
      await recordAuditScan({ ...scanInput, foundQuantity: 3 })
    );

    const write = mockDb.auditAsset.update.mock.calls[0][0];
    expect(write.data).not.toHaveProperty("foundQuantity");
    expect(result).toMatchObject({ foundQuantity: 5 });
    expect(createAssetScanNote).toHaveBeenCalledWith(
      expect.objectContaining({ count: { found: 5, expected: null } })
    );
  });

  it("records a scan from an app build without the count prompt as not counted", async () => {
    const result = expectRecorded(
      await recordAuditScan({ ...scanInput, acceptUncounted: true })
    );

    expect(mockDb.auditAsset.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "FOUND", foundQuantity: null }),
      })
    );
    expect(result.foundQuantity).toBeNull();
  });

  it("replaces the count when the asset is scanned again", async () => {
    mockDb.auditScan.findFirst.mockResolvedValue({
      id: "scan-1",
      auditAssetId: "audit-asset-pool",
      auditAsset: { expectedQuantity: 14, foundQuantity: 6 },
    });
    mockDb.auditAsset.findFirst.mockResolvedValue({
      id: "audit-asset-pool",
      expected: true,
      status: "FOUND",
      expectedQuantity: 14,
      foundQuantity: 6,
    });

    const result = expectRecorded(
      await recordAuditScan({ ...scanInput, foundQuantity: 8 })
    );

    expect(mockDb.auditAsset.updateMany).toHaveBeenCalledWith({
      where: {
        id: "audit-asset-pool",
        status: { in: ["FOUND", "UNEXPECTED"] },
        auditSession: { status: { in: ["PENDING", "ACTIVE"] } },
      },
      data: { foundQuantity: 8, expectedQuantity: 14 },
    });
    // A recount is not a second scan.
    expect(mockDb.auditScan.create).not.toHaveBeenCalled();
    expect(mockDb.auditSession.update).not.toHaveBeenCalled();
    expect(createAuditCountUpdatedNote).toHaveBeenCalledWith(
      expect.objectContaining({ from: 6, count: { found: 8, expected: 14 } })
    );
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "AUDIT_UPDATED",
        field: "foundQuantity",
        fromValue: 6,
        toValue: 8,
      }),
      mockDb
    );
    expect(result.foundQuantity).toBe(8);
  });

  it("writes nothing when a recount repeats the count already recorded", async () => {
    mockDb.auditScan.findFirst.mockResolvedValue({
      id: "scan-1",
      auditAssetId: "audit-asset-pool",
      auditAsset: { expectedQuantity: 14, foundQuantity: 8 },
    });
    mockDb.auditAsset.findFirst.mockResolvedValue({
      id: "audit-asset-pool",
      expected: true,
      status: "FOUND",
      expectedQuantity: 14,
      foundQuantity: 8,
    });

    await recordAuditScan({ ...scanInput, foundQuantity: 8 });

    expect(mockDb.auditAsset.updateMany).not.toHaveBeenCalled();
    expect(createAuditCountUpdatedNote).not.toHaveBeenCalled();
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it("keeps the stored count, without an error, once the audit is finished", async () => {
    // why: both clients retry a refused scan, so a refusal here would loop.
    // The live-status check runs inside the transaction (second findFirst).
    mockDb.auditScan.findFirst.mockResolvedValue({
      id: "scan-1",
      auditAssetId: "audit-asset-pool",
      auditAsset: { expectedQuantity: 14, foundQuantity: 6 },
    });
    mockDb.auditSession.findFirst
      .mockResolvedValueOnce({
        id: "audit-1",
        organizationId: "org-1",
        status: AuditStatus.COMPLETED,
        foundAssetCount: 1,
        unexpectedAssetCount: 0,
      })
      .mockResolvedValueOnce(null);
    mockDb.auditAsset.findFirst.mockResolvedValue({
      id: "audit-asset-pool",
      expected: true,
      status: "FOUND",
      expectedQuantity: 14,
      foundQuantity: 6,
    });

    const result = expectRecorded(
      await recordAuditScan({ ...scanInput, foundQuantity: 8 })
    );

    expect(result.foundQuantity).toBe(6);
    expect(mockDb.auditAsset.updateMany).not.toHaveBeenCalled();
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it("keeps the count of a row whose scan was already removed when the recount arrives", async () => {
    mockDb.auditScan.findFirst.mockResolvedValue({
      id: "scan-1",
      auditAssetId: "audit-asset-pool",
      auditAsset: { expectedQuantity: 14, foundQuantity: 6 },
    });
    mockDb.auditAsset.findFirst.mockResolvedValue({
      id: "audit-asset-pool",
      expected: true,
      status: "MISSING",
      expectedQuantity: 14,
      foundQuantity: null,
    });

    const result = expectRecorded(
      await recordAuditScan({ ...scanInput, foundQuantity: 9 })
    );

    expect(result.foundQuantity).toBeNull();
    expect(mockDb.auditAsset.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a recount when the scan is removed between the read and the write", async () => {
    // The row still reads FOUND, but the removal commits before the write, so
    // the conditional write matches no row.
    mockDb.auditScan.findFirst.mockResolvedValue({
      id: "scan-1",
      auditAssetId: "audit-asset-pool",
      auditAsset: { expectedQuantity: 14, foundQuantity: 6 },
    });
    mockDb.auditAsset.findFirst
      .mockResolvedValueOnce({
        id: "audit-asset-pool",
        expected: true,
        status: "FOUND",
        expectedQuantity: 14,
        foundQuantity: 6,
      })
      .mockResolvedValueOnce({ expectedQuantity: 14, foundQuantity: null });
    mockDb.auditAsset.updateMany.mockResolvedValue({ count: 0 });

    const result = expectRecorded(
      await recordAuditScan({ ...scanInput, foundQuantity: 9 })
    );

    expect(result.foundQuantity).toBeNull();
    expect(createAuditCountUpdatedNote).not.toHaveBeenCalled();
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it("refuses a recount when the audit completes between the read and the write", async () => {
    mockDb.auditScan.findFirst.mockResolvedValue({
      id: "scan-1",
      auditAssetId: "audit-asset-pool",
      auditAsset: { expectedQuantity: 14, foundQuantity: 6 },
    });
    mockDb.auditAsset.findFirst
      .mockResolvedValueOnce({
        id: "audit-asset-pool",
        expected: true,
        status: "FOUND",
        expectedQuantity: 14,
        foundQuantity: 6,
      })
      .mockResolvedValueOnce({ expectedQuantity: 14, foundQuantity: 6 });
    mockDb.auditAsset.updateMany.mockResolvedValue({ count: 0 });

    const result = expectRecorded(
      await recordAuditScan({ ...scanInput, foundQuantity: 9 })
    );

    expect(result.foundQuantity).toBe(6);
    expect(createAuditCountUpdatedNote).not.toHaveBeenCalled();
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it("locks the audit before a recount reads the audit's status", async () => {
    mockDb.auditScan.findFirst.mockResolvedValue({
      id: "scan-1",
      auditAssetId: "audit-asset-pool",
      auditAsset: { expectedQuantity: 14, foundQuantity: 6 },
    });
    mockDb.auditAsset.findFirst.mockResolvedValueOnce({
      id: "audit-asset-pool",
      expected: true,
      status: "FOUND",
      expectedQuantity: 14,
      foundQuantity: 6,
    });
    mockDb.auditAsset.updateMany.mockResolvedValue({ count: 1 });

    await recordAuditScan({ ...scanInput, foundQuantity: 9 });

    const lockIndex = mockDb.$queryRaw.mock.calls.findIndex((call) =>
      /FROM "AuditSession"\s+WHERE id = .* FOR NO KEY UPDATE/s.test(
        call[0].join("")
      )
    );
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    // The recount's own read of the audit's status is the last one made.
    expect(mockDb.$queryRaw.mock.invocationCallOrder[lockIndex]).toBeLessThan(
      mockDb.auditSession.findFirst.mock.invocationCallOrder.at(-1)!
    );
    // Waiting for that lock counts toward the recount's timeout.
    expect(mockDb.$transaction).toHaveBeenLastCalledWith(
      expect.any(Function),
      AUDIT_LOCK_TRANSACTION_OPTIONS
    );
  });

  it("finds the row of a scan that lost its row link and recounts it", async () => {
    mockDb.auditScan.findFirst.mockResolvedValue({
      id: "scan-1",
      auditAssetId: null,
      auditAsset: null,
    });
    mockDb.auditAsset.findFirst.mockResolvedValue({
      id: "audit-asset-pool",
      expected: true,
      status: "FOUND",
      expectedQuantity: 14,
      foundQuantity: 6,
    });

    const result = expectRecorded(
      await recordAuditScan({ ...scanInput, foundQuantity: 10 })
    );

    expect(mockDb.auditAsset.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { auditSessionId: "audit-1", assetId: "pool-1" },
      })
    );
    expect(mockDb.auditAsset.updateMany).toHaveBeenCalledWith({
      where: {
        id: "audit-asset-pool",
        status: { in: ["FOUND", "UNEXPECTED"] },
        auditSession: { status: { in: ["PENDING", "ACTIVE"] } },
      },
      data: { foundQuantity: 10, expectedQuantity: 14 },
    });
    expect(result).toMatchObject({
      auditAssetId: "audit-asset-pool",
      foundQuantity: 10,
    });
  });

  it("compares against the row's snapshot, not the asset's current stock", async () => {
    // The pool grew from 14 to 20 after the audit was created.
    mockDb.asset.findUnique.mockResolvedValue({ ...pool, quantity: 20 });

    const required = await recordAuditScan(scanInput);
    expect(required).toMatchObject({
      status: "count-required",
      expectedQuantity: 14,
    });

    await recordAuditScan({ ...scanInput, foundQuantity: 12 });
    expect(mockDb.auditAsset.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          expectedQuantity: 14,
          foundQuantity: 12,
        }),
      })
    );
  });

  it("gives a row created before audits counted units the stock as its snapshot", async () => {
    mockDb.auditAsset.findUnique.mockResolvedValue({
      id: "audit-asset-pool",
      expected: true,
      status: "PENDING",
      expectedQuantity: null,
      foundQuantity: null,
    });

    await recordAuditScan({ ...scanInput, foundQuantity: 12 });

    expect(mockDb.auditAsset.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          expectedQuantity: 14,
          foundQuantity: 12,
        }),
      })
    );
  });

  it("refuses a count that is not a whole number from zero up", async () => {
    await expect(
      recordAuditScan({ ...scanInput, foundQuantity: -1 })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      recordAuditScan({ ...scanInput, foundQuantity: 2.5 })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      recordAuditScan({
        ...scanInput,
        foundQuantity: MAX_AUDIT_FOUND_QUANTITY + 1,
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(mockDb.auditScan.create).not.toHaveBeenCalled();
  });

  it("ignores a count sent for an individual asset", async () => {
    mockDb.asset.findUnique.mockResolvedValue({
      ...pool,
      type: "INDIVIDUAL",
      quantity: null,
    });
    mockDb.auditAsset.findUnique.mockResolvedValue({
      id: "audit-asset-camera",
      expected: true,
      status: "PENDING",
      expectedQuantity: null,
    });

    const result = expectRecorded(
      await recordAuditScan({ ...scanInput, foundQuantity: 3 })
    );

    const claimData = mockDb.auditAsset.updateMany.mock.calls[0][0].data;
    expect(claimData).not.toHaveProperty("foundQuantity");
    expect(claimData).not.toHaveProperty("expectedQuantity");
    expect(result).toMatchObject({
      expectedQuantity: null,
      foundQuantity: null,
    });
  });

  it("gives an unexpected quantity-tracked asset its stock as the snapshot", async () => {
    mockDb.auditAsset.findUnique.mockResolvedValue(null);
    mockDb.auditAsset.createMany.mockResolvedValue({ count: 1 });
    mockDb.auditAsset.findUniqueOrThrow.mockResolvedValue({
      id: "audit-asset-new",
      expected: false,
      status: "UNEXPECTED",
      expectedQuantity: 14,
    });

    await recordAuditScan({ ...scanInput, foundQuantity: 5 });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            expected: false,
            expectedQuantity: 14,
            foundQuantity: 5,
          }),
        ],
      })
    );
  });
});

describe("getAssetsForAuditSession: unit counts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("selects and maps the counts of the overview rows", async () => {
    mockDb.auditAsset.findMany.mockResolvedValue([
      {
        id: "audit-asset-pool",
        assetId: "pool-1",
        expected: true,
        status: "FOUND",
        expectedQuantity: 14,
        foundQuantity: 8,
        _count: { notes: 0, images: 0 },
      },
      {
        id: "audit-asset-camera",
        assetId: "camera-1",
        expected: true,
        status: "FOUND",
        expectedQuantity: null,
        foundQuantity: null,
        _count: { notes: 0, images: 0 },
      },
    ]);
    mockDb.asset.findMany.mockResolvedValue([
      {
        id: "camera-1",
        title: "Camera",
        unitOfMeasure: null,
        assetLocations: [],
        custody: [],
      },
      {
        id: "pool-1",
        title: "Sandbag",
        unitOfMeasure: "pcs",
        assetLocations: [],
        custody: [],
      },
    ]);

    const result = await getAssetsForAuditSession({
      request: new Request("http://localhost/audits/audit-1/overview"),
      organizationId: "org-1",
      auditSessionId: "audit-1",
      custodySearchScope: "all",
    });

    const rowSelect = mockDb.auditAsset.findMany.mock.calls[0][0].select;
    expect(rowSelect).toMatchObject({
      expectedQuantity: true,
      foundQuantity: true,
    });
    const assetSelect = mockDb.asset.findMany.mock.calls[0][0].select;
    expect(assetSelect).toMatchObject({ unitOfMeasure: true });

    const byId = Object.fromEntries(
      result.items.map((item) => [item.id, item])
    );
    expect(byId["pool-1"]).toMatchObject({
      unitOfMeasure: "pcs",
      auditData: { expectedQuantity: 14, foundQuantity: 8 },
    });
    expect(byId["camera-1"].auditData).toMatchObject({
      expectedQuantity: null,
      foundQuantity: null,
    });
  });
});

describe("getAssetsForAuditSession: the split of the located lines", () => {
  /** A located expected row, with the counts it was saved with. */
  const located = (
    assetId: string,
    expectedQuantity: number | null,
    foundQuantity: number | null
  ) => ({
    id: `audit-asset-${assetId}`,
    assetId,
    expected: true,
    status: "FOUND",
    expectedQuantity,
    foundQuantity,
    _count: { notes: 0, images: 0 },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // The located rows: an individual asset, a pool counted in full, one
    // counted short and one without a count.
    mockDb.auditAsset.findMany.mockResolvedValue([
      located("camera", null, null),
      located("full", 6, 6),
      located("short", 14, 8),
      located("uncounted", 4, null),
    ]);
    mockDb.asset.findMany.mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          where.id.in.map((id) => ({
            id,
            title: id,
            unitOfMeasure: null,
            assetLocations: [],
            custody: [],
          }))
        )
    );
  });

  /** The asset ids the overview lists under a filter. */
  async function listed(auditStatus: string) {
    const result = await getAssetsForAuditSession({
      request: new Request(
        `http://localhost/audits/audit-1/overview?auditStatus=${auditStatus}`
      ),
      organizationId: "org-1",
      auditSessionId: "audit-1",
      custodySearchScope: "all",
    });
    return result.items.map((item) => item.id).sort();
  }

  it.each([
    ["FULLY_FOUND", ["camera", "full"]],
    ["COUNTED_SHORT", ["short"]],
    ["NOT_COUNTED", ["uncounted"]],
    ["FOUND", ["camera", "full", "short", "uncounted"]],
  ])(
    "lists under %s the rows its statistics card counts",
    async (filter, ids) => {
      expect(await listed(filter)).toEqual(ids);
      expect(mockDb.auditAsset.findMany.mock.calls[0][0].where).toMatchObject({
        auditSessionId: "audit-1",
        status: "FOUND",
      });
    }
  );
});

describe("getAssetsForAuditSession: search", () => {
  /** One audit row per asset id, as the audit-asset lookup returns them. */
  const auditRows = (...assetIds: string[]) =>
    assetIds.map((assetId) => ({
      id: `audit-asset-${assetId}`,
      assetId,
      expected: true,
      status: "PENDING",
      expectedQuantity: null,
      foundQuantity: null,
      _count: { notes: 0, images: 0 },
    }));

  const search = (s: string) =>
    getAssetsForAuditSession({
      request: new Request(
        `http://localhost/audits/audit-1/overview?${new URLSearchParams({ s })}`
      ),
      organizationId: "org-1",
      auditSessionId: "audit-1",
      custodySearchScope: "all",
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.auditAsset.findMany.mockResolvedValue(
      auditRows("row-220", "row-229", "projector")
    );
    mockDb.asset.findMany.mockResolvedValue([]);
  });

  it("searches every comma-separated term among the audit's own assets", async () => {
    // why: the shared asset search runs as raw SQL. One row here is an asset
    // outside this audit, which the result must still leave out.
    mockDb.$queryRaw.mockResolvedValue([
      { id: "row-220" },
      { id: "row-229" },
      { id: "elsewhere" },
    ]);

    await search("220, 229");

    const [query] = mockDb.$queryRaw.mock.calls[0] as [Prisma.Sql];
    // Both terms reach the shared search as bound values.
    expect(query.values).toEqual(expect.arrayContaining(["%220%", "%229%"]));
    // The search is limited to the audit's assets inside the query, so the
    // match ceiling counts matches in this audit and not in the workspace.
    expect(query.values).toContainEqual(["row-220", "row-229", "projector"]);
    expect(query.sql).toContain('"id" = ANY(');

    expect(mockDb.asset.findMany.mock.calls[0][0].where).toMatchObject({
      organizationId: "org-1",
      id: { in: ["row-220", "row-229"] },
    });
  });

  it("tells the reader to narrow a search that matched too many assets", async () => {
    // why: the shared search runs as raw SQL; this is a workspace where one
    // term matches more assets than a single query may name.
    mockDb.$queryRaw.mockResolvedValue(
      Array.from({ length: MAX_MATCHED_ASSET_SEARCH_IDS + 1 }, (_, index) => ({
        id: `asset-${index}`,
      }))
    );

    await expect(search("a")).rejects.toMatchObject({
      status: 400,
      message: ASSET_SEARCH_CEILING_MESSAGE,
    });
  });

  it("matches nothing for a search with no searchable term", async () => {
    await search(" , ");

    expect(mockDb.$queryRaw).not.toHaveBeenCalled();
    expect(mockDb.asset.findMany.mock.calls[0][0].where).toMatchObject({
      id: { in: [] },
    });
  });
});

describe("getAuditScans: unit counts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // why: the session lookup org-scopes the read before any mapping runs.
    mockDb.auditSession.findFirst.mockResolvedValue({ id: "audit-1" });
  });

  it("returns the counts and unit of a quantity-tracked scan", async () => {
    mockDb.auditScan.findMany.mockResolvedValue([
      {
        id: "scan-1",
        code: "l7v9hxcee9",
        assetId: "pool-1",
        asset: {
          id: "pool-1",
          title: "Sandbag",
          unitOfMeasure: "pcs",
          assetLocations: [],
        },
        auditAsset: {
          id: "audit-asset-pool",
          expected: true,
          expectedQuantity: 14,
          foundQuantity: 8,
          _count: { notes: 0, images: 0 },
        },
        assetTitle: "Sandbag",
        wasExpected: true,
        scannedAt: new Date("2026-11-04T10:00:00Z"),
      },
    ]);

    const [scan] = await getAuditScans({
      auditSessionId: "audit-1",
      organizationId: "org-1",
    });

    expect(scan).toMatchObject({
      expectedQuantity: 14,
      foundQuantity: 8,
      unitOfMeasure: "pcs",
    });
  });

  it("selects the count fields the phone and the web scanner read", async () => {
    // Producer side of the mobile audit payload: dropping any of these from
    // the select turns counting off on the phone without an error.
    mockDb.auditScan.findMany.mockResolvedValue([]);

    await getAuditScans({ auditSessionId: "audit-1", organizationId: "org-1" });

    const { include } = mockDb.auditScan.findMany.mock.calls[0][0];
    expect(include.asset.select).toMatchObject({ unitOfMeasure: true });
    expect(include.auditAsset.select).toMatchObject({
      expectedQuantity: true,
      foundQuantity: true,
    });
  });

  it("returns null counts for an individual asset", async () => {
    mockDb.auditScan.findMany.mockResolvedValue([
      {
        id: "scan-2",
        code: "camera",
        assetId: "camera-1",
        asset: {
          id: "camera-1",
          title: "Camera",
          unitOfMeasure: null,
          assetLocations: [],
        },
        auditAsset: {
          id: "audit-asset-camera",
          expected: true,
          expectedQuantity: null,
          foundQuantity: null,
          _count: { notes: 0, images: 0 },
        },
        assetTitle: "Camera",
        wasExpected: true,
        scannedAt: new Date("2026-11-04T10:00:00Z"),
      },
    ]);

    const [scan] = await getAuditScans({
      auditSessionId: "audit-1",
      organizationId: "org-1",
    });

    expect(scan).toMatchObject({
      expectedQuantity: null,
      foundQuantity: null,
      unitOfMeasure: null,
    });
  });
});

describe("audit unit counts: surplus and location scope", () => {
  type TransactionCallback = (tx: typeof mockDb) => unknown;

  const pool = {
    id: "pool-1",
    title: "Sandbag",
    organizationId: "org-1",
    sequentialId: "SAM-0001",
    type: "QUANTITY_TRACKED",
    quantity: 14,
    unitOfMeasure: "pcs",
  };

  /** Mocks for a fresh audit created by createAuditSession. */
  function mockCreate() {
    mockDb.auditSession.create.mockResolvedValue({ id: "audit-1" });
    mockDb.auditSession.findFirst.mockResolvedValue({
      id: "audit-1",
      assignments: [],
    });
    mockDb.auditAsset.createMany.mockResolvedValue({ count: 1 });
    mockDb.auditAsset.findMany.mockResolvedValue([]);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.$transaction.mockImplementation((cb: TransactionCallback) =>
      cb(mockDb)
    );
    // why: with no user the asset-note helpers return early; notes are not
    // under test here.
    mockDb.user.findUnique.mockResolvedValue(null);
    mockDb.assetLocation.findMany.mockResolvedValue([]);
    // why: an earlier describe may leave a raw-query answer behind; the scan
    // needs its session lock to find the audit.
    answerMembershipLockFromFixture();
  });

  it("records a count above the expectation", async () => {
    mockDb.auditSession.findFirst.mockResolvedValue({
      id: "audit-1",
      organizationId: "org-1",
      status: AuditStatus.ACTIVE,
      startedAt: new Date(),
      scopeMeta: null,
      foundAssetCount: 0,
      unexpectedAssetCount: 0,
    });
    mockDb.asset.findUnique.mockResolvedValue(pool);
    mockDb.auditScan.findFirst.mockResolvedValue(null);
    mockDb.auditScan.create.mockResolvedValue({ id: "scan-1" });
    mockDb.auditSession.update.mockResolvedValue({
      foundAssetCount: 1,
      unexpectedAssetCount: 0,
    });
    mockDb.auditAsset.findUnique.mockResolvedValue({
      id: "audit-asset-pool",
      expected: true,
      status: "PENDING",
      expectedQuantity: 14,
    });
    mockDb.auditAsset.updateMany.mockResolvedValue({ count: 1 });

    const result = expectRecorded(
      await recordAuditScan({
        auditSessionId: "audit-1",
        qrId: "qr-1",
        assetId: "pool-1",
        userId: "user-1",
        organizationId: "org-1",
        foundQuantity: 16,
      })
    );

    // A surplus is a finding: 16 found against 14 expected is stored as is.
    expect(result).toMatchObject({ expectedQuantity: 14, foundQuantity: 16 });
  });

  it("expects only the units placed at the audited locations", async () => {
    // A pool of 14 split 10 at Studio A and 4 at Studio B, audited at A.
    mockDb.asset.findMany.mockResolvedValue([
      {
        id: "pool-1",
        title: "Sandbag",
        type: "QUANTITY_TRACKED",
        quantity: 14,
      },
      { id: "camera-1", title: "Camera", type: "INDIVIDUAL", quantity: null },
    ]);
    mockDb.assetLocation.findMany.mockResolvedValue([
      {
        assetId: "pool-1",
        locationId: "studio-a",
        assetKitId: null,
        quantity: 10,
      },
      {
        assetId: "pool-1",
        locationId: "studio-b",
        assetKitId: null,
        quantity: 4,
      },
    ]);
    mockCreate();

    await createAuditSession({
      name: "Studio A check",
      assetIds: ["pool-1", "camera-1"],
      organizationId: "org-1",
      createdById: "user-1",
      scopeMeta: { locationIds: ["studio-a"] },
    });

    expect(mockDb.assetLocation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { assetId: { in: ["pool-1"] } } })
    );
    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "pool-1", expectedQuantity: 10 }),
        expect.objectContaining({
          assetId: "camera-1",
          expectedQuantity: null,
        }),
      ],
    });
  });

  it("never expects more than the pool when placements overlap", async () => {
    // 14 placed by hand at Studio plus a 4-unit kit slice whose kit is also at
    // Studio: the two placements describe the same units, so 14, not 18.
    mockDb.asset.findMany.mockResolvedValue([
      {
        id: "pool-1",
        title: "Sandbag",
        type: "QUANTITY_TRACKED",
        quantity: 14,
      },
    ]);
    mockDb.assetLocation.findMany.mockResolvedValue([
      {
        assetId: "pool-1",
        locationId: "studio",
        assetKitId: null,
        quantity: 14,
      },
      {
        assetId: "pool-1",
        locationId: "studio",
        assetKitId: "asset-kit-1",
        quantity: 4,
      },
    ]);
    mockCreate();

    await createAuditSession({
      name: "Studio check",
      assetIds: ["pool-1"],
      organizationId: "org-1",
      createdById: "user-1",
      scopeMeta: { locationIds: ["studio"] },
    });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "pool-1", expectedQuantity: 14 }),
      ],
    });
  });

  it("counts a kit's units once where hand placements at its location already claim them", async () => {
    // A pool of 10 placed by hand at Warehouse (8) and Van (2), with 2 units
    // in a kit at Van. The hand-placed 2 at Van are the kit's units.
    mockDb.asset.findMany.mockResolvedValue([
      { id: "pool-1", title: "Filter", type: "QUANTITY_TRACKED", quantity: 10 },
    ]);
    mockDb.assetLocation.findMany.mockResolvedValue([
      {
        assetId: "pool-1",
        locationId: "warehouse",
        assetKitId: null,
        quantity: 8,
      },
      { assetId: "pool-1", locationId: "van", assetKitId: null, quantity: 2 },
      {
        assetId: "pool-1",
        locationId: "van",
        assetKitId: "asset-kit-1",
        quantity: 2,
      },
    ]);
    mockCreate();

    await createAuditSession({
      name: "Van check",
      assetIds: ["pool-1"],
      organizationId: "org-1",
      createdById: "user-1",
      scopeMeta: { locationIds: ["van"] },
    });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "pool-1", expectedQuantity: 2 }),
      ],
    });
  });

  it("adds a kit's units at its location when no hand placement claims them", async () => {
    // 6 of 10 placed by hand at Warehouse, 2 more in a kit at Van.
    mockDb.asset.findMany.mockResolvedValue([
      { id: "pool-1", title: "Filter", type: "QUANTITY_TRACKED", quantity: 10 },
    ]);
    mockDb.assetLocation.findMany.mockResolvedValue([
      {
        assetId: "pool-1",
        locationId: "warehouse",
        assetKitId: null,
        quantity: 6,
      },
      {
        assetId: "pool-1",
        locationId: "van",
        assetKitId: "asset-kit-1",
        quantity: 2,
      },
    ]);
    mockCreate();

    await createAuditSession({
      name: "Warehouse and Van check",
      assetIds: ["pool-1"],
      organizationId: "org-1",
      createdById: "user-1",
      scopeMeta: { locationIds: ["warehouse", "van"] },
    });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "pool-1", expectedQuantity: 8 }),
      ],
    });
  });

  it("takes nothing off hand-placed units at a location with no kit", async () => {
    // A pool of 10 placed by hand at Warehouse (8) and Van (2), with 2 units
    // in a kit at Depot. Warehouse holds 8 and Depot the kit's 2.
    mockDb.asset.findMany.mockResolvedValue([
      { id: "pool-1", title: "Filter", type: "QUANTITY_TRACKED", quantity: 10 },
    ]);
    mockDb.assetLocation.findMany.mockResolvedValue([
      {
        assetId: "pool-1",
        locationId: "warehouse",
        assetKitId: null,
        quantity: 8,
      },
      { assetId: "pool-1", locationId: "van", assetKitId: null, quantity: 2 },
      {
        assetId: "pool-1",
        locationId: "depot",
        assetKitId: "asset-kit-1",
        quantity: 2,
      },
    ]);
    mockCreate();

    await createAuditSession({
      name: "Warehouse and Depot check",
      assetIds: ["pool-1"],
      organizationId: "org-1",
      createdById: "user-1",
      scopeMeta: { locationIds: ["warehouse", "depot"] },
    });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "pool-1", expectedQuantity: 10 }),
      ],
    });
  });

  it("expects the whole pool when none of it is placed at the audited locations", async () => {
    mockDb.asset.findMany.mockResolvedValue([
      {
        id: "pool-1",
        title: "Sandbag",
        type: "QUANTITY_TRACKED",
        quantity: 14,
      },
    ]);
    mockCreate();

    await createAuditSession({
      name: "Studio C check",
      assetIds: ["pool-1"],
      organizationId: "org-1",
      createdById: "user-1",
      scopeMeta: { locationIds: ["studio-c"] },
    });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "pool-1", expectedQuantity: 14 }),
      ],
    });
  });

  it("expects the units in the kit for a kit audit", async () => {
    // A 200-unit pool with 4 units in the audited kit.
    mockDb.asset.findMany.mockResolvedValue([
      { id: "pool-1", title: "Cable", type: "QUANTITY_TRACKED", quantity: 200 },
    ]);
    mockDb.assetKit.groupBy.mockResolvedValue([
      { assetId: "pool-1", _sum: { quantity: 4 } },
    ]);
    mockCreate();

    await createAuditSession({
      name: "Kit check",
      assetIds: ["pool-1"],
      organizationId: "org-1",
      createdById: "user-1",
      scopeMeta: { kitIds: ["kit-1"] },
    });

    expect(mockDb.assetKit.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { assetId: { in: ["pool-1"] }, kitId: { in: ["kit-1"] } },
      })
    );
    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "pool-1", expectedQuantity: 4 }),
      ],
    });
  });

  it("expects the units a person holds for a custody audit", async () => {
    mockDb.asset.findMany.mockResolvedValue([
      { id: "pool-1", title: "Cable", type: "QUANTITY_TRACKED", quantity: 200 },
    ]);
    mockDb.custody.groupBy.mockResolvedValue([
      { assetId: "pool-1", _sum: { quantity: 3 } },
    ]);
    mockCreate();

    await createAuditSession({
      name: "Custody check",
      assetIds: ["pool-1"],
      organizationId: "org-1",
      createdById: "user-1",
      scopeMeta: { custodianUserId: "user-7" },
    });

    expect(mockDb.custody.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          assetId: { in: ["pool-1"] },
          custodian: { userId: "user-7" },
        },
      })
    );
    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "pool-1", expectedQuantity: 3 }),
      ],
    });
  });

  it("expects the whole pool when the audit has no unit scope", async () => {
    mockDb.asset.findMany.mockResolvedValue([
      {
        id: "pool-1",
        title: "Sandbag",
        type: "QUANTITY_TRACKED",
        quantity: 14,
      },
    ]);
    mockCreate();

    await createAuditSession({
      name: "Selection check",
      assetIds: ["pool-1"],
      organizationId: "org-1",
      createdById: "user-1",
    });

    expect(mockDb.assetLocation.findMany).not.toHaveBeenCalled();
    expect(mockDb.assetKit.groupBy).not.toHaveBeenCalled();
    expect(mockDb.custody.groupBy).not.toHaveBeenCalled();
    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "pool-1", expectedQuantity: 14 }),
      ],
    });
  });

  it("snapshots assets added to a location audit at its locations", async () => {
    mockDb.auditSession.findUnique.mockResolvedValue({
      id: "audit-1",
      name: "Studio A check",
      status: "PENDING",
      scopeMeta: { locationIds: ["studio-a"] },
    });
    mockDb.auditSession.updateMany.mockResolvedValue({ count: 1 });
    mockDb.auditAsset.findMany.mockResolvedValue([]);
    // First read: the org guard. Second: the unit snapshot.
    mockDb.asset.findMany
      .mockResolvedValueOnce([{ id: "pool-1" }])
      .mockResolvedValueOnce([
        { id: "pool-1", type: "QUANTITY_TRACKED", quantity: 14 },
      ])
      .mockResolvedValue([]);
    mockDb.assetLocation.findMany.mockResolvedValue([
      {
        assetId: "pool-1",
        locationId: "studio-a",
        assetKitId: null,
        quantity: 10,
      },
    ]);

    await addAssetsToAudit({
      auditId: "audit-1",
      assetIds: ["pool-1"],
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "pool-1", expectedQuantity: 10 }),
      ],
      skipDuplicates: true,
    });
  });

  it("expects the whole pool of a pool added by hand with nothing placed at the audited locations", async () => {
    mockDb.auditSession.findUnique.mockResolvedValue({
      id: "audit-1",
      name: "Studio A check",
      status: "PENDING",
      scopeMeta: { locationIds: ["studio-a"] },
    });
    mockDb.auditSession.updateMany.mockResolvedValue({ count: 1 });
    mockDb.auditAsset.findMany.mockResolvedValue([]);
    mockDb.asset.findMany
      .mockResolvedValueOnce([{ id: "pool-1" }])
      .mockResolvedValueOnce([
        { id: "pool-1", type: "QUANTITY_TRACKED", quantity: 14 },
      ])
      .mockResolvedValue([]);
    mockDb.assetLocation.findMany.mockResolvedValue([]);

    await addAssetsToAudit({
      auditId: "audit-1",
      assetIds: ["pool-1"],
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "pool-1", expectedQuantity: 14 }),
      ],
      skipDuplicates: true,
    });
  });

  it("snapshots an unexpected pool at the audited locations", async () => {
    mockDb.auditSession.findFirst.mockResolvedValue({
      id: "audit-1",
      organizationId: "org-1",
      status: AuditStatus.ACTIVE,
      startedAt: new Date(),
      scopeMeta: { locationIds: ["studio-a"] },
      foundAssetCount: 0,
      unexpectedAssetCount: 0,
    });
    mockDb.asset.findUnique.mockResolvedValue(pool);
    mockDb.assetLocation.findMany.mockResolvedValue([
      {
        assetId: "pool-1",
        locationId: "studio-a",
        assetKitId: null,
        quantity: 3,
      },
    ]);
    mockDb.auditScan.findFirst.mockResolvedValue(null);
    mockDb.auditScan.create.mockResolvedValue({ id: "scan-1" });
    mockDb.auditSession.update.mockResolvedValue({
      foundAssetCount: 0,
      unexpectedAssetCount: 1,
    });
    mockDb.auditAsset.findUnique.mockResolvedValue(null);
    mockDb.auditAsset.createMany.mockResolvedValue({ count: 1 });
    mockDb.auditAsset.findUniqueOrThrow.mockResolvedValue({
      id: "audit-asset-new",
      expected: false,
      status: "UNEXPECTED",
      expectedQuantity: 3,
    });

    await recordAuditScan({
      auditSessionId: "audit-1",
      qrId: "qr-1",
      assetId: "pool-1",
      userId: "user-1",
      organizationId: "org-1",
      foundQuantity: 5,
    });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({ expectedQuantity: 3, foundQuantity: 5 }),
        ],
      })
    );
  });

  it("expects the whole pool of an unexpected pool with nothing placed at the audited locations", async () => {
    mockDb.auditSession.findFirst.mockResolvedValue({
      id: "audit-1",
      organizationId: "org-1",
      status: AuditStatus.ACTIVE,
      startedAt: new Date(),
      scopeMeta: { locationIds: ["studio-a"] },
      foundAssetCount: 0,
      unexpectedAssetCount: 0,
    });
    mockDb.asset.findUnique.mockResolvedValue(pool);
    mockDb.assetLocation.findMany.mockResolvedValue([]);
    mockDb.auditScan.findFirst.mockResolvedValue(null);
    mockDb.auditScan.create.mockResolvedValue({ id: "scan-1" });
    mockDb.auditSession.update.mockResolvedValue({
      foundAssetCount: 0,
      unexpectedAssetCount: 1,
    });
    mockDb.auditAsset.findUnique.mockResolvedValue(null);
    mockDb.auditAsset.createMany.mockResolvedValue({ count: 1 });
    mockDb.auditAsset.findUniqueOrThrow.mockResolvedValue({
      id: "audit-asset-new",
      expected: false,
      status: "UNEXPECTED",
      expectedQuantity: 14,
    });

    await recordAuditScan({
      auditSessionId: "audit-1",
      qrId: "qr-1",
      assetId: "pool-1",
      userId: "user-1",
      organizationId: "org-1",
      foundQuantity: 5,
    });

    expect(mockDb.auditAsset.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({ expectedQuantity: 14, foundQuantity: 5 }),
        ],
      })
    );
  });
});

describe("getAuditResult", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("leaves a scanned asset deleted since out, as the scan drawer does", async () => {
    // An audit expecting two assets: one not scanned yet, one scanned and
    // then deleted, which took its row with it.
    mockDb.auditAsset.findMany.mockResolvedValue([
      {
        expected: true,
        status: "PENDING",
        expectedQuantity: null,
        foundQuantity: null,
      },
    ]);

    const result = await getAuditResult("audit-1", {
      isAuditCompleted: false,
    });
    const drawer = auditDrawerResult({
      expectedAssets: [{ id: "laptop", rowStatus: "PENDING" }],
      scans: [{ assetId: "", assetDeleted: true }],
      auditCounts: {},
      isAuditCompleted: false,
    });

    expect(result).toMatchObject({
      expected: 1,
      located: 0,
      found: 0,
      missing: 1,
    });
    expect(result).toEqual(drawer);
  });

  it("reads the rows and the completion state in one snapshot when the caller has no state", async () => {
    // why: the snapshot is a batch transaction; earlier cases replace the
    // mock with the interactive form only.
    mockDb.$transaction.mockImplementationOnce((queries: unknown) =>
      Promise.all(queries as Promise<unknown>[])
    );
    mockDb.auditSession.findFirst.mockResolvedValue({
      completedAt: new Date("2026-12-01T10:00:00Z"),
      expectedAssetCount: 1,
      foundAssetCount: 0,
      missingAssetCount: 1,
      unexpectedAssetCount: 0,
    });
    // A pool the completed audit never found.
    mockDb.auditAsset.findMany.mockResolvedValue([
      {
        expected: true,
        status: "MISSING",
        expectedQuantity: 2,
        foundQuantity: null,
      },
    ]);

    const result = await getAuditResult("audit-1", {
      organizationId: "org-1",
    });

    expect(mockDb.$transaction).toHaveBeenCalledWith(
      [expect.anything(), expect.anything()],
      { isolationLevel: "RepeatableRead" }
    );
    expect(mockDb.auditSession.findFirst).toHaveBeenCalledWith({
      where: { id: "audit-1", organizationId: "org-1" },
      select: {
        completedAt: true,
        expectedAssetCount: true,
        foundAssetCount: true,
        missingAssetCount: true,
        unexpectedAssetCount: true,
      },
    });
    // The rows are read for this workspace's audit only.
    expect(mockDb.auditAsset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          auditSessionId: "audit-1",
          auditSession: { organizationId: "org-1" },
        },
      })
    );
    // Completed, so the missing pool's units are short, not uncounted.
    expect(result.units).toMatchObject({ shortUnits: 2, uncountedRows: 0 });
  });

  it("keeps a completed audit's lines from its counters after an asset's row is gone", async () => {
    // why: the snapshot is a batch transaction; earlier cases replace the
    // mock with the interactive form only.
    mockDb.$transaction.mockImplementationOnce((queries: unknown) =>
      Promise.all(queries as Promise<unknown>[])
    );
    // Completed with 10 expected, 9 found, 1 missing. One found asset was
    // deleted since, which took its row: 9 rows are left.
    mockDb.auditSession.findFirst.mockResolvedValue({
      completedAt: new Date("2026-12-01T10:00:00Z"),
      expectedAssetCount: 10,
      foundAssetCount: 9,
      missingAssetCount: 1,
      unexpectedAssetCount: 0,
    });
    const found = {
      expected: true,
      status: "FOUND",
      expectedQuantity: null,
      foundQuantity: null,
    };
    mockDb.auditAsset.findMany.mockResolvedValue([
      // A pool counted 1 of 2: the rows still split the located lines.
      { ...found, expectedQuantity: 2, foundQuantity: 1 },
      ...Array.from({ length: 7 }, () => found),
      { ...found, status: "MISSING" },
    ]);

    const result = await getAuditResult("audit-1", {
      organizationId: "org-1",
    });

    expect(result).toMatchObject({
      expected: 10,
      located: 9,
      found: 8,
      countedShort: 1,
      notCounted: 0,
      missing: 1,
      unexpected: 0,
      isAuditCompleted: true,
    });
  });

  it("counts an open audit's lines from its rows, not its counters", async () => {
    // why: the snapshot is a batch transaction; earlier cases replace the
    // mock with the interactive form only.
    mockDb.$transaction.mockImplementationOnce((queries: unknown) =>
      Promise.all(queries as Promise<unknown>[])
    );
    mockDb.auditSession.findFirst.mockResolvedValue({
      completedAt: null,
      expectedAssetCount: 10,
      foundAssetCount: 9,
      missingAssetCount: 0,
      unexpectedAssetCount: 0,
    });
    mockDb.auditAsset.findMany.mockResolvedValue([
      {
        expected: true,
        status: "FOUND",
        expectedQuantity: null,
        foundQuantity: null,
      },
    ]);

    const result = await getAuditResult("audit-1", {
      organizationId: "org-1",
    });

    expect(result).toMatchObject({ expected: 1, located: 1, missing: 0 });
  });

  it("reads an open audit's removed scan as not counted in that snapshot", async () => {
    // why: the snapshot is a batch transaction; earlier cases replace the
    // mock with the interactive form only.
    mockDb.$transaction.mockImplementationOnce((queries: unknown) =>
      Promise.all(queries as Promise<unknown>[])
    );
    mockDb.auditSession.findFirst.mockResolvedValue({ completedAt: null });
    mockDb.auditAsset.findMany.mockResolvedValue([
      {
        expected: true,
        status: "MISSING",
        expectedQuantity: 2,
        foundQuantity: null,
      },
    ]);

    const result = await getAuditResult("audit-1", {
      organizationId: "org-1",
    });

    expect(result.units).toMatchObject({ shortUnits: 0, uncountedRows: 1 });
  });

  it("reads the line counts and the split from one query of the audit's rows", async () => {
    mockDb.auditAsset.findMany.mockResolvedValue([]);

    await getAuditResult("audit-1", { isAuditCompleted: false });

    expect(mockDb.auditAsset.findMany).toHaveBeenCalledTimes(1);
    expect(mockDb.auditAsset.findMany).toHaveBeenCalledWith({
      where: { auditSessionId: "audit-1" },
      select: {
        expected: true,
        status: true,
        expectedQuantity: true,
        foundQuantity: true,
      },
    });
  });

  it("splits the located lines into found, counted short and not counted", async () => {
    mockDb.auditAsset.findMany.mockResolvedValue([
      // an individual asset located
      {
        expected: true,
        status: "FOUND",
        expectedQuantity: null,
        foundQuantity: null,
      },
      // counted in full, counted short, located without a count
      {
        expected: true,
        status: "FOUND",
        expectedQuantity: 10,
        foundQuantity: 10,
      },
      {
        expected: true,
        status: "FOUND",
        expectedQuantity: 14,
        foundQuantity: 8,
      },
      {
        expected: true,
        status: "FOUND",
        expectedQuantity: 6,
        foundQuantity: null,
      },
      // a pool the completed audit never found: zero found, not uncounted
      {
        expected: true,
        status: "MISSING",
        expectedQuantity: 5,
        foundQuantity: null,
      },
      // a pool that was not on the list, counted at 3
      {
        expected: false,
        status: "UNEXPECTED",
        expectedQuantity: 20,
        foundQuantity: 3,
      },
    ]);

    const units = {
      quantityRows: 4,
      expectedUnits: 35,
      foundUnits: 18,
      shortUnits: 11,
      uncountedRows: 1,
      unexpectedRows: 1,
      unexpectedUnits: 3,
      unexpectedUncountedRows: 0,
    };
    expect(await getAuditResult("audit-1", { isAuditCompleted: true })).toEqual(
      {
        expected: 5,
        located: 4,
        found: 2,
        countedShort: 1,
        notCounted: 1,
        missing: 1,
        unexpected: 1,
        units,
        unitsAtCompletion: units,
        isAuditCompleted: true,
      }
    );
  });

  it("counts a pool just counted at zero once, as counted short", async () => {
    // why: the line counts and the split come from one read of the rows, so a
    // pool counted at 0 is one counted-short line, never also a missing one.
    mockDb.auditAsset.findMany.mockResolvedValue([
      {
        expected: true,
        status: "FOUND",
        expectedQuantity: 2,
        foundQuantity: 0,
      },
    ]);

    expect(
      await getAuditResult("audit-1", { isAuditCompleted: false })
    ).toMatchObject({
      expected: 1,
      located: 1,
      found: 0,
      countedShort: 1,
      missing: 0,
    });
  });

  it("reads a pool not scanned yet as short once the audit completes", async () => {
    mockDb.auditAsset.findMany.mockResolvedValue([
      {
        expected: true,
        status: "PENDING",
        expectedQuantity: 2,
        foundQuantity: null,
      },
    ]);

    const result = await getAuditResult("audit-1", {
      isAuditCompleted: false,
    });

    expect(result.units).toMatchObject({ shortUnits: 0, uncountedRows: 1 });
    expect(result.unitsAtCompletion).toMatchObject({
      foundUnits: 0,
      shortUnits: 2,
      uncountedRows: 0,
    });
  });

  it("has no unit totals for an audit of individual assets only", async () => {
    const individual = (expected: boolean, status: string) => ({
      expected,
      status,
      expectedQuantity: null,
      foundQuantity: null,
    });
    mockDb.auditAsset.findMany.mockResolvedValue([
      individual(true, "FOUND"),
      individual(true, "FOUND"),
      individual(true, "FOUND"),
      individual(true, "PENDING"),
      individual(false, "UNEXPECTED"),
    ]);

    expect(
      await getAuditResult("audit-1", { isAuditCompleted: false })
    ).toMatchObject({
      expected: 4,
      found: 3,
      missing: 1,
      unexpected: 1,
      countedShort: 0,
      notCounted: 0,
      units: null,
      unitsAtCompletion: null,
    });
  });
});

describe("completeAuditSession, result", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("writes the session's line counters from the rows the result read", async () => {
    mockDb.auditSession.findUnique.mockResolvedValue({
      id: "audit-1",
      status: "ACTIVE",
      scopeMeta: null,
    });
    mockDb.auditSession.updateMany.mockResolvedValue({ count: 1 });
    mockDb.auditAsset.updateMany.mockResolvedValue({ count: 1 });
    mockDb.auditAsset.findMany
      // no pool row lacks its expected units
      .mockResolvedValueOnce([])
      // one asset found, one left unscanned and now MISSING
      .mockResolvedValueOnce([
        {
          expected: true,
          status: "FOUND",
          expectedQuantity: null,
          foundQuantity: null,
        },
        {
          expected: true,
          status: "MISSING",
          expectedQuantity: null,
          foundQuantity: null,
        },
      ]);
    // why: the completion email reads the completed audit; nothing is sent
    // to assignees here.
    mockDb.auditSession.findFirst.mockResolvedValue({
      id: "audit-1",
      name: "ZZ Test Audit",
      description: null,
      dueDate: null,
      completedAt: new Date("2026-11-04T09:00:00Z"),
      organizationId: "org-1",
      organization: { name: "ZZ Test Org", customEmailFooter: null, owner: {} },
      _count: { assets: 2 },
      createdBy: { id: "creator-1", email: "creator@example.com" },
      assignments: [],
    });

    await completeAuditSession({
      sessionId: "audit-1",
      organizationId: "org-1",
      userId: "user-1",
      hints: { locale: "en-US", timeZone: "UTC" } as never,
    });

    // All four, so the completed audit keeps these lines when an asset is
    // deleted later (`auditResultLines` reads them once it is completed).
    expect(mockDb.auditSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          expectedAssetCount: 2,
          foundAssetCount: 1,
          missingAssetCount: 1,
          unexpectedAssetCount: 0,
        }),
      })
    );
  });

  it("writes the note, the email and the event from one result, with a pool counted at zero not found", async () => {
    mockDb.auditSession.findUnique.mockResolvedValue({
      id: "audit-1",
      status: "ACTIVE",
      scopeMeta: null,
    });
    mockDb.auditSession.updateMany.mockResolvedValue({ count: 1 });
    mockDb.auditAsset.updateMany.mockResolvedValue({ count: 0 });
    mockDb.auditAsset.findMany
      // no pool row lacks its expected units
      .mockResolvedValueOnce([])
      // the audit's one pool: 2 expected, scanned and counted at 0
      .mockResolvedValueOnce([
        {
          expected: true,
          status: "FOUND",
          expectedQuantity: 2,
          foundQuantity: 0,
        },
      ]);
    mockDb.auditSession.findFirst.mockResolvedValue({
      id: "audit-1",
      name: "ZZ Test Audit",
      description: null,
      dueDate: null,
      completedAt: new Date("2026-11-04T09:00:00Z"),
      organizationId: "org-1",
      organization: { name: "ZZ Test Org", customEmailFooter: null, owner: {} },
      _count: { assets: 1 },
      createdBy: { id: "creator-1", email: "creator@example.com" },
      assignments: [],
    });

    await completeAuditSession({
      sessionId: "audit-1",
      organizationId: "org-1",
      userId: "user-1",
      hints: { locale: "en-US", timeZone: "UTC" } as never,
    });

    const result = expect.objectContaining({
      expected: 1,
      found: 0,
      countedShort: 1,
      missing: 0,
      units: expect.objectContaining({ foundUnits: 0, shortUnits: 2 }),
    });
    expect(createAuditCompletedNote).toHaveBeenCalledWith(
      expect.objectContaining({ auditSessionId: "audit-1", result })
    );
    expect(sendAuditCompletedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ result })
    );
    // The event reports the same lines as the note, and keeps the split
    // and the units short, which the rows lose when an asset is deleted.
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "AUDIT_COMPLETED",
        meta: {
          expectedCount: 1,
          foundCount: 1,
          missingCount: 0,
          unexpectedCount: 0,
          countedShortCount: 1,
          notCountedCount: 0,
          shortUnits: 2,
        },
      }),
      expect.anything()
    );
    expect(mockDb.auditSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ missingAssetCount: 0 }),
      })
    );
    // The audit's session row is locked before completion reads anything,
    // as every audit write takes it first, so a scan, recount or added asset
    // either commits before the rows are read or waits for completion.
    const lockIndex = mockDb.$queryRaw.mock.calls.findIndex((call) =>
      /FROM "AuditSession"\s+WHERE id = .* FOR NO KEY UPDATE/s.test(
        call[0].join("")
      )
    );
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(mockDb.$queryRaw.mock.invocationCallOrder[lockIndex]).toBeLessThan(
      mockDb.auditSession.findUnique.mock.invocationCallOrder[0]
    );
    // Waiting for that lock counts toward the transaction's timeout, so it
    // gets the budget every writer of the row shares.
    expect(mockDb.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      AUDIT_LOCK_TRANSACTION_OPTIONS
    );
    // The two web-only bulk writers keep LONG_TRANSACTION_OPTIONS.maxWait
    // for a pooled connection, with the shared timeout.
    expect(AUDIT_LOCK_BULK_TRANSACTION_OPTIONS).toEqual({
      maxWait: 6_000,
      timeout: AUDIT_LOCK_TRANSACTION_OPTIONS.timeout,
    });
    // Longer than Prisma's 5 s default, and over before the companion's 20 s
    // request timeout (REQUEST_TIMEOUT_MS), so the phone's single retry never
    // queues behind its own first attempt.
    expect(AUDIT_LOCK_TRANSACTION_OPTIONS.timeout).toBeGreaterThan(5_000);
    expect(
      AUDIT_LOCK_TRANSACTION_OPTIONS.maxWait +
        AUDIT_LOCK_TRANSACTION_OPTIONS.timeout
    ).toBeLessThan(20_000);
  });
});

describe("scheduleNextAuditJob", () => {
  it("logs a queue failure before rethrowing it, for callers that catch it", async () => {
    vi.mocked(scheduler.sendAfter).mockRejectedValueOnce(
      new Error("queue down")
    );
    // why: Logger.error also reports to Sentry; the test only reads the call
    const logged = vi.spyOn(Logger, "error").mockImplementation(() => {});
    try {
      await expect(
        scheduleNextAuditJob({
          data: {
            id: "audit-1",
            hints: {} as never,
            eventType: "audit-reminder-24h" as never,
          },
          when: new Date("2099-01-01T00:00:00Z"),
        })
      ).rejects.toThrow("queue down");
      expect(logged).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Failed to schedule audit job" })
      );
    } finally {
      logged.mockRestore();
    }
  });
});
