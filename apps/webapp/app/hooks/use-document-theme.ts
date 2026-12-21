/**
 * useDocumentTheme
 *
 * The theme the document shows and the attributes `<html>` carries for it.
 * The root layout spreads the attributes on `<html>`; the hook also keeps the
 * `dark` class in step on the client (see {@link useThemeClass}).
 *
 * A pick being saved from the Appearance card wins over the saved one, so the
 * page switches the moment the person clicks instead of after the round trip.
 *
 * @see {@link file://../root.tsx} the layout that renders `<html>`
 * @see {@link file://../components/user/appearance-form.tsx} the card that submits a pick
 */
import { useFetcher, useRouteLoaderData } from "react-router";
import type { loader as rootLoader } from "~/root";
import {
  APPEARANCE_FETCHER_KEY,
  parseThemePreference,
  serverThemeClass,
  THEME_ATTRIBUTE,
  type ThemePreference,
} from "~/utils/theme";
import { tw } from "~/utils/tw";
import { useThemeClass } from "./use-theme-class";

/** What `<html>` needs for the active theme. */
export type DocumentTheme = {
  /** The preference in effect: the pick being saved, else the saved one. */
  theme: ThemePreference;
  /** Attributes for `<html>`: its class list and the `data-theme` attribute. */
  htmlProps: { className: string; [THEME_ATTRIBUTE]: ThemePreference };
};

/**
 * Resolves the document theme from the root loader and the Appearance
 * fetcher, and applies it to `<html>` on the client.
 *
 * @param baseClassName - Classes `<html>` always carries
 * @returns The theme in effect and the attributes for `<html>`
 */
export function useDocumentTheme(baseClassName: string): DocumentTheme {
  const data = useRouteLoaderData<typeof rootLoader>("root");
  const appearanceFetcher = useFetcher({ key: APPEARANCE_FETCHER_KEY });
  const theme = parseThemePreference(
    appearanceFetcher.formData?.get("theme") ?? data?.theme
  );
  useThemeClass(theme);
  return {
    theme,
    htmlProps: {
      // The server renders `dark` only for Dark; under Auto the head script
      // and `useThemeClass` add it in the browser.
      className: tw(baseClassName, serverThemeClass(theme)),
      [THEME_ATTRIBUTE]: theme,
    },
  };
}
