/**
 * The date pickers' day styles in dark mode: outside days a person can pick
 * are readable, and disabled ones look disabled.
 *
 * @see {@link file://./calendar-styles.tsx}
 */
import { describe, expect, it } from "vitest";
import { RDP_STYLE } from "./calendar-styles";

/** The style text with whitespace collapsed, so rules read on one line. */
const css = RDP_STYLE.replace(/\s+/g, " ");

describe("date picker day styles in dark mode", () => {
  it("shows outside days at full opacity on the dark popup", () => {
    expect(css).toContain(".dark .rdp-root { --rdp-outside-opacity: 1; }");
  });

  it("lifts only the outside days that can be picked", () => {
    expect(css).toContain(
      ".dark .rdp-outside:not(.rdp-disabled) .rdp-day_button { color: rgb(var(--color-gray-500)); }"
    );
  });
});
