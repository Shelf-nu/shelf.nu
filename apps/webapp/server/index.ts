// import the Sentry instrumentation file before anything else.
// It is important to import it as .js for this to work, even if the file is .ts
import "./instrument.server.js";

import type { Context } from "hono";
import type { AppLoadContext } from "react-router";
import type { HonoServerOptions } from "react-router-hono-server/node";
import { createHonoServer } from "react-router-hono-server/node";
import { getSession, session } from "remix-hono/session";
import { SENTRY_TUNNEL_PATH } from "~/utils/constants";
import { initEnv, warnAboutLegacySupabaseKey } from "~/utils/env";
import { runWithTabId } from "~/utils/tab-id.server";

import { BUILD_VERSION_PATH, buildVersion } from "./build-version";
import { logger } from "./logger";
import {
  applyForwardedProto,
  ensureHostHeaders,
  protect,
  refreshSession,
  urlShortener,
} from "./middleware";
import { BUILD_ASSETS_PATH, missingBuildAsset } from "./missing-build-asset";
import {
  calendarFeedGuard,
  contactOwnerGuard,
  mobileApiGuard,
  sentryTunnelGuard,
} from "./path-guards";
import { appLoaderRateLimit, CONTACT_OWNER_LIMITED_KEY } from "./rate-limit";
import { runWithRequestCache } from "./request-cache.server";
import { normalizeRequestPath } from "./request-path";
import { securityHeaders } from "./security-headers";
import { buildSessionContext, createSessionStorage } from "./session";
import type {
  FlashData,
  MfaSetupCodeSlot,
  PendingAuthSession,
  SessionData,
} from "./session";
import { serverTiming } from "./timing.server";
import { switchWorkspaceFromLink } from "./workspace-switch";

type ServerEnv = {
  Variables: Record<symbol, unknown>;
};

// Server will not start if the env is not valid
initEnv();
warnAboutLegacySupabaseKey(process.env);

export const getLoadContext: HonoServerOptions<ServerEnv>["getLoadContext"] = (
  c,
  { build, mode }
) => {
  const session = getSession<SessionData, FlashData>(c);

  return {
    // Nice to have if you want to display the app version or do something in the app when deploying a new version
    // Exemple: on navigate, check if the app version is the same as the one in the build assets and if not, display a toast to the user to refresh the page
    // Prevent the user to use an old version of the client side code (it is only downloaded on document request)
    appVersion: mode === "production" ? build.assets.version : "dev",
    ...buildSessionContext(session),
    errorMessage: session.get("errorMessage") || null,
    contactOwnerRateLimited: c.get(CONTACT_OWNER_LIMITED_KEY) === true,
  } satisfies AppLoadContext;
};

export default createHonoServer<ServerEnv>({
  /** Disable default logger as we have our own */
  defaultLogger: false,
  getLoadContext,
  /**
   * Apply baseline security headers to EVERY response.
   *
   * Registered via `beforeAll` (not `configure`) on purpose: `beforeAll` runs
   * before react-router-hono-server's `serveStatic` handlers, so the
   * `await next()` inside `securityHeaders()` wraps — and therefore decorates —
   * static-asset responses too. Those short-circuit at `serveStatic` and never
   * reach `configure`, so a middleware registered there would miss them.
   */
  beforeAll: (app) => {
    app.use("*", securityHeaders());
  },
  configure: (server) => {
    // Measure total request duration (dev/staging only, skipped in production).
    // Registered first so it captures time spent in all downstream middleware.
    server.use("*", serverTiming());

    /**
     * Give the request URL the scheme the browser used (X-Forwarded-Proto), so
     * React Router's action CSRF check matches the browser's https Origin
     * behind the TLS-terminating proxy. Must run before React Router.
     */
    server.use("*", applyForwardedProto());

    /**
     * Ensure host headers are present for React Router CSRF protection
     * Must be early to ensure headers are available for all downstream middleware
     */
    server.use("*", ensureHostHeaders());

    // Attach a per-request AsyncLocalStorage cache for downstream loaders/actions.
    server.use("*", async (_c, next) => runWithRequestCache(() => next()));

    // Store the X-Tab-Id header so sendNotification() can tag toasts per tab.
    server.use("*", async (c, next) =>
      runWithTabId(c.req.header("X-Tab-Id"), () => next())
    );

    // Apply URL shortener middleware only when host matches
    // In v2, we check the host inside middleware instead of using getPath
    server.use("*", async (c, next) => {
      const host = c.req.header("host");

      // If this is the URL shortener host, handle it
      if (process.env.URL_SHORTENER && host === process.env.URL_SHORTENER) {
        return urlShortener({
          excludePaths: ["/file-assets", "/healthcheck", "/static"],
        })(c, next);
      }

      return next();
    });

    /**
     * Build id for open tabs checking whether a newer build is live. Before
     * logger() so frequent polls stay out of the logs, and before
     * session()/protect() since it needs neither a session nor the database.
     * It answers without calling next(), so nothing after it runs.
     */
    server.get(BUILD_VERSION_PATH, buildVersion());

    /**
     * Add logger middleware
     */
    server.use("*", logger());

    /**
     * Existing build files were already served before `configure`; whatever
     * reaches here under the assets prefix is missing and must 404. After
     * logger() so the miss is logged, before session()/protect() so it is not
     * redirected to /login.
     */
    server.use(BUILD_ASSETS_PATH, missingBuildAsset());

    /**
     * Path-scoped guards. React Router matches routes case-insensitively and
     * ignores a trailing slash, while Hono patterns do neither, so these match
     * on a normalised path (see `./path-guards`) to cover every spelling that
     * reaches the same route.
     *
     * Mobile API rate limit. Runs after logger() so 429s appear in logs, and
     * before session() since the mobile prefix is in publicPaths anyway, so
     * an over-limit request is refused early.
     */
    server.use("*", mobileApiGuard());

    /**
     * Calendar iCal feed rate limit. The feed is public (secret-token auth, in
     * publicPaths) and runs an unpaginated windowed query, so cap each feed
     * (keyed by its token path) before the handler runs.
     */
    server.use("*", calendarFeedGuard());

    /**
     * Sentry tunnel bounds. The tunnel is public (below), so it is an anonymous
     * relay into our own Sentry project, bounded by body size and rate before
     * the handler runs and before `session()`, so an over-limit caller never
     * costs a session lookup it will not use.
     *
     * Applied to every method that reaches the route's action. GET, HEAD and
     * CORS preflights carry no envelope and are left out, so cheap requests
     * cannot spend an address's budget and get real reports refused.
     */
    server.use("*", sentryTunnelGuard());

    /**
     * QR "contact owner" bounds. The form is public (below) and every
     * submission sends Shelf email to an address the caller chooses, so it is
     * counted per address and per (address, QR) before `session()`. An
     * over-limit submission is marked for the route's action, which refuses it
     * with a 429 the form shows inline (see `contactOwnerRateLimited` on the
     * load context). GET is left out so opening the form costs nothing.
     */
    server.use("*", contactOwnerGuard());

    /**
     * Add session middleware
     */
    server.use(
      session({
        autoCommit: true,
        createSessionStorage() {
          const sessionStorage = createSessionStorage();

          return {
            ...sessionStorage,
            // If a user doesn't come back to the app within 3 days, their session will be deleted.
            async commitSession(session) {
              return sessionStorage.commitSession(session, {
                maxAge: 60 * 60 * 24 * 3, // 3 days
              });
            },
          };
        },
      })
    );

    /**
     * Guard single-fetch loader (`*.data`) revalidations against runaway client
     * loops that can exhaust the DB connection pool. Keyed per (user, path) so
     * normal navigation (varied paths) is unaffected; `/__*` (manifest) and SSE
     * streams are not `.data`, so they are excluded.
     *
     * Registered BEFORE refreshSession()/protect() on purpose: protect() runs
     * validateSession(), a Prisma query against `auth.refresh_tokens`, on every
     * request. If the limiter ran after it, each over-limit request would still
     * burn a DB connection before being rejected — defeating the guard, whose
     * whole point is to keep a runaway loop off the DB hot path. Here it reads
     * the user id straight from the parsed cookie session and 429s with zero DB
     * work.
     *
     * The limiter is instantiated ONCE so its in-memory store accumulates counts
     * across requests; a per-request instance would reset the count every time.
     * A manual matcher (not `server.use(pattern, ...)`) is needed because the
     * match is a `.data` *suffix*, not a path prefix.
     */
    const appLoaderLimiter = appLoaderRateLimit();
    server.use("*", async (c, next) => {
      const p = normalizeRequestPath(c.req.path);
      if (!p.endsWith(".data") || p.startsWith("/__")) return next();
      // `appLoaderLimiter` is typed with hono's default `Env`; our server uses a
      // custom `ServerEnv`. Cast to bridge the generic — the runtime context is
      // the same object Hono passes to every middleware.
      return appLoaderLimiter(c as unknown as Context, next);
    });

    /**
     * Add refresh session middleware
     *
     */
    server.use("*", refreshSession());

    /**
     * Add protected routes middleware
     *
     */
    server.use(
      "*",
      protect({
        onFailRedirectTo: "/login",
        publicPaths: [
          "/",
          "/_root", // Root layout loader - needed for all pages including public routes
          "/accept-invite/*path", // *path is a named wildcard matching any path after /accept-invite
          "/forgot-password",
          "/join",
          "/login",
          "/mfa-challenge", // Second step of sign-in; guarded by the pending slot, not the auth slot
          "/sso-login",
          "/oauth/callback",
          "/oauth/callback/mobile", // Native-app SSO callback (web-delegated)
          "/logout",
          "/otp",
          "/resend-otp",
          "/reset-password",
          "/send-otp",
          "/healthcheck",
          // Native-app deep-link association files (iOS Universal Links /
          // Android App Links). Must be publicly reachable — the OS fetches
          // them unauthenticated to verify the Companion app's domain claim.
          "/.well-known/apple-app-site-association",
          "/.well-known/assetlinks.json",
          "/api/public-stats",
          "/api/oss-friends",
          "/api/stripe-webhook",
          "/api/scim/v2/*path", // SCIM API (bearer-token auth, not cookie); *path is a named wildcard
          "/qr",
          "/qr/:qrId",
          "/qr/:qrId/not-logged-in",
          "/qr/:qrId/contact-owner",
          "/api/mobile/*path", // Mobile companion app API (JWT auth, not cookie)
          // why: auth-bypassed. The iCal feed authenticates via a secret URL
          // token (calendar clients can't send cookies). Scoped to the feed
          // route only — cookie-authed routes like /api/calendar-subscription
          // stay OUT of this prefix.
          "/api/calendar/feed/*path",
          // why: auth-bypassed. An error worth reporting often happens before
          // anyone has signed in, and the auth redirect answers those reports
          // with a 302 to /login that the browser silently discards, so they
          // are lost rather than delayed. Safe to expose because the tunnel
          // chooses nothing: its destination is pinned to the server's own
          // configured Sentry project and it never follows redirects. Bounded
          // per IP by `sentryTunnelRateLimit` above.
          SENTRY_TUNNEL_PATH,
        ],
      })
    );

    /**
     * Select the workspace a link names (`?orgId=`) before the page loads.
     * After protect(): the switch acts only on a session protect() has
     * validated, so never on a public page.
     */
    server.use("*", switchWorkspaceFromLink());
  },
});

/**
 * Declare our loaders and actions context type
 */
declare module "react-router" {
  interface AppLoadContext {
    /**
     * The app version from the build assets
     */
    readonly appVersion: string;
    /**
     * Whether the user is authenticated or not
     */
    isAuthenticated: boolean;
    /**
     * Get the current session
     *
     * If the user is not logged it will throw an error
     *
     * @returns The session
     */
    getSession(): SessionData["auth"];
    /**
     * Set the session to the session storage
     *
     * It will then be automatically handled by the session middleware
     *
     * @param session - The auth session to commit
     */
    setSession(session: SessionData["auth"]): void;
    /**
     * Destroy the session from the session storage middleware
     *
     * It will then be automatically handled by the session middleware
     */
    destroySession(): void;
    /**
     * Park a sign-in that passed the first factor but owes its authenticator
     * code. Grants no access.
     */
    setPendingSession(pending: PendingAuthSession): void;
    /**
     * The pending sign-in, or `null` when absent or older than 10 minutes
     * (a stale slot is cleared).
     */
    getPendingSession(): PendingAuthSession | null;
    /** Clear the pending sign-in slot. */
    clearPendingSession(): void;
    /** Remember the emailed code a first authenticator setup must present. */
    setMfaSetupCode(slot: MfaSetupCodeSlot): void;
    /** The remembered emailed code, or `null` when none was sent. */
    getMfaSetupCode(): MfaSetupCodeSlot | null;
    /** Forget the emailed code. */
    clearMfaSetupCode(): void;
    /** Remember the factor Shelf started adding, the only one it confirms. */
    setEnrollingFactor(factorId: string): void;
    /** The factor Shelf started adding in this session, or `null`. */
    getEnrollingFactor(): string | null;
    /** Forget the factor being added. */
    clearEnrollingFactor(): void;
    /**
     * The flash error message related to session
     */
    errorMessage: string | null;
    /**
     * Whether this submission to a QR's public "contact owner" form is over
     * one of its rate limits. Set by `contactOwnerGuard`; the route's action
     * refuses the submission with a 429 when it is true.
     */
    readonly contactOwnerRateLimited: boolean;
  }
}
