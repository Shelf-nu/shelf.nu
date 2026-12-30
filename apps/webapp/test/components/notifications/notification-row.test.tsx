/**
 * One row of the Notifications inbox: what it says, where it leads, how an
 * unread row stands out, and how its time reads.
 *
 * @see {@link file://../../../app/routes/_layout+/notifications.tsx}
 */
import { render, screen } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { NotificationRowItem } from "~/routes/_layout+/notifications";
import { NotificationRow } from "~/routes/_layout+/notifications";

// why: the real date formatter reads the root loader's locale hints, which
// a stubbed router has none of; the exact text is not under test here
vi.mock("~/hooks/use-date-formatter", () => ({
  useDateFormatter: () => ({
    formatDate: (value: string | Date) =>
      `exact ${new Date(value).toISOString()}`,
  }),
}));

const base: NotificationRowItem = {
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

/** Renders one row in a list, under a router. */
async function renderRow(item: NotificationRowItem) {
  const Stub = createRoutesStub([
    {
      path: "/notifications",
      Component: () => (
        <ul>
          <li>
            <NotificationRow item={item} />
          </li>
        </ul>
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
    // The exact comment, not just the booking's activity.
    expect(link).toHaveAttribute(
      "href",
      "/bookings/booking-1/activity?comment=note-1"
    );
    expect(link).toHaveTextContent(
      "Unread: Ada A. mentioned you on ZZ Camera kit"
    );
    expect(screen.getByText("Can you check this?")).toBeInTheDocument();
    expect(
      screen.getByTestId("notification-unread-marker")
    ).toBeInTheDocument();
  });

  it("names the role when the comment reached them through one", async () => {
    await renderRow({ ...base, groupName: "Base users" });

    expect(screen.getByRole("link")).toHaveTextContent(
      "Ada A. mentioned Base users on ZZ Camera kit"
    );
  });

  it("names no booking for one the reader can no longer open, has no link, and offers to mark it read", async () => {
    await renderRow({ ...base, booking: null, excerpt: null });

    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText("ZZ Camera kit")).toBeNull();
    expect(
      screen.getByText("a booking you can no longer open")
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Mark as read" })
    ).toBeInTheDocument();
  });

  it("shows no marker on a read row", async () => {
    await renderRow({ ...base, unread: false });

    expect(screen.queryByTestId("notification-unread-marker")).toBeNull();
  });
});

describe("NotificationRow unread and read styling", () => {
  it("tints an unread row and bolds its first line, keeping the dot and the spoken word", async () => {
    await renderRow(base);

    const row = screen.getByTestId("notification-row");
    expect(row).toHaveAttribute("data-unread", "true");
    expect(screen.getByRole("link")).toHaveClass("bg-primary-25");
    expect(screen.getByTestId("notification-first-line")).toHaveClass(
      "font-semibold"
    );
    expect(
      screen.getByTestId("notification-unread-marker")
    ).toBeInTheDocument();
    expect(screen.getByText("Unread:")).toHaveClass("sr-only");
  });

  it("leaves a read row plain", async () => {
    await renderRow({ ...base, unread: false });

    expect(screen.getByRole("link")).not.toHaveClass("bg-primary-25");
    expect(screen.getByRole("link")).toHaveClass("bg-white");
    expect(screen.getByTestId("notification-first-line")).not.toHaveClass(
      "font-semibold"
    );
    expect(screen.queryByText("Unread:")).toBeNull();
  });

  it("tints an unread row the reader can no longer open too", async () => {
    await renderRow({ ...base, booking: null, excerpt: null });

    expect(
      screen.getByTestId("notification-row").firstElementChild
    ).toHaveClass("bg-primary-25");
  });
});

describe("NotificationRow time", () => {
  it("reads as relative time, like the activity log, with the exact time on hover", async () => {
    const createdAt = new Date(Date.now() - 52 * 60 * 1000).toISOString();

    await renderRow({ ...base, createdAt });

    const time = screen.getByText("52 minutes ago").closest("time");
    expect(time).toHaveAttribute("dateTime", createdAt);
    expect(time).toHaveAttribute("title", `exact ${createdAt}`);
    // Screen readers hear the exact time as well.
    expect(time).toHaveTextContent(`52 minutes ago, exact ${createdAt}`);
  });
});
