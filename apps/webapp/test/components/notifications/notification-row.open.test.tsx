/**
 * Opening a row of the Notifications inbox with a real click, through the
 * page's own action: an unread row is marked read and the click lands on the
 * booking's activity, in one request; a read row is a plain link; a click
 * that opens a new tab writes nothing.
 *
 * @see {@link file://../../../app/routes/_layout+/notifications.tsx}
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ActionFunctionArgs } from "react-router";
import { createRoutesStub, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  markAllNotificationsRead,
  openNotification,
} from "~/modules/notification/inbox.server";
import { markNotificationsRead } from "~/modules/notification/service.server";
import { getSelectedOrganization } from "~/modules/organization/context.server";
import type { NotificationRowItem } from "~/routes/_layout+/notifications";
import { action, NotificationRow } from "~/routes/_layout+/notifications";

// why: the real date formatter reads the root loader's locale hints, which
// a stubbed router has none of; the exact text is not under test here
vi.mock("~/hooks/use-date-formatter", () => ({
  useDateFormatter: () => ({
    formatDate: (value: string | Date) =>
      `exact ${new Date(value).toISOString()}`,
  }),
}));

// why: the selected workspace is read from a cookie and the database
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: vi.fn(),
}));

// why: the writes are tested in the inbox and notification services; here
// the click, the request it makes and where it lands are under test
vi.mock("~/modules/notification/inbox.server", () => ({
  getNotificationInbox: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  openNotification: vi.fn(),
}));
vi.mock("~/modules/notification/service.server", () => ({
  markNotificationsRead: vi.fn(),
}));

const row: NotificationRowItem = {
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
  excerpt: "Can you check this?",
};

/**
 * Renders the row on `/notifications` with the page's real action, and the
 * booking activity as a second route. Every request to the action is counted.
 */
function renderInbox(item: NotificationRowItem) {
  const actionCalls = vi.fn();
  const Stub = createRoutesStub([
    {
      path: "/notifications",
      action: (args: ActionFunctionArgs) => {
        actionCalls();
        return action({
          ...args,
          context: { getSession: () => ({ userId: "user-reader" }) },
        } as never);
      },
      Component: () => (
        <ul>
          <li>
            <NotificationRow item={item} />
          </li>
        </ul>
      ),
    },
    {
      path: "/bookings/:bookingId/activity",
      Component: () => (
        <>
          <h1>Booking activity</h1>
          <output data-testid="landed-at">{useLocation().search}</output>
        </>
      ),
    },
  ]);
  render(<Stub initialEntries={["/notifications"]} />);
  return { actionCalls };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSelectedOrganization).mockResolvedValue({
    organizationId: "org-current",
  } as never);
  vi.mocked(openNotification).mockResolvedValue({
    path: "/bookings/booking-1/activity?comment=note-1",
    bookingId: "booking-1",
    noteId: "note-1",
  });
});

describe("opening a notification row", () => {
  it("marks an unread row read and lands on the exact comment, in one request", async () => {
    const { actionCalls } = renderInbox(row);

    await userEvent.click(await screen.findByRole("link"));

    expect(
      await screen.findByRole("heading", { name: "Booking activity" })
    ).toBeInTheDocument();
    expect(screen.getByTestId("landed-at")).toHaveTextContent(
      "?comment=note-1"
    );
    expect(actionCalls).toHaveBeenCalledTimes(1);
    expect(openNotification).toHaveBeenCalledWith({
      userId: "user-reader",
      organizationId: "org-current",
      notificationId: "n-1",
    });
    expect(markNotificationsRead).not.toHaveBeenCalled();
    expect(markAllNotificationsRead).not.toHaveBeenCalled();
  });

  it("goes back to the inbox when the reader may not open the booking", async () => {
    vi.mocked(openNotification).mockResolvedValue({
      path: null,
      bookingId: null,
      noteId: null,
    });
    renderInbox(row);

    await userEvent.click(await screen.findByRole("link"));

    expect(await screen.findByText("Ada A.")).toBeInTheDocument();
    expect(openNotification).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("heading", { name: "Booking activity" })
    ).toBeNull();
  });

  it("follows a read row's link with no request to the action", async () => {
    const { actionCalls } = renderInbox({ ...row, unread: false });

    await userEvent.click(await screen.findByRole("link"));

    expect(
      await screen.findByRole("heading", { name: "Booking activity" })
    ).toBeInTheDocument();
    expect(actionCalls).not.toHaveBeenCalled();
  });

  it("writes nothing for a click that opens a new tab", async () => {
    const { actionCalls } = renderInbox(row);
    const link = await screen.findByRole("link");
    // The browser opens a new tab; the test DOM does nothing with it.
    link.addEventListener("click", (event) => event.preventDefault());
    const user = userEvent.setup();

    await user.keyboard("{Control>}");
    await user.click(link);
    await user.keyboard("{/Control}");

    expect(actionCalls).not.toHaveBeenCalled();
    expect(openNotification).not.toHaveBeenCalled();
  });
});
