/**
 * Shelf's own logo files and the rule for which full logo dark pages show.
 *
 * The shipped config pairs Shelf's full logo with a copy for dark pages.
 * A self-hosted instance that swaps in its own `fullLogo` and leaves the
 * dark-page entry as shipped must not show Shelf's logo in dark mode, so the
 * dark-page logo is used only when it belongs to the same logo.
 *
 * @see {@link file://./shelf.config.ts}
 * @see {@link file://../components/marketing/logos.tsx}
 */

/** Shelf's full logo, as shipped. */
export const SHELF_FULL_LOGO = "/static/images/logo-full-color(x2).png";

/** Shelf's full logo with light lettering, for dark pages. */
export const SHELF_FULL_LOGO_ON_DARK =
  "/static/images/logo-full-color-on-dark(x2).png";

/**
 * The full logo dark pages show, or none when dark pages show `fullLogo`.
 *
 * @param logoPath - The configured logo paths
 * @returns `fullLogoOnDark` unless it is Shelf's while `fullLogo` is custom
 */
export function fullLogoForDarkPages(logoPath: {
  fullLogo: string;
  fullLogoOnDark?: string;
}): string | undefined {
  const { fullLogo, fullLogoOnDark } = logoPath;
  if (
    fullLogoOnDark === SHELF_FULL_LOGO_ON_DARK &&
    fullLogo !== SHELF_FULL_LOGO
  ) {
    return undefined;
  }
  return fullLogoOnDark;
}
