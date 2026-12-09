/**
 * Tests for the "notifications changed" publisher: the payload it hands the
 * bus reaches every tab of the person (no `tabId`), says why it was sent,
 * and names the tab that made a read change; and the announcement a delete
 * makes to the readers of the notifications it removes.
 *
 * @see {@link file://./live-update.server.ts}
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import { emitter } from "~/utils/emitter/emitter.server";
import { runWithTabId } from "~/utils/tab-id.server";
import {
  isNotificationsChangedPayload,
  NOTIFICATIONS_CHANGED_TYPE,
} from "./live-update";
import {
  prepareNotificationsRemovedAnnouncement,
  publishNotificationsChanged,
} from "./live-update.server";

// @vitest-environment node

// why: no database in unit tests; the read of who to tell is answered here
vi.mock("~/database/db.server", () => ({
  db: { notification: { findMany: vi.fn() } },
}));

// why: keep the expected warning out of the test output and assert on it
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const listener = vi.fn();

/** The payloads published since the test started. */
const published = () =>
  listener.mock.calls.map(([payload]) => JSON.parse(payload as string));

beforeEach(() => {
  emitter.on("notification", listener);
});

afterEach(() => {
  emitter.off("notification", listener);
  listener.mockReset();
  vi.clearAllMocks();
});

describe("publishNotificationsChanged", () => {
  it("publishes a changed payload for the person, with its reason and no tab id", () => {
    publishNotificationsChanged({
      userId: "user-1",
      organizationId: "org-1",
      reason: "created",
    });

    expect(published()).toEqual([
      {
        type: NOTIFICATIONS_CHANGED_TYPE,
        senderId: "user-1",
        organizationId: "org-1",
        time: expect.any(Number),
        reason: "created",
      },
    ]);
    expect(isNotificationsChangedPayload(published()[0])).toBe(true);
  });

  it("names the tab that made a read change, so that tab can ignore it", () => {
    runWithTabId("tab-7", () =>
      publishNotificationsChanged({
        userId: "user-1",
        organizationId: "org-1",
        reason: "read",
      })
    );

    expect(published()[0]).toMatchObject({
      reason: "read",
      originTabId: "tab-7",
    });
  });

  it("names no tab for a change another person caused, even inside their request", () => {
    runWithTabId("authors-tab", () =>
      publishNotificationsChanged({
        userId: "user-1",
        organizationId: "org-1",
        reason: "created",
      })
    );

    expect(published()[0]).not.toHaveProperty("originTabId");
  });

  it("does not take a toast for a changed payload", () => {
    expect(
      isNotificationsChangedPayload({ title: "Saved", senderId: "user-1" })
    ).toBe(false);
    expect(isNotificationsChangedPayload(null)).toBe(false);
  });
});

describe("prepareNotificationsRemovedAnnouncement", () => {
  it("reads the unread readers of a comment before the delete and tells each after", async () => {
    vi.mocked(db.notification.findMany).mockResolvedValue([
      { recipientUserId: "user-1" },
      { recipientUserId: "user-2" },
    ] as never);

    const announce = await prepareNotificationsRemovedAnnouncement({
      organizationId: "org-1",
      records: { bookingNoteId: "note-1" },
    });

    expect(db.notification.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        readAt: null,
        mention: { bookingNoteId: "note-1" },
      },
      select: { recipientUserId: true },
      distinct: ["recipientUserId"],
    });
    expect(listener).not.toHaveBeenCalled();

    announce();

    expect(published()).toEqual([
      expect.objectContaining({ senderId: "user-1", reason: "updated" }),
      expect.objectContaining({ senderId: "user-2", reason: "updated" }),
    ]);
  });

  it("reads the readers of every booking being deleted", async () => {
    vi.mocked(db.notification.findMany).mockResolvedValue([]);

    await prepareNotificationsRemovedAnnouncement({
      organizationId: "org-1",
      records: { bookingIds: ["b-1", "b-2"] },
    });

    expect(db.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: "org-1",
          readAt: null,
          mention: { bookingId: { in: ["b-1", "b-2"] } },
        },
      })
    );
  });

  it("never blocks a delete: a failed read tells nobody", async () => {
    vi.mocked(db.notification.findMany).mockRejectedValue(new Error("down"));

    const announce = await prepareNotificationsRemovedAnnouncement({
      organizationId: "org-1",
      records: { bookingNoteId: "note-1" },
    });
    announce();

    expect(listener).not.toHaveBeenCalled();
  });
});
