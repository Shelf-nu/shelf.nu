/**
 * The sidebar's Notifications item and the live count behind it.
 *
 * The item shows the layout loader's unread count. When the stream says the
 * person's notifications changed, the tab fetches the count again and the
 * item follows without a page load. A count fetched for another workspace is
 * never shown.
 *
 * @see {@link file://./notifications-nav-item.tsx}
 * @see {@link file://./../../../hooks/use-live-notification-count.ts}
 */
import { useSyncExternalStore } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { createRoutesStub, Outlet } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  NotificationCountListener,
  pickUnreadNotificationCount,
  useUnreadNotificationCount,
} from "~/hooks/use-live-notification-count";
import { NOTIFICATIONS_CHANGED_EVENT } from "~/modules/notification/live-update";
import NotificationsNavItem, {
  formatUnreadCount,
} from "./notifications-nav-item";
import { SidebarProvider } from "./sidebar";

/** The last event the fake stream sent, per event name. */
const stream = {
  events: new Map<string, string>(),
  listeners: new Set<() => void>(),
  send(event: string, data: string) {
    this.events = new Map(this.events).set(event, data);
    this.listeners.forEach((l) => l());
  },
};

// why: a real EventSource needs a server; the fake one lets a test send
// the "notifications changed" event the server would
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
// read-only; only the tab id it returns matters here
vi.mock("~/hooks/use-tab-id", () => ({ useTabId: () => "tab-1" }));

/**
 * Renders the item the way the layout does: the listener mounted once, the
 * count read from the layout loader, and the count route stubbed.
 */
function renderItem({
  loaderCount,
  liveAnswer,
}: {
  loaderCount: number;
  liveAnswer: () => { count: number; organizationId: string };
}) {
  const countRoute = vi.fn(liveAnswer);
  const Stub = createRoutesStub([
    {
      id: "routes/_layout+/_layout",
      path: "/",
      loader: () => ({
        unreadNotificationCount: loaderCount,
        currentOrganizationId: "org-current",
      }),
      HydrateFallback: () => null,
      Component: () => (
        <SidebarProvider defaultOpen>
          <NotificationCountListener />
          <ul>
            <NotificationsNavItem />
          </ul>
        </SidebarProvider>
      ),
    },
    { path: "/api/notifications/unread-count", loader: countRoute },
    { path: "/api/user/prefs/minimized-sidebar", action: () => null },
  ]);
  render(<Stub initialEntries={["/"]} />);
  return { countRoute };
}

beforeEach(() => {
  stream.events = new Map();
  stream.listeners.clear();
  window.innerWidth = 1400;
});

describe("Notifications sidebar item", () => {
  it("shows the layout loader's unread count", async () => {
    renderItem({
      loaderCount: 2,
      liveAnswer: () => ({ count: 0, organizationId: "org-current" }),
    });

    expect(
      await screen.findByTestId("notifications-unread-count")
    ).toHaveTextContent("2");
    expect(
      screen.getByRole("link", { name: "Notifications, 2 unread" })
    ).toHaveAttribute("href", "/notifications");
  });

  it("shows no count when nothing is unread", async () => {
    renderItem({
      loaderCount: 0,
      liveAnswer: () => ({ count: 0, organizationId: "org-current" }),
    });

    expect(
      await screen.findByRole("link", { name: "Notifications" })
    ).toBeInTheDocument();
    expect(screen.queryByTestId("notifications-unread-count")).toBeNull();
  });

  it("fetches the count again when the stream says it changed, and shows it", async () => {
    const { countRoute } = renderItem({
      loaderCount: 2,
      liveAnswer: () => ({ count: 3, organizationId: "org-current" }),
    });
    await screen.findByTestId("notifications-unread-count");
    expect(countRoute).not.toHaveBeenCalled();

    act(() => stream.send(NOTIFICATIONS_CHANGED_EVENT, '{"time":1}'));

    await waitFor(() =>
      expect(
        screen.getByTestId("notifications-unread-count")
      ).toHaveTextContent("3")
    );
    expect(countRoute).toHaveBeenCalledTimes(1);
  });

  it("ignores a toast on the same stream", async () => {
    const { countRoute } = renderItem({
      loaderCount: 2,
      liveAnswer: () => ({ count: 3, organizationId: "org-current" }),
    });
    await screen.findByTestId("notifications-unread-count");

    act(() => stream.send("new-notification", '{"title":"Saved"}'));

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(countRoute).not.toHaveBeenCalled();
    expect(screen.getByTestId("notifications-unread-count")).toHaveTextContent(
      "2"
    );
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
          currentOrganizationId: "org-current",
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
    render(<Stub initialEntries={["/notifications"]} />);

    expect(await screen.findByTestId("page-count")).toHaveTextContent("4");
  });
});

describe("pickUnreadNotificationCount", () => {
  it("prefers a live count for the current workspace", () => {
    expect(
      pickUnreadNotificationCount({
        loaderCount: 2,
        live: { count: 5, organizationId: "org-current" },
        organizationId: "org-current",
      })
    ).toBe(5);
  });

  it("never shows a count fetched for another workspace", () => {
    expect(
      pickUnreadNotificationCount({
        loaderCount: 2,
        live: { count: 5, organizationId: "org-other" },
        organizationId: "org-current",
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
