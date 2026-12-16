/**
 * Route tests for `/api/sse/notification`: which payloads reach which tab, and
 * under which event name. A "notifications changed" payload goes to every tab
 * of its person as its own event, never as a toast.
 *
 * @see {@link file://../../../app/routes/api+/sse.notification.ts}
 */
import { afterEach, describe, expect, it } from "vitest";
import { createLoaderArgs } from "@mocks/remix";
import { NOTIFICATIONS_CHANGED_TYPE } from "~/modules/notification/live-update";
import { loader } from "~/routes/api+/sse.notification";
import { emitter } from "~/utils/emitter/emitter.server";

// @vitest-environment node

const controllers: AbortController[] = [];

/** Opens the stream as `userId` from tab `tabId` and collects what it sends. */
async function openStream(userId: string, tabId?: string) {
  const controller = new AbortController();
  controllers.push(controller);
  const url = `http://localhost/api/sse/notification${
    tabId ? `?tabId=${tabId}` : ""
  }`;
  const response = (await loader(
    createLoaderArgs({
      context: { getSession: () => ({ userId }) } as never,
      request: new Request(url, { signal: controller.signal }),
    })
  )) as Response;
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  /** Everything the stream sent so far, after giving it a moment to flush. */
  const received = async () => {
    const timeout = new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), 20)
    );
    for (;;) {
      const chunk = await Promise.race([reader.read(), timeout]);
      if (!chunk || chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    return text;
  };
  return { received };
}

const changed = (senderId: string) =>
  JSON.stringify({
    type: NOTIFICATIONS_CHANGED_TYPE,
    senderId,
    organizationId: "org-1",
    time: 1,
  });

afterEach(() => {
  controllers.splice(0).forEach((c) => c.abort());
});

describe("notification stream", () => {
  it("sends a notifications-changed payload to every tab of its person, as its own event", async () => {
    const tabA = await openStream("user-1", "tab-a");
    const tabB = await openStream("user-1", "tab-b");

    emitter.emit("notification", changed("user-1"));

    for (const tab of [tabA, tabB]) {
      const text = await tab.received();
      expect(text).toContain("event: notifications-changed");
      expect(text).not.toContain("event: new-notification");
    }
  });

  it("never sends one person's change to another person", async () => {
    const other = await openStream("user-2", "tab-a");

    emitter.emit("notification", changed("user-1"));

    expect(await other.received()).not.toContain("notifications-changed");
  });

  it("sends a change that names many people to each of them, and to nobody else", async () => {
    const listed = await openStream("user-2", "tab-a");
    const unlisted = await openStream("user-9", "tab-b");

    // A role mention's packed payload: the stream must read the list, not
    // only `senderId`, which names its first person.
    emitter.emit(
      "notification",
      JSON.stringify({
        type: NOTIFICATIONS_CHANGED_TYPE,
        senderId: "user-1",
        recipientUserIds: ["user-1", "user-2", "user-3"],
        organizationId: "org-1",
        time: 1,
        reason: "created",
      })
    );

    const sent = await listed.received();
    expect(sent).toContain("event: notifications-changed");
    // Addressed to this person only: the others it reached are not named.
    expect(sent).toContain('"senderId":"user-2"');
    expect(sent).not.toContain("user-1");
    expect(sent).not.toContain("user-3");
    expect(sent).not.toContain("recipientUserIds");
    expect(await unlisted.received()).not.toContain("notifications-changed");
  });

  it("sends a sync event as soon as a tab connects, so it can catch up", async () => {
    const tab = await openStream("user-1", "tab-a");

    expect(await tab.received()).toContain("event: notifications-sync");
  });

  it("keeps sending toasts as new-notification events", async () => {
    const tab = await openStream("user-1", "tab-a");

    emitter.emit(
      "notification",
      JSON.stringify({ title: "Saved", senderId: "user-1", tabId: "tab-a" })
    );

    expect(await tab.received()).toContain("event: new-notification");
  });
});
