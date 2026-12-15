/**
 * Theme Preference
 *
 * A person's choice of Light, Dark or Auto for the web app. It is kept in a
 * cookie (see `theme.server.ts`), never in the database, and the root loader
 * hands it to the document so the server renders `<html class="dark">`
 * directly and the first paint is already the right colour.
 *
 * Auto follows the operating system. The server cannot see that setting, so
 * {@link THEME_AUTO_SCRIPT} runs in `<head>` before the first paint, and
 * `useThemeClass` keeps the class in step when the system switches.
 *
 * Light is the default: anyone who never opens the setting sees the app as
 * it always looked.
 *
 * @see {@link file://./theme.server.ts}
 * @see {@link file://../hooks/use-theme-class.ts}
 * @see {@link file://../components/user/appearance-form.tsx}
 */
import { z } from "zod";

/** The three choices, in the order the setting shows them. */
export const THEME_PREFERENCES = ["light", "dark", "auto"] as const;

/** One of the three choices. */
export type ThemePreference = (typeof THEME_PREFERENCES)[number];

/** What everyone gets until they choose otherwise. */
export const DEFAULT_THEME_PREFERENCE: ThemePreference = "light";

/** Validates a submitted or stored preference. */
export const themePreferenceSchema = z.enum(THEME_PREFERENCES);

/** The media query Auto follows. */
export const DARK_COLOR_SCHEME_QUERY = "(prefers-color-scheme: dark)";

/** The `<html>` attribute carrying the preference, read by the head script. */
export const THEME_ATTRIBUTE = "data-theme";

/** The fetcher key the Appearance form submits with, so the document can apply a pick before the server answers. */
export const APPEARANCE_FETCHER_KEY = "appearance";

/** The form intent that saves the preference. */
export const UPDATE_APPEARANCE_INTENT = "updateAppearance";

/**
 * Reads a preference from anything (a cookie value, form data), falling back
 * to Light for a missing or unknown value.
 *
 * @param value - The raw value
 * @returns A valid preference
 */
export function parseThemePreference(value: unknown): ThemePreference {
  const parsed = themePreferenceSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_THEME_PREFERENCE;
}

/**
 * The class the server puts on `<html>` for a preference. Auto gets none: the
 * head script adds `dark` in the browser when the system asks for it.
 *
 * @param preference - The person's choice
 * @returns `"dark"`, or `undefined`
 */
export function serverThemeClass(
  preference: ThemePreference
): "dark" | undefined {
  return preference === "dark" ? "dark" : undefined;
}

/**
 * Inline script for `<head>`: under Auto, adds `dark` to `<html>` before the
 * first paint when the system is in dark mode. It reads the preference from
 * the `data-theme` attribute the server rendered, so it holds no data of its
 * own and is the same string on every request.
 */
export const THEME_AUTO_SCRIPT = `(function(){try{var d=document.documentElement;if(d.getAttribute("${THEME_ATTRIBUTE}")==="auto"&&window.matchMedia("${DARK_COLOR_SCHEME_QUERY}").matches){d.classList.add("dark")}}catch(e){}})()`;
