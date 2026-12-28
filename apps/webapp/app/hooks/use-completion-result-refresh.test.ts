/**
 * Behaviour tests for {@link useCompletionResultRefresh}: when the scanner's
 * Complete Audit dialog reads its result again, and when completion waits.
 *
 * @see {@link file://./use-completion-result-refresh.ts}
 */
import { startTransition, useCallback, useState } from "react";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useCompletionResultRefresh } from "./use-completion-result-refresh";

/**
 * A revalidation the test settles by hand, one per call, in order.
 * why: the router's revalidation is a network round trip; a deferred promise
 * lets each case decide when, and in which order, the reads come back.
 */
function deferredRevalidate() {
  const settles: Array<() => void> = [];
  const revalidate = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        settles.push(resolve);
      })
  );
  return { revalidate, settles };
}

describe("useCompletionResultRefresh", () => {
  it("reads the result when the dialog opens, and holds until it is back", async () => {
    const { revalidate, settles } = deferredRevalidate();
    const { result } = renderHook(() =>
      useCompletionResultRefresh({ pendingScanCount: 0, revalidate })
    );
    expect(result.current.isRefreshing).toBe(false);

    act(() => result.current.onDialogOpenChange(true));
    expect(revalidate).toHaveBeenCalledTimes(1);
    expect(result.current.isRefreshing).toBe(true);

    await act(async () => {
      settles[0]();
      await Promise.resolve();
    });
    expect(result.current.isRefreshing).toBe(false);
  });

  it("reads again when a scan saved while it is open leaves the queue, held from that render", async () => {
    const { revalidate, settles } = deferredRevalidate();
    let pendingScanCount = 1;
    const { result, rerender } = renderHook(() =>
      useCompletionResultRefresh({ pendingScanCount, revalidate })
    );
    act(() => result.current.onDialogOpenChange(true));
    await act(async () => {
      settles[0]();
      await Promise.resolve();
    });
    expect(result.current.isRefreshing).toBe(false);

    pendingScanCount = 0;
    rerender();
    expect(revalidate).toHaveBeenCalledTimes(2);
    expect(result.current.isRefreshing).toBe(true);

    await act(async () => {
      settles[1]();
      await Promise.resolve();
    });
    expect(result.current.isRefreshing).toBe(false);
  });

  it("keeps holding until the latest read is back, though an earlier one settles later", async () => {
    const { revalidate, settles } = deferredRevalidate();
    let pendingScanCount = 1;
    const { result, rerender } = renderHook(() =>
      useCompletionResultRefresh({ pendingScanCount, revalidate })
    );
    act(() => result.current.onDialogOpenChange(true));
    pendingScanCount = 0;
    rerender();
    expect(revalidate).toHaveBeenCalledTimes(2);

    // The read on opening comes back first: the later read still holds.
    await act(async () => {
      settles[0]();
      await Promise.resolve();
    });
    expect(result.current.isRefreshing).toBe(true);

    await act(async () => {
      settles[1]();
      await Promise.resolve();
    });
    expect(result.current.isRefreshing).toBe(false);
  });

  it("is held in the very render where a scan saved while it is open leaves the queue", async () => {
    const { revalidate, settles } = deferredRevalidate();
    let pendingScanCount = 1;
    const renders: boolean[] = [];
    const { result, rerender } = renderHook(() => {
      const refresh = useCompletionResultRefresh({
        pendingScanCount,
        revalidate,
      });
      renders.push(refresh.isRefreshing);
      return refresh;
    });
    act(() => result.current.onDialogOpenChange(true));
    await act(async () => {
      settles[0]();
      await Promise.resolve();
    });
    expect(result.current.isRefreshing).toBe(false);

    renders.length = 0;
    pendingScanCount = 0;
    rerender();

    // Every render from the drop on is held, the first one included.
    expect(renders.length).toBeGreaterThan(0);
    expect(renders.every(Boolean)).toBe(true);
  });

  it("reads nothing for scans saved while the dialog is closed", () => {
    const { revalidate } = deferredRevalidate();
    let pendingScanCount = 2;
    const { result, rerender } = renderHook(() =>
      useCompletionResultRefresh({ pendingScanCount, revalidate })
    );
    act(() => result.current.onDialogOpenChange(true));
    act(() => result.current.onDialogOpenChange(false));
    expect(revalidate).toHaveBeenCalledTimes(1);

    pendingScanCount = 1;
    rerender();
    expect(revalidate).toHaveBeenCalledTimes(1);
  });

  it("never shows the old result once the hold ends: both land in one render", async () => {
    // why: React Router delivers a revalidation's data in a transition and
    // then settles its promise; this stand-in does the same, so the test sees
    // every render the dialog would.
    let settle: () => void = () => {};
    const renders: Array<{ isRefreshing: boolean; data: string }> = [];
    const { result } = renderHook(() => {
      const [data, setData] = useState("before the scans");
      const revalidate = useCallback(
        () =>
          new Promise<void>((resolve) => {
            settle = () => {
              startTransition(() => setData("after the scans"));
              resolve();
            };
          }),
        []
      );
      const refresh = useCompletionResultRefresh({
        pendingScanCount: 0,
        revalidate,
      });
      renders.push({ isRefreshing: refresh.isRefreshing, data });
      return refresh;
    });

    act(() => result.current.onDialogOpenChange(true));
    const opened = renders.length;
    await act(async () => {
      settle();
      await Promise.resolve();
    });

    const afterOpen = renders.slice(opened);
    expect(afterOpen.at(-1)).toEqual({
      isRefreshing: false,
      data: "after the scans",
    });
    // No render released the hold while still holding the old result.
    expect(
      afterOpen.filter((r) => !r.isRefreshing && r.data === "before the scans")
    ).toEqual([]);
  });
});
