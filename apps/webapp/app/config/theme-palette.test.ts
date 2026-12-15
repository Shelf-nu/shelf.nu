/**
 * The theme palette: Light must stay exactly as it was, Dark must match the
 * phone app where the phone has a colour, and dark text must stay readable.
 *
 * @see {@link file://./theme-palette.ts}
 */
import { describe, expect, it } from "vitest";
import { getContrastRatio } from "~/utils/color-contrast";
import {
  buildThemeVariables,
  getThemeColor,
  PHONE_SOURCES,
} from "./theme-palette";
import { darkColors } from "../../../companion/lib/theme-colors";

/** Hex of a token in one theme, or a failure naming the missing token. */
function hex(name: string, theme: "light" | "dark") {
  const color = getThemeColor(name);
  if (!color) throw new Error(`No theme colour named ${name}`);
  return color[theme];
}

describe("light theme", () => {
  // The values tailwind.config.ts held as plain hex before tokens switched
  // through variables. Anyone who keeps Light must see these exact colours.
  it.each([
    ["gray-25", "#FCFCFD"],
    ["gray-50", "#F9FAFB"],
    ["gray-100", "#F2F4F7"],
    ["gray-200", "#EAECF0"],
    ["gray-300", "#D0D5DD"],
    ["gray-400", "#98A2B3"],
    ["gray-500", "#667085"],
    ["gray-600", "#475467"],
    ["gray-700", "#344054"],
    ["gray-800", "#1D2939"],
    ["gray-900", "#101828"],
    ["primary-50", "#FEF6EE"],
    ["primary-500", "#EF6820"],
    ["primary-700", "#EF6820"],
    ["primary-800", "#932F19"],
    ["error-500", "#F04438"],
    ["error-700", "#B42318"],
    ["warning-50", "#FFFAEB"],
    ["warning-700", "#B54708"],
    ["success-50", "#ECFDF3"],
    ["success-700", "#027A48"],
    ["blue-50", "#eff6ff"],
    ["blue-700", "#1d4ed8"],
    ["slate-100", "#f1f5f9"],
    ["surface", "#FFFFFF"],
    ["ink", "#000000"],
    ["ring", "#EAF2FF"],
    ["muted", "#E5E7EB"],
  ])("%s is %s", (name, value) => {
    expect(hex(name, "light").toLowerCase()).toBe(value.toLowerCase());
  });

  it("writes each colour as an RGB triplet so opacity modifiers work", () => {
    const vars = buildThemeVariables("light");
    expect(vars["--color-gray-700"]).toBe("52 64 84");
    expect(vars["--color-surface"]).toBe("255 255 255");
    expect(vars["--badge-blue-bg"]).toBe("225 245 254");
  });
});

describe("dark theme matches the phone app", () => {
  it.each(Object.entries(PHONE_SOURCES))(
    "%s is the phone's %s",
    (token, phoneKey) => {
      const phone = darkColors[phoneKey as keyof typeof darkColors];
      expect(hex(token, "dark").toLowerCase()).toBe(phone.toLowerCase());
    }
  );
});

describe("dark theme text contrast (WCAG 2.1 AA, 4.5:1)", () => {
  const surfaces = ["surface", "canvas", "gray-50"];
  const bodyText = [
    "gray-500",
    "gray-600",
    "gray-700",
    "gray-800",
    "gray-900",
    "ink",
    "primary-700",
    "error-700",
    "warning-700",
    "success-700",
    "blue-700",
  ];
  it.each(surfaces.flatMap((bg) => bodyText.map((fg) => [fg, bg])))(
    "%s on %s",
    (fg, bg) => {
      expect(
        getContrastRatio(hex(fg, "dark"), hex(bg, "dark"))
      ).toBeGreaterThanOrEqual(4.5);
    }
  );

  it.each(["primary", "error", "warning", "success", "blue", "red", "green"])(
    "%s-700 text on its own 50 tint",
    (scale) => {
      expect(
        getContrastRatio(
          hex(`${scale}-700`, "dark"),
          hex(`${scale}-50`, "dark")
        )
      ).toBeGreaterThanOrEqual(4.5);
    }
  );
});
