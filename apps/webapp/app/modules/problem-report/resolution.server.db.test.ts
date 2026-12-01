// @vitest-environment node
/**
 * Problem report status and list against a real database.
 *
 * Runs the migration's columns and index, the list and asset reads, and
 * `changeProblemReportStatus` on real rows: resolve, reopen, a report from
 * another workspace, and two people resolving the same report at once.
 *
 * Needs a database with every migration applied, so it is skipped unless
 * `PROBLEM_REPORT_TEST_DATABASE_URL` is set. It creates its own users and
 * workspaces and deletes them at the end:
 *
 *   PROBLEM_REPORT_TEST_DATABASE_URL="$DATABASE_URL" \
 *     pnpm webapp:test -- --run app/modules/problem-report/resolution.server.db.test.ts
 *
 * @see {@link file://./resolution.server.ts}
 * @see {@link file://./list.server.ts}
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// Types only: the modules are imported inside `beforeAll`, once the database
// URL points at the real database.
import type * as DbModule from "~/database/db.server";
import type * as List from "./list.server";
import type * as Resolution from "./resolution.server";

const DATABASE_URL = process.env.PROBLEM_REPORT_TEST_DATABASE_URL;

describe.skipIf(!DATABASE_URL)("problem report status (real database)", () => {
  let db: typeof DbModule.db;
  let list: typeof List;
  let resolution: typeof Resolution;

  const stamp = Date.now().toString(36);
  const users = { owner: "", manager: "", base: "", outsider: "" };
  const organizationIds: string[] = [];
  let organizationId = "";
  let otherOrganizationId = "";
  let assetId = "";
  let secondAssetId = "";
  let otherAssetId = "";

  async function createUser(key: keyof typeof users, firstName: string) {
    const user = await db.user.create({
      data: {
        email: `problem-status-${key}-${stamp}@example.com`,
        firstName,
        lastName: "Test",
      },
    });
    users[key] = user.id;
  }

  async function createWorkspace(name: string, ownerId: string) {
    const organization = await db.organization.create({
      data: { name, userId: ownerId, type: "TEAM" },
    });
    organizationIds.push(organization.id);
    return organization.id;
  }

  /** A report with its history note, written the way the service does. */
  async function createReport({
    asset = assetId,
    workspace = organizationId,
    reporter = users.base,
    content = "The lens is cracked",
    createdAt,
  }: {
    asset?: string;
    workspace?: string;
    reporter?: string;
    content?: string;
    createdAt?: Date;
  } = {}) {
    const note = await db.note.create({
      data: { content: "report line", type: "UPDATE", assetId: asset },
    });
    const report = await db.problemReport.create({
      data: {
        content,
        assetId: asset,
        organizationId: workspace,
        reporterId: reporter,
        noteId: note.id,
        ...(createdAt ? { createdAt } : {}),
      },
    });
    return report.id;
  }

  /** The report row, read in its own workspace. */
  function reportRow(id: string, workspace = organizationId) {
    return db.problemReport.findFirstOrThrow({
      where: { id, organizationId: workspace },
    });
  }

  function statusNotes(asset: string) {
    return db.note.findMany({
      where: {
        assetId: asset,
        OR: [
          { content: { contains: " resolved the problem reported by " } },
          { content: { contains: " reopened the problem reported by " } },
        ],
      },
      orderBy: { createdAt: "asc" },
    });
  }

  function statusEvents(reportId: string) {
    return db.activityEvent.findMany({
      where: {
        organizationId,
        action: { in: ["ASSET_PROBLEM_RESOLVED", "ASSET_PROBLEM_REOPENED"] },
        meta: { path: ["problemReportId"], equals: reportId },
      },
      orderBy: { occurredAt: "asc" },
    });
  }

  function listRequest(query = "") {
    return new Request(`http://localhost/problem-reports${query}`);
  }

  beforeAll(async () => {
    // The test environment points Prisma at a placeholder; the client is
    // built on first import, so switch the URL before importing anything.
    process.env.DATABASE_URL = DATABASE_URL ?? "";
    process.env.DIRECT_URL = DATABASE_URL ?? "";
    delete (globalThis as { __db__?: unknown }).__db__;

    ({ db } = await import("~/database/db.server"));
    list = await import("./list.server");
    resolution = await import("./resolution.server");

    await createUser("owner", "ZZ Owner");
    await createUser("manager", "ZZ Manager");
    await createUser("base", "ZZ Base");
    await createUser("outsider", "ZZ Outsider");

    organizationId = await createWorkspace(
      `ZZ Problem status ${stamp}`,
      users.owner
    );
    otherOrganizationId = await createWorkspace(
      `ZZ Problem status other ${stamp}`,
      users.outsider
    );

    const asset = (title: string, workspace: string, owner: string) =>
      db.asset.create({
        data: { title, organizationId: workspace, userId: owner },
      });
    assetId = (await asset("ZZ Camera", organizationId, users.owner)).id;
    secondAssetId = (await asset("ZZ Tripod", organizationId, users.owner)).id;
    otherAssetId = (
      await asset("ZZ Elsewhere", otherOrganizationId, users.outsider)
    ).id;
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    for (const id of organizationIds) {
      await db.organization.delete({ where: { id } });
      await db.$executeRawUnsafe(
        `DROP SEQUENCE IF EXISTS "org_${id}_asset_sequence"`
      );
    }
    await db.user.deleteMany({ where: { id: { in: Object.values(users) } } });
    await db.$disconnect();
  }, 120_000);

  it("has the migration's columns, foreign key and list index", async () => {
    const columns = await db.$queryRaw<
      { column_name: string; is_nullable: string }[]
    >`
      SELECT column_name, is_nullable
      FROM information_schema.columns
      WHERE table_name = 'ProblemReport'
        AND column_name IN ('resolvedAt', 'resolvedById')
      ORDER BY column_name
    `;
    expect(columns).toEqual([
      { column_name: "resolvedAt", is_nullable: "YES" },
      { column_name: "resolvedById", is_nullable: "YES" },
    ]);

    const indexes = await db.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes
      WHERE tablename = 'ProblemReport'
        AND indexname = 'ProblemReport_organizationId_resolvedAt_createdAt_id_idx'
    `;
    expect(indexes[0]?.indexdef).toContain(
      `("organizationId", "resolvedAt", "createdAt" DESC, id DESC)`
    );

    const [foreignKey] = await db.$queryRaw<{ confdeltype: string }[]>`
      SELECT confdeltype::text FROM pg_constraint
      WHERE conname = 'ProblemReport_resolvedById_fkey'
    `;
    // "n": ON DELETE SET NULL
    expect(foreignKey?.confdeltype).toBe("n");
  });

  it("starts every report open", async () => {
    const reportId = await createReport();

    const row = await reportRow(reportId);

    expect(row.resolvedAt).toBeNull();
    expect(row.resolvedById).toBeNull();
  });

  it("resolves a report: row, one history note, one event", async () => {
    const reportId = await createReport({ asset: secondAssetId });

    const result = await resolution.changeProblemReportStatus({
      reportId,
      organizationId,
      userId: users.manager,
      change: "resolve",
    });

    expect(result).toEqual({ changed: true });
    const row = await reportRow(reportId);
    expect(row.resolvedAt).toBeInstanceOf(Date);
    expect(row.resolvedById).toBe(users.manager);

    const notes = await statusNotes(secondAssetId);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ type: "UPDATE", userId: users.manager });
    expect(notes[0].content).toContain(`/settings/team/users/${users.base}`);

    const events = await statusEvents(reportId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: "ASSET_PROBLEM_RESOLVED",
      actorUserId: users.manager,
      entityType: "ASSET",
      entityId: secondAssetId,
      assetId: secondAssetId,
      meta: { problemReportId: reportId },
    });
    expect(JSON.stringify(events[0])).not.toContain("The lens is cracked");
  });

  it("reopens it again: columns cleared, a second note and event", async () => {
    const reportId = await createReport();
    const args = { reportId, organizationId, userId: users.owner };
    await resolution.changeProblemReportStatus({ ...args, change: "resolve" });

    const result = await resolution.changeProblemReportStatus({
      ...args,
      change: "reopen",
    });

    expect(result).toEqual({ changed: true });
    const row = await reportRow(reportId);
    expect(row.resolvedAt).toBeNull();
    expect(row.resolvedById).toBeNull();
    expect((await statusEvents(reportId)).map((event) => event.action)).toEqual(
      ["ASSET_PROBLEM_RESOLVED", "ASSET_PROBLEM_REOPENED"]
    );
  });

  it("two people resolving at once make one change, one note, one event", async () => {
    const racedAsset = (
      await db.asset.create({
        data: { title: "ZZ Raced", organizationId, userId: users.owner },
      })
    ).id;
    const reportId = await createReport({ asset: racedAsset });

    const results = await Promise.all(
      [users.owner, users.manager, users.owner, users.manager].map((userId) =>
        resolution.changeProblemReportStatus({
          reportId,
          organizationId,
          userId,
          change: "resolve",
        })
      )
    );

    expect(results.filter((result) => result.changed)).toHaveLength(1);
    expect(results.filter((result) => !result.changed)).toHaveLength(3);
    expect(await statusNotes(racedAsset)).toHaveLength(1);
    const events = await statusEvents(reportId);
    expect(events).toHaveLength(1);
    // The note, the event and the row name the same person.
    const row = await reportRow(reportId);
    expect(events[0].actorUserId).toBe(row.resolvedById);
  });

  it("refuses a report of another workspace and leaves it untouched", async () => {
    const foreignReportId = await createReport({
      asset: otherAssetId,
      workspace: otherOrganizationId,
      reporter: users.outsider,
    });

    const refusal = await resolution
      .changeProblemReportStatus({
        reportId: foreignReportId,
        organizationId,
        userId: users.owner,
        change: "resolve",
      })
      .catch((cause) => cause);

    expect(refusal.status).toBe(404);
    const row = await reportRow(foreignReportId, otherOrganizationId);
    expect(row.resolvedAt).toBeNull();
    expect(await statusNotes(otherAssetId)).toHaveLength(0);
  });

  it("keeps the report when the resolver's account is removed", async () => {
    const leaver = await db.user.create({
      data: {
        email: `problem-status-leaver-${stamp}@example.com`,
        firstName: "ZZ Leaver",
        lastName: "Test",
      },
    });
    const reportId = await createReport();
    await resolution.changeProblemReportStatus({
      reportId,
      organizationId,
      userId: leaver.id,
      change: "resolve",
    });

    await db.user.delete({ where: { id: leaver.id } });

    const row = await reportRow(reportId);
    // Still resolved: the status is `resolvedAt`, not who resolved it.
    expect(row.resolvedAt).toBeInstanceOf(Date);
    expect(row.resolvedById).toBeNull();
  });

  describe("the list", () => {
    let listOrganizationId = "";
    let listAssetId = "";
    const ids: string[] = [];

    beforeAll(async () => {
      listOrganizationId = await createWorkspace(
        `ZZ Problem status list ${stamp}`,
        users.owner
      );
      listAssetId = (
        await db.asset.create({
          data: {
            title: "ZZ Listed lamp",
            organizationId: listOrganizationId,
            userId: users.owner,
          },
        })
      ).id;
      // Five reports: two share one timestamp, so only the id orders them.
      const same = new Date("2026-11-30T10:00:00.000Z");
      const times = [
        new Date("2026-11-30T08:00:00.000Z"),
        new Date("2026-11-30T09:00:00.000Z"),
        same,
        same,
        new Date("2026-11-30T11:00:00.000Z"),
      ];
      for (const [index, createdAt] of times.entries()) {
        ids.push(
          await createReport({
            asset: listAssetId,
            workspace: listOrganizationId,
            content: index === 1 ? "Flickering bulb" : `Report ${index}`,
            createdAt,
          })
        );
      }
      // The oldest is resolved.
      await resolution.changeProblemReportStatus({
        reportId: ids[0],
        organizationId: listOrganizationId,
        userId: users.owner,
        change: "resolve",
      });
    }, 120_000);

    /** The four open ids, newest first, the tie broken by id descending. */
    function expectedOpenOrder() {
      const tied = [ids[2], ids[3]].sort().reverse();
      return [ids[4], ...tied, ids[1]];
    }

    it("shows open reports by default, newest first, ties by id", async () => {
      const result = await list.getPaginatedProblemReports({
        organizationId: listOrganizationId,
        request: listRequest(),
      });

      expect(result.reports.map((report) => report.id)).toEqual(
        expectedOpenOrder()
      );
      expect(result.totalReports).toBe(4);
    });

    it("pages without repeating or dropping a report", async () => {
      // 22 reports saved at the same instant, so only the id orders them and
      // the default page size (20) splits them over two pages.
      const pagedOrganizationId = await createWorkspace(
        `ZZ Problem status paged ${stamp}`,
        users.owner
      );
      const pagedAsset = await db.asset.create({
        data: {
          title: "ZZ Paged lamp",
          organizationId: pagedOrganizationId,
          userId: users.owner,
        },
      });
      const createdAt = new Date("2026-11-30T12:00:00.000Z");
      const created: string[] = [];
      for (let index = 0; index < 22; index++) {
        created.push(
          await createReport({
            asset: pagedAsset.id,
            workspace: pagedOrganizationId,
            content: `Paged ${index}`,
            createdAt,
          })
        );
      }

      const pages = [];
      for (const page of [1, 2]) {
        pages.push(
          await list.getPaginatedProblemReports({
            organizationId: pagedOrganizationId,
            request: listRequest(`?page=${page}`),
          })
        );
      }

      expect(pages[0].totalPages).toBe(2);
      expect(pages.map((page) => page.reports.length)).toEqual([20, 2]);
      expect(
        pages.flatMap((page) => page.reports.map((report) => report.id))
      ).toEqual([...created].sort().reverse());
    }, 120_000);

    it("shows resolved reports, and all of them, on request", async () => {
      const resolved = await list.getPaginatedProblemReports({
        organizationId: listOrganizationId,
        request: listRequest("?status=resolved"),
      });
      const all = await list.getPaginatedProblemReports({
        organizationId: listOrganizationId,
        request: listRequest("?status=all"),
      });

      expect(resolved.reports.map((report) => report.id)).toEqual([ids[0]]);
      expect(resolved.reports[0].resolvedBy?.id).toBe(users.owner);
      expect(all.totalReports).toBe(5);
    });

    it("searches the report text and the asset name", async () => {
      const byText = await list.getPaginatedProblemReports({
        organizationId: listOrganizationId,
        request: listRequest("?s=flickering"),
      });
      const byAsset = await list.getPaginatedProblemReports({
        organizationId: listOrganizationId,
        request: listRequest("?s=listed%20lamp"),
      });

      expect(byText.reports.map((report) => report.id)).toEqual([ids[1]]);
      expect(byAsset.totalReports).toBe(4);
    });

    it("never lists another workspace's reports", async () => {
      const result = await list.getPaginatedProblemReports({
        organizationId: otherOrganizationId,
        request: listRequest("?status=all"),
      });

      const listed = result.reports.map((report) => report.id);
      for (const id of ids) expect(listed).not.toContain(id);
    });

    it("gives the asset page its open reports only", async () => {
      const result = await list.getOpenProblemReportsForAsset({
        assetId: listAssetId,
        organizationId: listOrganizationId,
      });

      expect(result.total).toBe(4);
      expect(result.reports.map((report) => report.id)).toEqual(
        expectedOpenOrder()
      );
      // Asked for from another workspace, the same asset has none.
      const foreign = await list.getOpenProblemReportsForAsset({
        assetId: listAssetId,
        organizationId: otherOrganizationId,
      });
      expect(foreign).toEqual({ reports: [], total: 0 });
    });
  });
});
