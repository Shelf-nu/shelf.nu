/**
 * OutOfServiceSince, the line beside the status badges in the asset page's
 * header: since when the asset is out of service, when it is expected back,
 * and "Overdue" once that date has passed.
 *
 * @see {@link file://./out-of-service-since.tsx}
 */
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OutOfServiceSince } from "./out-of-service-since";

// why: the expected-back check reads the viewer's time zone from the root
// loader, which is not mounted; pinned to UTC so "today" follows the clock
vi.mock("~/hooks/use-format-prefs", () => ({
  useFormatPrefs: () => ({ timeZone: "UTC" }),
}));

// why: `DateS` reads the user's format preferences from the root loader;
// printing its input keeps the dates readable here
vi.mock("~/components/shared/date", () => ({
  DateS: ({ date }: { date: Date | string }) => (
    <span>{date instanceof Date ? date.toISOString() : date}</span>
  ),
}));

/** Taken out on 1 December, expected back on 4 December. */
const OUT_OF_SERVICE = {
  archivedAt: null,
  outOfServiceAt: "2026-12-01T09:30:00.000Z",
  outOfServiceUntil: "2026-12-04T00:00:00.000Z",
};

beforeEach(() => {
  // why: "Overdue" compares the expected-back date with today
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("OutOfServiceSince", () => {
  it("says since when and when the asset is expected back", () => {
    const { container } = render(<OutOfServiceSince asset={OUT_OF_SERVICE} />);

    expect(container).toHaveTextContent(
      "Since 2026-12-01T09:30:00.000Z, expected back 2026-12-04"
    );
    expect(screen.queryByText("Overdue")).toBeNull();
  });

  it("marks the expected-back date Overdue once it has passed", () => {
    vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));

    render(<OutOfServiceSince asset={OUT_OF_SERVICE} />);

    expect(screen.getByText("Overdue")).toBeInTheDocument();
  });

  it("says only since when when no expected-back date was given", () => {
    const { container } = render(
      <OutOfServiceSince
        asset={{ ...OUT_OF_SERVICE, outOfServiceUntil: null }}
      />
    );

    expect(container).toHaveTextContent("Since 2026-12-01T09:30:00.000Z");
    expect(container).not.toHaveTextContent("expected back");
  });

  it("draws nothing for an asset in service or an archived one", () => {
    const { container, rerender } = render(
      <OutOfServiceSince
        asset={{
          archivedAt: null,
          outOfServiceAt: null,
          outOfServiceUntil: null,
        }}
      />
    );
    expect(container).toBeEmptyDOMElement();

    rerender(
      <OutOfServiceSince
        asset={{ ...OUT_OF_SERVICE, archivedAt: "2026-12-02" }}
      />
    );
    expect(container).toBeEmptyDOMElement();
  });
});
