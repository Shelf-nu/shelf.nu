/**
 * Sign-in assurance for multi-factor authentication.
 *
 * This is the only place that reads `aal` or `amr` from an access token for MFA
 * purposes. Callers ask `isSignInStrongEnough` instead of inspecting claims.
 *
 * @see {@link file://./../../../utils/sso.server.ts}
 * @see {@link file://./../../api/mobile-auth.server.ts} `requireMobileAuth`, which refuses a
 *   companion session that has not completed the second step
 */
import { ShelfError } from "~/utils/error";

/**
 * The `amr` method GoTrue records for a sign-in completed through a SAML IdP.
 * It is carried by every access token refreshed from that session.
 *
 * Only SAML SSO is supported today. Supporting OIDC SSO means accepting its
 * `amr` method here too, or every OIDC sign-in is refused at the callback.
 */
export const SSO_SAML_AMR_METHOD = "sso/saml";

/** The claims of an access token that decide how strong a sign-in is. */
export type AccessTokenClaims = {
  /** Authenticator assurance level; `aal1` when absent or unreadable. */
  aal: "aal1" | "aal2";
  /** Authentication method names from the `amr` claim. */
  methods: string[];
};

/**
 * Reads the `aal` and `amr` claims from an access token. GoTrue writes `amr`
 * as `{ method, timestamp }` entries or bare strings (custom access token
 * hooks), so both are accepted.
 *
 * SECURITY: the signature is NOT verified. Pass only a token Supabase Auth
 * issued to the server in this same request, or one that `auth.getUser` just
 * accepted. A token taken from a cookie, a header or a form without that
 * check could carry any claims its author wrote.
 *
 * @param accessToken - a JWT issued by GoTrue
 * @returns the claims; `aal1` and no methods when the token cannot be read
 */
export function readAccessTokenClaims(accessToken: string): AccessTokenClaims {
  const unreadable: AccessTokenClaims = { aal: "aal1", methods: [] };
  const [, payloadSegment] = accessToken.split(".");
  if (!payloadSegment) return unreadable;
  try {
    const payload: unknown = JSON.parse(
      Buffer.from(payloadSegment, "base64url").toString("utf8")
    );
    if (!payload || typeof payload !== "object") return unreadable;

    const aal = "aal" in payload && payload.aal === "aal2" ? "aal2" : "aal1";
    const methods =
      "amr" in payload && Array.isArray(payload.amr)
        ? payload.amr.flatMap((entry: unknown) => {
            if (typeof entry === "string") return [entry];
            if (
              entry &&
              typeof entry === "object" &&
              "method" in entry &&
              typeof entry.method === "string"
            ) {
              return [entry.method];
            }
            return [];
          })
        : [];
    return { aal, methods };
  } catch {
    return unreadable;
  }
}

/**
 * Whether a session may be used as a full sign-in. A SAML session always
 * passes (SSO users are never asked for MFA); otherwise a user with a verified
 * factor needs an `aal2` session, and a user without one passes at `aal1`.
 *
 * SECURITY: see `readAccessTokenClaims`, the token signature is not verified.
 *
 * @param args.accessToken - a token Supabase issued to the server or that `auth.getUser` accepted
 * @param args.hasVerifiedFactor - whether the user has a verified authenticator
 * @returns true when the sign-in is strong enough
 */
export function isSignInStrongEnough({
  accessToken,
  hasVerifiedFactor,
}: {
  accessToken: string;
  hasVerifiedFactor: boolean;
}): boolean {
  const { aal, methods } = readAccessTokenClaims(accessToken);
  if (methods.includes(SSO_SAML_AMR_METHOD)) return true;
  if (!hasVerifiedFactor) return true;
  return aal === "aal2";
}

/**
 * The wire value of the reason a companion session is refused for a missing
 * second step, carried on the error's `additionalData`. It must not change once
 * released.
 */
export const MFA_REQUIRED_REASON = "mfa_required";

/** What a companion build is told when its session lacks the second step. */
export const MFA_REQUIRED_MESSAGE =
  "Update the Shelf app to sign in with two-factor authentication.";

/**
 * Builds the refusal for a mobile API request whose session belongs to a user
 * with an authenticator but has not completed the second step (`aal1`).
 *
 * Status 403, because companion builds that predate two-factor sign-in handle
 * a 403 as "signed in, but refused": they show the server's message as the
 * screen's error and keep the session. After a refusal they re-read
 * `/api/mobile/me` quietly and throttled, which answers with the same refusal.
 * Some released builds also do that re-read when `/me` itself is refused, so it
 * repeats about every 15 seconds while the app is open: bounded, and without
 * signing out. A 401 is wrong here: those
 * builds replace its message with "Session expired. Please sign in again.",
 * and signing in again with the password yields the same `aal1` session, so
 * the person is sent round in a loop without ever learning why. Other 4xx
 * statuses would also show the message, but 403 is the status the
 * single-sign-on refusal already uses on this path, so every build is known to
 * show it.
 *
 * Sessions are left alone, unlike the single-sign-on refusal: the person is
 * legitimate and only owes a code.
 *
 * @returns a 403 `ShelfError` with `reason: "mfa_required"`, not captured: an
 *   expected refusal, not a fault
 */
export function createMfaRequiredError(): ShelfError {
  return new ShelfError({
    cause: null,
    status: 403,
    title: "Two-factor authentication required",
    message: MFA_REQUIRED_MESSAGE,
    label: "Auth",
    shouldBeCaptured: false,
    additionalData: { reason: MFA_REQUIRED_REASON },
  });
}
