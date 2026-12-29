/**
 * Tests for useCodeEntryLocked: the lock state turns off by itself when the
 * lock ends, without anything else re-rendering the form.
 *
 * @see {@link file://./use-code-entry-locked.ts}
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useCodeEntryLocked } from "./use-code-entry-locked";

const NOW = new Date("2026-12-22T12:00:00.000Z");

beforeEach(() => {
  // why: the lock ends at a wall-clock time 15 minutes away
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useCodeEntryLocked", () => {
  it("is not locked without a lock end, or with one in the past", () => {
    expect(renderHook(() => useCodeEntryLocked(null)).result.current).toBe(
      false
    );
    expect(
      renderHook(() => useCodeEntryLocked("2026-12-22T11:59:00.000Z")).result
        .current
    ).toBe(false);
  });

  it("stays locked until the lock ends, then unlocks by itself", () => {
    const { result } = renderHook(() =>
      useCodeEntryLocked("2026-12-22T12:15:00.000Z")
    );
    expect(result.current).toBe(true);

    act(() => {
      vi.advanceTimersByTime(14 * 60_000);
    });
    expect(result.current).toBe(true);

    act(() => {
      vi.advanceTimersByTime(60_000 + 10);
    });
    expect(result.current).toBe(false);
  });

  it("follows a new lock end", () => {
    const { result, rerender } = renderHook(
      ({ lockedUntil }: { lockedUntil: string | null }) =>
        useCodeEntryLocked(lockedUntil),
      { initialProps: { lockedUntil: null as string | null } }
    );
    expect(result.current).toBe(false);

    rerender({ lockedUntil: "2026-12-22T12:15:00.000Z" });
    expect(result.current).toBe(true);

    act(() => {
      vi.advanceTimersByTime(15 * 60_000 + 10);
    });
    expect(result.current).toBe(false);
  });
});
