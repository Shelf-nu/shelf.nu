/**
 * Tests for the "notifications changed" publisher: the payload it hands the
 * bus reaches every tab of the person (no `tabId`) and the stream can tell it
 * apart from a toast.
 *
 * @see {@link file://./live-update.server.ts}
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { emitter } from "~/utils/emitter/emitter.server";
import {
  isNotificationsChangedPayload,
  NOTIFICATIONS_CHANGED_TYPE,
} from "./live-update";
import { publishNotificationsChanged } from "./live-update.server";

// @vitest-environment node

const listener = vi.fn();

afterEach(() => {
  emitter.off("notification", listener);
  listener.mockReset();
});

describe("publishNotificationsChanged", () => {
  it("publishes a changed payload for the person, with no tab id", () => {
    emitter.on("notification", listener);

    publishNotificationsChanged({ userId: "user-1", organizationId: "org-1" });

    expect(listener).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(listener.mock.calls[0][0]);
    expect(payload).toEqual({
      type: NOTIFICATIONS_CHANGED_TYPE,
      senderId: "user-1",
      organizationId: "org-1",
      time: expect.any(Number),
    });
    expect(payload).not.toHaveProperty("tabId");
    expect(isNotificationsChangedPayload(payload)).toBe(true);
  });

  it("does not take a toast for a changed payload", () => {
    expect(
      isNotificationsChangedPayload({ title: "Saved", senderId: "user-1" })
    ).toBe(false);
    expect(isNotificationsChangedPayload(null)).toBe(false);
  });
});
