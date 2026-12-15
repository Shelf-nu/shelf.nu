import type { ReactNode } from "react";
import { useEffect, useSyncExternalStore } from "react";
import type { User } from "@prisma/client";
import nProgressStyles from "nprogress/nprogress.css?url";
import type {
  LinksFunction,
  LoaderFunctionArgs,
  MetaFunction,
  ShouldRevalidateFunction,
} from "react-router";
import {
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useFetcher,
  useLoaderData,
  useRouteLoaderData,
} from "react-router";
// Side effect: sets the app-wide default zod messages on server and client.
import "./utils/zod-config";
import { ErrorContent } from "./components/errors";
import BlockInteractions from "./components/layout/maintenance-mode";
import { SidebarTrigger } from "./components/layout/sidebar/sidebar";
import { Clarity } from "./components/marketing/clarity";
import { CloudflareWebAnalytics } from "./components/marketing/cloudflare-web-analytics";
import { AnimationProvider } from "./components/shared/animation-provider";
import { Button } from "./components/shared/button";
import { TooltipProvider } from "./components/shared/tooltip";
import { config } from "./config/shelf.config";
import { db } from "./database/db.server";
import { useNprogress } from "./hooks/use-nprogress";
import { useThemeClass } from "./hooks/use-theme-class";
import { detectAndPersistFormatPrefs } from "./modules/user/format-prefs.server";
import fontsStylesheetUrl from "./styles/fonts.css?url";
import globalStylesheetUrl from "./styles/global.css?url";
import nProgressCustomStyles from "./styles/nprogress.css?url";
import pmDocStylesheetUrl from "./styles/pm-doc.css?url";
import styles from "./tailwind.css?url";
import {
  BROWSER_SUPPORT_CHECK_SCRIPT,
  BROWSER_SUPPORT_GATE_STYLES,
  UNSUPPORTED_BROWSER_SCREEN_ID,
} from "./utils/browser-support";
import {
  ClientHintCheck,
  detectFormatPrefsForPersistence,
  getClientHint,
} from "./utils/client-hints";
import { resolveFormatPrefs } from "./utils/date-format";
import type { ResolvedFormatPrefs } from "./utils/date-format";
import { getBrowserEnv, MAINTENANCE_MODE } from "./utils/env";
import { payload } from "./utils/http.server";
import {
  HYDRATION_FAILED_SCREEN_ID,
  HYDRATION_GATE_STYLES,
  HYDRATION_RELOAD_ATTRIBUTE,
  HYDRATION_WATCHDOG_SCRIPT,
  markHydrated,
} from "./utils/hydration-watchdog";
import { useNonce } from "./utils/nonce-provider";
import { isAdmin } from "./utils/roles.server";
import { splashScreenLinks } from "./utils/splash-screen-links";
import {
  APPEARANCE_FETCHER_KEY,
  parseThemePreference,
  serverThemeClass,
  THEME_ATTRIBUTE,
  THEME_AUTO_SCRIPT,
  UPDATE_APPEARANCE_INTENT,
} from "./utils/theme";
import { getThemePreference } from "./utils/theme.server";
import { tw } from "./utils/tw";

export interface RootData {
  env: typeof getBrowserEnv;
  user: User;
}

export const handle = {
  breadcrumb: () => <SidebarTrigger />,
};

export const links: LinksFunction = () => [
  { rel: "manifest", href: "/static/manifest.json" },
  { rel: "apple-touch-icon", href: config.faviconPath },
  { rel: "icon", href: config.faviconPath },
  ...splashScreenLinks,
  { rel: "stylesheet", href: styles },
  { rel: "stylesheet", href: fontsStylesheetUrl },
  { rel: "stylesheet", href: globalStylesheetUrl },
  { rel: "stylesheet", href: pmDocStylesheetUrl },
  { rel: "stylesheet", href: nProgressStyles },
  { rel: "stylesheet", href: nProgressCustomStyles },
];

export const meta: MetaFunction = () => [
  {
    title: "shelf.nu",
  },
];

export const loader = async ({ request, context }: LoaderFunctionArgs) => {
  // Super admins bypass maintenance — best-effort. If the admin lookup
  // throws (no session, missing context.getSession, DB error during a
  // migration, etc.), fall through with admin=null so the loader still
  // returns a valid payload. Worst case: admin sees the maintenance
  // screen too. Best case: admin sees the app while users see maintenance.
  const admin = MAINTENANCE_MODE
    ? await isAdmin(context).catch(() => null)
    : null;

  const hints = getClientHint(request);

  // Resolve the acting user's formatting prefs ONCE per request and expose them
  // via requestInfo.formatPrefs — the single seam every date surface reads.
  // Session is optional: context.getSession() throws on auth/onboarding pages
  // (no user), so we tolerate that exactly like the admin lookup above and let
  // browser hints govern (today's behavior). `shouldRevalidate` (below)
  // snapshots this once per full navigation, and additionally re-runs right
  // after the user saves new format prefs so the snapshot never goes stale.
  let formatPrefs: ResolvedFormatPrefs;
  try {
    const { userId } = context.getSession();
    const userPrefs = await db.user.findFirst({
      where: { id: userId },
      select: {
        dateFormat: true,
        timeFormat: true,
        weekStart: true,
        timeZone: true,
      },
    });
    formatPrefs = resolveFormatPrefs(userPrefs, hints);

    // Lazy backfill: pre-existing users have null pref columns. Snapshot the
    // detected values once, fire-and-forget (mirrors recordMobileActivity).
    // `detectFormatPrefsForPersistence` nulls the timezone when the request has
    // no CH-time-zone cookie, so the fallback "UTC" is never stamped permanently
    // (see its doc + detectAndPersistFormatPrefs).
    if (
      userPrefs &&
      (userPrefs.dateFormat === null ||
        userPrefs.timeFormat === null ||
        userPrefs.weekStart === null ||
        userPrefs.timeZone === null)
    ) {
      detectAndPersistFormatPrefs(
        userId,
        userPrefs,
        detectFormatPrefsForPersistence(request)
      );
    }
  } catch {
    // No session / getSession unavailable / transient DB error → hints govern.
    formatPrefs = resolveFormatPrefs(null, hints);
  }

  return payload({
    env: getBrowserEnv(),
    theme: await getThemePreference(request),
    maintenanceMode: MAINTENANCE_MODE && !admin,
    requestInfo: {
      hints,
      formatPrefs,
    },
  });
};

/**
 * Root loader revalidation gate.
 *
 * The root loader snapshots the acting user's formatting prefs ONCE per full
 * navigation (every date surface reads `requestInfo.formatPrefs` from here), so
 * we normally opt OUT of per-navigation revalidation to avoid re-querying the
 * user on every client transition.
 *
 * Two saves on the account-details.general action opt back IN, because the
 * loader's snapshot would otherwise stay stale app-wide until a hard reload:
 * new formatting preferences (`updateFormatPrefs`), so every date surface
 * picks them up, and a new theme (`updateAppearance`), so the document keeps
 * the saved choice.
 *
 * A theme save that answers with an error status (a refusal, or a save that
 * got no answer, see `keepAppearanceOnSaveFailure`) changed nothing, so the
 * root is left alone: asking a server that just failed to answer would most
 * likely fail too and replace the page with the error screen.
 *
 * @param args.formData - The submitted form data (present for form
 *   submissions); `undefined` for plain GET navigations.
 * @param args.actionStatus - The HTTP status the action answered with
 * @returns `true` only after one of those two saves, `false` otherwise.
 */
export const shouldRevalidate: ShouldRevalidateFunction = ({
  formData,
  actionStatus,
}) => {
  const intent = formData?.get("intent");
  if (intent === UPDATE_APPEARANCE_INTENT) {
    return (actionStatus ?? 200) < 400;
  }
  return intent === "updateFormatPrefs";
};

/**
 * Subscribe/snapshot helpers for reading `navigator.cookieEnabled` via
 * `useSyncExternalStore`. `navigator.cookieEnabled` is a static boolean per
 * session — no actual change event exists — so `subscribe` is a no-op. Using
 * `useSyncExternalStore` (instead of `useEffect` + `useState`) lets us read the
 * browser value consistently without a flash-of-wrong-content on hydration.
 */
const subscribeCookieEnabled = () => () => {};
const getCookieEnabledSnapshot = () => navigator.cookieEnabled;
// On the server we optimistically assume cookies are enabled so children render;
// `suppressHydrationWarning` on the <body> absorbs any client-side mismatch.
const getCookieEnabledServerSnapshot = () => true;

export function Layout({ children }: { children: ReactNode }) {
  const data = useRouteLoaderData<typeof loader>("root");
  const nonce = useNonce();
  // The pick being saved wins over the saved one, so the page switches the
  // moment the person clicks instead of after the round trip.
  const appearanceFetcher = useFetcher({ key: APPEARANCE_FETCHER_KEY });
  const theme = parseThemePreference(
    appearanceFetcher.formData?.get("theme") ?? data?.theme
  );
  useThemeClass(theme);
  const hasCookies = useSyncExternalStore(
    subscribeCookieEnabled,
    getCookieEnabledSnapshot,
    getCookieEnabledServerSnapshot
  );

  // Runs only once hydration has committed, which is what the watchdog in
  // <head> is waiting for.
  useEffect(() => {
    markHydrated();
  }, []);

  return (
    <html
      lang="en"
      className={tw("overflow-hidden", serverThemeClass(theme))}
      {...{ [THEME_ATTRIBUTE]: theme }}
      // why: under Auto the head script adds `dark` before hydration, which
      // the server could not render; `useThemeClass` owns the class after.
      suppressHydrationWarning
    >
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        {/* why: iOS Smart App Banner must be rendered here in <head>, not via a
            route `meta` export. React Router renders the leaf route's meta
            (not a merge of root + leaf), and 150+ routes export their own
            meta, so a root-level descriptor would be dropped on the pages
            users actually visit. Placed in the shared document <head> it is
            present site-wide. Mobile Safari renders a native banner linking to
            the Shelf Companion App Store listing (id6765639874), or "Open" if
            installed. Apple-hosted, zero-maintenance, no CLS, no cookie. */}
        <meta name="apple-itunes-app" content="app-id=6765639874" />
        {/* why: under the Auto theme only the browser knows whether the
            system is dark, and the page must not paint light first. A
            classic inline script in <head> is the one thing that runs before
            that paint. It is a fixed string with no request data in it. See
            `utils/theme.ts`. */}
        <script
          nonce={nonce}
          // eslint-disable-next-line react/no-danger
          dangerouslySetInnerHTML={{ __html: THEME_AUTO_SCRIPT }}
        />
        {/* why: a classic inline script runs even in browsers that cannot
            execute the module bundle, so they get the "browser out of date"
            screen below instead of a spinner. The inline style keeps that
            screen hidden until the script flags the document, without relying
            on a linked stylesheet. See `utils/browser-support.ts`. */}
        <style nonce={nonce}>{BROWSER_SUPPORT_GATE_STYLES}</style>
        <script
          nonce={nonce}
          // eslint-disable-next-line react/no-danger
          dangerouslySetInnerHTML={{ __html: BROWSER_SUPPORT_CHECK_SCRIPT }}
        />
        {/* why: runs before any module script so it can see the bundle fail
            to load, which nothing inside the bundle can. Replaces a spinner
            that would never resolve with a reload screen. See
            `utils/hydration-watchdog.ts`. */}
        <style nonce={nonce}>{HYDRATION_GATE_STYLES}</style>
        <script
          nonce={nonce}
          // eslint-disable-next-line react/no-danger
          dangerouslySetInnerHTML={{ __html: HYDRATION_WATCHDOG_SCRIPT }}
        />
        <ClientHintCheck nonce={nonce} />
        <style data-fullcalendar />
        <Meta />
        <Links />
        <Clarity />
      </head>
      <body suppressHydrationWarning>
        {/* Hidden by the inline gate styles in <head> and revealed when the
            inline check there flags the browser; hydration is skipped then. */}
        <div id={UNSUPPORTED_BROWSER_SCREEN_ID}>
          <BlockInteractions
            title="Your browser is out of date"
            content="Shelf needs a current browser. Please update your browser, or switch to the latest Chrome, Firefox, Edge or Safari."
            icon="x"
          />
        </div>

        {/* Hidden by the inline gate styles in <head> and revealed when the
            watchdog there sees the app fail to load. The button is wired by
            the watchdog, not React, because React never attached here. */}
        <div id={HYDRATION_FAILED_SCREEN_ID}>
          <BlockInteractions
            title="Shelf could not finish loading"
            content="Part of the app did not download. This is usually a brief network problem, or a firewall or proxy blocking files from this site. Reloading normally fixes it."
            icon="x"
          >
            <Button
              type="button"
              variant="primary"
              width="full"
              className="mt-8"
              {...{ [HYDRATION_RELOAD_ATTRIBUTE]: "" }}
            >
              Reload
            </Button>
          </BlockInteractions>
        </div>

        <noscript>
          <BlockInteractions
            title="JavaScript is disabled"
            content="This website requires JavaScript to be enabled to function properly. Please enable JavaScript or change browser and try again."
            icon="x"
          />
        </noscript>

        {hasCookies ? (
          // Single app-level TooltipProvider. Radix recommends wrapping the
          // app once and tolerates nested providers (they merge configs), but
          // hoisting avoids spinning up a provider per-row for high-frequency
          // chips like AssetCodeBadge. delayDuration matches the previous
          // per-chip default so tooltip timing doesn't change.
          <TooltipProvider delayDuration={100}>{children}</TooltipProvider>
        ) : (
          <BlockInteractions
            title="Cookies are disabled"
            content="This website requires cookies to be enabled to function properly. Please enable cookies and try again."
            icon="x"
          />
        )}

        <ScrollRestoration />
        {/* why: SSR env injection must execute in the browser; React's `<script>{text}</script>` does not run. */}
        <script
          // eslint-disable-next-line react/no-danger
          dangerouslySetInnerHTML={{
            __html: `window.env = ${JSON.stringify(data?.env)}`,
          }}
        />
        <CloudflareWebAnalytics />
        <Scripts />
      </body>
    </html>
  );
}

function App() {
  useNprogress();
  const { maintenanceMode } = useLoaderData<typeof loader>();

  return maintenanceMode ? (
    <BlockInteractions
      title={"Maintenance is being performed"}
      content={
        "Apologies, we’re down for scheduled maintenance. Please try again later."
      }
      cta={{
        to: "https://www.shelf.nu/blog-categories/updates-maintenance",
        text: "Learn more",
      }}
      icon="tool"
    />
  ) : (
    <AnimationProvider>
      <Outlet />
    </AnimationProvider>
  );
}

export default App;

export const ErrorBoundary = () => <ErrorContent />;
