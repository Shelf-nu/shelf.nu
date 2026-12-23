/**
 * Badge and Tag with a user-chosen colour (categories, coloured tags): the
 * chip text colour comes from the `user-color-chip` class, which reads the
 * light and dark shades the component sets as CSS variables. Predefined
 * status badges pass their own text colour and skip both.
 *
 * @see {@link file://./badge.tsx}
 * @see {@link file://./tag.tsx}
 * @see {@link file://../../utils/color-contrast.ts} userColorChipStyle
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Badge } from "./badge";
import { Tag } from "./tag";

/** The chip element: the span that carries the class and style. */
function chip(text: string) {
  const element = screen.getByText(text).closest(".rounded-2xl");
  if (!(element instanceof HTMLElement)) throw new Error(`No chip for ${text}`);
  return element;
}

describe("user-colour chips", () => {
  it("gives a category Badge the chip class and both text shades", () => {
    render(<Badge color="#ab339f">Cameras</Badge>);
    const badge = chip("Cameras");

    expect(badge).toHaveClass("user-color-chip");
    expect(badge.style.getPropertyValue("--user-color-text-light")).not.toBe(
      ""
    );
    expect(badge.style.getPropertyValue("--user-color-text-dark")).not.toBe("");
  });

  it("keeps the text shades on a Badge without a background", () => {
    render(
      <Badge color="#ab339f" noBg>
        Lenses
      </Badge>
    );
    const badge = chip("Lenses");

    expect(badge).toHaveClass("user-color-chip");
    expect(badge.style.backgroundColor).toBe("");
    expect(badge.style.getPropertyValue("--user-color-text-light")).not.toBe(
      ""
    );
  });

  it("gives a coloured Tag the chip class and both text shades", () => {
    render(<Tag color="#376dd8">Fragile</Tag>);
    const tag = chip("Fragile");

    expect(tag).toHaveClass("user-color-chip");
    expect(tag.style.getPropertyValue("--user-color-text-light")).not.toBe("");
    expect(tag.style.getPropertyValue("--user-color-text-dark")).not.toBe("");
  });

  it("leaves a predefined status Badge with the colours it is given", () => {
    render(
      <Badge color="rgb(1 2 3)" textColor="rgb(4 5 6)">
        Available
      </Badge>
    );
    const badge = chip("Available");

    expect(badge).not.toHaveClass("user-color-chip");
    expect(badge.style.color).toBe("rgb(4 5 6)");
    expect(badge.style.getPropertyValue("--user-color-text-light")).toBe("");
  });
});
