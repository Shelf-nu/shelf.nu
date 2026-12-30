/**
 * Theme Palette
 *
 * The one place the webapp's colours are defined for both themes. Every
 * Tailwind colour token (`gray-*`, `primary-*`, `error-*`, the default
 * palettes such as `blue-*`, the `bg-white` surface and the `text-black` ink)
 * resolves to a CSS custom property. This module lists the light and dark
 * value of each property; `tailwind.config.ts` writes them out as `:root`
 * (light) and `.dark` (dark) and points every token at its property, so the
 * thousands of existing `bg-white` / `text-gray-700` classes change theme
 * without being edited.
 *
 * Dark values come from the companion app's `darkColors`
 * (`apps/companion/lib/theme-colors.ts`) wherever the phone has a matching
 * colour, so web and phone look alike. `PHONE_SOURCES` records which token
 * took which phone colour and a test holds them equal. Tokens the phone has
 * no colour for are derived by {@link deriveDarkScale}, or listed in
 * `INVENTED_DARK_VALUES` when picked by hand.
 *
 * Pure and free of path aliases (it imports by relative path only), because
 * the Tailwind config loads it at build time.
 *
 * @see {@link file://../../tailwind.config.ts}
 * @see {@link file://../utils/theme.ts} the Light / Dark / Auto preference
 */
import defaultColors from "tailwindcss/colors";
import { BADGE_PALETTE } from "../utils/badge-colors";
import {
  getContrastRatio,
  hexToRgb,
  overlayColor,
} from "../utils/color-contrast";

/** A `#RRGGBB` colour. */
type Hex = string;

/** One colour token: its value in the light theme and in the dark theme. */
export type ThemeColor = { light: Hex; dark: Hex };

/** A colour scale keyed by shade (`25`, `50` ... `950`, or `DEFAULT`). */
export type ThemeScale = Record<string, ThemeColor>;

/**
 * The card and page surface in dark mode (the phone's `white`). Derived tints
 * are mixed onto this colour so they sit naturally on cards.
 */
const DARK_SURFACE = "#161B22";

/**
 * Formats a hex colour as the space-separated channel triplet a CSS variable
 * holds, so Tailwind can wrap it as `rgb(var(--x) / <alpha-value>)` and the
 * opacity modifiers (`bg-white/50`) keep working.
 *
 * @param hex - `#RRGGBB`
 * @returns e.g. `"22 27 34"`
 */
export function hexToTriplet(hex: Hex): string {
  const { r, g, b } = hexToRgb(hex);
  return `${r} ${g} ${b}`;
}

/**
 * Derives a dark counterpart for a coloured scale whose light shades run from
 * pale tint (`25`) to deep ink (`950`).
 *
 * Tints become the scale's mid colour washed onto the dark surface, so a
 * `bg-blue-50` callout reads as a faint blue panel instead of a bright one.
 * The mid shades (`400` to `600`), used for icons, dots and solid fills with
 * white labels, stay as they are. Text shades (`700` up) take the matching
 * pale shade, so `text-blue-700` stays legible on the dark surface.
 *
 * @param scale - The light scale, keyed by Tailwind shade
 * @param overrides - Dark values to use instead of the derived ones
 * @returns The scale with a light and dark value per shade
 */
export function deriveDarkScale(
  scale: Record<string, Hex>,
  overrides: Record<string, Hex> = {}
): ThemeScale {
  const mid = scale[500];
  const tint = (amount: number) => overlayColor(mid, DARK_SURFACE, amount);
  const derived: Record<string, Hex | undefined> = {
    25: tint(0.08),
    50: tint(0.12),
    100: tint(0.18),
    200: tint(0.28),
    300: tint(0.45),
    700: scale[300],
    800: scale[200],
    900: scale[100],
    950: scale[50],
  };
  return Object.fromEntries(
    Object.entries(scale).map(([shade, light]) => [
      shade,
      { light, dark: overrides[shade] ?? derived[shade] ?? light },
    ])
  );
}

/**
 * The neutral scale, light to dark. In dark mode it runs the other way, using
 * the phone's neutrals: pale page tints become dark surfaces and dark ink
 * becomes pale text.
 */
const GRAY: ThemeScale = {
  25: { light: "#FCFCFD", dark: "#161B22" },
  50: { light: "#F9FAFB", dark: "#1C2128" },
  100: { light: "#F2F4F7", dark: "#21262D" },
  200: { light: "#EAECF0", dark: "#30363D" },
  300: { light: "#D0D5DD", dark: "#484F58" },
  400: { light: "#98A2B3", dark: "#6E7681" },
  500: { light: "#667085", dark: "#8B949E" },
  600: { light: "#475467", dark: "#A8B5C4" },
  700: { light: "#344054", dark: "#C9D1D9" },
  800: { light: "#1D2939", dark: "#E6EDF3" },
  900: { light: "#101828", dark: "#F0F6FC" },
  950: { light: "#030712", dark: "#FFFFFF" },
};

/** Reuses the gray scale's dark values for another neutral Tailwind palette. */
function neutral(scale: Record<string, Hex>): ThemeScale {
  return Object.fromEntries(
    Object.entries(scale).map(([shade, light]) => [
      shade,
      { light, dark: GRAY[shade]?.dark ?? light },
    ])
  );
}

/** Shelf orange. The solid brand shades stay put so white button labels keep their contrast. */
const PRIMARY = deriveDarkScale(
  {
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
  {
    25: "#2A1B0E",
    50: "#2A1B0E",
    300: "#F7B27A",
    700: "#FF8C42",
    800: "#FFA566",
  }
);

const ERROR = deriveDarkScale(
  {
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
  { 25: "#2D1214", 50: "#2D1214", 300: "#A84040", 700: "#F85149" }
);

const WARNING = deriveDarkScale(
  {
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
  { 25: "#2E200A", 50: "#2E200A", 700: "#F0A020" }
);

const SUCCESS = deriveDarkScale(
  {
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
  { 25: "#0D2818", 50: "#0D2818", 700: "#3FB950" }
);

/** Tailwind's own coloured palettes, used directly in classes such as `bg-blue-50`. */
const COLOURED_DEFAULTS = [
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
] as const;

/** Tailwind's own neutral palettes; they share the gray scale's dark values. */
const NEUTRAL_DEFAULTS = ["slate", "zinc", "neutral", "stone"] as const;

/**
 * Every colour scale the webapp's Tailwind classes use, by Tailwind name.
 * Each becomes `--color-<scale>-<shade>` CSS variables.
 */
export const THEME_SCALES: Record<string, ThemeScale> = {
  gray: GRAY,
  primary: PRIMARY,
  error: ERROR,
  warning: WARNING,
  success: SUCCESS,
  ...Object.fromEntries(
    NEUTRAL_DEFAULTS.map((name) => [name, neutral(defaultColors[name])])
  ),
  ...Object.fromEntries(
    COLOURED_DEFAULTS.map((name) => [
      name,
      deriveDarkScale(defaultColors[name]),
    ])
  ),
};

/**
 * Single colour tokens that are not part of a scale. Each becomes
 * `--color-<name>`.
 */
export const THEME_TOKENS: Record<string, ThemeColor> = {
  /** `bg-white`: cards, panels, inputs, menus. The phone's `white`. */
  surface: { light: "#FFFFFF", dark: "#161B22" },
  /** The page behind the cards. The phone's `background`. */
  canvas: { light: "#FFFFFF", dark: "#0D1117" },
  /** `text-black`. The phone's `foreground`. */
  ink: { light: "#000000", dark: "#E6EDF3" },
  /** `bg-muted` and friends. */
  muted: { light: "#E5E7EB", dark: "#30363D" },
  /** Focus ring tint. */
  ring: { light: "#EAF2FF", dark: "#1F3A5F" },
  /**
   * The "shelf" wordmark beside the logo symbol: the logo's own lettering
   * colour on light pages, the app's dark-mode text colour on dark ones.
   * logo-full-color-on-dark(x2).png uses the same dark value.
   */
  "logo-ink": { light: "#252422", dark: "#E6EDF3" },
  /**
   * The hover fill of destructive buttons (`hover:bg-danger-hover`), behind a
   * white label. Deep red in both themes: the error scale's 800 shade turns
   * pale in dark mode because it serves as text there, which would leave
   * the white label unreadable. Equal to the light error-800.
   */
  "danger-hover": { light: "#912018", dark: "#912018" },
  /** The colour shadows are cast in. Black on dark, as on the phone. */
  shadow: { light: "#101828", dark: "#000000" },
};

/** WCAG AA for normal text, the size most coloured text in the app is set at. */
const TEXT_CONTRAST_AA = 4.5;

/** The scale shades used both as solid fills and as text. */
const FILL_AND_TEXT_SHADES = ["500", "600"] as const;

/**
 * Dark values for coloured text that would be too faint on the dark surface.
 *
 * {@link deriveDarkScale} keeps the 500 and 600 shades as they are, because
 * they also fill buttons and dots behind white labels. As text on the dark
 * surface some of them fall below 4.5:1 (`text-error-600` is 3.6:1). For each
 * such shade this table holds a text-only value: the first of the scale's own
 * 400, 300 and 200 shades that reaches 4.5:1 on both the surface and the
 * canvas. Only `text-*` utilities read it, so `bg-error-600` stays deep red.
 * Shades that already pass are left out and keep one value for fill and text.
 */
export const TEXT_SHADES: Record<
  string,
  Record<string, ThemeColor>
> = Object.fromEntries(
  Object.entries(THEME_SCALES)
    .map(([scale, shades]) => {
      const lifted: Record<string, ThemeColor> = {};
      for (const shade of FILL_AND_TEXT_SHADES) {
        const color = shades[shade];
        if (!color || readsOnDarkSurfaces(color.dark)) continue;
        const candidate = ["400", "300", "200"]
          .map((lighter) => shades[lighter]?.light)
          .find((hex): hex is Hex => !!hex && readsOnDarkSurfaces(hex));
        if (candidate) lifted[shade] = { light: color.light, dark: candidate };
      }
      return [scale, lifted] as const;
    })
    .filter(([, lifted]) => Object.keys(lifted).length > 0)
);

/**
 * Whether a text colour reaches 4.5:1 on both dark backgrounds text sits on.
 *
 * @param hex - The text colour
 */
function readsOnDarkSurfaces(hex: Hex): boolean {
  return (
    getContrastRatio(hex, THEME_TOKENS.surface.dark) >= TEXT_CONTRAST_AA &&
    getContrastRatio(hex, THEME_TOKENS.canvas.dark) >= TEXT_CONTRAST_AA
  );
}

/**
 * The palette token each of Tremor's `dark-tremor-*` colours reads.
 *
 * Tremor's chart parts carry `dark:` classes (tooltips, legends, axis labels,
 * badges) that apply whenever `.dark` is on <html>. They point at these
 * tokens, so charts take the same dark surface and greys as the cards around
 * them. The values are palette token names: a scale shade (`gray-500`) or a
 * single token (`surface`).
 */
export const DARK_TREMOR_TOKENS = {
  brand: {
    faint: "blue-50",
    muted: "blue-100",
    subtle: "blue-300",
    DEFAULT: "blue-500",
    emphasis: "blue-400",
    inverted: "canvas",
  },
  background: {
    muted: "canvas",
    subtle: "gray-100",
    DEFAULT: "surface",
    emphasis: "gray-700",
  },
  border: { DEFAULT: "gray-200" },
  ring: { DEFAULT: "gray-200" },
  content: {
    subtle: "gray-500",
    DEFAULT: "gray-600",
    emphasis: "gray-700",
    strong: "gray-900",
    inverted: "canvas",
  },
} as const;

/**
 * Dark values chosen by hand: the phone app has no matching colour and the
 * derivation rule does not apply. Derived shades are not listed here (see
 * {@link deriveDarkScale}).
 */
export const INVENTED_DARK_VALUES = {
  "gray-900": GRAY[900].dark,
  "gray-950": GRAY[950].dark,
  ring: THEME_TOKENS.ring.dark,
} as const;

/**
 * Which phone colour (a key of the companion's `darkColors`) each web token
 * takes in dark mode. A test asserts these stay equal.
 */
export const PHONE_SOURCES: Record<string, string> = {
  "gray-25": "backgroundSecondary",
  "gray-50": "backgroundTertiary",
  "gray-100": "borderLight",
  "gray-200": "border",
  "gray-300": "gray300",
  "gray-400": "mutedLight",
  "gray-500": "muted",
  "gray-600": "foregroundSecondary",
  "gray-700": "gray700",
  "gray-800": "gray800",
  "primary-25": "primaryBg",
  "primary-50": "primaryBg",
  "primary-700": "primaryText",
  "primary-800": "primaryLight",
  "error-50": "errorBg",
  "error-300": "errorBorder",
  "error-700": "errorText",
  "warning-50": "warningBg",
  "warning-700": "warningText",
  "success-50": "successBg",
  "success-700": "successText",
  surface: "white",
  canvas: "background",
  ink: "foreground",
  "logo-ink": "foreground",
};

/**
 * Resolves a token name such as `gray-700`, `primary-500` or `surface`.
 *
 * @returns The token, or `undefined` when no such token exists
 */
export function getThemeColor(name: string): ThemeColor | undefined {
  if (name in THEME_TOKENS) return THEME_TOKENS[name];
  const cut = name.lastIndexOf("-");
  return THEME_SCALES[name.slice(0, cut)]?.[name.slice(cut + 1)];
}

/**
 * All CSS custom properties for one theme, with values as channel triplets.
 *
 * @param theme - Which value of each token to emit
 * @returns e.g. `{ "--color-gray-700": "52 64 84", ... }`
 */
export function buildThemeVariables(
  theme: keyof ThemeColor
): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [scale, shades] of Object.entries(THEME_SCALES)) {
    for (const [shade, color] of Object.entries(shades)) {
      vars[`--color-${scale}-${shade}`] = hexToTriplet(color[theme]);
    }
  }
  for (const [name, color] of Object.entries(THEME_TOKENS)) {
    vars[`--color-${name}`] = hexToTriplet(color[theme]);
  }
  for (const [name, pair] of Object.entries(BADGE_PALETTE)) {
    vars[`--badge-${name}-bg`] = hexToTriplet(pair[theme].bg);
    vars[`--badge-${name}-text`] = hexToTriplet(pair[theme].text);
  }
  for (const [scale, shades] of Object.entries(TEXT_SHADES)) {
    for (const [shade, color] of Object.entries(shades)) {
      vars[`--text-${scale}-${shade}`] = hexToTriplet(color[theme]);
    }
  }
  return vars;
}

/**
 * The base CSS rules that define every colour variable, for Tailwind's
 * `addBase`.
 *
 * - Light values on `:root`, and again on `.theme-light` and `.pdf-wrapper`
 *   (every printed document's root), so previews of printed, labelled and
 *   emailed output stay light inside a dark page.
 * - Dark values on `.dark`, which comes after `:root` so it wins on <html>.
 * - Light values on `.dark` under `@media print`: browsers drop backgrounds
 *   when printing, so a dark page would print pale text on white paper.
 *
 * @returns Selector to declarations, in the order they must be emitted
 */
export function buildThemeBaseStyles(): Record<
  string,
  Record<string, string | Record<string, string>>
> {
  const light = { ...buildThemeVariables("light"), colorScheme: "light" };
  return {
    ":root, .theme-light, .pdf-wrapper": light,
    ".dark": { ...buildThemeVariables("dark"), colorScheme: "dark" },
    // Text colour is inherited already computed, so a light preview inside a
    // dark page must restate the body text colour too.
    ".theme-light, .pdf-wrapper": { color: "rgb(var(--color-gray-900))" },
    "@media print": { ".dark": light },
  };
}

/** The Tailwind colour value for a CSS variable holding a channel triplet. */
function cssVarColor(variable: string): string {
  return `rgb(var(${variable}) / <alpha-value>)`;
}

/**
 * The `theme.colors` entries for Tailwind: every scale pointing at its CSS
 * variables, plus `primary.DEFAULT`.
 */
export function buildTailwindColors(): Record<string, Record<string, string>> {
  const colors: Record<string, Record<string, string>> = {};
  for (const [scale, shades] of Object.entries(THEME_SCALES)) {
    colors[scale] = Object.fromEntries(
      Object.keys(shades).map((shade) => [
        shade,
        cssVarColor(`--color-${scale}-${shade}`),
      ])
    );
  }
  colors.primary.DEFAULT = cssVarColor("--color-primary-500");
  return colors;
}

/**
 * The `theme.colors.badge` entries for Tailwind: `badge-<name>-bg` and
 * `badge-<name>-text` for every pair in `BADGE_PALETTE`.
 */
export function buildBadgeTailwindColors(): Record<string, string> {
  const colors: Record<string, string> = {};
  for (const name of Object.keys(BADGE_PALETTE)) {
    for (const part of ["bg", "text"]) {
      colors[`${name}-${part}`] = cssVarColor(`--badge-${name}-${part}`);
    }
  }
  return colors;
}

/**
 * The `theme.textColor` entries for Tailwind: `text-<scale>-<shade>` for each
 * shade in {@link TEXT_SHADES}, reading its text-only variable. Tailwind
 * merges these over the shared colours, so only text utilities change.
 */
export function buildTextTailwindColors(): Record<
  string,
  Record<string, string>
> {
  return Object.fromEntries(
    Object.entries(TEXT_SHADES).map(([scale, shades]) => [
      scale,
      Object.fromEntries(
        Object.keys(shades).map((shade) => [
          shade,
          cssVarColor(`--text-${scale}-${shade}`),
        ])
      ),
    ])
  );
}

/**
 * The `theme.colors["dark-tremor"]` entries for Tailwind, built from
 * {@link DARK_TREMOR_TOKENS} so Tremor's `dark:` classes read the palette.
 */
export function buildDarkTremorColors(): Record<
  string,
  Record<string, string>
> {
  return Object.fromEntries(
    Object.entries(DARK_TREMOR_TOKENS).map(([group, shades]) => [
      group,
      Object.fromEntries(
        Object.entries(shades).map(([shade, token]) => [
          shade,
          // Scale shades and single tokens share the `--color-<name>` form.
          cssVarColor(`--color-${token}`),
        ])
      ),
    ])
  );
}

/**
 * The Tailwind colour value for a single token from {@link THEME_TOKENS}.
 *
 * @param name - e.g. `surface`
 */
export function tokenColor(name: keyof typeof THEME_TOKENS): string {
  return cssVarColor(`--color-${name}`);
}
