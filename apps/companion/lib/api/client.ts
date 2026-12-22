import {
  getActiveServer,
  getServerVersion,
  subscribeToServerChange,
} from "../server/active-server";
import { onAfterSessionEnd } from "../server/session-end";
import { createAccountGeneration } from "./account-generation";
import { SESSION_CHANGED_ERROR } from "./account-cache";
import { getSupabase, getSupabaseClientUrl } from "../supabase";
import { isSessionServerMismatched } from "../server/contract";
import { reportServerMismatch } from "../sentry";
import { postMultipart } from "./multipart-upload";
import { CLIENT_USER_AGENT } from "./user-agent";
import { clientCapabilityHeaders } from "./client-capabilities";
import { chainAbort } from "../latest-request";
import { extractErrorDetails, type ApiErrorDetails } from "./error-details";
import { notifyForbidden, recheckAfterRefusal } from "./forbidden";

export type { ApiErrorDetails };

/**
 * Base URL of the Shelf server the app is currently connected to.
 *
 * Must stay a function, never an exported constant: the app switches servers at
 * runtime, and a captured `const` would keep pointing at whichever server was
 * active at import time. Neither typecheck nor the unit tests can see that
 * mistake — only running the app against a second server would.
 *
 * The Shelf Cloud default, including the `__DEV__` fallback split, lives on
 * `CLOUD_SERVER` in `lib/server/active-server.ts`.
 *
 * @returns The active server's origin, without a trailing slash.
 */
export function getApiBaseUrl(): string {
  return getActiveServer().baseUrl;
}

/**
 * Global auth error listener.
 * Screens can subscribe to be notified when the session expires
 * so they can redirect to the login screen.
 */
type AuthErrorListener = () => void;
const authErrorListeners = new Set<AuthErrorListener>();
export function onAuthError(listener: AuthErrorListener): () => void {
  authErrorListeners.add(listener);
  return () => authErrorListeners.delete(listener);
}
export function notifyAuthError() {
  authErrorListeners.forEach((fn) => fn());
}

/** Default request timeout (20 seconds -- generous for first cold-start request) */
const REQUEST_TIMEOUT_MS = 20_000;

/** Max automatic retries for timeout/network errors */
const MAX_RETRIES = 1;

// ── Session cache ──────────────────────────────────────
// Cache the Supabase session in memory to avoid repeated SecureStore reads.
// Each getSession() call reads encrypted data from disk (2-3 chunks on iOS).
// With dozens of API calls per navigation, this eliminates massive I/O overhead.
const SESSION_CACHE_TTL_MS = 30_000; // 30 seconds
let cachedAccessToken: string | null = null;
let cachedAt = 0;
/** Clears the in-memory access-token cache. */
function resetAccessTokenCache(): void {
  cachedAccessToken = null;
  cachedAt = 0;
}

/**
 * The app's one account-change counter (`./account-generation.ts`), shared by
 * the token cache here, the response cache and the audit scan queue.
 *
 * It follows the CURRENT Supabase client's auth events and re-attaches after
 * every server switch: otherwise it keeps listening to the discarded client.
 * Every auth event, a token refresh included, also clears the cached token.
 *
 * why: this module owns the auth subscription, so it (not active-server.ts)
 * rearms it after a switch. Wiring it as a subscription keeps the dependency
 * one-way (api -> server); importing these functions INTO active-server.ts
 * would create a require cycle, which Metro resolves to `undefined` at
 * module-eval time and surfaces far from the cause.
 */
export const accountGeneration = createAccountGeneration({
  subscribeAuth: (listener) => {
    const {
      data: { subscription },
    } = getSupabase().auth.onAuthStateChange((_event, session) => {
      resetAccessTokenCache();
      listener(session?.user?.id ?? null);
    });
    return () => subscription.unsubscribe();
  },
  onSessionEnd: (task) => {
    onAfterSessionEnd(task);
  },
  onServerChange: (task) => {
    subscribeToServerChange(task);
  },
  currentClient: () => getSupabase(),
});

// A session read that started before the account changed belongs to the
// session that ended: it may neither fill the cache nor be used.
accountGeneration.onChange(resetAccessTokenCache);

/**
 * Refuses the request when the live Supabase client belongs to a different
 * project than the active server.
 *
 * `apiFetch` / `apiUpload` are the single chokepoint every authenticated
 * request passes through, which makes this the one place the core invariant of
 * multi-server support can actually be enforced: the token we are about to send
 * was minted by the server we are about to send it to.
 *
 * Defence in depth: it should never fire, because `setActiveServer` signs out
 * and rebuilds before notifying anyone and sessions are namespaced per Supabase
 * project. Keep it anyway — the invariant is otherwise only believed, not
 * checked, and failing closed turns a silent cross-server credential leak into
 * a clean re-auth.
 *
 * @returns An error result when the request must not proceed, otherwise null.
 */
function guardSessionServerMatch(): { data: null; error: string } | null {
  const active = getActiveServer();
  if (!isSessionServerMismatched(getSupabaseClientUrl(), active.supabaseUrl)) {
    return null;
  }

  // Loud on purpose: this is a bug, not a user condition, and it is invisible
  // from the outside — the user would just see an unexplained sign-out.
  reportServerMismatch(getSupabaseClientUrl(), active.supabaseUrl);
  resetAccessTokenCache();
  notifyAuthError();
  return {
    data: null,
    error: "Session expired. Please sign in again.",
  };
}

/**
 * Returns a valid access token for the ACTIVE server, using cache when
 * possible.
 *
 * Reading a session is slow (`getSession()` reassembles several chunked
 * SecureStore entries), and a server switch can complete in that window. The
 * token then belongs to the server that was active when it was requested, so
 * it is discarded rather than returned, and above all is NOT written to the
 * cache: `setActiveServer` clears the cache as it switches, and writing here
 * afterwards would resurrect the previous server's token for the whole TTL.
 *
 * @returns The token, or `null` when there is no session, or when the active
 *   server or the signed-in account changed while it was being read.
 */
export async function getAccessToken(): Promise<string | null> {
  const read = await readAccessToken();
  return "token" in read ? read.token : null;
}

/**
 * Reads the access token, telling "no session" apart from "the account
 * changed while it was being read".
 *
 * @returns `{ token }` (null when there is no session), or `{ changed: true }`
 *   when the server or the account changed during the read
 */
async function readAccessToken(): Promise<
  { token: string | null } | { changed: true }
> {
  const now = Date.now();
  if (cachedAccessToken && now - cachedAt < SESSION_CACHE_TTL_MS) {
    return { token: cachedAccessToken };
  }
  const versionAtStart = getServerVersion();
  const generationAtStart = accountGeneration.current();
  const {
    data: { session },
    error,
  } = await getSupabase().auth.getSession();

  if (getServerVersion() !== versionAtStart) return { changed: true };
  if (accountGeneration.current() !== generationAtStart) {
    // A read that failed and left no session ended the session itself (a
    // refresh that fails signs out): an expired session. Any other move is a
    // sign-out or another account landing during the read.
    if (!session && error) return { token: null };
    return { changed: true };
  }

  if (session?.access_token) {
    cachedAccessToken = session.access_token;
    cachedAt = now;
    return { token: cachedAccessToken };
  }
  cachedAccessToken = null;
  cachedAt = 0;
  return { token: null };
}

/**
 * Resolves the base URL and token for one authenticated request, proving both
 * belong to the same server.
 *
 * `guardSessionServerMatch` is synchronous and cannot cover the `await` that
 * follows it, and it could not detect a completed switch anyway:
 * `setActiveServer` moves the active record and rebuilds the Supabase client
 * together, so afterwards the guard compares the new server against itself and
 * passes. Capturing the server up front and re-checking the version after the
 * await is what actually closes the window — and returning the CAPTURED base
 * URL keeps the token and the destination from ever disagreeing, which reading
 * live state at send time cannot guarantee.
 *
 * @returns The URL prefix and token to use, or the error result to return.
 */
async function resolveRequestTarget(): Promise<
  | { ok: true; baseUrl: string; accessToken: string }
  | { ok: false; result: { data: null; error: string } }
> {
  const mismatch = guardSessionServerMatch();
  if (mismatch) return { ok: false, result: mismatch };

  const server = getActiveServer();
  const versionAtStart = getServerVersion();

  const read = await readAccessToken();

  // The account changed during the read (another person signed in, or a
  // sign-out landed): not an expired session, so no sign-out prompt.
  if ("changed" in read) {
    return { ok: false, result: { data: null, error: SESSION_CHANGED_ERROR } };
  }
  const accessToken = read.token;

  if (!accessToken || getServerVersion() !== versionAtStart) {
    notifyAuthError();
    return {
      ok: false,
      result: { data: null, error: "Session expired. Please sign in again." },
    };
  }

  return { ok: true, baseUrl: server.baseUrl, accessToken };
}

/**
 * `RequestInit` plus companion-specific knobs. `retry: false` opts a request
 * out of the automatic timeout/network retry — required for non-idempotent
 * mutations (e.g. quantity custody assign/release) where a timed-out-but-
 * landed first request must not be re-sent and double-applied. Reads and
 * idempotent calls keep the default retry behaviour.
 */
export type ApiFetchOptions = RequestInit & { retry?: boolean };

/**
 * Makes an authenticated API call to the Shelf webapp.
 * Automatically attaches the current Supabase session JWT.
 * - Returns structured { data, error } -- never throws.
 * - On HTTP errors carrying the mobile API's `{ error: { … } }` envelope,
 *   `errorDetails` additionally exposes the structured payload (message +
 *   optional machine-readable `reason` / `qrId`) so callers can branch on
 *   contract fields instead of message strings. Absent for transport-level
 *   failures (timeout, network, non-JSON bodies).
 * - On any HTTP error, `status` carries the response status, so a caller can
 *   tell "the server refused" (404 for a route an older server lacks) from
 *   "no answer", where `status` is absent.
 * - `unreadableSuccess` is set when the server answered 2xx with a body that
 *   is not JSON (a server's HTML page for a route it lacks, or a proxy page).
 *   `status` stays absent then: the request may still have done its work.
 * - `notSent` is set when the request was never made: the session failed its
 *   checks before the first attempt (server mismatch, expired session, the
 *   account changed during the token read). A caller can then show `error`
 *   rather than treat the call as one that may have landed.
 * - Detects 401/session-expired and notifies global auth listeners.
 * - Enforces a request timeout to avoid hanging on slow networks.
 * - Its automatic retry never crosses an account change: a retry after the
 *   signed-in account moved returns the session-changed error instead of
 *   resending with the next person's token.
 */
export async function apiFetch<T>(
  path: string,
  options: ApiFetchOptions = {},
  _retryCount = 0,
  /** Account generation of the first attempt; set only by the retry. */
  _generation: number = accountGeneration.current()
): Promise<{
  data: T | null;
  error: string | null;
  errorDetails?: ApiErrorDetails | null;
  status?: number;
  notSent?: true;
  unreadableSuccess?: true;
}> {
  // A retry belongs to the account that made the first attempt.
  if (_retryCount > 0 && accountGeneration.current() !== _generation) {
    return { data: null, error: SESSION_CHANGED_ERROR };
  }

  // Declared outside try so catch block can read it
  let timedOut = false;

  try {
    // Abort controller for timeout. Tagged via `timedOut` so the catch can
    // tell a timeout from a caller abandoning the request.
    const controller = new AbortController();

    // Chained before the first await. Resolving the target can refresh a
    // token, and an abort arriving during that wait would be missed by a
    // listener attached afterwards, leaving the request to finish and answer
    // with data the caller has already moved past.
    chainAbort(controller, options.signal);

    const target = await resolveRequestTarget();
    // Before the first attempt nothing has been sent. On a retry the first
    // attempt was, and may have landed, so the flag stays off.
    if (!target.ok) {
      return _retryCount === 0
        ? { ...target.result, notSent: true }
        : target.result;
    }
    const { accessToken } = target;

    // The caller gave up while the session was read (a report's deadline):
    // nothing has been sent, and nothing may be. Checked here rather than
    // left to `fetch`, so the guarantee does not rest on how each runtime's
    // fetch treats a signal aborted before the call.
    if (controller.signal.aborted) return { data: null, error: null };

    const url = `${target.baseUrl}${path}`;
    if (__DEV__)
      console.log(
        "[API] Fetching:",
        url,
        _retryCount > 0 ? `(retry ${_retryCount})` : ""
      );

    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, REQUEST_TIMEOUT_MS);

    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        // why: scan records and server logs attribute requests to the app
        // ("Shelf app on iPhone") instead of an unparseable default UA.
        // Null on web builds, where User-Agent is browser-controlled.
        ...(CLIENT_USER_AGENT ? { "User-Agent": CLIENT_USER_AGENT } : {}),
        // why: tells the server which newer response and question shapes
        // this build understands; a build without it keeps the older ones.
        ...clientCapabilityHeaders(),
        ...options.headers,
      },
    });
    clearTimeout(timeoutId);

    // Safe JSON parsing — server may return HTML error pages or empty body
    let json: any;
    try {
      const text = await response.text();
      json = text ? JSON.parse(text) : null;
    } catch {
      if (!response.ok) {
        return {
          data: null,
          error: `Server error (${response.status})`,
          status: response.status,
        };
      }
      // No status: callers read a status as "the server answered", and a
      // success with an unreadable body may still have done its work.
      return {
        data: null,
        error: "Invalid response from server",
        unreadableSuccess: true,
      };
    }

    if (!response.ok) {
      // 401 = unauthenticated → session expired, redirect to login
      if (response.status === 401) {
        notifyAuthError();
        return {
          data: null,
          error: "Session expired. Please sign in again.",
          status: response.status,
        };
      }
      const errorDetails = extractErrorDetails(json);
      // 403 = forbidden → user lacks permission, but session is valid
      if (response.status === 403) {
        if (recheckAfterRefusal(path)) notifyForbidden();
        return {
          data: null,
          error:
            json?.error?.message ||
            "You don't have permission to perform this action.",
          errorDetails,
          status: response.status,
        };
      }
      return {
        data: null,
        error: json?.error?.message || `Request failed (${response.status})`,
        errorDetails,
        status: response.status,
      };
    }

    return { data: json as T, error: null };
  } catch (err) {
    // Navigation/cleanup abort — silently return null (not an error)
    if (err instanceof Error && err.name === "AbortError" && !timedOut) {
      if (__DEV__) console.log("[API] Request cancelled (navigation):", path);
      return { data: null, error: null };
    }

    // Auto-retry on timeout or network errors (not on auth/permission
    // errors). Requests sent with `retry: false` are exempt: a timed-out
    // POST may have landed server-side, and re-sending a non-idempotent
    // mutation would double-apply it.
    const isRetryable =
      (err instanceof Error && err.name === "AbortError" && timedOut) ||
      err instanceof TypeError; // TypeError = network failure
    const willRetry =
      isRetryable && options.retry !== false && _retryCount < MAX_RETRIES;

    // why warn, not error, when a retry follows: in development React
    // Native's LogBox promotes every console.error into a full-screen red
    // overlay. A timeout we are about to retry (and usually recover from) is
    // not worth stopping the app for, and on a slow or flaky connection it
    // would block testing while nothing is broken. Reserve the red box for
    // the request that has given up.
    if (__DEV__) {
      const log = willRetry ? console.warn : console.error;
      log("[API] Fetch failed:", path, err);
    }

    if (willRetry) {
      if (__DEV__) console.log("[API] Retrying…", path);
      return apiFetch<T>(path, options, _retryCount + 1, _generation);
    }

    if (err instanceof Error && err.name === "AbortError") {
      return { data: null, error: "Request timed out. Check your connection." };
    }
    return {
      data: null,
      error: err instanceof Error ? err.message : "Network request failed",
    };
  }
}

/**
 * Makes an authenticated multipart upload to the Shelf webapp.
 * Used for image uploads where we send FormData instead of JSON.
 */
export async function apiUpload<T>(
  path: string,
  formData: FormData
): Promise<{ data: T | null; error: string | null }> {
  try {
    const target = await resolveRequestTarget();
    if (!target.ok) return target.result;
    const { accessToken } = target;

    const url = `${target.baseUrl}${path}`;
    if (__DEV__) console.log("[API] Uploading to:", url);

    const response = await postMultipart(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(CLIENT_USER_AGENT ? { "User-Agent": CLIENT_USER_AGENT } : {}),
        ...clientCapabilityHeaders(),
      },
      body: formData,
      // Longer than a regular request: the body is a photo.
      timeoutMs: REQUEST_TIMEOUT_MS * 4,
    });

    // Safe JSON parsing — server may return HTML error pages or empty body
    let json: any;
    try {
      const { text } = response;
      json = text ? JSON.parse(text) : null;
    } catch {
      if (!response.ok) {
        return { data: null, error: `Upload failed (${response.status})` };
      }
      return { data: null, error: "Invalid response from server" };
    }

    if (!response.ok) {
      if (response.status === 401) {
        notifyAuthError();
        return { data: null, error: "Session expired. Please sign in again." };
      }
      if (response.status === 403) {
        if (recheckAfterRefusal(path)) notifyForbidden();
        return {
          data: null,
          error:
            json?.error?.message ||
            "You don't have permission to perform this action.",
        };
      }
      return {
        data: null,
        error: json?.error?.message || `Upload failed (${response.status})`,
      };
    }

    return { data: json as T, error: null };
  } catch (err) {
    if (__DEV__) console.error("[API] Upload error:", err);
    if (err instanceof Error && err.name === "AbortError") {
      return { data: null, error: "Upload timed out. Check your connection." };
    }
    return {
      data: null,
      error: err instanceof Error ? err.message : "Upload failed",
    };
  }
}
