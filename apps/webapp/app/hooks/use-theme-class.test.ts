/**
 * The `dark` class on <html> follows the preference, and under Auto follows
 * the system live.
 *
 * @see {@link file://./use-theme-class.ts}
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThemePreference } from "~/utils/theme";
import { useThemeClass } from "./use-theme-class";

/** A stand-in for the system colour scheme that can switch while mounted. */
function fakeSystemScheme(initiallyDark: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches: initiallyDark,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  };
  // why: happy-dom has no colour scheme and never fires a change.
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => query)
  );
  return {
    switchTo(dark: boolean) {
      query.matches = dark;
      listeners.forEach((fn) => fn());
    },
    listenerCount: () => listeners.size,
  };
}

const isDark = () => document.documentElement.classList.contains("dark");

describe("useThemeClass", () => {
  afterEach(() => {
    document.documentElement.className = "";
    vi.unstubAllGlobals();
  });

  it("applies Dark and removes it again for Light", () => {
    fakeSystemScheme(false);
    const { rerender } = renderHook(
      ({ preference }: { preference: ThemePreference }) =>
        useThemeClass(preference),
      { initialProps: { preference: "dark" } }
    );
    expect(isDark()).toBe(true);

    rerender({ preference: "light" });
    expect(isDark()).toBe(false);
  });

  it("under Auto, switches live when the system does", () => {
    const system = fakeSystemScheme(false);
    renderHook(() => useThemeClass("auto"));
    expect(isDark()).toBe(false);

    act(() => system.switchTo(true));
    expect(isDark()).toBe(true);

    act(() => system.switchTo(false));
    expect(isDark()).toBe(false);
  });

  it("stops following the system once Auto is left", () => {
    const system = fakeSystemScheme(true);
    const { rerender } = renderHook(
      ({ preference }: { preference: ThemePreference }) =>
        useThemeClass(preference),
      { initialProps: { preference: "auto" } }
    );
    expect(isDark()).toBe(true);

    rerender({ preference: "light" });
    expect(system.listenerCount()).toBe(0);
    act(() => system.switchTo(true));
    expect(isDark()).toBe(false);
  });
});
