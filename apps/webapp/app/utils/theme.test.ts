/**
 * The theme preference helpers, and the head script that applies Auto before
 * the first paint.
 *
 * @see {@link file://./theme.ts}
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseThemePreference,
  serverThemeClass,
  THEME_AUTO_SCRIPT,
} from "./theme";

describe("parseThemePreference", () => {
  it.each([
    ["light", "light"],
    ["dark", "dark"],
    ["auto", "auto"],
    [undefined, "light"],
    [null, "light"],
    ["sepia", "light"],
    [42, "light"],
  ])("reads %s as %s", (input, expected) => {
    expect(parseThemePreference(input)).toBe(expected);
  });
});

describe("serverThemeClass", () => {
  it("renders the dark class only for Dark", () => {
    expect(serverThemeClass("dark")).toBe("dark");
    expect(serverThemeClass("light")).toBeUndefined();
    expect(serverThemeClass("auto")).toBeUndefined();
  });
});

describe("THEME_AUTO_SCRIPT", () => {
  afterEach(() => {
    document.documentElement.className = "";
    document.documentElement.removeAttribute("data-theme");
    vi.unstubAllGlobals();
  });

  /** Runs the head script with the system in dark mode or not. */
  function runScript(preference: string, systemIsDark: boolean) {
    // why: happy-dom has no colour scheme to report; this stands in for the OS.
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: systemIsDark }))
    );
    document.documentElement.setAttribute("data-theme", preference);
    new Function(THEME_AUTO_SCRIPT)();
    return document.documentElement.classList.contains("dark");
  }

  it("goes dark under Auto when the system is dark", () => {
    expect(runScript("auto", true)).toBe(true);
  });

  it("stays light under Auto when the system is light", () => {
    expect(runScript("auto", false)).toBe(false);
  });

  it("leaves Light alone even when the system is dark", () => {
    expect(runScript("light", true)).toBe(false);
  });
});
