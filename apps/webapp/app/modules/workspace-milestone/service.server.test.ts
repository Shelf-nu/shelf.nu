// @vitest-environment node

/**
 * Tests for {@link captureWorkspaceMilestone}: the caller that claims a
 * milestone sends the event, everyone after it stays silent, and a failure
 * never reaches the caller.
 *
 * @see {@link file://./service.server.ts}
 * @see {@link file://./../../../test/db/workspace-milestones.db.test.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { createMany, captureServerEvent, loggerError } = vi.hoisted(() => ({
  createMany: vi.fn(),
  captureServerEvent: vi.fn(),
  loggerError: vi.fn(),
}));
// why: no database; the claim's result is what each test varies
vi.mock("~/database/db.server", () => ({
  db: { workspaceMilestone: { createMany } },
}));
// why: record the event instead of sending it
vi.mock("~/integrations/posthog/client.server", () => ({ captureServerEvent }));
// why: Logger makes external calls
vi.mock("~/utils/logger", () => ({ Logger: { error: loggerError } }));

const { captureWorkspaceMilestone } = await import("./service.server");

const firstAsset = {
  userId: "user-1",
  event: "first_asset_created",
  properties: { organizationId: "org-1", via: "import" },
} as const;

describe("captureWorkspaceMilestone", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("claims the milestone and sends the event under the member's id", async () => {
    createMany.mockResolvedValue({ count: 1 });

    await captureWorkspaceMilestone(firstAsset);

    expect(createMany).toHaveBeenCalledWith({
      data: [{ organizationId: "org-1", milestone: "FIRST_ASSET" }],
      skipDuplicates: true,
    });
    expect(captureServerEvent).toHaveBeenCalledWith({
      distinctId: "user-1",
      event: "first_asset_created",
      properties: { organizationId: "org-1", via: "import" },
    });
  });

  it("sends nothing when the workspace already reached the milestone", async () => {
    createMany.mockResolvedValue({ count: 0 });

    await captureWorkspaceMilestone(firstAsset);

    expect(captureServerEvent).not.toHaveBeenCalled();
  });

  it("logs a failed claim instead of throwing", async () => {
    createMany.mockRejectedValue(new Error("database down"));

    await expect(
      captureWorkspaceMilestone(firstAsset)
    ).resolves.toBeUndefined();

    expect(captureServerEvent).not.toHaveBeenCalled();
    expect(loggerError).toHaveBeenCalledTimes(1);
  });
});
