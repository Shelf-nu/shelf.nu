/**
 * A "notifications changed" event can arrive while a click on an inbox row
 * is still loading the booking activity, with the browser still on the
 * inbox. The listener answers it by fetching the count, never by reloading
 * the page: a reload in the middle of a navigation can cancel it. The click
 * must land, the count must be fetched, and the layout must load once.
 *
 * @see {@link file://../../../app/hooks/use-live-notification-count.ts}
 * @see {@link file://../../../app/routes/_layout+/notifications.tsx}
 */
import { useSyncExternalStore } from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRoutesStub, Outlet, redirect } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { NotificationCountListener } from "~/hooks/use-live-notification-count";
import {
  NOTIFICATIONS_CHANGED_EVENT,
  NOTIFICATIONS_CHANGED_TYPE,
} from "~/modules/notification/live-update";
import { NotificationRow } from "~/routes/_layout+/notifications";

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
// the event at the moment the server would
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

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("opening a row while its change event arrives", () => {
  it("lands on the booking activity, with no revalidation in between", async () => {
    let layoutLoads = 0;
    const Stub = createRoutesStub([
      {
        id: "routes/_layout+/_layout",
        path: "/",
        loader: () => {
          layoutLoads += 1;
          return {
            user: { id: "user-1" },
            unreadNotificationCount: 1,
            currentOrganizationId: "org",
          };
        },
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
            // Like the page action: an opened row redirects to its booking.
            action: async ({ request }) => {
              const form = await request.formData();
              return form.get("intent") === "open"
                ? redirect("/bookings/booking-1/activity?comment=note-1")
                : null;
            },
            Component: () => (
              <ul>
                <li>
                  <NotificationRow
                    item={{
                      id: "n-1",
                      unread: true,
                      createdAt: "2026-12-01T10:00:00.000Z",
                      actorName: "Ada A.",
                      groupName: null,
                      booking: {
                        id: "booking-1",
                        name: "ZZ Camera kit",
                        path: "/bookings/booking-1/activity?comment=note-1",
                      },
                      excerpt: null,
                    }}
                  />
                </li>
              </ul>
            ),
          },
          {
            path: "bookings/:bookingId/activity",
            // Slow enough for the event to arrive while it loads.
            loader: async () => {
              await wait(80);
              return null;
            },
            Component: () => <h1>Booking activity</h1>,
          },
        ],
      },
    ]);
    // why: the listener fetches the count from the server; the request
    // itself is what the test watches for
    const fetchCount = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            count: 0,
            userId: "user-1",
            organizationId: "org",
            countedAt: 2,
            newestAt: null,
          }),
          { status: 200 }
        )
      )
    );
    vi.stubGlobal("fetch", fetchCount);
    render(<Stub initialEntries={["/notifications"]} />);
    await screen.findByText("Ada A.");
    const loadsBeforeClick = layoutLoads;

    await userEvent.click(screen.getByRole("link"));
    await wait(25);
    // A new mention for this workspace: an event the listener acts on.
    act(() =>
      stream.send(
        NOTIFICATIONS_CHANGED_EVENT,
        JSON.stringify({
          type: NOTIFICATIONS_CHANGED_TYPE,
          senderId: "user-1",
          organizationId: "org",
          time: 1,
          reason: "created",
        })
      )
    );

    expect(
      await screen.findByRole("heading", { name: "Booking activity" })
    ).toBeInTheDocument();
    // The event was acted on: the count was fetched, the page not reloaded.
    expect(fetchCount).toHaveBeenCalledWith(
      "/api/notifications/unread-count",
      expect.anything()
    );
    // One layout load for the navigation, none for a revalidation.
    expect(layoutLoads - loadsBeforeClick).toBe(1);
    vi.unstubAllGlobals();
  });
});
