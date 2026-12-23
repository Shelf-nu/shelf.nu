import { createCookieSessionStorage } from "react-router";
import { env } from "~/utils/env";
import { ShelfError } from "~/utils/error";
import { createEncryptedCookie } from "./session-cookie";

export type AuthSession = {
  accessToken: string;
  refreshToken: string;
  userId: string;
  email: string;
  expiresIn: number;
  expiresAt: number;
};

export const authSessionKey = "auth";

/** Cookie-session key of the slot holding a sign-in that still owes its authenticator code. */
export const pendingAuthSessionKey = "pendingAuth";

/**
 * A sign-in that passed the first factor but not the authenticator code.
 * It grants no access: `protect()`, `isAuthenticated` and `getSession()` never read it.
 */
export type PendingAuthSession = {
  /** The tokens Supabase issued after the first factor. */
  auth: AuthSession;
  /** Where to send the member once the code is accepted. */
  redirectTo: string;
  /** Creation time in milliseconds since the epoch. */
  createdAt: number;
};

/** Cookie-session key of the slot holding the emailed code for a first authenticator. */
export const mfaSetupCodeSessionKey = "mfaSetupCode";

/**
 * The emailed code a signed-in user must enter before adding a first
 * authenticator. Only a keyed hash of the code is kept; the code itself
 * exists in the email alone.
 */
export type MfaSetupCodeSlot = {
  /** Keyed hash of the code, bound to the user it was sent to. */
  hash: string;
  /** When the code stops working, in milliseconds since the epoch. */
  expiresAt: number;
  /** When the code was sent, in milliseconds since the epoch. */
  sentAt: number;
};

/**
 * Cookie-session key of the factor the user is adding: set when Shelf starts
 * an enrollment, required to confirm it. A factor created anywhere else (for
 * example straight through the Supabase API) cannot be confirmed through
 * Shelf.
 */
export const mfaEnrollmentSessionKey = "mfaEnrollingFactor";

/** How long a pending sign-in stays valid: 10 minutes after creation. */
export const PENDING_AUTH_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * Context flag `protect` sets once it has checked the request's session with
 * the auth server. Only a private page's request carries it: `protect` lets a
 * public page through without that check, so on a public page a session in
 * the cookie may already have been ended elsewhere. Middleware that acts on
 * the signed-in person reads this flag, not the bare cookie.
 */
export const SESSION_VALIDATED_KEY = "shelf.sessionValidated";

export type SessionData = {
  [authSessionKey]: AuthSession;
  [pendingAuthSessionKey]: PendingAuthSession;
};

/**
 * Whether a pending sign-in is still inside its validity window.
 *
 * @param pending - The pending slot contents
 * @param now - Current time in ms (injectable for tests)
 * @returns `true` while younger than `PENDING_AUTH_MAX_AGE_MS`
 */
export function isPendingAuthFresh(
  pending: PendingAuthSession,
  now: number = Date.now()
): boolean {
  return now - pending.createdAt < PENDING_AUTH_MAX_AGE_MS;
}

/** The slice of a cookie session the auth context needs. */
type SessionSlots = {
  has(key: string): boolean;
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  unset(key: string): void;
};

/**
 * Builds the session-related members of the load context from a cookie session.
 * `isAuthenticated` and `getSession` read only the `auth` slot; the pending slot
 * is reachable solely through the pending-session methods.
 *
 * @param session - The request's cookie session
 * @returns The auth and pending-auth members of the load context
 */
export function buildSessionContext(session: SessionSlots) {
  return {
    isAuthenticated: session.has(authSessionKey),
    getSession: (): AuthSession => {
      const auth = session.get(authSessionKey) as AuthSession | undefined;

      if (!auth) {
        throw new ShelfError({
          cause: null,
          message:
            "There is no session here. This should not happen because if you require it, this route should be mark as protected and catch by the protect middleware.",
          status: 403,
          label: "Dev error",
        });
      }

      return auth;
    },
    /** Stores a full session and drops any pending sign-in. */
    setSession: (auth: AuthSession) => {
      session.set(authSessionKey, auth);
      session.unset(pendingAuthSessionKey);
    },
    /** Signs out and drops any pending sign-in and any two-factor setup state. */
    destroySession: () => {
      session.unset(authSessionKey);
      session.unset(pendingAuthSessionKey);
      session.unset(mfaSetupCodeSessionKey);
      session.unset(mfaEnrollmentSessionKey);
    },
    /** Remembers the factor Shelf started adding for the user. */
    setEnrollingFactor: (factorId: string) => {
      session.set(mfaEnrollmentSessionKey, factorId);
    },
    /** The factor Shelf started adding in this session, or `null`. */
    getEnrollingFactor: (): string | null => {
      const factorId = session.get(mfaEnrollmentSessionKey);
      return typeof factorId === "string" ? factorId : null;
    },
    /** Forgets the factor being added. */
    clearEnrollingFactor: () => {
      session.unset(mfaEnrollmentSessionKey);
    },
    /** Remembers the emailed code for a first authenticator. */
    setMfaSetupCode: (slot: MfaSetupCodeSlot) => {
      session.set(mfaSetupCodeSessionKey, slot);
    },
    /** The remembered emailed code, or `null`. Expiry is the reader's check. */
    getMfaSetupCode: (): MfaSetupCodeSlot | null =>
      (session.get(mfaSetupCodeSessionKey) as MfaSetupCodeSlot | undefined) ??
      null,
    /** Forgets the emailed code. */
    clearMfaSetupCode: () => {
      session.unset(mfaSetupCodeSessionKey);
    },
    setPendingSession: (pending: PendingAuthSession) => {
      session.set(pendingAuthSessionKey, pending);
    },
    /** Returns the pending sign-in, or `null` (clearing the slot) when absent or stale. */
    getPendingSession: (): PendingAuthSession | null => {
      const pending = session.get(pendingAuthSessionKey) as
        | PendingAuthSession
        | undefined;
      if (!pending) return null;
      if (!isPendingAuthFresh(pending)) {
        session.unset(pendingAuthSessionKey);
        return null;
      }
      return pending;
    },
    clearPendingSession: () => {
      session.unset(pendingAuthSessionKey);
    },
  };
}

export type FlashData = { errorMessage: string };

/**
 * Creates the session storage. The session lives in one cookie whose value is
 * encrypted, because it holds the user's Supabase tokens.
 *
 * @returns The cookie session storage
 * @see {@link file://./session-cookie.ts}
 */
export function createSessionStorage() {
  return createCookieSessionStorage({
    cookie: createEncryptedCookie("__authSession", {
      httpOnly: true,
      path: "/",
      sameSite: "lax",
      secret: env.SESSION_SECRET,
      secure: env.NODE_ENV === "production",
    }),
  });
}
