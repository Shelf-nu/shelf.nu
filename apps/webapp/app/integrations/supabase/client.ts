/**
 * Supabase clients
 *
 * `supabaseClient` uses the public anon key and is safe in the browser.
 * `getSupabaseAdmin` uses the server's admin credential and must never reach
 * the browser. `getSupabaseForSession` uses the same credential plus one
 * user's session, for the user-scoped `auth.mfa.*` calls; it is server-only
 * too.
 *
 * This module is also bundled for the browser (`supabaseClient`), so it must
 * not import any `*.server` module.
 *
 * @see {@link file://./../../utils/env.ts} for SUPABASE_SECRET_KEY and the
 *   deprecated SUPABASE_SERVICE_ROLE
 * @see {@link file://./../../utils/client-ip.server.ts} for where the visitor IP
 *   comes from
 */
import {
  createClient,
  isAuthApiError,
  isAuthSessionMissingError,
} from "@supabase/supabase-js";
import type { AuthSession } from "@server/session";

import {
  SUPABASE_SECRET_KEY,
  SUPABASE_SERVICE_ROLE,
  SUPABASE_URL,
  SUPABASE_ANON_PUBLIC,
} from "~/utils/env";
import { ShelfError } from "~/utils/error";
import { isBrowser } from "~/utils/is-browser";
import type { SupabaseAuthSession } from "./types";

/**
 * Builds a Supabase client that never stores or refreshes a session itself.
 *
 * @param supabaseKey - The API key the client authenticates with
 * @param headers - Extra headers sent on every request
 */
function getSupabaseClient(
  supabaseKey: string,
  headers: Record<string, string> = {}
) {
  return createClient(SUPABASE_URL, supabaseKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
    global: { headers },
  });
}

const supabaseClient = getSupabaseClient(SUPABASE_ANON_PUBLIC);

/**
 * The header that tells Supabase Auth which visitor a server-side call acts
 * for. Supabase reads `Sb-Forwarded-For` only on requests made with a secret
 * key, so it is sent only when `SUPABASE_SECRET_KEY` is configured.
 *
 * Every server-side Supabase client that acts for a visitor builds its headers
 * here, so the rule lives in one place.
 *
 * @param clientIp - The visitor's IP, from `getClientIpFromHeaders`
 * @returns The headers to send; empty without a secret key or an IP
 */
function visitorIpHeaders(clientIp?: string | null): Record<string, string> {
  return SUPABASE_SECRET_KEY && clientIp
    ? { "Sb-Forwarded-For": clientIp }
    : {};
}

/** Options for {@link getSupabaseAdmin}. */
type SupabaseAdminOptions = {
  /**
   * The IP of the visitor whose action this call performs (from
   * `getClientIpFromHeaders`). Pass it on every sign-in, sign-up, code and
   * reset call so Supabase Auth's per-IP limits count the visitor, not this
   * server.
   */
  clientIp?: string | null;
};

/**
 * Provides a Supabase Admin Client with full admin privileges.
 *
 * It's a per request scoped client, to prevent access token leaking if you don't use it like `getSupabaseAdmin().auth.api`.
 * Reason : https://github.com/rphlmr/supa-fly-stack/pull/43#issue-1336412790
 *
 * Authenticates with `SUPABASE_SECRET_KEY` when set, else the legacy
 * `SUPABASE_SERVICE_ROLE`. With a secret key and a `clientIp`, it sends
 * `Sb-Forwarded-For`, which Supabase Auth uses as the caller's IP when the
 * project has IP address forwarding enabled. Supabase ignores the header for
 * legacy keys, so it is only sent with a secret key.
 *
 * @param options - See {@link SupabaseAdminOptions}
 * @throws {ShelfError} When called in the browser
 */
function getSupabaseAdmin({ clientIp }: SupabaseAdminOptions = {}) {
  if (isBrowser)
    throw new ShelfError({
      cause: null,
      message:
        "getSupabaseAdmin is not available in browser and should NOT be used in insecure environments",
      label: "Dev error",
    });

  if (SUPABASE_SECRET_KEY) {
    return getSupabaseClient(SUPABASE_SECRET_KEY, visitorIpHeaders(clientIp));
  }

  return getSupabaseClient(SUPABASE_SERVICE_ROLE);
}

/**
 * The `additionalData.reason` on the error {@link getSupabaseForSession}
 * throws when Supabase no longer accepts the session (it was ended, or its
 * refresh token was revoked or already used).
 */
const SESSION_REFUSED_REASON = "session_refused";

/**
 * Whether Supabase answered a session restore by refusing the session itself.
 * An ended session comes back as `AuthSessionMissingError`; a refused refresh
 * or access token as a 4xx `AuthApiError`. A rate limit (429), a 5xx answer
 * and a network failure are not refusals: the session may still be good.
 *
 * @param error - The error `setSession` returned
 * @returns `true` when the session is no longer accepted
 */
function isRefusedSession(error: unknown) {
  if (isAuthSessionMissingError(error)) return true;
  return (
    isAuthApiError(error) &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429
  );
}

/**
 * Whether an error is the one {@link getSupabaseForSession} throws when
 * Supabase no longer accepts the session, as opposed to an outage, a rate
 * limit or a network failure.
 *
 * @param cause - Any thrown value
 * @returns `true` for a refused-session `ShelfError`
 */
function isSessionRefusedError(cause: unknown) {
  return (
    cause instanceof ShelfError &&
    cause.additionalData?.reason === SESSION_REFUSED_REASON
  );
}

/**
 * How close to its expiry an access token makes the Supabase client refresh
 * the session before a user-scoped call. It mirrors `EXPIRY_MARGIN_MS` of
 * `@supabase/auth-js` and must not be smaller than it.
 */
const SESSION_REFRESH_MARGIN_MS = 90_000;

/**
 * Builds the error for a session Supabase would not restore or refresh. A
 * session Supabase no longer accepts is marked so
 * {@link isSessionRefusedError} recognises it.
 *
 * @param error - What Supabase answered
 * @param userId - For the logs
 * @returns The error to throw
 */
function sessionNotRestored(error: unknown, userId: string): ShelfError {
  const refused = isRefusedSession(error);
  return new ShelfError({
    cause: error,
    message: "Your session could not be restored. Please sign in again.",
    additionalData: {
      userId,
      ...(refused ? { reason: SESSION_REFUSED_REASON } : {}),
    },
    label: "Auth",
    // A revoked or expired session is an expected answer; a Supabase
    // outage is not.
    shouldBeCaptured: !(
      refused ||
      (isAuthApiError(error) && error.status < 500)
    ),
  });
}

/** Options for {@link getSupabaseForSession}. */
type SupabaseForSessionOptions = {
  /** The visitor's IP (from `getClientIpFromHeaders`); see {@link SupabaseAdminOptions}. */
  clientIp?: string | null;
};

/**
 * Builds a per-request Supabase client that holds one user's session, for the
 * user-scoped `auth.mfa.*` calls (enroll, verify, unenroll). Those calls read
 * the access token from the client's own stored session, so a global
 * `Authorization` header is not enough: the session is restored with
 * `setSession`.
 *
 * Every client used for a user-scoped MFA call is built here, so how it is
 * built can change in one place.
 *
 * The session is refreshed here when its access token has expired or expires
 * within {@link SESSION_REFRESH_MARGIN_MS}, which rotates both tokens and
 * kills the old refresh token. The session the client ends up holding is
 * returned so the caller can store it, whatever the call it is used for
 * answers.
 *
 * @param authSession - The user's session from the Shelf session cookie
 * @param options - See {@link SupabaseForSessionOptions}
 * @returns The client, and the Supabase session it holds (the input tokens,
 *   or refreshed ones)
 * @throws {ShelfError} When called in the browser, or when Supabase refuses
 *   the session; a session Supabase no longer accepts is marked so
 *   {@link isSessionRefusedError} recognises it
 */
async function getSupabaseForSession(
  authSession: AuthSession,
  { clientIp }: SupabaseForSessionOptions = {}
): Promise<{
  client: ReturnType<typeof getSupabaseClient>;
  session: SupabaseAuthSession;
}> {
  if (isBrowser)
    throw new ShelfError({
      cause: null,
      message:
        "getSupabaseForSession is not available in browser and should NOT be used in insecure environments",
      label: "Dev error",
    });

  const client = createClient(
    SUPABASE_URL,
    SUPABASE_SECRET_KEY || SUPABASE_SERVICE_ROLE,
    {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
      global: { headers: visitorIpHeaders(clientIp) },
    }
  );

  const { data, error } = await client.auth.setSession({
    access_token: authSession.accessToken,
    refresh_token: authSession.refreshToken,
  });

  if (error || !data.session) {
    throw sessionNotRestored(error, authSession.userId);
  }

  // A user-scoped call refreshes the session by itself once the access token
  // is this close to expiring. Refreshing here first means the tokens never
  // rotate behind the session this function hands back.
  const expiresAt = data.session.expires_at;
  const expiresSoon =
    typeof expiresAt === "number" &&
    expiresAt * 1000 - Date.now() < SESSION_REFRESH_MARGIN_MS;
  if (!expiresSoon) {
    return { client, session: data.session };
  }

  // `getSession` does that refresh once. `refreshSession` would refresh
  // twice: it loads the session first, which already refreshes it.
  const refreshed = await client.auth.getSession();
  if (refreshed.error || !refreshed.data.session) {
    throw sessionNotRestored(refreshed.error, authSession.userId);
  }
  return { client, session: refreshed.data.session };
}

export {
  getSupabaseAdmin,
  getSupabaseForSession,
  isSessionRefusedError,
  SESSION_REFUSED_REASON,
  supabaseClient,
  visitorIpHeaders,
};
