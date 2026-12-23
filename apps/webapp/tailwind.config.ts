import type { Config } from "tailwindcss";
import plugin from "tailwindcss/plugin";
import {
  buildTailwindColors,
  buildBadgeTailwindColors,
  buildDarkTremorColors,
  buildTextTailwindColors,
  buildThemeBaseStyles,
  tokenColor,
} from "./app/config/theme-palette";

export default {
  content: [
    "./app/**/*.{ts,tsx,jsx,js}",
    "./node_modules/@tremor/**/*.{js,ts,jsx,tsx}",
  ],
  darkMode: "class",
  theme: {
    extend: {
      fontSize: {
        "text-xs": [
          "0.75rem",
          {
            lineHeight: "1.125rem",
          },
        ],
        "text-sm": [
          "0.875rem",
          {
            lineHeight: "1.25rem",
          },
        ],
        "text-md": [
          "1rem",
          {
            lineHeight: "1.5rem",
          },
        ],
        "text-lg": [
          "1.125rem",
          {
            lineHeight: "1.75rem",
          },
        ],
        "text-xl": [
          "1.125rem",
          {
            lineHeight: "1.75rem",
          },
        ],

        "display-xs": [
          "1.5rem",
          {
            lineHeight: "2rem",
          },
        ],
        "display-sm": [
          "1.875rem",
          {
            lineHeight: "2.375rem",
          },
        ],
        "display-md": [
          "2.25rem",
          {
            lineHeight: "2.75rem",
            letterSpacing: "-2%",
          },
        ],
        "display-lg": [
          "3rem",
          {
            lineHeight: "3.75rem",
            letterSpacing: "-2%",
          },
        ],
        "display-xl": [
          "3.75rem",
          {
            lineHeight: "4.5rem",
            letterSpacing: "-2%",
          },
        ],
        "display-2xl": [
          "4.5rem",
          {
            lineHeight: "5.625rem",
            letterSpacing: "-2%",
          },
        ],
        "tremor-label": ["0.75rem", { lineHeight: "1 rem" }],
        "tremor-default": ["0.875rem", { lineHeight: "1.25rem" }],
        "tremor-title": ["1.125rem", { lineHeight: "1.75rem" }],
        "tremor-metric": ["1.875rem", { lineHeight: "2.25rem" }],
      },
      fontFamily: {
        inter: ["Inter", "sans-serif"],
      },
      // Every colour reads a CSS variable defined by the theme plugin below,
      // so `.dark` on <html> switches the whole app. Values live in
      // app/config/theme-palette.ts. `white` and `black` stay fixed here:
      // only `bg-white` (a surface) and `text-black` (ink) switch, through
      // `backgroundColor` and `textColor` below, so white labels on coloured
      // buttons and black overlays keep their colour in both themes.
      colors: {
        white: "#ffffff",
        black: "#000000",
        ...buildTailwindColors(),
        canvas: tokenColor("canvas"),
        surface: tokenColor("surface"),
        ink: tokenColor("ink"),
        "logo-ink": tokenColor("logo-ink"),
        danger: {
          hover: tokenColor("danger-hover"),
        },
        // Badge pairs from app/utils/badge-colors.ts, as classes:
        // bg-badge-orange-bg, text-badge-orange-text.
        badge: buildBadgeTailwindColors(),
        muted: tokenColor("muted"),
        ring: {
          DEFAULT: tokenColor("ring"),
        },
        tremor: {
          brand: {
            faint: "#eff6ff", // blue-50
            muted: "#bfdbfe", // blue-200
            subtle: "#60a5fa", // blue-400
            DEFAULT: "#3b82f6", // blue-500
            emphasis: "#1d4ed8", // blue-700
            inverted: "#ffffff", // white
          },
          background: {
            muted: "#f9fafb", // gray-50
            subtle: "#f3f4f6", // gray-100
            DEFAULT: "#ffffff", // white
            emphasis: "#374151", // gray-700
          },
          border: {
            DEFAULT: "#e5e7eb", // gray-200
          },
          ring: {
            DEFAULT: "#e5e7eb", // gray-200
          },
          content: {
            subtle: "#9ca3af", // gray-400
            DEFAULT: "#6b7280", // gray-500
            emphasis: "#374151", // gray-700
            strong: "#111827", // gray-900
            inverted: "#ffffff", // white
          },
        },
        // Tremor's `dark:` classes apply under `.dark`; these read the
        // palette so charts match the cards around them in dark mode.
        "dark-tremor": buildDarkTremorColors(),
        sidebar: {
          DEFAULT: tokenColor("surface"),
          foreground: "hsl(var(--sidebar-foreground))",
          primary: "hsl(var(--sidebar-primary))",
          "primary-foreground": "hsl(var(--sidebar-primary-foreground))",
          accent: "hsl(var(--sidebar-accent))",
          "accent-foreground": "hsl(var(--sidebar-accent-foreground))",
          border: "hsl(var(--sidebar-border))",
        },
      },

      backgroundColor: {
        white: tokenColor("surface"),
        // For the few fills that are white in both themes: switch knobs,
        // paper previews, QR code backgrounds.
        "always-white": "#ffffff",
        // Dim layers behind menus and modals, the few dark chips with white
        // labels (image remove buttons, the unsaved-changes bar) and the
        // scanner's camera surface: dark in both themes. Light values equal
        // gray-700, gray-900 and slate-800.
        backdrop: { DEFAULT: "#344054", deep: "#101828", slate: "#1e293b" },
      },
      // Text-only dark values for the 500 and 600 shades that are too faint
      // as text on the dark surface (TEXT_SHADES in theme-palette.ts). Fills
      // and borders keep the shared colour.
      textColor: {
        black: tokenColor("ink"),
        ...buildTextTailwindColors(),
      },
      // White outlines separate stacked avatars and focus rings from the
      // surface they sit on, so they follow the surface too.
      borderColor: {
        white: tokenColor("surface"),
        // Outlines on surfaces that stay dark in both themes (the
        // unsaved-changes bar, the scanner's camera overlay).
        "always-white": "#ffffff",
      },
      ringOffsetColor: {
        white: tokenColor("surface"),
        // The gap between a field and its focus ring (`ring-offset-2` with no
        // colour) is the surface it sits on. Tailwind writes this value into
        // the base layer as is, so it has no `<alpha-value>`.
        DEFAULT: "rgb(var(--color-surface))",
      },
      // The default ring (`ring-2` with no colour) is blue-500's hex. Tailwind
      // cannot read a CSS-variable colour here and would fall back to a paler
      // blue, so the hex is set directly.
      ringColor: {
        DEFAULT: "#3b82f6",
      },
      boxShadow: {
        DEFAULT: "0px 1px 2px rgb(var(--color-shadow) / 0.05)",
        sm: "0px 1px 3px rgb(var(--color-shadow) / 0.1), 0px 1px 2px rgb(var(--color-shadow) / 0.06)",
        md: "0px 4px 8px -2px rgb(var(--color-shadow) / 0.1), 0px 2px 4px -2px rgb(var(--color-shadow) / 0.06)",
        lg: "0px 12px 16px -4px rgb(var(--color-shadow) / 0.08), 0px 4px 6px -2px rgb(var(--color-shadow) / 0.03)",
        xl: "0px 20px 24px -4px rgb(var(--color-shadow) / 0.08), 0px 8px 8px -4px rgb(var(--color-shadow) / 0.03)",
        "2xl": "0px 24px 48px -12px rgb(var(--color-shadow) / 0.18)",
        "3xl": "0px 32px 64px -12px rgb(var(--color-shadow) / 0.14)",
        "tremor-input": "0 1px 2px 0 rgb(0 0 0 / 0.05)",
        "tremor-card":
          "0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)",
        "tremor-dropdown":
          "0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)",
        "dark-tremor-input": "0 1px 2px 0 rgb(0 0 0 / 0.05)",
        "dark-tremor-card":
          "0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)",
        "dark-tremor-dropdown":
          "0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)",
        "camera-overlay": "0px 0px 0px 2000px rgb(0 0 0 / 0.6)",
      },
      borderRadius: {
        "tremor-small": "0.375rem",
        "tremor-default": "0.5rem",
        "tremor-full": "9999px",
      },

      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
        hide: {
          from: { opacity: "1" },
          to: { opacity: "0" },
        },
        slideIn: {
          from: {
            transform: "translateX(calc(100% + var(--viewport-padding)))",
          },
          to: { transform: "translateX(0))" },
        },
        swipeOut: {
          from: { transform: "translateX(var(--radix-toast-swipe-end-x))" },
          to: { transform: "translateX(calc(100% + var(--viewport-padding)))" },
        },
        pulse: {
          "0%, 100%": { opacity: "1" },
          "50%": { opacity: "0.5" },
        },
        "caret-blink": {
          "0%,70%,100%": { opacity: "1" },
          "20%,50%": { opacity: "0" },
        },
      },
    },
    container: {
      center: true,
      padding: "2rem",
    },
    animation: {
      "accordion-down": "accordion-down 0.2s ease-out",
      "accordion-up": "accordion-up 0.2s ease-out",
      hide: "hide 100ms ease-in",
      slideIn: "slideIn 150ms cubic-bezier(0.16, 1, 0.3, 1)",
      swipeOut: "swipeOut 100ms ease-out",
      pulse: "pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite",
      "caret-blink": "caret-blink 1.25s ease-out infinite",
    },
    aspectRatio: {
      auto: "auto",
      square: "1 / 1",
      video: "16 / 9",
      1: "1",
      2: "2",
      3: "3",
      4: "4",
      5: "5",
      6: "6",
      7: "7",
      8: "8",
      9: "9",
      10: "10",
      11: "11",
      12: "12",
      13: "13",
      14: "14",
      15: "15",
      16: "16",
    },
  },
  safelist: [
    {
      pattern:
        /^(bg-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100|200|300|400|500|600|700|800|900|950))$/,
      variants: ["hover", "ui-selected"],
    },
    {
      pattern:
        /^(text-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100|200|300|400|500|600|700|800|900|950))$/,
      variants: ["hover", "ui-selected"],
    },
    {
      pattern:
        /^(border-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100|200|300|400|500|600|700|800|900|950))$/,
      variants: ["hover", "ui-selected"],
    },
    {
      pattern:
        /^(ring-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100|200|300|400|500|600|700|800|900|950))$/,
    },
    {
      pattern:
        /^(stroke-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100|200|300|400|500|600|700|800|900|950))$/,
    },
    {
      pattern:
        /^(fill-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100|200|300|400|500|600|700|800|900|950))$/,
    },
  ],
  plugins: [
    // Defines the colour variables every token above reads: light on :root,
    // dark on .dark, light again on printed roots and in print. See
    // buildThemeBaseStyles in app/config/theme-palette.ts.
    plugin(({ addBase }) => {
      addBase(buildThemeBaseStyles());
    }),
    require("@tailwindcss/typography"),
    require("@tailwindcss/forms"),
    // @tailwindcss/forms paints fields and checkboxes a fixed white. These
    // attribute selectors outrank the plugin's `input:where(...)` ones, so
    // the surface colour wins; they sit in the base layer, so a bg-* utility
    // on a field still wins, and a checked box keeps its own fill (`:checked`
    // outranks them).
    plugin(({ addBase }) => {
      // Every field @tailwindcss/forms styles, with selectors that match or
      // outrank its own.
      const fields = [
        "[type='text']",
        "input:where(:not([type]))",
        "[type='email']",
        "[type='url']",
        "[type='password']",
        "[type='number']",
        "[type='date']",
        "[type='datetime-local']",
        "[type='month']",
        "[type='search']",
        "[type='tel']",
        "[type='time']",
        "[type='week']",
        "[multiple]",
        "textarea",
        "select",
        "[type='checkbox']",
        "[type='radio']",
      ];
      addBase({
        [fields.join(", ")]: {
          backgroundColor: "rgb(var(--color-surface))",
        },
        // The plugin also gives a focused field a fixed white ring offset,
        // which shows wherever a field adds `ring-offset-*`; it is the
        // surface here too.
        [fields.map((field) => `${field}:focus`).join(", ")]: {
          "--tw-ring-offset-color": "rgb(var(--color-surface))",
        },
      });
    }),
    require("@tailwindcss/aspect-ratio"),
    require("tailwind-scrollbar"),
    require("tailwindcss-animate"),
  ],
} satisfies Config;
