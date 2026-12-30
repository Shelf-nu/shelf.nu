/**
 * Who may complete an audit, against a real database and through every way in.
 *
 * An audit with two or more assignees is completed only by a role that manages
 * other people's audits. Each case signs a member with a real membership in,
 * posts to the real route and reads the audit back, so it covers the role
 * lookup, the assignment check, the rule and the write together:
 *
 * - the audit page's action (its header dialog)
 * - the scanner's action (its drawer)
 * - the overview's action (no button posts to it, a request still can)
 * - POST /api/mobile/audits/complete
 *
 * Also covers what the pages are told (`canComplete`, the assignees without a
 * recorded scan), and an assignee added while a completion is on its way.
 *
 * Runs only under `vitest.db.config.ts` (CI "Database tests" job).
 *
 * @see {@link file://./../../app/modules/audit/completion-policy.ts}
 * @see {@link file://./../../app/modules/audit/service.server.ts} completeAuditSession
 */

import type { OrganizationRoles } from "@prisma/client";
import { createActionArgs, createLoaderArgs } from "@mocks/remix";
import type { ActionFunctionArgs } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { SHARED_AUDIT_COMPLETION_MESSAGE } from "~/modules/audit/completion-policy";
import {
  recordAuditScan,
  updateAuditSession,
} from "~/modules/audit/service.server";
import * as auditPage from "~/routes/_layout+/audits.$auditId";
import * as overview from "~/routes/_layout+/audits.$auditId.overview";
import * as scanner from "~/routes/_layout+/audits.$auditId.scan";
import * as mobileDetail from "~/routes/api+/mobile+/audits.$auditId";
import * as mobileComplete from "~/routes/api+/mobile+/audits.complete";

import { cleanupPools, commitTx, pause } from "./booking-sources-helpers";
import { disconnectTestDb, getTestDb } from "./client";
import type { SeededOrgWithPool } from "./fixtures";
import { seedOrgWithPool } from "./fixtures";

const caller = vi.hoisted(() => ({ userId: "", organizationId: "" }));

// why: external auth (Supabase JWT). The caller's role is still read from
// their real membership row by `getMobileUserContext`.
vi.mock("~/modules/api/mobile-auth.server", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  requireMobileAuth: vi.fn(async () => ({ user: { id: caller.userId } })),
  requireOrganizationAccess: vi.fn(async () => caller.organizationId),
  requireMobilePermission: vi.fn(async () => undefined),
}));

// why: rate limiting is infra, not the behaviour under test
vi.mock("~/utils/rate-limit.server", () => ({
  enforceUserRateLimit: vi.fn(async () => undefined),
}));

// why: completing an audit emails and pushes to people; nothing may leave the
// test process
vi.mock("~/emails/mail.server", () => ({
  sendEmail: vi.fn(),
  sendEmailAndWait: vi.fn(async () => true),
}));
vi.mock("~/modules/push/service.server", () => ({ sendPush: vi.fn() }));

const ROLES = ["OWNER", "ADMIN", "MANAGER", "SELF_SERVICE", "BASE"] as const;
type Role = (typeof ROLES)[number];

const NOT_ASSIGNED =
  "Only users assigned to this audit can perform this action. Please contact the audit creator to be assigned.";

let pool: SeededOrgWithPool;
const memberIds = {} as Record<Role, string>;
/** Two more members, to share an audit with. */
const others: string[] = [];

/** Adds a member holding `role` to the workspace. */
async function addMember(firstName: string, role: OrganizationRoles) {
  const { id } = await getTestDb().user.create({
    data: {
      email: `zz-${firstName}-${pool.organizationId}@example.com`.toLowerCase(),
      firstName,
      lastName: "ZZ",
      userOrganizations: {
        create: { organizationId: pool.organizationId, roles: [role] },
      },
    },
    select: { id: true },
  });
  return id;
}

/** An active audit of the pool, assigned to `assigneeIds`. */
async function seedAudit(assigneeIds: string[]) {
  const { id } = await getTestDb().auditSession.create({
    data: {
      name: "ZZ Shared audit",
      status: "ACTIVE",
      startedAt: new Date(),
      expectedAssetCount: 1,
      missingAssetCount: 1,
      createdById: pool.userId,
      organizationId: pool.organizationId,
      assignments: { create: assigneeIds.map((userId) => ({ userId })) },
      assets: {
        create: {
          assetId: pool.assetId,
          expected: true,
          status: "PENDING",
          expectedQuantity: 10,
        },
      },
    },
    select: { id: true },
  });
  return id;
}

/** The audit's status as stored. */
async function storedStatus(auditId: string) {
  const { status } = await getTestDb().auditSession.findUniqueOrThrow({
    where: { id: auditId },
    select: { status: true },
  });
  return status;
}

/** Route arguments as `userId`, for the audit's page or the phone's request. */
function routeArgs(auditId: string, userId: string, body?: BodyInit) {
  caller.userId = userId;
  return {
    request: new Request(
      `http://localhost/audits/${auditId}?orgId=${pool.organizationId}`,
      body ? { method: "POST", body } : undefined
    ),
    params: { auditId },
    context: {
      getSession: () => ({ userId, email: "zz@example.com" }),
    } as never,
  };
}

/** Completes from a web page whose `action` this is. */
const completeOnWeb =
  (action: (args: ActionFunctionArgs) => Promise<unknown>) =>
  (auditId: string, userId: string) => {
    const form = new FormData();
    form.set("intent", "complete-audit");
    return action(createActionArgs(routeArgs(auditId, userId, form)));
  };

/** Every way to complete an audit. */
const WAYS = {
  "the audit page": completeOnWeb(auditPage.action),
  "the scanner": completeOnWeb(scanner.action),
  "the overview": completeOnWeb(overview.action),
  "the phone app": (auditId: string, userId: string) =>
    mobileComplete.action(
      createActionArgs(
        routeArgs(auditId, userId, JSON.stringify({ sessionId: auditId }))
      )
    ),
};
type Way = keyof typeof WAYS;

/** Runs a completion and reports the stored status and the refusal, if any. */
async function complete(way: Way, auditId: string, userId: string) {
  // A refusal is `data({ error }, { status })`; success a payload or redirect.
  const answer = (await WAYS[way](auditId, userId)) as {
    data?: { error?: { message: string } | null };
    init?: ResponseInit | null;
  };
  const message = answer.data?.error?.message;
  return {
    stored: await storedStatus(auditId),
    ...(message ? { refused: message, status: answer.init?.status } : {}),
  };
}

const COMPLETED = { stored: "COMPLETED" };
const refusedWith = (message: string) => ({
  stored: "ACTIVE",
  refused: message,
  status: 403,
});

beforeAll(async () => {
  pool = await commitTx((tx) =>
    seedOrgWithPool(tx, { total: 10, placements: [] })
  );
  caller.organizationId = pool.organizationId;
  await getTestDb().organization.update({
    where: { id: pool.organizationId },
    data: { auditsEnabled: true },
  });
  for (const role of ROLES) memberIds[role] = await addMember(role, role);
  others.push(await addMember("Ann", "BASE"), await addMember("Bo", "BASE"));
}, 60_000);

afterAll(async () => {
  await cleanupPools([pool]);
  await getTestDb().user.deleteMany({
    where: { id: { in: [...Object.values(memberIds), ...others] } },
  });
  await disconnectTestDb();
}, 60_000);

describe.each(Object.keys(WAYS) as Way[])("completing from %s", (way) => {
  it.each(["OWNER", "ADMIN", "MANAGER"] as const)(
    "%s completes an audit with no, one or two other assignees",
    async (role) => {
      for (const assignees of [[], others.slice(0, 1), others]) {
        const auditId = await seedAudit(assignees);
        expect(await complete(way, auditId, memberIds[role])).toEqual(
          COMPLETED
        );
      }
    }
  );

  it.each(["SELF_SERVICE", "BASE"] as const)(
    "%s completes the audit assigned to them alone, not one they share",
    async (role) => {
      const me = memberIds[role];

      const unassigned = await seedAudit([]);
      expect(await complete(way, unassigned, me)).toEqual(
        refusedWith(NOT_ASSIGNED)
      );

      const own = await seedAudit([me]);
      expect(await complete(way, own, me)).toEqual(COMPLETED);

      const shared = await seedAudit([me, others[0]]);
      expect(await complete(way, shared, me)).toEqual(
        refusedWith(SHARED_AUDIT_COMPLETION_MESSAGE)
      );
    }
  );
});

describe("an assignee added while a completion is on its way", () => {
  it("is counted, so the completion is refused", async () => {
    const me = memberIds.SELF_SERVICE;
    const auditId = await seedAudit([me]);

    let update!: Promise<unknown>;
    let completion!: ReturnType<typeof complete>;
    // Hold the audit's row so both queue on it: the edit first, then the
    // completion, which has passed every check made before the lock.
    await commitTx(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM "AuditSession" WHERE id = ${auditId} FOR NO KEY UPDATE
      `;
      update = updateAuditSession({
        id: auditId,
        organizationId: pool.organizationId,
        userId: pool.userId,
        data: { assigneeUserIds: [me, others[0]] },
      });
      await waitForLockWaiters(1);
      completion = complete("the phone app", auditId, me);
      await waitForLockWaiters(2);
    });
    await update;

    expect(await completion).toEqual(
      refusedWith(SHARED_AUDIT_COMPLETION_MESSAGE)
    );
  });
});

/** Waits until `count` connections are blocked on an audit's session row. */
async function waitForLockWaiters(count: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const [row] = await getTestDb().$queryRaw<{ waiting: bigint }[]>`
      SELECT count(*) AS waiting FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND query ILIKE '%"AuditSession"%'
    `;
    if (Number(row?.waiting ?? 0) >= count) return;
    await pause(25);
  }
  throw new Error(`waitForLockWaiters: fewer than ${count} waiters`);
}

describe("what the pages are told", () => {
  /** `canComplete` on the phone, and what the web page's loader returns. */
  async function read(auditId: string, userId: string) {
    const phone = (await mobileDetail.loader(
      createLoaderArgs(routeArgs(auditId, userId))
    )) as unknown as { data: { canScan: boolean; canComplete: boolean } };
    const web = (await auditPage.loader(
      createLoaderArgs(routeArgs(auditId, userId))
    )) as unknown as {
      data: {
        canComplete: boolean;
        isShared: boolean;
        assigneesWithoutScans: string[];
      };
    };
    return {
      phone: {
        canScan: phone.data.canScan,
        canComplete: phone.data.canComplete,
      },
      web: {
        canComplete: web.data.canComplete,
        isShared: web.data.isShared,
        assigneesWithoutScans: web.data.assigneesWithoutScans,
      },
    };
  }

  it("a member may complete the audit assigned to them alone", async () => {
    const me = memberIds.BASE;

    expect(await read(await seedAudit([me]), me)).toEqual({
      phone: { canScan: true, canComplete: true },
      web: { canComplete: true, isShared: false, assigneesWithoutScans: [] },
    });
  });

  it("on a shared audit a member may only scan and a manager may complete, told who has no recorded scan", async () => {
    const me = memberIds.BASE;
    const auditId = await seedAudit([me, others[0], others[1]]);
    // Two people scan the same pool and both are told it is recorded. Only the
    // first scan is, so the second person is among the names.
    for (const userId of [me, others[0]]) {
      const scan = await recordAuditScan({
        auditSessionId: auditId,
        qrId: "zz-qr",
        assetId: pool.assetId,
        userId,
        organizationId: pool.organizationId,
        foundQuantity: 10,
      });
      expect(scan.status).toBe("recorded");
    }

    expect(await read(auditId, me)).toEqual({
      phone: { canScan: true, canComplete: false },
      web: { canComplete: false, isShared: true, assigneesWithoutScans: [] },
    });
    expect(await read(auditId, memberIds.MANAGER)).toEqual({
      phone: { canScan: true, canComplete: true },
      web: {
        canComplete: true,
        isShared: true,
        assigneesWithoutScans: ["Ann ZZ", "Bo ZZ"],
      },
    });
  });
});
