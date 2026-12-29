/**
 * The shared last step of every web sign-in.
 *
 * After the first factor (password, email code, SSO, invite) the route hands
 * the session Supabase issued to `completeSignIn`. A sign-in that is strong
 * enough on its own becomes the full session. One that still owes an
 * authenticator code is parked in the pending slot, which grants no access,
 * and the visitor is sent to `/mfa-challenge`.
 *
 * @see {@link file://./assurance.server.ts} for what "strong enough" means
 * @see {@link file://./../../../routes/_auth+/mfa-challenge.tsx}
 */
import type { AppLoadContext } from "react-router";
import type { AuthSession } from "@server/session";
import { isSignInStrongEnough } from "./assurance.server";
import { hasVerifiedFactor } from "./factors.server";

/** Where the code step of sign-in lives. */
export const MFA_CHALLENGE_PATH = "/mfa-challenge";

/** What the calling route does next. */
export type CompleteSignInResult = {
  /** The path to redirect to. */
  destination: string;
  /** `true` when the sign-in still owes an authenticator code. */
  pending: boolean;
};

/**
 * Finishes a sign-in: stores the full session, or parks the sign-in until
 * the authenticator code is entered.
 *
 * A token that already passes as if the user had an authenticator (a SAML
 * sign-in, or an `aal2` session) is strong whatever the user's factors are,
 * so the factor lookup is skipped for it. Otherwise the user's factors are
 * looked up; if that lookup fails the error propagates and no session of
 * either kind is set, so an outage never lets a sign-in skip its code.
 * Parking a sign-in also ends any full session the browser already holds.
 *
 * @param args.context - The request's load context
 * @param args.authSession - The session Supabase issued to the server for this sign-in
 * @param args.redirectTo - Where the visitor goes once fully signed in; the
 *   caller is responsible for making it safe
 * @returns The destination and whether the sign-in is pending
 * @throws {ShelfError} If the factor lookup fails
 */
export async function completeSignIn({
  context,
  authSession,
  redirectTo,
}: {
  context: AppLoadContext;
  authSession: AuthSession;
  redirectTo: string;
}): Promise<CompleteSignInResult> {
  const { accessToken } = authSession;

  const strongWithoutLookup = isSignInStrongEnough({
    accessToken,
    hasVerifiedFactor: true,
  });

  const strongEnough =
    strongWithoutLookup ||
    isSignInStrongEnough({
      accessToken,
      hasVerifiedFactor: await hasVerifiedFactor(authSession.userId),
    });

  if (strongEnough) {
    context.setSession(authSession);
    return { destination: redirectTo, pending: false };
  }

  // A browser holds one identity at a time: a full session already in the
  // cookie (perhaps another user's) is dropped before this sign-in is parked.
  // `destroySession` clears both slots, so it runs before the pending slot is
  // written.
  context.destroySession();
  context.setPendingSession({
    auth: authSession,
    redirectTo,
    createdAt: Date.now(),
  });
  return { destination: MFA_CHALLENGE_PATH, pending: true };
}
