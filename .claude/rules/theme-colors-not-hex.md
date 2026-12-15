---
description: Colours in the webapp come from theme tokens so they follow dark mode; never hand-type a colour in a className
paths:
  - "apps/webapp/app/**/*.tsx"
  - "apps/webapp/app/**/*.ts"
---

# Theme Colours, Not Hex

Colours switch between light and dark mode through the Tailwind tokens in
`apps/webapp/tailwind.config.ts` (gray, primary, error, warning, success, the
white surface). A hand-typed colour (`bg-[#FFF8E1]`, `text-[rgb(1,2,3)]`,
`border-[hsl(...)]`) skips that switch and looks the same in both modes.

```tsx
// ❌ Bad
<div className="border-[#FFE082] bg-[#FFF8E1]" />
<div style={{ color: "#B54708" }} />

// ✅ Good
<div className="border-warning-200 bg-warning-25" />
<div className="text-warning-700" />
```

An inline `style` colour bypasses dark mode too: use a class instead. A fill
that must stay the same in both themes uses `bg-always-white` or
`bg-backdrop`; a preview of something printed sits inside `.theme-light`.

Printed and emailed surfaces (`app/emails/**`, `app/components/**/*-pdf.tsx`)
stay light on purpose and are allowlisted in `apps/webapp/.eslintrc`.

Enforced by `local-rules/no-hardcoded-colors`.
