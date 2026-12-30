/**
 * The Notifications page never reloads its list on its own. When a new
 * notification arrives while it is open, it shows a "New notifications"
 * button; opening it loads the newest page and the button goes away. Reads
 * and other changes do not show it.
 *
 * @see {@link file://../../../app/routes/_layout+/notifications.tsx}
 * @see {@link file://../../../app/hooks/use-live-notification-count.ts}
 */
import { useSyncExternalStore } from "react";
import { OrganizationRoles } from "@prisma/client";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { createRoutesStub, data, Outlet } from "react-router";
import { ALL_TOGGLES_OFF } from "@helpers/role-access";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  liveUnreadNotificationCountAtom,
  NotificationCountListener,
} from "~/hooks/use-live-notification-count";
import {
  NOTIFICATIONS_CHANGED_EVENT,
  NOTIFICATIONS_CHANGED_TYPE,
  NOTIFICATIONS_SYNC_EVENT,
} from "~/modules/notification/live-update";
import NotificationsPage from "~/routes/_layout+/notifications";
import { resolveRoleAccess } from "~/utils/permissions/role-access";

/** The last event the fake stream sent, per event name. */
const stream = {
  events: new Map<string, string>(),
  listeners: new Set<() => void>(),
  send(event: string, data: string) {
    this.events = new Map(this.events).set(event, data);
    this.listeners.forEach((listener) => listener());
  },
};

// why: a real EventSource needs a server; the fake one lets the test send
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

// why: a tab waits 1 to 2 seconds before it fetches the count; these tests
// fetch at once
vi.mock("~/modules/notification/live-update", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  countFetchDelayMs: () => 0,
}));

// why: the real hook patches `window.fetch`, which the test DOM keeps
// read-only; only the tab id it returns matters here
vi.mock("~/hooks/use-tab-id", () => ({ useTabId: () => "tab-1" }));

// why: the real date formatter reads the root loader's locale hints, which
// a stubbed router has none of; the exact text is not under test here
vi.mock("~/hooks/use-date-formatter", () => ({
  useDateFormatter: () => ({
    formatDate: (value: string | Date) =>
      `exact ${new Date(value).toISOString()}`,
  }),
}));

const ORG = "org-current";
/** The signed-in person. */
const READER = "user-1";

/** A "notifications changed" event as the stream sends it. */
const changedEvent = (reason: string) =>
  JSON.stringify({
    type: NOTIFICATIONS_CHANGED_TYPE,
    senderId: "user-1",
    organizationId: ORG,
    // Between the first list (read at 1000) and the reload (3000).
    time: 2_000,
    reason,
  });

/** One inbox row as the page loader sends it. */
const inboxRow = (id: string) => ({
  id,
  unread: true,
  createdAt: "2026-12-01T10:00:00.000Z",
  actorName: "Ada A.",
  groupName: null,
  booking: {
    id: "booking-1",
    name: "ZZ Camera kit",
    path: "/bookings/booking-1/activity?comment=note-1",
  },
  excerpt: `Comment ${id}`,
});

/**
 * Renders the real page inside a layout with the listener mounted.
 *
 * @param options.layoutCount - The unread count the layout loader sends, with
 *   the server time it was read; a failed read sends 0 with time 0
 * @param options.store - The Jotai store to render in, when the test reads it
 * @param options.action - What the page action answers
 */
function renderInbox({
  layoutCount = { count: 1, countedAt: 1 },
  store = createStore(),
  action = () => ({ error: null, marked: 1 }),
}: {
  layoutCount?: { count: number; countedAt: number };
  store?: ReturnType<typeof createStore>;
  action?: () => unknown;
} = {}) {
  const inboxLoads = vi.fn();
  const Stub = createRoutesStub([
    {
      id: "routes/_layout+/_layout",
      path: "/",
      loader: () => ({
        user: { id: READER },
        unreadNotificationCount: layoutCount.count,
        unreadNotificationCountAt: layoutCount.countedAt,
        currentOrganizationId: ORG,
        // The list reads the member's roles from the layout.
        currentOrganizationUserRoles: [OrganizationRoles.ADMIN],
        roleAccess: resolveRoleAccess({
          roles: [OrganizationRoles.ADMIN],
          workspace: ALL_TOGGLES_OFF,
        }),
      }),
      HydrateFallback: () => null,
      Component: () => (
        <>
          <NotificationCountListener />
          <Outlet />
        </>
      ),
      children: [
        {
          path: "notifications",
          loader: () => {
            inboxLoads();
            const ids =
              inboxLoads.mock.calls.length > 1 ? ["n-2", "n-1"] : ["n-1"];
            return {
              header: { title: "Notifications" },
              modelName: { singular: "notification", plural: "notifications" },
              search: null,
              items: ids.map(inboxRow),
              totalItems: ids.length,
              perPage: 20,
              nextCursor: null,
              isFirstPage: true,
              // Server time the list was read: 1000, then 3000 on reload.
              listedAt: inboxLoads.mock.calls.length > 1 ? 3_000 : 1_000,
            };
          },
          action,
          Component: NotificationsPage,
        },
      ],
    },
  ]);
  render(
    <Provider store={store}>
      <Stub initialEntries={["/notifications"]} />
    </Provider>
  );
  return { inboxLoads };
}

/** Lets pending promises and effects settle. */
const settle = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

beforeEach(() => {
  stream.events = new Map();
  stream.listeners.clear();
  // why: the count is fetched from the server; it is not under test here
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(new Response("{}", { status: 200 })))
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("new notifications while the inbox is open", () => {
  it("offers a button instead of reloading, and loads the newest page when it is used", async () => {
    // The count fetched after the event names a notification created at
    // 2000: after the list on screen (1000), before the reloaded one (3000).
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          Response.json({
            count: 2,
            userId: READER,
            organizationId: ORG,
            countedAt: 2_500,
            newestAt: 2_000,
          })
        )
      )
    );
    const { inboxLoads } = renderInbox();
    await screen.findByText("Comment n-1");
    expect(inboxLoads).toHaveBeenCalledTimes(1);

    act(() =>
      stream.send(NOTIFICATIONS_CHANGED_EVENT, changedEvent("created"))
    );
    const button = await screen.findByRole("link", {
      name: "New notifications",
    });
    await settle();
    // The event alone reloads nothing.
    expect(inboxLoads).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Comment n-2")).toBeNull();

    await userEvent.click(button);

    expect(await screen.findByText("Comment n-2")).toBeInTheDocument();
    expect(inboxLoads).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "New notifications" })
      ).toBeNull()
    );
  });

  it("shows no button for reads or other changes", async () => {
    const { inboxLoads } = renderInbox();
    await screen.findByText("Comment n-1");

    act(() => stream.send(NOTIFICATIONS_CHANGED_EVENT, changedEvent("read")));
    act(() =>
      stream.send(NOTIFICATIONS_CHANGED_EVENT, changedEvent("updated"))
    );
    await settle();

    expect(
      screen.queryByRole("link", { name: "New notifications" })
    ).toBeNull();
    expect(inboxLoads).toHaveBeenCalledTimes(1);
  });
});

describe("the count fetched when the stream connects", () => {
  /**
   * The count route's answer: `count` unread, and when the newest
   * notification was created, read or not (server time). The list on screen
   * was read at 1000.
   */
  const answer = (
    count: number,
    newestAt: number | null,
    { userId = READER, organizationId = ORG } = {}
  ) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          Response.json({
            count,
            userId,
            organizationId,
            countedAt: 5_000,
            newestAt,
          })
        )
      )
    );

  it("offers the button when a notification newer than the list arrived while the stream was down", async () => {
    answer(3, 4_000);
    renderInbox();
    await screen.findByText("Comment n-1");

    act(() => stream.send(NOTIFICATIONS_SYNC_EVENT, "60000"));

    expect(
      await screen.findByRole("link", { name: "New notifications" })
    ).toBeInTheDocument();
  });

  it("offers the button for an arrival read on another device meanwhile", async () => {
    // It arrived and was read elsewhere: the unread count is where it was.
    answer(1, 4_000);
    renderInbox({ layoutCount: { count: 1, countedAt: 1 } });
    await screen.findByText("Comment n-1");

    act(() => stream.send(NOTIFICATIONS_SYNC_EVENT, "60000"));

    expect(
      await screen.findByRole("link", { name: "New notifications" })
    ).toBeInTheDocument();
  });

  it.each([
    ["another workspace", { organizationId: "org-other" }],
    ["someone else, who signed in from another tab", { userId: "user-2" }],
  ])(
    "offers no button for the newest notification of %s",
    async (_n, whose) => {
      // Stored before this page was loaded for the current reader.
      const store = createStore();
      store.set(liveUnreadNotificationCountAtom, {
        count: 3,
        userId: READER,
        organizationId: ORG,
        countedAt: 5_000,
        newestAt: 4_000,
        ...whose,
      });
      renderInbox({ store });
      await screen.findByText("Comment n-1");
      await settle();

      expect(
        screen.queryByRole("link", { name: "New notifications" })
      ).toBeNull();
    }
  );

  it("offers no button when nothing is newer than the list, and still shows the count", async () => {
    answer(3, 900);
    const store = createStore();
    renderInbox({ layoutCount: { count: 0, countedAt: 0 }, store });
    await screen.findByText("Comment n-1");

    act(() => stream.send(NOTIFICATIONS_SYNC_EVENT, "60000"));

    // The fetched count is stored, so the sidebar recovers.
    await waitFor(() =>
      expect(store.get(liveUnreadNotificationCountAtom)?.count).toBe(3)
    );
    expect(
      screen.queryByRole("link", { name: "New notifications" })
    ).toBeNull();
  });
});

describe("Mark all as read", () => {
  it("sends the time the list on screen was read, so only those rows are marked", async () => {
    renderInbox();
    await screen.findByText("Comment n-1");

    const forms = document.querySelectorAll<HTMLFormElement>(
      'form[action="/notifications"]'
    );
    expect(forms.length).toBeGreaterThan(0);
    for (const form of forms) {
      expect(new FormData(form).get("intent")).toBe("markAll");
      expect(new FormData(form).get("listedAt")).toBe("1000");
    }
  });
});

describe("Mark all as read when the count could not be read", () => {
  it("can be used while an unread row is on screen", async () => {
    renderInbox({ layoutCount: { count: 0, countedAt: 0 } });
    await screen.findByText("Comment n-1");

    for (const button of screen.getAllByRole("button", {
      name: "Mark all as read",
    })) {
      expect(button).toBeEnabled();
    }
  });
});

describe("a refused inbox action", () => {
  const refused = () =>
    data(
      { error: { message: "The inbox could not be updated." } },
      { status: 500 }
    );

  it("says why when Mark all as read is refused", async () => {
    renderInbox({ action: refused });
    await screen.findByText("Comment n-1");

    // The header renders the button once per screen size.
    fireEvent.click(
      screen.getAllByRole("button", { name: "Mark all as read" })[0]
    );

    // Every copy of the button shares the one fetcher, so each says why.
    const alerts = await screen.findAllByRole("alert");
    for (const alert of alerts) {
      expect(alert).toHaveTextContent("The inbox could not be updated.");
    }
  });

  it("says why when opening an unread notification is refused", async () => {
    renderInbox({ action: refused });
    await screen.findByText("Comment n-1");

    fireEvent.click(screen.getByText("Comment n-1"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The inbox could not be updated."
    );
  });
});

describe("the inbox page layout", () => {
  it("is a list of notifications, without a table header or a count line", async () => {
    renderInbox();
    await screen.findByText("Comment n-1");

    const list = screen.getByRole("list", { name: "Notifications" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("columnheader")).toBeNull();
    expect(screen.queryByText(/^\d+ notifications?$/)).toBeNull();
  });
});
