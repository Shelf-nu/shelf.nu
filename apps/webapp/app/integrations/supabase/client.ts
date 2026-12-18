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
import { createClient, isAuthApiError } from "@supabase/supabase-js";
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
 * `setSession` refreshes the session when its access token has expired, which
 * rotates both tokens and kills the old refresh token. The session the client
 * ends up holding is returned so the caller can store it.
 *
 * @param authSession - The user's session from the Shelf session cookie
 * @param options - See {@link SupabaseForSessionOptions}
 * @returns The client, and the Supabase session it holds (the input tokens,
 *   or refreshed ones)
 * @throws {ShelfError} When called in the browser, or when Supabase refuses
 *   the session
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
    throw new ShelfError({
      cause: error,
      message: "Your session could not be restored. Please sign in again.",
      additionalData: { userId: authSession.userId },
      label: "Auth",
      // A revoked or expired session is an expected answer; a Supabase
      // outage is not.
      shouldBeCaptured: !(isAuthApiError(error) && error.status < 500),
    });
  }

  return { client, session: data.session };
}

export {
  getSupabaseAdmin,
  getSupabaseForSession,
  supabaseClient,
  visitorIpHeaders,
};
