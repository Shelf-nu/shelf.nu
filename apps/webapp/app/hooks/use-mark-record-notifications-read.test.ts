/**
 * Tests for the hook a record's page uses to mark the reader's notifications
 * about it read: it posts the ids the page lists to the action route once the
 * page shows, and only when there is something to mark.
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

/** Makes the hook's fetcher report the given state and last answer. */
const fetcherIs = (
  state: "idle" | "submitting",
  data?: { error: unknown } | { marked: number; error: null }
) => vi.mocked(useFetcher).mockReturnValue({ state, data, submit } as never);

beforeEach(() => {
  vi.clearAllMocks();
  fetcherIs("idle");
});

/** Renders the hook for a booking whose page lists the given unread ids. */
const renderMarkRead = (initial: { bookingId?: string; ids: string[] }) =>
  renderHook(
    ({ bookingId = "booking-1", ids }: { bookingId?: string; ids: string[] }) =>
      useMarkRecordNotificationsRead({ bookingId, notificationIds: ids }),
    { initialProps: initial }
  );

/** The ids of each mark-read call, in order. */
const postedIds = () =>
  submit.mock.calls.map(([fields]) =>
    Object.values(fields as Record<string, string>)
  );

describe("useMarkRecordNotificationsRead", () => {
  it("posts the ids the page lists to the mark-read action, never the booking", () => {
    renderMarkRead({ ids: ["n-1", "n-2"] });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(
      { "notificationIds[0]": "n-1", "notificationIds[1]": "n-2" },
      { method: "post", action: "/api/notifications/mark-record-read" }
    );
  });

  it("posts nothing when there is nothing to mark", () => {
    renderMarkRead({ ids: [] });

    expect(submit).not.toHaveBeenCalled();
  });

  it("does not post again while its call is in flight", () => {
    fetcherIs("submitting");

    renderMarkRead({ ids: ["n-1", "n-2"] });

    expect(submit).not.toHaveBeenCalled();
  });

  it("posts again when a new mention arrives while the page is open", () => {
    const { rerender } = renderMarkRead({ ids: ["n-1"] });
    rerender({ ids: [] });
    rerender({ ids: ["n-2"] });

    expect(postedIds()).toEqual([["n-1"], ["n-2"]]);
  });

  it("posts a different mention that replaces the acknowledged one, though as many are unread", () => {
    // n-1 is acknowledged; before the page loads again n-2 arrives, so the
    // next loader answer still lists one unread notification.
    const { rerender } = renderMarkRead({ ids: ["n-1"] });
    rerender({ ids: ["n-2"] });

    expect(postedIds()).toEqual([["n-1"], ["n-2"]]);
  });

  it("does not post again when the action answers with an error", () => {
    const { rerender } = renderMarkRead({ ids: ["n-1", "n-2"] });
    expect(submit).toHaveBeenCalledTimes(1);

    // The call is in flight, then the action refuses it: React Router skips
    // revalidation, so the loader's list stays as it was.
    fetcherIs("submitting");
    rerender({ ids: ["n-1", "n-2"] });
    fetcherIs("idle", { error: { message: "Something went wrong" } });
    rerender({ ids: ["n-1", "n-2"] });
    rerender({ ids: ["n-1", "n-2", "n-3"] });

    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("posts for the next booking after a call for another booking was refused", () => {
    const { rerender } = renderMarkRead({ ids: ["n-1"] });
    fetcherIs("submitting");
    rerender({ ids: ["n-1"] });
    fetcherIs("idle", { error: { message: "Something went wrong" } });
    rerender({ ids: ["n-1"] });

    // The activity tab stays mounted while the booking changes.
    rerender({ bookingId: "booking-2", ids: ["n-9"] });

    expect(postedIds()).toEqual([["n-1"], ["n-9"]]);
  });

  it("does not post twice for the same ids after a success", () => {
    const { rerender } = renderMarkRead({ ids: ["n-1", "n-2"] });
    fetcherIs("submitting");
    rerender({ ids: ["n-1", "n-2"] });
    fetcherIs("idle", { marked: 2, error: null });
    // The same ids in a new array, as a loader answer carries them.
    rerender({ ids: ["n-2", "n-1"] });

    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("runs on a fetcher the global progress bar ignores", () => {
    renderMarkRead({ ids: ["n-1"] });

    expect(useFetcher).toHaveBeenCalledWith({
      key: MARK_RECORD_NOTIFICATIONS_READ_FETCHER_KEY,
    });
    expect(
      isFetcherExcludedFromProgress(MARK_RECORD_NOTIFICATIONS_READ_FETCHER_KEY)
    ).toBe(true);
  });
});
