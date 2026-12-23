/**
 * The full logo on dark pages: Shelf's logo swaps to its dark-page copy, and
 * a self-hosted logo with no dark version sits on a white plate.
 *
 * @see {@link file://./logos.tsx}
 */
import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

/** The logo paths the mocked config hands the component. */
const logoPath = vi.hoisted(() => ({
  current: {
    fullLogo: "/static/images/logo-full-color(x2).png",
    fullLogoOnDark: "/static/images/logo-full-color-on-dark(x2).png" as
      | string
      | undefined,
    symbol: "/static/images/shelf-symbol.png",
  } as
    | { fullLogo: string; fullLogoOnDark?: string; symbol: string }
    | undefined,
}));

// why: the config is a module constant read at render; the test swaps in
// a self-hosted logo without touching the shipped file.
vi.mock("~/config/shelf.config", () => ({
  config: {
    get logoPath() {
      return logoPath.current;
    },
  },
}));

import { ShelfMobileLogo, ShelfSymbolLogo } from "./logos";

describe("full logo on dark pages", () => {
  it("shows Shelf's dark-page copy in dark mode and no plate", () => {
    const { container } = render(<ShelfMobileLogo />);
    const images = [...container.querySelectorAll("img")];

    expect(images.map((image) => image.className)).toEqual([
      expect.stringContaining("only-light-theme"),
      expect.stringContaining("only-dark-theme"),
    ]);
    expect(container.innerHTML).not.toContain("dark:bg-always-white");
  });

  it("puts a self-hosted logo with no dark version on a white plate in dark mode", () => {
    logoPath.current = {
      fullLogo: "/static/images/my-logo.png",
      fullLogoOnDark: "/static/images/logo-full-color-on-dark(x2).png",
      symbol: "/static/images/my-symbol.png",
    };
    const { container } = render(<ShelfMobileLogo />);
    const images = [...container.querySelectorAll("img")];

    expect(images).toHaveLength(1);
    expect(images[0]).toHaveAttribute("src", "/static/images/my-logo.png");
    expect(images[0]).toHaveClass("dark:bg-always-white");
    expect(images[0]).not.toHaveClass("only-light-theme");
  });

  it("shows Shelf's dark-page copy when no logo is configured", () => {
    logoPath.current = undefined;
    const { container } = render(<ShelfMobileLogo />);

    expect(
      [...container.querySelectorAll("img")].map((image) =>
        image.getAttribute("src")
      )
    ).toEqual([
      "/static/images/logo-full-color(x2).png",
      "/static/images/logo-full-color-on-dark(x2).png",
    ]);
  });
});

describe("symbol on dark pages", () => {
  it("keeps Shelf's own symbol as it is", () => {
    logoPath.current = {
      fullLogo: "/static/images/logo-full-color(x2).png",
      symbol: "/static/images/shelf-symbol.png",
    };
    const { container } = render(<ShelfSymbolLogo />);

    expect(container.querySelector("img")).not.toHaveClass(
      "dark:bg-always-white"
    );
  });

  it("puts a self-hosted symbol on a white plate in dark mode", () => {
    logoPath.current = {
      fullLogo: "/static/images/my-logo.png",
      symbol: "/static/images/my-symbol.png",
    };
    const { container } = render(<ShelfSymbolLogo />);

    expect(container.querySelector("img")).toHaveClass("dark:bg-always-white");
  });
});
