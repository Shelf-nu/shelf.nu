/**
 * Workspace milestones against a real database: concurrent creates claim a
 * milestone once, and the migration's backfill marks workspaces that already
 * hold assets, invites or bookings.
 *
 * @see {@link file://./../../app/modules/workspace-milestone/service.server.ts}
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { captureWorkspaceMilestone } from "~/modules/workspace-milestone/service.server";
import { getTestDb, withRollback } from "./client";
import { seedOrgWithPool } from "./fixtures";

const { captureServerEvent } = vi.hoisted(() => ({
  captureServerEvent: vi.fn(),
}));
// why: record the event instead of sending it
vi.mock("~/integrations/posthog/client.server", () => ({ captureServerEvent }));

const MIGRATION = resolve(
  __dirname,
  "../../../../packages/database/prisma/migrations/20261229120000_add_workspace_milestones/migration.sql"
);

describe("workspace milestones", () => {
  beforeEach(() => {
    captureServerEvent.mockClear();
  });

  it("sends one event when several first assets arrive at once", async () => {
    const { organizationId, userId } = await seedOrgWithPool(getTestDb(), {
      total: 1,
      placements: [],
    });
    const claim = () =>
      captureWorkspaceMilestone({
        userId,
        event: "first_asset_created",
        properties: { organizationId, via: "single" },
      });

    await Promise.all(Array.from({ length: 10 }, claim));
    await claim();

    expect(captureServerEvent).toHaveBeenCalledTimes(1);
  });

  it("backfills what a workspace already reached, and nothing else", async () => {
    await withRollback(async (tx) => {
      const { organizationId } = await seedOrgWithPool(tx, {
        total: 1,
        placements: [],
      });
      const sql = readFileSync(MIGRATION, "utf8");
      const backfill = sql.slice(sql.indexOf("INSERT INTO"));

      await tx.$executeRawUnsafe(backfill);

      const milestones = await tx.workspaceMilestone.findMany({
        where: { organizationId },
        select: { milestone: true },
      });
      expect(milestones).toEqual([{ milestone: "FIRST_ASSET" }]);
    });
  });
});
