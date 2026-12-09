/**
 * One row of the Notifications inbox: what it says, where it leads, and the
 * unread marker.
 *
 * @see {@link file://../../../app/routes/_layout+/notifications.tsx}
 */
import { render, screen } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { NotificationRowItem } from "~/routes/_layout+/notifications";
import { NotificationRow } from "~/routes/_layout+/notifications";

// why: the real date component reads the root loader's locale hints, which
// a stubbed router has none of; the date text is not under test here
vi.mock("~/components/shared/date", () => ({
  DateS: ({ date }: { date: string | Date }) => <time>{String(date)}</time>,
}));

const base: NotificationRowItem = {
  id: "n-1",
  unread: true,
  createdAt: "2026-12-01T10:00:00.000Z",
  actorName: "Ada A.",
  groupName: null,
  booking: { id: "booking-1", name: "ZZ Camera kit" },
  excerpt: "Can you check this?",
};

/** Renders one row inside a table, under a router. */
async function renderRow(item: NotificationRowItem) {
  const Stub = createRoutesStub([
    {
      path: "/notifications",
      Component: () => (
        <table>
          <tbody>
            <tr>
              <NotificationRow item={item} />
            </tr>
          </tbody>
        </table>
      ),
    },
  ]);
  render(<Stub initialEntries={["/notifications"]} />);
  return screen.findByText("Ada A.");
}

describe("NotificationRow", () => {
  it("says who mentioned the reader on which booking, and links to its activity", async () => {
    await renderRow(base);

    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", "/bookings/booking-1/activity");
    expect(link).toHaveTextContent(
      "Unread: Ada A. mentioned you on ZZ Camera kit"
    );
    expect(screen.getByText("Can you check this?")).toBeInTheDocument();
    expect(
      screen.getByTestId("notification-unread-marker")
    ).toBeInTheDocument();
  });

  it("names the group when the comment reached them through one", async () => {
    await renderRow({ ...base, groupName: "Admins" });

    expect(screen.getByRole("link")).toHaveTextContent(
      "Ada A. mentioned Admins on ZZ Camera kit"
    );
  });

  it("shows a removed booking without a link, and offers to mark it read", async () => {
    await renderRow({ ...base, booking: null, excerpt: null });

    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("a booking that was deleted")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Mark as read" })
    ).toBeInTheDocument();
  });

  it("shows no marker on a read row", async () => {
    await renderRow({ ...base, unread: false });

    expect(screen.queryByTestId("notification-unread-marker")).toBeNull();
  });
});
