/**
 * Tests for the "notifications changed" publisher: the payload it hands the
 * bus reaches every tab of the person (no `tabId`), says why it was sent,
 * and names the tab that made a read change; the packed payload for many
 * people at once; and the announcement a delete makes to the readers of the
 * notifications it removes.
 *
 * @see {@link file://./live-update.server.ts}
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import { emitter } from "~/utils/emitter/emitter.server";
import { MAX_NOTIFY_PAYLOAD_BYTES } from "~/utils/emitter/notification-bus.server";
import { runWithTabId } from "~/utils/tab-id.server";
import {
  isNotificationsChangedPayload,
  isPayloadFor,
  NOTIFICATIONS_CHANGED_TYPE,
} from "./live-update";
import {
  prepareNotificationsRemovedAnnouncement,
  publishNotificationsChanged,
  publishNotificationsChangedToMany,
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
        recipientUserIds: ["user-1"],
        organizationId: "org-1",
        time: expect.any(Number),
        reason: "created",
      },
    ]);
    // A build without this signal forwards a bus payload naming the
    // signed-in person as `senderId` as a toast, which this one cannot
    // render: the bus copy names nobody there.
    expect(published()[0]).not.toHaveProperty("senderId");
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

describe("publishNotificationsChangedToMany", () => {
  /** A cuid-shaped id, as user ids are. */
  const userId = (n: number) => `cl${String(n).padStart(23, "0")}`;

  it("packs 500 people into a few payloads, each under the NOTIFY limit", () => {
    const userIds = Array.from({ length: 500 }, (_, n) => userId(n));

    publishNotificationsChangedToMany({
      userIds,
      organizationId: "org-1",
      reason: "created",
    });

    const payloads = listener.mock.calls.map(([raw]) => raw as string);
    expect(payloads.length).toBe(2);
    for (const raw of payloads) {
      expect(new TextEncoder().encode(raw).length).toBeLessThanOrEqual(
        MAX_NOTIFY_PAYLOAD_BYTES
      );
    }
    const told = published().flatMap(
      (payload: { recipientUserIds: string[] }) => payload.recipientUserIds
    );
    expect(told).toEqual(userIds);
    for (const payload of published()) {
      expect(payload).toMatchObject({
        type: NOTIFICATIONS_CHANGED_TYPE,
        organizationId: "org-1",
        reason: "created",
      });
      expect(payload).not.toHaveProperty("senderId");
      expect(isNotificationsChangedPayload(payload)).toBe(true);
    }
  });

  it("publishes nothing for nobody", () => {
    publishNotificationsChangedToMany({
      userIds: [],
      organizationId: "org-1",
      reason: "created",
    });
    expect(listener).not.toHaveBeenCalled();
  });

  it("is for each listed person and nobody else", () => {
    const payload = {
      type: NOTIFICATIONS_CHANGED_TYPE,
      recipientUserIds: ["a", "b"],
    };
    expect(isPayloadFor(payload, "a")).toBe(true);
    expect(isPayloadFor(payload, "b")).toBe(true);
    expect(isPayloadFor(payload, "c")).toBe(false);
    expect(isPayloadFor({ senderId: "c" }, "c")).toBe(true);
    // A changed signal is addressed by its list alone.
    const unlisted = {
      type: NOTIFICATIONS_CHANGED_TYPE,
      senderId: "c",
      recipientUserIds: [],
    };
    expect(isPayloadFor(unlisted, "c")).toBe(false);
  });

  it("sends a toast to its sender only, whatever list it carries", () => {
    const toast = { senderId: "a", recipientUserIds: ["b"], title: "Hi" };
    expect(isPayloadFor(toast, "a")).toBe(true);
    expect(isPayloadFor(toast, "b")).toBe(false);
  });
});

describe("prepareNotificationsRemovedAnnouncement", () => {
  it("reads the unread readers of a comment before the delete and tells them after", async () => {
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

    // One message names every reader, rather than one message each.
    expect(published()).toEqual([
      expect.objectContaining({
        recipientUserIds: ["user-1", "user-2"],
        reason: "updated",
      }),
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
