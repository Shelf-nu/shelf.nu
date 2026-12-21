/**
 * Badge color palette
 *
 * Accessible background and text pairs for status badges, in both themes.
 * `BADGE_PALETTE` holds the hex values; the Tailwind config writes them out
 * as `--badge-<name>-bg` / `--badge-<name>-text` CSS variables (light on
 * `:root`, dark on `.dark`). Components use `BADGE_COLORS`, whose values read
 * those variables, so every badge follows the theme without knowing about it.
 *
 * Dark pairs reuse the companion app's dark badge colours
 * (`apps/companion/lib/theme-colors.ts`, `buildToneBadge` and
 * `buildStatusBadge`) so a status looks the same on web and phone.
 *
 * Pure and dependency-free: the Tailwind config imports it at build time.
 *
 * @see {@link file://../config/theme-palette.ts}
 */

/** A badge's background and text colour. */
export type BadgeColorScheme = {
  bg: string;
  text: string;
};

/** The names of the predefined badge colour pairs. */
export type BadgeColorName =
  | "gray"
  | "orange"
  | "red"
  | "amber"
  | "green"
  | "indigo"
  | "blue"
  | "violet"
  | "pink"
  | "brown";

/**
 * Hex values of every badge pair, per theme. `color-contrast.test.ts` asserts
 * every pair in both themes against 4.5:1: badge text is 12px, so the 3:1
 * large-text allowance does not apply. Measure before changing one.
 */
export const BADGE_PALETTE: Record<
  BadgeColorName,
  { light: BadgeColorScheme; dark: BadgeColorScheme }
> = {
  gray: {
    light: { bg: "#F8F9FA", text: "#343A40" },
    // The phone's neutral tone: `borderLight` / `muted`.
    dark: { bg: "#21262D", text: "#8B949E" },
  },
  orange: {
    // The design system's brand-orange text shade.
    light: { bg: "#FFF3E0", text: "#B54708" },
    // The phone's `primaryBg` / `primaryText`.
    dark: { bg: "#2A1B0E", text: "#FF8C42" },
  },
  red: {
    light: { bg: "#FFEBEE", text: "#C62828" },
    // The phone's `errorBg` / `errorText`.
    dark: { bg: "#2D1214", text: "#F85149" },
  },
  amber: {
    // Same hex the companion uses for its amber badge text: the two apps must
    // render the `warning` tone identically, so change both or neither.
    light: { bg: "#FFF8E1", text: "#92400E" },
    // The phone's `warningBg` / `warningText`.
    dark: { bg: "#2E200A", text: "#F0A020" },
  },
  green: {
    light: { bg: "#E8F5E9", text: "#2E7D32" },
    // The phone's `availableBg` / `available`.
    dark: { bg: "#0D2818", text: "#3FB950" },
  },
  indigo: {
    light: { bg: "#E8EAF6", text: "#3949AB" },
    dark: { bg: "#1A1F3D", text: "#A5B4FC" },
  },
  blue: {
    light: { bg: "#E1F5FE", text: "#01579B" },
    // The phone's `inCustodyBg` / `inCustody`.
    dark: { bg: "#0D1D31", text: "#58A6FF" },
  },
  violet: {
    light: { bg: "#F3E5F5", text: "#8E24AA" },
    // The phone's `checkedOutBg` / `checkedOut`.
    dark: { bg: "#271535", text: "#D2A8FF" },
  },
  pink: {
    light: { bg: "#FCE4EC", text: "#AD1457" },
    dark: { bg: "#33131F", text: "#F9A8D4" },
  },
  brown: {
    light: { bg: "#FFE0B2", text: "#8A4A22" },
    dark: { bg: "#2E1E12", text: "#E0A877" },
  },
};

/**
 * Which phone colours (keys of the companion's `darkColors`) each badge pair
 * takes in dark mode, as `[bg, text]`. A test asserts they stay equal, so a
 * status looks the same on web and phone. Pairs in
 * {@link INVENTED_DARK_BADGES} have no phone source.
 */
export const BADGE_PHONE_SOURCES: Partial<
  Record<BadgeColorName, [bg: string, text: string]>
> = {
  gray: ["borderLight", "muted"],
  orange: ["primaryBg", "primaryText"],
  red: ["errorBg", "errorText"],
  amber: ["warningBg", "warningText"],
  green: ["availableBg", "available"],
  blue: ["inCustodyBg", "inCustody"],
  violet: ["checkedOutBg", "checkedOut"],
};

/** Badge pairs whose dark values were picked by hand (the phone has none). */
export const INVENTED_DARK_BADGES: BadgeColorName[] = [
  "indigo",
  "pink",
  "brown",
];

/**
 * Builds the CSS colour that reads one badge variable, e.g.
 * `rgb(var(--badge-blue-bg))`.
 */
function badgeVar(name: BadgeColorName, part: keyof BadgeColorScheme) {
  return `rgb(var(--badge-${name}-${part}))`;
}

/**
 * Badge colour pairs for inline styles and the `Badge` component. Each value
 * is a CSS colour that follows the active theme.
 */
export const BADGE_COLORS = Object.fromEntries(
  (Object.keys(BADGE_PALETTE) as BadgeColorName[]).map((name) => [
    name,
    { bg: badgeVar(name, "bg"), text: badgeVar(name, "text") },
  ])
) as Record<BadgeColorName, BadgeColorScheme>;
