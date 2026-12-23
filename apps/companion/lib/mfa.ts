/**
 * The app's second sign-in step (two-factor authentication).
 *
 * A person who set up an authenticator app on the web signs in here with
 * their password, and Supabase then holds a password-only session for them.
 * The server refuses that session on every mobile API route until a 6-digit
 * code from the authenticator raises it, so the app shows the code screen
 * (`app/(auth)/mfa.tsx`) before any tab.
 *
 * The app learns that a code is owed from its own Supabase session
 * ({@link needsMfaCode}), never from an API error body: most mobile routes
 * answer a refusal with a message only. The server stays the gate; this module
 * only decides what to show, so a lookup that fails answers "unknown" and the
 * auth context decides what that means for the screen.
 *
 * Authenticators are added and removed on the web only. The app checks codes
 * and nothing more.
 *
 * @see {@link file://./auth-context.tsx} holds the "code still owed" state
 * @see {@link file://../app/(auth)/mfa.tsx} the code screen
 * @see apps/webapp/app/modules/auth/mfa/assurance.server.ts the server's rule
 */
import { getSupabase } from "./supabase";

/** The shortest time between two re-checks set off by refused requests. */
export const SECOND_STEP_RECHECK_GAP_MS = 15_000;

/** A code is exactly six digits, after trimming. */
const MFA_CODE_PATTERN = /^\d{6}$/;

/** Shown when the typed code is not six digits. */
export const MFA_CODE_FORMAT_ERROR =
  "Enter the 6-digit code from your authenticator app.";

/** Shown when no authenticator accepts the code. */
export const MFA_WRONG_CODE_ERROR = "That code is not correct. Try again.";

/** Shown when Supabase rate-limits the attempts. */
export const MFA_RATE_LIMIT_ERROR =
  "Too many attempts. Wait a minute and try again.";

/** Shown for every other failure: network, server, no authenticator found. */
export const MFA_VERIFY_FAILED_ERROR =
  "Could not verify the code. Check your connection and try again.";

/** Supabase's error code for a TOTP code that does not match. */
const WRONG_CODE_ERROR_CODE = "mfa_verification_failed";

/** Supabase's error code for too many requests. */
const RATE_LIMIT_ERROR_CODE = "over_request_rate_limit";

/** The parts of a supabase-js auth error this module reads. */
type AuthErrorLike = { status?: number; code?: string };

/** The parts of a Supabase session this module reads. */
type SessionLike = { user: { is_sso_user?: boolean } };

/**
 * The answer to "does this session owe the code": yes, no, or the lookup
 * failed and could not tell.
 */
export type MfaCodeAnswer = "owed" | "not-owed" | "unknown";

/** Options for {@link needsMfaCode}. */
type NeedsMfaCodeOptions = {
  /**
   * Ask the server for the person's authenticators instead of reading the
   * copy stored with the session. The stored copy is as old as the last
   * sign-in or token refresh, so it can miss an authenticator added on the
   * web since; a fresh lookup costs one network call.
   */
  fresh?: boolean;
};

/**
 * Whether the signed-in session still owes the code from an authenticator:
 * Supabase reports a password-only session (`aal1`) for a person who has a
 * verified authenticator (`aal2` reachable).
 *
 * Never throws. An error from Supabase answers `"unknown"`, so the caller can
 * tell a failed lookup from a session that owes nothing. The server refuses a
 * session that owes a code anyway.
 *
 * @param options - `fresh` to ask the server instead of the stored session
 * @returns `"owed"` when the code screen should show, `"not-owed"` when it
 *   should not, `"unknown"` when the lookup failed
 */
export async function needsMfaCode(
  options: NeedsMfaCodeOptions = {}
): Promise<MfaCodeAnswer> {
  try {
    const auth = getSupabase().auth;
    let jwt: string | undefined;
    if (options.fresh) {
      const {
        data: { session },
      } = await auth.getSession();
      if (!session) return "not-owed";
      jwt = session.access_token;
    }

    const { data, error } = await auth.mfa.getAuthenticatorAssuranceLevel(jwt);
    if (error || !data) {
      if (__DEV__) console.warn("[MFA] Assurance level lookup failed:", error);
      return "unknown";
    }
    return data.currentLevel === "aal1" && data.nextLevel === "aal2"
      ? "owed"
      : "not-owed";
  } catch (cause) {
    if (__DEV__) console.warn("[MFA] Assurance level lookup failed:", cause);
    return "unknown";
  }
}

/**
 * Whether this session owes the code, with SSO sessions never asked.
 *
 * SSO users cannot add an authenticator in Shelf, and their identity provider
 * owns their second factor. Supabase marks their accounts `is_sso_user`, so
 * such a session is let through without a lookup.
 *
 * @param session - The session to judge, or `null` when signed out
 * @param options - Passed to {@link needsMfaCode}
 * @returns The answer of {@link needsMfaCode}; `"not-owed"` without a session
 *   and for an SSO session
 */
export async function secondStepOwed(
  session: SessionLike | null,
  options: NeedsMfaCodeOptions = {}
): Promise<MfaCodeAnswer> {
  if (!session) return "not-owed";
  if (session.user.is_sso_user === true) return "not-owed";
  return needsMfaCode(options);
}

/** Whether a supabase-js error is a rate limit. */
function isRateLimited(error: AuthErrorLike): boolean {
  return error.status === 429 || error.code === RATE_LIMIT_ERROR_CODE;
}

/**
 * Whether a supabase-js error says the code does not match. A server too old
 * to send error codes answers a wrong code with a bare 422.
 */
function isWrongCode(error: AuthErrorLike): boolean {
  if (error.code) return error.code === WRONG_CODE_ERROR_CODE;
  return error.status === 422;
}

/**
 * Checks a code against each of the person's verified authenticator apps
 * until one accepts it.
 *
 * On success supabase-js stores the raised (`aal2`) session in place of the
 * password-only one and emits `MFA_CHALLENGE_VERIFIED`, which the auth
 * context follows into the app.
 *
 * Never throws. A rate limit stops at once: trying the next authenticator
 * would only spend more of the limit.
 *
 * @param code - The code as typed; trimmed, and refused unless six digits
 * @returns `{ error: null }` once a code was accepted, otherwise a message to
 *   show the person
 */
export async function verifyMfaCode(
  code: string
): Promise<{ error: string | null }> {
  const trimmed = code.trim();
  if (!MFA_CODE_PATTERN.test(trimmed)) return { error: MFA_CODE_FORMAT_ERROR };

  try {
    const mfa = getSupabase().auth.mfa;
    const { data, error } = await mfa.listFactors();
    const factors = data?.totp ?? [];
    if (error || factors.length === 0) {
      if (__DEV__) console.warn("[MFA] No authenticator to check:", error);
      return { error: MFA_VERIFY_FAILED_ERROR };
    }

    // Wrong only when every authenticator said so; any other failure means
    // the code may be right and the check never reached an answer.
    let everyFailureWasWrongCode = true;
    for (const factor of factors) {
      try {
        const { error: verifyError } = await mfa.challengeAndVerify({
          factorId: factor.id,
          code: trimmed,
        });
        if (!verifyError) return { error: null };
        if (isRateLimited(verifyError)) return { error: MFA_RATE_LIMIT_ERROR };
        if (!isWrongCode(verifyError)) everyFailureWasWrongCode = false;
      } catch (cause) {
        if (__DEV__) console.warn("[MFA] Code check failed:", cause);
        everyFailureWasWrongCode = false;
      }
    }
    return {
      error: everyFailureWasWrongCode
        ? MFA_WRONG_CODE_ERROR
        : MFA_VERIFY_FAILED_ERROR,
    };
  } catch (cause) {
    if (__DEV__) console.warn("[MFA] Code check failed:", cause);
    return { error: MFA_VERIFY_FAILED_ERROR };
  }
}

/**
 * Folds the re-checks that refused (403) requests ask for into one.
 *
 * A screen often sends several requests at once, and a session the server
 * refuses for a missing code refuses all of them. The first request starts a
 * check. A request while that check runs, or within `gapMs` of its start, does
 * not start another one right away: it is remembered, and one more check runs
 * once the gap has passed. That later check matters, because the reason for a
 * refusal can change inside the gap (an authenticator added on the web just
 * after a check found none).
 *
 * @param args.gapMs - Shortest time between the starts of two checks
 * @param args.run - The check; its result and errors are ignored
 * @param args.now - The clock; `Date.now` by default
 * @param args.setTimer - Schedules the remembered check; `setTimeout` by default
 * @param args.clearTimer - Cancels it; `clearTimeout` by default
 * @returns `request` to ask for a check, and `cancel` to drop a remembered
 *   check and ignore every later request (call it on unmount)
 */
export function createSecondStepRecheck<Timer = ReturnType<typeof setTimeout>>({
  gapMs,
  run,
  now = Date.now,
  setTimer = setTimeout as unknown as (fn: () => void, ms: number) => Timer,
  clearTimer = clearTimeout as unknown as (timer: Timer) => void,
}: {
  gapMs: number;
  run: () => Promise<void>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
}): { request: () => void; cancel: () => void } {
  let running = false;
  let cancelled = false;
  /** A request arrived that no check has answered yet. */
  let pending = false;
  let timer: { id: Timer } | null = null;
  let lastStartedAt = Number.NEGATIVE_INFINITY;

  /** Starts a check now. It answers every request made so far. */
  function start() {
    // A timer scheduled against the previous check would start another one
    // inside this check's gap.
    if (timer) {
      clearTimer(timer.id);
      timer = null;
    }
    running = true;
    pending = false;
    lastStartedAt = now();
    run()
      .catch(() => {})
      .finally(() => {
        running = false;
        if (pending) scheduleNext();
      });
  }

  /** Schedules the one remembered check for the end of the gap. */
  function scheduleNext() {
    if (cancelled || timer) return;
    const wait = Math.max(0, lastStartedAt + gapMs - now());
    timer = {
      id: setTimer(() => {
        timer = null;
        if (cancelled || running || !pending) return;
        start();
      }, wait),
    };
  }

  return {
    request() {
      if (cancelled) return;
      if (running) {
        pending = true;
        return;
      }
      if (now() - lastStartedAt < gapMs) {
        pending = true;
        scheduleNext();
        return;
      }
      start();
    },
    cancel() {
      cancelled = true;
      pending = false;
      if (timer) {
        clearTimer(timer.id);
        timer = null;
      }
    },
  };
}
