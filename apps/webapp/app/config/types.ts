export interface Config {
  /**
   * Enable sending of onboarding email.
   * Email gets sent when user is onboarded and we have their first and last name
   * */
  sendOnboardingEmail: boolean;

  /**
   * Number of days for the free trial
   */
  freeTrialDays: number;

  /**
   * Enable premium features
   */
  enablePremiumFeatures: boolean;

  /**
   * Logo paths
   * Used to override the default logo. Both values are required
   */
  logoPath?: {
    fullLogo: string;
    /**
     * The full logo for dark pages (light lettering). Left out next to
     * Shelf's own `fullLogo`, Shelf's dark copy is used; a custom `fullLogo`
     * never gets Shelf's copy. Without a dark version of a custom logo, dark
     * pages show `fullLogo` on a white plate; set this to the same file as
     * `fullLogo` to show it without the plate.
     */
    fullLogoOnDark?: string;
    symbol: string;
  };

  /**
   * Primary color for emails
   */
  emailPrimaryColor: string;

  /**
   * Path to favicon
   */
  faviconPath: string;

  /**
   * Disable the signup functionality
   * Set this to true to disable user registration. New users will still be possible to be added via sending invites.
   * As a side effect of this, users will not get a personal workspace. This is because new accounts will only be possible to be created via invites.
   */
  disableSignup: boolean;

  /**
   * Disable SSO
   */
  disableSSO: boolean;

  /**
   * Enable SCIM user provisioning (RFC 7643/7644).
   *
   * Opt-in — disabled unless `ENABLE_SCIM="true"` is set. When off, the SCIM API
   * responds 404 and the SCIM settings section is hidden. Not yet available on
   * Shelf Cloud.
   */
  enableScim: boolean;

  /**
   * Show the "How did you find us?" field in the onboarding process
   * This is useful for gathering feedback on how users discover the platform.
   * @deprecated Use collectBusinessIntel instead. Kept for backwards compatibility.
   */
  showHowDidYouFindUs: boolean;

  /**
   * Collect business intelligence data during onboarding
   * When enabled, shows additional fields like role, team size, company name, etc.
   * If COLLECT_BUSINESS_INTEL is not set, falls back to SHOW_HOW_DID_YOU_FIND_US for backwards compatibility.
   */
  collectBusinessIntel: boolean;

  /**
   * Debounce window (ms) for recording mobile companion-app activity.
   * Internal telemetry threshold used by the mobile API; not env-driven.
   */
  mobileActivityDebounceMs: number;

  /**
   * The Companion app's Android package name (e.g. `com.shelf.companion`).
   * The webapp's `assetlinks.json` route declares it as the App Links target,
   * so it lives here as the single source rather than being hardcoded in the
   * route. Must match `apps/companion/app.json` -> `android.package`.
   */
  companionAndroidPackageName: string;

  /**
   * Geocoding configuration
   */
  geocoding: {
    /**
     * User-Agent string for geocoding requests
     * Used to identify the application to the geocoding service
     */
    userAgent: string;
  };
}
