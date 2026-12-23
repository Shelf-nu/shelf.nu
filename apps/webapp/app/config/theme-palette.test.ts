/**
 * The theme palette: Light must stay exactly as it was, Dark must match the
 * phone app where the phone has a colour, and dark text must stay readable.
 *
 * @see {@link file://./theme-palette.ts}
 */
import defaultColors from "tailwindcss/colors";
import { describe, expect, it } from "vitest";
import { BADGE_PALETTE, BADGE_PHONE_SOURCES } from "~/utils/badge-colors";
import { getContrastRatio, hexToRgb } from "~/utils/color-contrast";
import {
  buildTextTailwindColors,
  buildThemeBaseStyles,
  buildThemeVariables,
  DARK_TREMOR_TOKENS,
  getThemeColor,
  PHONE_SOURCES,
  TEXT_SHADES,
  THEME_SCALES,
} from "./theme-palette";
import { darkColors } from "../../../companion/lib/theme-colors";

/** Hex of a token in one theme, or a failure naming the missing token. */
function hex(name: string, theme: "light" | "dark") {
  const color = getThemeColor(name);
  if (!color) throw new Error(`No theme colour named ${name}`);
  return color[theme];
}

describe("light theme", () => {
  // The fixed Light value of every shade the app defines. Anyone who keeps
  // Light sees exactly these.
  const PREVIOUS_CONFIG: Record<string, Record<string, string>> = {
    gray: {
      25: "#FCFCFD",
      50: "#F9FAFB",
      100: "#F2F4F7",
      200: "#EAECF0",
      300: "#D0D5DD",
      400: "#98A2B3",
      500: "#667085",
      600: "#475467",
      700: "#344054",
      800: "#1D2939",
      900: "#101828",
    },
    primary: {
      25: "#FEFAF5",
      50: "#FEF6EE",
      100: "#FDEAD7",
      200: "#F9DBAF",
      300: "#F7B27A",
      400: "#F38744",
      500: "#EF6820",
      600: "#EF6820",
      700: "#EF6820",
      800: "#932F19",
      900: "#772917",
    },
    error: {
      25: "#FFFBFA",
      50: "#FEF3F2",
      100: "#FEE4E2",
      200: "#FECDCA",
      300: "#FDA29B",
      400: "#F97066",
      500: "#F04438",
      600: "#D92D20",
      700: "#B42318",
      800: "#912018",
      900: "#7A271A",
    },
    warning: {
      25: "#FFFCF5",
      50: "#FFFAEB",
      100: "#FEF0C7",
      200: "#FEDF89",
      300: "#FEC84B",
      400: "#FDB022",
      500: "#F79009",
      600: "#DC6803",
      700: "#B54708",
      800: "#93370D",
      900: "#7A2E0E",
    },
    success: {
      25: "#F6FEF9",
      50: "#ECFDF3",
      100: "#D1FADF",
      200: "#A6F4C5",
      300: "#6CE9A6",
      400: "#32D583",
      500: "#12B76A",
      600: "#039855",
      700: "#027A48",
      800: "#05603A",
      900: "#054F31",
    },
  };
  it.each(
    Object.entries(PREVIOUS_CONFIG).flatMap(([scale, shades]) =>
      Object.entries(shades).map(([shade, value]) => [
        `${scale}-${shade}`,
        value,
      ])
    )
  )("%s is %s", (name, value) => {
    expect(hex(name, "light").toLowerCase()).toBe(value.toLowerCase());
  });

  it.each([
    ["blue-50", defaultColors.blue[50]],
    ["blue-700", defaultColors.blue[700]],
    ["slate-100", defaultColors.slate[100]],
    ["gray-950", defaultColors.gray[950]],
    ["red-600", defaultColors.red[600]],
    ["surface", "#FFFFFF"],
    ["canvas", "#FFFFFF"],
    ["ink", "#000000"],
    ["ring", "#EAF2FF"],
    ["muted", defaultColors.gray[200]],
    ["logo-ink", "#252422"],
    ["shadow", "#101828"],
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

describe("coloured text stays readable in dark mode", () => {
  const darkSurfaces = ["surface", "canvas"];
  /** Every 500 and 600 shade, read as text in dark mode. */
  const textShades = Object.keys(THEME_SCALES).flatMap((scale) =>
    ["500", "600"]
      .filter((shade) => THEME_SCALES[scale][shade])
      .map((shade) => [scale, shade] as const)
  );

  it.each(
    textShades.flatMap(([scale, shade]) =>
      darkSurfaces.map((bg) => [`${scale}-${shade}`, bg] as const)
    )
  )("text-%s on %s reaches 4.5:1", (token, bg) => {
    const cut = token.lastIndexOf("-");
    const [scale, shade] = [token.slice(0, cut), token.slice(cut + 1)];
    const text = TEXT_SHADES[scale]?.[shade]?.dark ?? hex(token, "dark");
    expect(getContrastRatio(text, hex(bg, "dark"))).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the shared value for fills and the light theme", () => {
    const triplet = (color: string) => {
      const { r, g, b } = hexToRgb(color);
      return `${r} ${g} ${b}`;
    };
    const dark = buildThemeVariables("dark");
    for (const [scale, shades] of Object.entries(TEXT_SHADES)) {
      for (const [shade, color] of Object.entries(shades)) {
        expect(color.light).toBe(hex(`${scale}-${shade}`, "light"));
        // Fills and borders read the shared dark value; only text reads the
        // text-only one.
        expect(dark[`--color-${scale}-${shade}`]).toBe(
          triplet(THEME_SCALES[scale][shade].dark)
        );
        expect(dark[`--text-${scale}-${shade}`]).toBe(triplet(color.dark));
      }
    }
    // error-600 fills destructive buttons behind a white label.
    expect(TEXT_SHADES.error["600"].dark).not.toBe(hex("error-600", "dark"));
    expect(hex("error-600", "dark")).toBe("#D92D20");
  });

  it("points text utilities at the text-only variables", () => {
    expect(buildTextTailwindColors().error["600"]).toBe(
      "rgb(var(--text-error-600) / <alpha-value>)"
    );
    expect(buildThemeVariables("dark")["--text-error-600"]).toBeDefined();
  });

  it.each(
    Object.entries(DARK_TREMOR_TOKENS.content)
      .filter(([name]) => name !== "inverted")
      .map(([name, token]) => [name, token] as const)
  )("Tremor's dark %s text (%s) reaches 4.5:1", (_name, token) => {
    expect(
      getContrastRatio(hex(token, "dark"), hex("surface", "dark"))
    ).toBeGreaterThanOrEqual(4.5);
  });
});

describe("printed output stays light", () => {
  const styles = buildThemeBaseStyles();
  const keys = Object.keys(styles);
  const light = buildThemeVariables("light");

  it("restates the light colours on printed document roots, before .dark", () => {
    const lightRoot = ":root, .theme-light, .pdf-wrapper";
    expect(styles[lightRoot]).toMatchObject(light);
    expect(keys.indexOf(lightRoot)).toBeLessThan(keys.indexOf(".dark"));
  });

  it("prints a dark page with the light colours", () => {
    expect(styles["@media print"]).toMatchObject({
      ".dark": { ...light, colorScheme: "light" },
    });
    expect(keys.at(-1)).toBe("@media print");
  });
});

describe("dark badges match the phone app", () => {
  it.each(Object.entries(BADGE_PHONE_SOURCES))(
    "%s badge is the phone's %j",
    (name, sources) => {
      const [bgKey, textKey] = sources as [string, string];
      const pair = BADGE_PALETTE[name as keyof typeof BADGE_PALETTE].dark;
      const phone = darkColors as Record<string, string>;
      expect(pair.bg.toLowerCase()).toBe(phone[bgKey].toLowerCase());
      expect(pair.text.toLowerCase()).toBe(phone[textKey].toLowerCase());
    }
  );
});

describe("destructive buttons keep a readable white label", () => {
  it("hover fill is the light error-800 in both themes", () => {
    expect(hex("danger-hover", "light")).toBe(hex("error-800", "light"));
    expect(hex("danger-hover", "dark")).toBe(hex("error-800", "light"));
  });

  it.each(["light", "dark"] as const)(
    "white on the normal and hover fills clears 4.5:1 in %s",
    (theme) => {
      expect(
        getContrastRatio("#FFFFFF", hex("error-600", theme))
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        getContrastRatio("#FFFFFF", hex("danger-hover", theme))
      ).toBeGreaterThanOrEqual(4.5);
    }
  );
});

describe("the Shelf logo", () => {
  it("keeps the logo's lettering in Light and uses the dark text colour in Dark", () => {
    // #252422 is the lettering of logo-full-color(x2).png. The dark value is
    // also the lettering of logo-full-color-on-dark(x2).png.
    expect(hex("logo-ink", "light")).toBe("#252422");
    expect(hex("logo-ink", "dark")).toBe("#E6EDF3");
  });
});
