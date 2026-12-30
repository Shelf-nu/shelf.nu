# App configuration - shelf.config.ts

This file contains configuration options that are used to adjust and disable certain functionalities in Shelf.nu.

```ts
// shelf.config.ts
import {
  DISABLE_SIGNUP,
  DISABLE_SSO,
  ENABLE_PREMIUM_FEATURES,
  FREE_TRIAL_DAYS,
  SEND_ONBOARDING_EMAIL,
} from "~/utils/env";
import { Config } from "./types";

export const config: Config = {
  sendOnboardingEmail: SEND_ONBOARDING_EMAIL || false,
  enablePremiumFeatures: ENABLE_PREMIUM_FEATURES || false,
  freeTrialDays: Number(FREE_TRIAL_DAYS || 7),
  disableSignup: DISABLE_SIGNUP || false,
  disableSSO: DISABLE_SSO || false,
  logoPath: {
    fullLogo: "/static/images/logo-full-color(x2).png",
    symbol: "/static/images/shelf-symbol.png",
  },
  faviconPath: "/static/favicon.ico",
  emailPrimaryColor: "#EF6820",
  showHowDidYouFindUs: SHOW_HOW_DID_YOU_FIND_US || false,
};
```

## Configuration Options

### sendOnboardingEmail

This flag controls whether the onboarding email will be sent to new users. The email is sent within the action of `routes/_welcome+/onboarding.tsx`.

**Default value:** `false`  
**Environment variable:** `SEND_ONBOARDING_EMAIL`

```ts
// Enable onboarding emails
sendOnboardingEmail: true;
```

### enablePremiumFeatures

Choose whether you want premium features to be enabled. Setting this to `false` will allow your users to use all features of Shelf without limitations.

**Default value:** `false`  
**Environment variable:** `ENABLE_PREMIUM_FEATURES`

```ts
// Enable premium features
enablePremiumFeatures: true;
```

You can set this directly in the config file or use the environment variable to have different configurations on different servers.

### collectBusinessIntel

Controls whether business intelligence fields are collected during user onboarding. When enabled, users are asked to provide:

- How they heard about Shelf (referral source)
- Their role
- Team size
- Company/Organization name (for self-serve signups)
- Optional customization questions (primary use case, current solution, timeline)

When a user selects "Personal use" as their role, the team size and company name fields are automatically hidden.

**Default value:** `false`
**Environment variable:** `COLLECT_BUSINESS_INTEL`

```ts
// Enable business intelligence collection
collectBusinessIntel: true;
```

**Backwards Compatibility:** If `COLLECT_BUSINESS_INTEL` is not set, it falls back to `SHOW_HOW_DID_YOU_FIND_US` for compatibility with existing configurations.

### showHowDidYouFindUs

> **⚠️ Deprecated:** Use `collectBusinessIntel` instead. This option is kept for backwards compatibility.

Choose whether an open field will be shown on the onboarding page, asking the user to provide info on how they found out about Shelf.

**Default value:** `false`
**Environment variable:** `SHOW_HOW_DID_YOU_FIND_US`

### freeTrialDays

Sets the number of days for the free trial period when premium features are enabled.

**Default value:** `7`  
**Environment variable:** `FREE_TRIAL_DAYS`

```ts
// Set 14-day free trial
freeTrialDays: 14;
```

### disableSignup

Prevents new users from signing up to your Shelf instance. Useful for closed/private instances.

**Default value:** `false`  
**Environment variable:** `DISABLE_SIGNUP`

```ts
// Disable new user registrations
disableSignup: true;
```

### disableSSO

Disables Single Sign-On functionality even if SSO providers are configured.

**Default value:** `false`  
**Environment variable:** `DISABLE_SSO`

```ts
// Disable SSO login
disableSSO: true;
```

### enableScim

Enables SCIM 2.0 user provisioning, so an identity provider (Microsoft Entra ID,
Okta) can create, update and deactivate users in a workspace automatically.

Unlike the other flags this one is **opt-in** — SCIM stays off unless you
explicitly enable it. While disabled, the SCIM API responds `404` and the SCIM
section in workspace settings is hidden.

Requires SSO to be configured on the workspace: SCIM only provisions users whose
email domain matches the workspace's verified SSO domain.

> Not currently available on Shelf Cloud. Self-hosted deployments can enable it.

**Default value:** `false`  
**Environment variable:** `ENABLE_SCIM`

```ts
// Enable SCIM provisioning
enableScim: true;
```

### logoPath

Defines the paths to your application logos. These are used throughout the application interface.

**Default values:**

- `fullLogo`: `"/static/images/logo-full-color(x2).png"`
- `symbol`: `"/static/images/shelf-symbol.png"`

```ts
// Custom logo paths
logoPath: {
  fullLogo: "/static/images/my-custom-logo.png",
  symbol: "/static/images/my-symbol.png",
}
```

### faviconPath

Path to your application's favicon.

**Default value:** `"/static/favicon.ico"`

```ts
// Custom favicon
faviconPath: "/static/my-favicon.ico";
```

### emailPrimaryColor

Primary color used in email templates and notifications.

**Default value:** `"#EF6820"` (Shelf orange)

```ts
// Custom email color
emailPrimaryColor: "#FF5733";
```

### updates

Where the in-app **Updates** page, the sidebar dot and the "New" badges get
their content from.

> **Self-hosting with your own announcements?** The default is Shelf's website
> feed. Set `UPDATES_SOURCE=database` in your environment to keep showing the
> updates you manage under **Admin dashboard > Updates**. No rebuild needed.

- `source: "feed"` (default): reads Shelf's product updates from the website's
  JSON Feed at `feedUrl`. Only feed items marked `inApp` are shown, filtered by
  the member's role. The feed is cached in memory for an hour; if the website
  cannot be reached, the app keeps the last copy it read, and shows no updates
  until the first successful read.
- `source: "database"`: reads the updates managed under **Admin dashboard >
  Updates**, for instances that publish their own announcements.

Read state is kept per user in both modes. Switching source does not carry it
over: feed items and database updates are tracked separately.

**Default value:**

```ts
updates: {
  source: "feed",
  feedUrl: "https://www.shelf.nu/updates/feed.json",
},
```

```bash
# Use your own announcements instead of Shelf's product updates
UPDATES_SOURCE=database
```

`UPDATES_SOURCE=database` overrides `source` at runtime. Any other value, or
none, uses `source` from `shelf.config.ts`, so you can also change the default
there.

## Environment Variables

You can override any of these settings using environment variables:

```bash
# .env file
SEND_ONBOARDING_EMAIL=true
ENABLE_PREMIUM_FEATURES=false
FREE_TRIAL_DAYS=14
DISABLE_SIGNUP=false
DISABLE_SSO=false
ENABLE_SCIM=false
COLLECT_BUSINESS_INTEL=true
# SHOW_HOW_DID_YOU_FIND_US=true  # Deprecated, use COLLECT_BUSINESS_INTEL instead
```

## Notes

- Changes to this file require a server restart to take effect
- Environment variables take precedence over hardcoded values
- Logo and favicon paths are relative to the `public` directory
- Email colors should be in hex format (`#RRGGBB`)
