import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Button } from "./button";

// why: testing button variant styles without triggering actual navigation
vi.mock("react-router", async () => {
  const actual = (await vi.importActual("react-router")) as Record<
    string,
    unknown
  >;

  return {
    ...actual,
    Link: ({ to, children, ...rest }: any) => (
      <a {...rest} href={typeof to === "string" ? to : undefined}>
        {children}
      </a>
    ),
  };
});

describe("Button", () => {
  it("renders link variant as left-aligned text without button layout styles", () => {
    render(
      <Button variant="link" target="_blank" to="https://example.com">
        External link
      </Button>
    );

    const link = screen.getByRole("link", { name: "External link" });

    expect(link).not.toHaveClass("justify-center");
    expect(link).not.toHaveClass("box-shadow-xs");
    expect(link).not.toHaveClass("rounded");
    expect(link).not.toHaveClass("border");
    expect(link).toHaveClass("text-primary-700");
    expect(link.className).toMatch(/text-start|items-start|justify-start/);
  });
});

describe("destructive buttons on hover", () => {
  it("the danger variant hovers to the fixed danger fill", () => {
    render(
      <Button type="button" variant="danger">
        Delete
      </Button>
    );
    const button = screen.getByRole("button", { name: "Delete" });
    expect(button.className).toContain("enabled:hover:bg-danger-hover");
    expect(button.className).not.toContain("hover:bg-error-800");
  });

  /** Every source file under app/, tests excluded. */
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return /\.(tsx?|css)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
    });
  }

  it("no class hovers a white-label button to error-800, which turns pale in dark mode", () => {
    const appDir = join(__dirname, "..", "..");
    const offenders = sourceFiles(appDir).filter((path) =>
      /hover:!?bg-error-800/.test(readFileSync(path, "utf8"))
    );
    expect(offenders).toEqual([]);
  });
});
