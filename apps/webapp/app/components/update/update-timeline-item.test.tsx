/**
 * UpdateTimelineItem: unit tests
 *
 * The timeline entry renders the same for both update sources, so these pin
 * the three things that vary per item: the "New" badge follows `isRead`, the
 * time line follows `showTime` (feed items carry a date only), and "Learn
 * more" appears only when the update has a link.
 *
 * @see {@link file://./update-timeline-item.tsx}
 */
import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateTimelineEntry } from "./update-timeline-item";
import { calendarDateOf, UpdateTimelineItem } from "./update-timeline-item";

// why: the item marks itself read through `useFetcher`, which needs a router;
// the tests only read what the item renders.
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    useFetcher: () => ({ submit: vi.fn(), state: "idle", data: undefined }),
  };
});

// why: DateS reads the user's format prefs from root loader data, which a
// component test does not have. The stub says which part it was asked for
// and which value it was given.
vi.mock("~/components/shared/date", () => ({
  DateS: ({ date, onlyTime }: { date: Date | string; onlyTime?: boolean }) => (
    <span>
      {onlyTime ? "time-of-day" : "calendar-date"}:
      {date instanceof Date ? date.toISOString() : String(date)}
    </span>
  ),
}));

// why: Markdoc rendering is covered by the viewer's own tests; here the body
// only needs to appear.
vi.mock("~/components/markdown/markdown-viewer", () => ({
  MarkdownViewer: ({ content }: { content: ReactNode }) => (
    <div>{typeof content === "string" ? content : "parsed"}</div>
  ),
}));

/** Builds a timeline entry with sane defaults; override per test. */
function makeUpdate(
  overrides: Partial<UpdateTimelineEntry> = {}
): UpdateTimelineEntry {
  return {
    id: "https://example.com/updates/test-item",
    title: "ZZ Test Update",
    content: "Body text",
    url: null,
    imageUrl: null,
    publishDate: new Date("2026-12-01T00:00:00.000Z"),
    isRead: false,
    showTime: true,
    ...overrides,
  };
}

describe("UpdateTimelineItem", () => {
  beforeEach(() => {
    // why: happy-dom has no layout, so nothing scrolls into view; an inert
    // observer lets unread items mount without marking themselves read.
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
      }
    );
  });

  it("shows the New badge for an unread item and not for a read one", () => {
    const { unmount } = render(
      <UpdateTimelineItem update={makeUpdate({ isRead: false })} />
    );
    expect(screen.getByText("New")).toBeInTheDocument();
    unmount();

    render(<UpdateTimelineItem update={makeUpdate({ isRead: true })} />);
    expect(screen.queryByText("New")).not.toBeInTheDocument();
  });

  it("hides the time and passes the calendar day when showTime is false", () => {
    render(<UpdateTimelineItem update={makeUpdate({ showTime: false })} />);

    // A bare calendar day, so DateS cannot shift it across midnight.
    expect(screen.getByText("calendar-date:2026-12-01")).toBeInTheDocument();
    expect(screen.queryByText(/^time-of-day/)).not.toBeInTheDocument();
  });

  it("shows the time and passes the full instant when showTime is true", () => {
    render(<UpdateTimelineItem update={makeUpdate({ showTime: true })} />);

    expect(
      screen.getByText("calendar-date:2026-12-01T00:00:00.000Z")
    ).toBeInTheDocument();
    expect(
      screen.getByText("time-of-day:2026-12-01T00:00:00.000Z")
    ).toBeInTheDocument();
  });

  it("renders Learn more only when url is set", () => {
    const { unmount } = render(
      <UpdateTimelineItem update={makeUpdate({ url: null })} />
    );
    expect(
      screen.queryByRole("link", { name: /learn more/i })
    ).not.toBeInTheDocument();
    unmount();

    render(
      <UpdateTimelineItem
        update={makeUpdate({ url: "https://example.com/learn" })}
      />
    );
    expect(
      screen.getByRole("link", { name: "Learn more about ZZ Test Update" })
    ).toHaveAttribute("href", "https://example.com/learn");
  });
});

describe("calendarDateOf", () => {
  it("returns the UTC day of a midnight-UTC instant, as a Date or a string", () => {
    expect(calendarDateOf(new Date("2026-12-08T00:00:00.000Z"))).toBe(
      "2026-12-08"
    );
    expect(calendarDateOf("2026-12-08T00:00:00.000Z")).toBe("2026-12-08");
  });
});
