/**
 * The sidebar's Notifications item and the live count behind it.
 *
 * The item shows the layout loader's unread count. When the stream says the
 * person's notifications changed, or the stream (re)connects, the tab fetches
 * the count with a plain `fetch` and the item follows without a page load.
 * A failed fetch changes nothing and never reaches an error boundary; events
 * for another workspace, and a read this tab made itself, are ignored; of two
 * counts, the one the server read last wins.
 *
 * Each test renders with its own jotai store, so no count leaks between them.
 *
 * @see {@link file://./notifications-nav-item.tsx}
 * @see {@link file://./../../../hooks/use-live-notification-count.ts}
 */
import { useSyncExternalStore } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { createRoutesStub, Outlet } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NotificationCountListener,
  pickUnreadNotificationCount,
  useUnreadNotificationCount,
} from "~/hooks/use-live-notification-count";
import {
  NOTIFICATIONS_CHANGED_EVENT,
  NOTIFICATIONS_CHANGED_TYPE,
  NOTIFICATIONS_SYNC_EVENT,
  RECENT_COUNT_MS,
} from "~/modules/notification/live-update";
import NotificationsNavItem, {
  formatUnreadCount,
  NotificationsMenuDot,
} from "./notifications-nav-item";
import { SidebarProvider } from "./sidebar";

/** The last event the fake stream sent, per event name. */
const stream = {
  events: new Map<string, string>(),
  listeners: new Set<() => void>(),
  send(event: string, data: string) {
    this.events = new Map(this.events).set(event, data);
    this.listeners.forEach((listener) => listener());
  },
};

// why: a real EventSource needs a server; the fake one lets a test send
// the events the server would
vi.mock("remix-utils/sse/react", () => ({
  useEventSource: (_url: string, { event }: { event: string }) =>
    useSyncExternalStore(
      (listener: () => void) => {
        stream.listeners.add(listener);
        return () => stream.listeners.delete(listener);
      },
      () => stream.events.get(event) ?? null
    ),
}));

// why: the real hook patches `window.fetch`, which the test DOM keeps
// why: a tab waits 1 to 2 seconds before it fetches the count; these tests
// fetch at once
vi.mock("~/modules/notification/live-update", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  countFetchDelayMs: () => 0,
}));

// read-only; only the tab id it returns matters here
vi.mock("~/hooks/use-tab-id", () => ({ useTabId: () => "tab-1" }));

const ORG = "org-current";
/** The server time the layout loader read its count at. */
const LOADER_AT = 1_000;

/** A "notifications changed" event as the stream sends it. */
function changedEvent(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: NOTIFICATIONS_CHANGED_TYPE,
    senderId: "user-1",
    organizationId: ORG,
    time: Math.random(),
    reason: "created",
    ...overrides,
  });
}

/** A count route answer. */
const countAnswer = (count: number, countedAt = LOADER_AT + 1) =>
  new Response(JSON.stringify({ count, organizationId: ORG, countedAt }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

// why: the count is fetched from the server; each test answers the request
const fetchCount = vi.fn<typeof fetch>();

/** Lets pending promises and effects settle. */
const settle = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

/**
 * Renders the item the way the layout does: the listener mounted once and
 * the count read from the layout loader. The layout's error boundary shows
 * if any error escapes.
 */
async function renderItem(loaderCount: number) {
  const Stub = createRoutesStub([
    {
      id: "routes/_layout+/_layout",
      path: "/",
      loader: () => ({
        unreadNotificationCount: loaderCount,
        unreadNotificationCountAt: LOADER_AT,
        currentOrganizationId: ORG,
      }),
      HydrateFallback: () => null,
      ErrorBoundary: () => <p>Layout error</p>,
      Component: () => (
        <SidebarProvider defaultOpen>
          <NotificationCountListener />
          <ul>
            <NotificationsNavItem />
          </ul>
          <NotificationsMenuDot />
          <Outlet />
        </SidebarProvider>
      ),
    },
    { path: "/api/user/prefs/minimized-sidebar", action: () => null },
  ]);
  render(
    <Provider store={createStore()}>
      <Stub initialEntries={["/"]} />
    </Provider>
  );
  await screen.findByRole("link", { name: /Notifications/ });
}

/** The count the item shows, or `null` when it shows none. */
const shownCount = () =>
  screen.queryByTestId("notifications-unread-count")?.textContent ?? null;

beforeEach(() => {
  stream.events = new Map();
  stream.listeners.clear();
  window.innerWidth = 1400;
  fetchCount.mockReset();
  vi.stubGlobal("fetch", fetchCount);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Notifications sidebar item", () => {
  it("shows the layout loader's unread count and links to the inbox", async () => {
    await renderItem(2);

    expect(shownCount()).toBe("2");
    expect(
      screen.getByRole("link", { name: "Notifications, 2 unread" })
    ).toHaveAttribute("href", "/notifications");
    expect(fetchCount).not.toHaveBeenCalled();
  });

  it("shows no count when nothing is unread", async () => {
    await renderItem(0);

    expect(shownCount()).toBeNull();
    expect(screen.queryByTestId("notifications-menu-dot")).toBeNull();
  });

  it("fetches the count with a plain request when the stream says it changed, and shows it", async () => {
    fetchCount.mockResolvedValue(countAnswer(3));
    await renderItem(2);

    act(() => stream.send(NOTIFICATIONS_CHANGED_EVENT, changedEvent()));

    await waitFor(() => expect(shownCount()).toBe("3"));
    expect(fetchCount).toHaveBeenCalledTimes(1);
    expect(fetchCount.mock.calls[0][0]).toBe("/api/notifications/unread-count");
  });

  it.each([
    [
      "a rate limit (429)",
      () => new Response('{"error":"slow down"}', { status: 429 }),
    ],
    ["a deploy (502)", () => new Response("Bad gateway", { status: 502 })],
    [
      "an answer that is not a count",
      () => new Response("<html></html>", { status: 200 }),
    ],
  ])("keeps the page and the last count after %s", async (_name, answer) => {
    fetchCount.mockResolvedValue(answer());
    await renderItem(2);

    act(() => stream.send(NOTIFICATIONS_CHANGED_EVENT, changedEvent()));

    await waitFor(() => expect(fetchCount).toHaveBeenCalledTimes(1));
    await settle();
    expect(screen.queryByText("Layout error")).toBeNull();
    expect(shownCount()).toBe("2");
  });

  it("keeps the page and the last count when the network drops", async () => {
    fetchCount.mockRejectedValue(new TypeError("Failed to fetch"));
    await renderItem(2);

    act(() => stream.send(NOTIFICATIONS_CHANGED_EVENT, changedEvent()));

    await waitFor(() => expect(fetchCount).toHaveBeenCalledTimes(1));
    await settle();
    expect(screen.queryByText("Layout error")).toBeNull();
    expect(shownCount()).toBe("2");
  });

  it("ignores a change in another workspace", async () => {
    fetchCount.mockResolvedValue(countAnswer(9));
    await renderItem(2);

    act(() =>
      stream.send(
        NOTIFICATIONS_CHANGED_EVENT,
        changedEvent({ organizationId: "org-other" })
      )
    );

    await settle();
    expect(fetchCount).not.toHaveBeenCalled();
    expect(shownCount()).toBe("2");
  });

  it("ignores a read this tab made itself, but not one made in another tab", async () => {
    fetchCount.mockResolvedValue(countAnswer(1));
    await renderItem(2);

    act(() =>
      stream.send(
        NOTIFICATIONS_CHANGED_EVENT,
        changedEvent({ reason: "read", originTabId: "tab-1" })
      )
    );
    await settle();
    expect(fetchCount).not.toHaveBeenCalled();

    act(() =>
      stream.send(
        NOTIFICATIONS_CHANGED_EVENT,
        changedEvent({ reason: "read", originTabId: "tab-2" })
      )
    );
    await waitFor(() => expect(shownCount()).toBe("1"));
  });

  it("catches up when the stream (re)connects", async () => {
    fetchCount.mockResolvedValue(countAnswer(4));
    await renderItem(2);

    // Server time: long enough after the layout read its count.
    act(() =>
      stream.send(NOTIFICATIONS_SYNC_EVENT, String(LOADER_AT + RECENT_COUNT_MS))
    );

    await waitFor(() => expect(shownCount()).toBe("4"));
  });

  it("fetches nothing when the stream connects right after the layout read the count", async () => {
    fetchCount.mockResolvedValue(countAnswer(4));
    await renderItem(2);

    act(() =>
      stream.send(
        NOTIFICATIONS_SYNC_EVENT,
        String(LOADER_AT + RECENT_COUNT_MS - 1)
      )
    );
    await settle();

    expect(fetchCount).not.toHaveBeenCalled();
    expect(shownCount()).toBe("2");
  });

  it("fetches once for changes that arrive together", async () => {
    fetchCount.mockResolvedValue(countAnswer(3));
    await renderItem(2);

    act(() => stream.send(NOTIFICATIONS_CHANGED_EVENT, changedEvent()));
    act(() => stream.send(NOTIFICATIONS_CHANGED_EVENT, changedEvent()));
    await waitFor(() => expect(shownCount()).toBe("3"));
    await settle();

    expect(fetchCount).toHaveBeenCalledTimes(1);
  });

  it("never lets an older answer replace a newer one", async () => {
    let answerFirst: (response: Response) => void = () => {};
    fetchCount
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            answerFirst = resolve;
          })
      )
      .mockResolvedValueOnce(countAnswer(5, LOADER_AT + 20));
    await renderItem(2);

    // Two changes; the first request answers last, with an older count.
    act(() => stream.send(NOTIFICATIONS_CHANGED_EVENT, changedEvent()));
    await settle();
    act(() => stream.send(NOTIFICATIONS_CHANGED_EVENT, changedEvent()));
    await waitFor(() => expect(shownCount()).toBe("5"));
    answerFirst(countAnswer(7, LOADER_AT + 10));
    await settle();

    expect(shownCount()).toBe("5");
  });

  it("shows a dot on the phone menu button while anything is unread", async () => {
    await renderItem(1);

    expect(screen.getByTestId("notifications-menu-dot")).toBeInTheDocument();
  });
});

describe("useUnreadNotificationCount on a page inside the layout", () => {
  it("reads the layout's count, not the page's own loader data", async () => {
    function PageCount() {
      return (
        <output data-testid="page-count">{useUnreadNotificationCount()}</output>
      );
    }
    const Stub = createRoutesStub([
      {
        id: "routes/_layout+/_layout",
        path: "/",
        loader: () => ({
          unreadNotificationCount: 4,
          unreadNotificationCountAt: LOADER_AT,
          currentOrganizationId: ORG,
        }),
        HydrateFallback: () => null,
        Component: Outlet,
        children: [
          {
            path: "notifications",
            loader: () => ({ items: [] }),
            Component: PageCount,
          },
        ],
      },
    ]);
    render(
      <Provider store={createStore()}>
        <Stub initialEntries={["/notifications"]} />
      </Provider>
    );

    expect(await screen.findByTestId("page-count")).toHaveTextContent("4");
  });
});

describe("pickUnreadNotificationCount", () => {
  const loader = { count: 2, countedAt: LOADER_AT };

  it("prefers a live count read after the loader's", () => {
    expect(
      pickUnreadNotificationCount({
        loader,
        live: { count: 5, organizationId: ORG, countedAt: LOADER_AT + 1 },
        organizationId: ORG,
      })
    ).toBe(5);
  });

  it("keeps the loader's count when it was read after the live one", () => {
    expect(
      pickUnreadNotificationCount({
        loader,
        live: { count: 5, organizationId: ORG, countedAt: LOADER_AT - 1 },
        organizationId: ORG,
      })
    ).toBe(2);
  });

  it("never shows a count fetched for another workspace", () => {
    expect(
      pickUnreadNotificationCount({
        loader,
        live: { count: 5, organizationId: "org-other", countedAt: 9_999 },
        organizationId: ORG,
      })
    ).toBe(2);
  });
});

describe("formatUnreadCount", () => {
  it("caps the shown number at 99+", () => {
    expect(formatUnreadCount(7)).toBe("7");
    expect(formatUnreadCount(99)).toBe("99");
    expect(formatUnreadCount(100)).toBe("99+");
  });
});
