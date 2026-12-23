/**
 * Shelf's own logo files and the rule for which full logo dark pages show.
 *
 * The shipped config pairs Shelf's full logo with a copy for dark pages.
 * A self-hosted instance that swaps in its own `fullLogo` and leaves the
 * dark-page entry as shipped must not show Shelf's logo in dark mode, so the
 * dark-page logo is used only when it belongs to the same logo. Shelf's own
 * `fullLogo` always gets its dark copy, even when the config leaves it out.
 *
 * @see {@link file://./shelf.config.ts}
 * @see {@link file://../components/marketing/logos.tsx}
 */

/** Shelf's full logo, as shipped. */
export const SHELF_FULL_LOGO = "/static/images/logo-full-color(x2).png";

/** Shelf's full logo with light lettering, for dark pages. */
export const SHELF_FULL_LOGO_ON_DARK =
  "/static/images/logo-full-color-on-dark(x2).png";

/** Shelf's symbol, as shipped. It reads on light and dark pages alike. */
export const SHELF_SYMBOL = "/static/images/shelf-symbol.png";

/** Shelf's own logo paths: the ones shipped in the config. */
export const SHELF_LOGO_PATHS = {
  fullLogo: SHELF_FULL_LOGO,
  fullLogoOnDark: SHELF_FULL_LOGO_ON_DARK,
  symbol: SHELF_SYMBOL,
};

/**
 * Whether a symbol needs a white plate on dark pages. Shelf's own symbol
 * reads on both; any other may have dark parts made for light pages.
 *
 * @param symbol - The configured symbol path
 * @returns True for any symbol other than Shelf's
 */
export function symbolNeedsPlateOnDark(symbol: string): boolean {
  return symbol !== SHELF_SYMBOL;
}

/**
 * The full logo dark pages show, or none when dark pages show `fullLogo`.
 *
 * @param logoPath - The configured logo paths
 * @returns `fullLogoOnDark` unless it is Shelf's while `fullLogo` is custom,
 *   and Shelf's dark copy when `fullLogo` is Shelf's and none is set
 */
export function fullLogoForDarkPages(logoPath: {
  fullLogo: string;
  fullLogoOnDark?: string;
}): string | undefined {
  const { fullLogo, fullLogoOnDark } = logoPath;
  if (fullLogo === SHELF_FULL_LOGO) {
    return fullLogoOnDark ?? SHELF_FULL_LOGO_ON_DARK;
  }
  if (fullLogoOnDark === SHELF_FULL_LOGO_ON_DARK) {
    return undefined;
  }
  return fullLogoOnDark;
}
