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

import { ShelfMobileLogo, ShelfSidebarLogo, ShelfSymbolLogo } from "./logos";

/** The class that puts the white plate behind a logo on dark screens. */
const PLATE = "[@media_screen]:dark:bg-always-white";

describe("full logo on dark pages", () => {
  it("shows Shelf's dark-page copy in dark mode and no plate", () => {
    const { container } = render(<ShelfMobileLogo />);
    const images = [...container.querySelectorAll("img")];

    expect(images.map((image) => image.className)).toEqual([
      expect.stringContaining("only-light-theme"),
      expect.stringContaining("only-dark-theme"),
    ]);
    expect(container.innerHTML).not.toContain(PLATE);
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
    expect(images[0]).toHaveClass(PLATE);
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

    expect(container.querySelector("img")).not.toHaveClass(PLATE);
  });

  it("puts a self-hosted symbol on a white plate in dark mode", () => {
    logoPath.current = {
      fullLogo: "/static/images/my-logo.png",
      symbol: "/static/images/my-symbol.png",
    };
    const { container } = render(<ShelfSymbolLogo />);

    expect(container.querySelector("img")).toHaveClass(PLATE);
  });
});

describe("sidebar logo on dark pages", () => {
  const selfHosted = {
    fullLogo: "/static/images/my-logo.png",
    symbol: "/static/images/my-symbol.png",
  };

  it("plates a self-hosted symbol in the collapsed sidebar", () => {
    logoPath.current = selfHosted;
    const { container } = render(<ShelfSidebarLogo minimized />);
    const image = container.querySelector("img");

    expect(image).toHaveAttribute("src", "/static/images/my-symbol.png");
    expect(image).toHaveClass(PLATE);
  });

  it("plates a self-hosted full logo in the expanded sidebar", () => {
    logoPath.current = selfHosted;
    const { container } = render(<ShelfSidebarLogo minimized={false} />);
    const image = container.querySelector("img");

    expect(image).toHaveAttribute("src", "/static/images/my-logo.png");
    expect(image).toHaveClass(PLATE);
  });
});
