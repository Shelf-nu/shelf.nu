/**
 * Keeps the `dark` class on `<html>` in step with the theme preference.
 *
 * The server sets the class for Light and Dark, and the head script sets it
 * for Auto before the first paint. After hydration this hook owns it: it
 * applies a new pick at once, and under Auto it listens to the system colour
 * scheme so the app switches live when the operating system does.
 *
 * @see {@link file://../utils/theme.ts}
 */
import { useLayoutEffect } from "react";
import type { ThemePreference } from "~/utils/theme";
import { DARK_COLOR_SCHEME_QUERY } from "~/utils/theme";

/**
 * Applies the theme preference to the `dark` class on `<html>`, following the
 * system colour scheme live while the preference is Auto.
 *
 * @param preference - The person's current choice
 */
export function useThemeClass(preference: ThemePreference) {
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (preference !== "auto") {
      root.classList.toggle("dark", preference === "dark");
      return;
    }
    const query = window.matchMedia(DARK_COLOR_SCHEME_QUERY);
    const apply = () => root.classList.toggle("dark", query.matches);
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, [preference]);
}
