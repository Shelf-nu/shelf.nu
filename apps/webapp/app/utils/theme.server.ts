/**
 * Theme Preference Cookie
 *
 * Stores the Light / Dark / Auto choice in the browser, so it needs no
 * database column and applies before sign-in too (the login page follows
 * it). It is a display preference only: nothing about access depends on it,
 * and an unreadable value falls back to Light.
 *
 * @see {@link file://./theme.ts}
 * @see {@link file://../routes/_layout+/account-details.general.tsx} the action that writes it
 * @see {@link file://../root.tsx} the loader that reads it
 */
import { createCookie } from "react-router";
import { parseCookie } from "./cookies.server";
import type { ThemePreference } from "./theme";
import { parseThemePreference } from "./theme";

const themeCookie = createCookie("shelf_theme", {
  path: "/",
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  maxAge: 60 * 60 * 24 * 365,
});

/**
 * The preference this browser has saved.
 *
 * @param request - The incoming request
 * @returns The saved preference, or Light when there is none or it cannot
 *   be read (a missing or broken cookie reads as null, an unknown value is
 *   refused by `parseThemePreference`)
 */
export async function getThemePreference(
  request: Request
): Promise<ThemePreference> {
  return parseThemePreference(await parseCookie(themeCookie, request));
}

/**
 * Saves a preference in this browser.
 *
 * @param preference - The choice to remember
 * @returns The `Set-Cookie` header value
 */
export function serializeThemePreference(
  preference: ThemePreference
): Promise<string> {
  return themeCookie.serialize(preference);
}
