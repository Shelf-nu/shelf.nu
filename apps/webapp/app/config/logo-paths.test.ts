/**
 * Which full logo dark pages show: Shelf's dark-page copy only goes with
 * Shelf's own logo, so a self-hosted logo is never swapped for Shelf's.
 *
 * @see {@link file://./logo-paths.ts}
 */
import { describe, expect, it } from "vitest";
import {
  fullLogoForDarkPages,
  SHELF_FULL_LOGO,
  SHELF_FULL_LOGO_ON_DARK,
} from "./logo-paths";

describe("fullLogoForDarkPages", () => {
  it("shows Shelf's dark-page logo with Shelf's logo", () => {
    expect(
      fullLogoForDarkPages({
        fullLogo: SHELF_FULL_LOGO,
        fullLogoOnDark: SHELF_FULL_LOGO_ON_DARK,
      })
    ).toBe(SHELF_FULL_LOGO_ON_DARK);
  });

  it("keeps a custom logo on dark pages when only fullLogo was replaced", () => {
    expect(
      fullLogoForDarkPages({
        fullLogo: "/static/images/my-logo.png",
        fullLogoOnDark: SHELF_FULL_LOGO_ON_DARK,
      })
    ).toBeUndefined();
  });

  it("uses a custom dark-page logo set next to a custom logo", () => {
    expect(
      fullLogoForDarkPages({
        fullLogo: "/static/images/my-logo.png",
        fullLogoOnDark: "/static/images/my-logo-on-dark.png",
      })
    ).toBe("/static/images/my-logo-on-dark.png");
  });

  it("gives Shelf's own logo its dark copy when the config leaves it out", () => {
    expect(fullLogoForDarkPages({ fullLogo: SHELF_FULL_LOGO })).toBe(
      SHELF_FULL_LOGO_ON_DARK
    );
  });

  it("has no dark-page logo when none is configured", () => {
    expect(
      fullLogoForDarkPages({ fullLogo: "/static/images/my-logo.png" })
    ).toBeUndefined();
  });
});
