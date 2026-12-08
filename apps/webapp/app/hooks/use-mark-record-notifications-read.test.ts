/**
 * Tests for the hook a record's page uses to mark the reader's notifications
 * about it read: it posts to the action route once the page shows, and only
 * when there is something to mark.
 *
 * @see {@link file://./use-mark-record-notifications-read.ts}
 */
import { renderHook } from "@testing-library/react";
import { useFetcher } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MARK_RECORD_NOTIFICATIONS_READ_FETCHER_KEY,
  useMarkRecordNotificationsRead,
} from "./use-mark-record-notifications-read";
import { isFetcherExcludedFromProgress } from "./use-nprogress";

// why: a fetcher needs a data router; the hook's only output is what it
// submits, so the fetcher is replaced by a spy
vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useFetcher: vi.fn(),
}));

const submit = vi.fn();

/** Makes the hook's fetcher report the given state. */
const fetcherIs = (state: "idle" | "submitting") =>
  vi.mocked(useFetcher).mockReturnValue({ state, submit } as never);

beforeEach(() => {
  vi.clearAllMocks();
  fetcherIs("idle");
});

describe("useMarkRecordNotificationsRead", () => {
  it("posts the booking to the mark-read action when the page shows unread mentions", () => {
    renderHook(() =>
      useMarkRecordNotificationsRead({ bookingId: "booking-1", unread: 2 })
    );

    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(
      { bookingId: "booking-1" },
      { method: "post", action: "/api/notifications/mark-record-read" }
    );
  });

  it("posts nothing when there is nothing to mark", () => {
    renderHook(() =>
      useMarkRecordNotificationsRead({ bookingId: "booking-1", unread: 0 })
    );

    expect(submit).not.toHaveBeenCalled();
  });

  it("does not post again while its call is in flight", () => {
    fetcherIs("submitting");

    renderHook(() =>
      useMarkRecordNotificationsRead({ bookingId: "booking-1", unread: 2 })
    );

    expect(submit).not.toHaveBeenCalled();
  });

  it("posts again when a new mention arrives while the page is open", () => {
    const { rerender } = renderHook(
      ({ unread }) =>
        useMarkRecordNotificationsRead({ bookingId: "booking-1", unread }),
      { initialProps: { unread: 1 } }
    );
    rerender({ unread: 0 });
    rerender({ unread: 1 });

    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("runs on a fetcher the global progress bar ignores", () => {
    renderHook(() =>
      useMarkRecordNotificationsRead({ bookingId: "booking-1", unread: 1 })
    );

    expect(useFetcher).toHaveBeenCalledWith({
      key: MARK_RECORD_NOTIFICATIONS_READ_FETCHER_KEY,
    });
    expect(
      isFetcherExcludedFromProgress(MARK_RECORD_NOTIFICATIONS_READ_FETCHER_KEY)
    ).toBe(true);
  });
});
