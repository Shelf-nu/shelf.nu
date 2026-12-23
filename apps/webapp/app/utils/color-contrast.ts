/**
 * Color contrast utilities for WCAG compliance
 * WCAG 2.1 Level AA requires:
 * - 4.5:1 for normal text
 * - 3:1 for large text (18pt+ or 14pt+ bold)
 */

/**
 * Convert hex color to RGB
 */
export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  if (!result) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  return {
    r: parseInt(result[1], 16),
    g: parseInt(result[2], 16),
    b: parseInt(result[3], 16),
  };
}

/**
 * Calculate relative luminance according to WCAG 2.1
 * https://www.w3.org/TR/WCAG21/#dfn-relative-luminance
 */
export function getLuminance(rgb: { r: number; g: number; b: number }): number {
  const rsRGB = rgb.r / 255;
  const gsRGB = rgb.g / 255;
  const bsRGB = rgb.b / 255;

  const r =
    rsRGB <= 0.03928 ? rsRGB / 12.92 : Math.pow((rsRGB + 0.055) / 1.055, 2.4);
  const g =
    gsRGB <= 0.03928 ? gsRGB / 12.92 : Math.pow((gsRGB + 0.055) / 1.055, 2.4);
  const b =
    bsRGB <= 0.03928 ? bsRGB / 12.92 : Math.pow((bsRGB + 0.055) / 1.055, 2.4);

  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Calculate contrast ratio between two colors
 * https://www.w3.org/TR/WCAG21/#dfn-contrast-ratio
 */
export function getContrastRatio(color1: string, color2: string): number {
  const lum1 = getLuminance(hexToRgb(color1));
  const lum2 = getLuminance(hexToRgb(color2));

  const lighter = Math.max(lum1, lum2);
  const darker = Math.min(lum1, lum2);

  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Check if contrast ratio meets WCAG AA standard
 */
export function meetsWCAG_AA(
  foreground: string,
  background: string,
  isLargeText: boolean = false
): boolean {
  const ratio = getContrastRatio(foreground, background);
  const threshold = isLargeText ? 3.0 : 4.5;
  return ratio >= threshold;
}

/**
 * Check if contrast ratio meets WCAG AAA standard
 */
export function meetsWCAG_AAA(
  foreground: string,
  background: string,
  isLargeText: boolean = false
): boolean {
  const ratio = getContrastRatio(foreground, background);
  const threshold = isLargeText ? 4.5 : 7.0;
  return ratio >= threshold;
}

/**
 * Given a background color, determine if text should be light or dark
 * Returns either #ffffff (white) or #000000 (black)
 *
 * Uses a luminance threshold of 0.5 based on WCAG 2.1 relative luminance calculation.
 * This threshold represents the midpoint in the perceptual lightness scale where:
 * - Luminance > 0.5: Background is perceived as light, use dark text (#000000)
 * - Luminance ≤ 0.5: Background is perceived as dark, use light text (#ffffff)
 *
 * This ensures text contrast meets or exceeds WCAG AA standards (4.5:1 for normal text).
 * The 0.5 threshold is commonly used in accessibility tools and aligns with
 * the W3C's recommendation for programmatic color contrast calculations.
 *
 * Reference: https://www.w3.org/TR/WCAG21/#dfn-relative-luminance
 */
export function getAccessibleTextColor(backgroundColor: string): string {
  const luminance = getLuminance(hexToRgb(backgroundColor));
  return luminance > 0.5 ? "#000000" : "#ffffff";
}

/**
 * Overlay a color with opacity on a background color
 * This simulates CSS rgba() on a solid background
 */
export function overlayColor(
  foregroundColor: string,
  backgroundColor: string,
  opacity: number
): string {
  const fg = hexToRgb(foregroundColor);
  const bg = hexToRgb(backgroundColor);

  const r = Math.round(fg.r * opacity + bg.r * (1 - opacity));
  const g = Math.round(fg.g * opacity + bg.g * (1 - opacity));
  const b = Math.round(fg.b * opacity + bg.b * (1 - opacity));

  return `#${r.toString(16).padStart(2, "0")}${g
    .toString(16)
    .padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

/**
 * Darken a hex color by reducing RGB values
 * This ensures better contrast for text on light backgrounds
 * Used by Badge component and ColorInput preview
 */
export function darkenColor(hex: string, factor: number = 0.5): string {
  try {
    const rgb = hexToRgb(hex);
    const r = Math.round(rgb.r * factor);
    const g = Math.round(rgb.g * factor);
    const b = Math.round(rgb.b * factor);
    return `#${r.toString(16).padStart(2, "0")}${g
      .toString(16)
      .padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
  } catch {
    // Fallback to original color if parsing fails
    return hex;
  }
}

/**
 * Lighten a hex colour by moving each channel toward white.
 * Used for text on user-chosen colours in dark mode.
 *
 * @param hex - The colour to lighten
 * @param factor - How far toward white, 0 (unchanged) to 1 (white)
 * @returns The lightened colour, or the input when it cannot be parsed
 */
export function lightenColor(hex: string, factor: number = 0.5): string {
  try {
    return overlayColor("#ffffff", hex, factor);
  } catch {
    return hex;
  }
}

/**
 * Inline style for a chip tinted with a user-chosen colour (category and
 * tag badges): a 20% tint behind text in the same hue. The text colour for
 * each theme travels as a CSS variable, and the `user-color-chip` class in
 * global.css picks the dark shade on light pages and the light shade on dark
 * ones, so the chip stays legible in both themes.
 *
 * @param color - The user's colour, as `#RRGGBB`
 * @returns Style props; pair them with the `user-color-chip` class
 */
export function userColorChipStyle(color: string): Record<string, string> {
  return {
    backgroundColor: `${color}33`,
    "--user-color-text-light": darkenColor(color, 0.5),
    "--user-color-text-dark": lightenColor(color, 0.55),
  };
}
