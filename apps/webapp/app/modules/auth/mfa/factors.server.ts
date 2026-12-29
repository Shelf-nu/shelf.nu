/**
 * Supabase MFA service
 *
 * The one module that calls Supabase Auth's MFA API: list, enroll, verify and
 * remove authenticator-app (TOTP) factors. Nothing else in the app calls
 * `auth.mfa.*` or `auth.admin.mfa.*`.
 *
 * Two kinds of client are used:
 * - the admin client (`getSupabaseAdmin`) for reads by user id and for the
 *   full reset (`removeAllFactors`), which need no session of the user;
 * - a session-carrying client (`getSupabaseForSession`) for enroll, verify and
 *   unenroll, including discarding abandoned enrollments. `auth.mfa.*` reads the access token from the client's own stored
 *   session, so a global `Authorization` header is not enough: the user's
 *   session has to be restored on a per-request client.
 *
 * Restoring a session can refresh it when its access token has expired, which
 * rotates both tokens. Every function that restores a session therefore hands
 * back the session the caller must store from then on, and a successful code
 * check always returns the new token pair Supabase issues for the `aal2`
 * session (the old refresh token stops working).
 *
 * Every user-scoped call forwards the visitor IP, so Supabase's per-IP limits
 * count the visitor and not this server.
 *
 * @see {@link file://./../../../integrations/supabase/client.ts}
 * @see {@link file://./assurance.server.ts} for how a session's strength is read
 */
import type { Factor } from "@supabase/supabase-js";
import { isAuthApiError, isAuthError } from "@supabase/supabase-js";
import QRCode from "qrcode-generator";
import type { AuthSession } from "@server/session";
import {
  getSupabaseAdmin,
  getSupabaseForSession,
} from "~/integrations/supabase/client";
import type { SupabaseAuthSession } from "~/integrations/supabase/types";
import type { AdditionalData, ErrorLabel } from "~/utils/error";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { mapAuthSession } from "../mappers.server";
import { endAllSessionsForUser } from "../service.server";

const label: ErrorLabel = "Auth";

/**
 * Supabase error codes that mean "this code is not accepted": a wrong code, or
 * a challenge that expired before the code arrived. Both are the visitor's
 * mistake and are answered as a wrong code; anything else is a failure.
 */
const REJECTED_CODE_ERRORS = new Set([
  "mfa_verification_failed",
  "mfa_challenge_expired",
]);

/**
 * Pixels per QR module and blank modules around the code. The quiet zone is
 * part of the image, so a scanner that reads the image alone still finds the
 * code.
 */
const QR_CELL_SIZE = 6;
const QR_QUIET_ZONE_MODULES = 4;

/**
 * Draws the enrollment QR code as a raster image.
 *
 * why: a pixel image with its own quiet zone is what in-page scanners of
 * password managers and screenshots read reliably. The SVG that Supabase
 * returns is not used for that reason.
 *
 * @param uri - The `otpauth://` URI of the new factor
 * @returns A `data:image/gif` URL of the QR code
 */
function qrCodeImageFor(uri: string): string {
  const code = QRCode(0, "M");
  code.addData(uri);
  code.make();
  return code.createDataURL(QR_CELL_SIZE, QR_CELL_SIZE * QR_QUIET_ZONE_MODULES);
}

/** A verified authenticator-app factor, as the app shows it. */
export type MfaFactor = {
  /** Supabase factor id */
  id: string;
  /** The name the user gave the authenticator, if any */
  friendlyName: string | null;
  /** When the factor was enrolled (ISO 8601) */
  createdAt: string;
};

/** The visitor IP option every user-scoped call takes. */
type ClientIpOption = {
  /** The visitor's IP, from `getClientIpFromHeaders` */
  clientIp?: string | null;
};

/**
 * The option of the user-scoped calls for keeping the session they restore.
 *
 * Restoring a session can refresh it, which spends the stored refresh token.
 * A call that then fails, or a check that rejects the code, returns no
 * session, so the refreshed one reaches the caller only through this callback. A caller that stores the
 * session in a cookie must pass it, or a mistyped code can leave the cookie
 * holding a spent refresh token.
 */
type SessionRestoredOption = {
  /** Called with the session the client holds, before any code is checked */
  onSessionRestored?: (authSession: AuthSession) => void;
};

/**
 * Wraps a Supabase failure in a `ShelfError`. A rate-limit answer (HTTP 429)
 * is expected under load and is not sent to Sentry.
 *
 * @param cause - What Supabase returned or threw
 * @param message - The message shown to the user
 * @param additionalData - Context for the logs
 * @returns The error to throw
 */
function mfaError(
  cause: unknown,
  message: string,
  additionalData: AdditionalData
) {
  const isRateLimitError =
    isAuthApiError(cause) &&
    (cause.status === 429 || cause.code === "over_request_rate_limit");

  return new ShelfError({
    cause,
    message,
    additionalData,
    label,
    shouldBeCaptured: !isRateLimitError,
  });
}

/**
 * Restores the user's session on a per-request client and maps the session it
 * holds (the input one, or a refreshed one) to the shape the cookie stores.
 *
 * @param authSession - The user's current session
 * @param clientIp - The visitor's IP
 * @returns The client and the session the caller must store from now on
 * @throws {ShelfError} If Supabase refuses the session
 */
async function openSession(authSession: AuthSession, clientIp?: string | null) {
  const { client, session } = await getSupabaseForSession(authSession, {
    clientIp,
  });
  return { client, authSession: mapAuthSession(session) };
}

/**
 * Reads the session a client holds right now. A user-scoped call refreshes
 * the session by itself when the access token comes close to expiring, so the
 * session the client was restored with may no longer be the one to store.
 *
 * @param client - The client the calls were made on
 * @param fallback - The session it was restored with, used when the read fails
 * @returns The session the caller must store from now on
 */
async function currentSessionOf(
  client: SessionClient,
  fallback: AuthSession
): Promise<AuthSession> {
  try {
    const { data } = await client.auth.getSession();
    return data.session ? mapAuthSession(data.session) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Confirms that Supabase still accepts a session, refreshing it when it is
 * about to expire.
 *
 * @param args.authSession - The session to check
 * @param args.clientIp - The visitor's IP
 * @returns The session the caller must store from now on
 * @throws {ShelfError} If Supabase refuses the session (see
 *   `isSessionRefusedError`) or cannot be reached
 */
export async function restoreSession({
  authSession,
  clientIp,
}: { authSession: AuthSession } & ClientIpOption): Promise<AuthSession> {
  const restored = await openSession(authSession, clientIp);
  return restored.authSession;
}

/**
 * Lists every factor of a user, whatever its type or status.
 *
 * @param userId - The user's id (Shelf and Supabase Auth share it)
 * @returns The factors as Supabase returns them
 * @throws {ShelfError} If Supabase fails
 */
async function listAllFactors(userId: string): Promise<Factor[]> {
  try {
    const { data, error } = await getSupabaseAdmin().auth.admin.mfa.listFactors(
      { userId }
    );
    if (error) throw error;
    return data.factors;
  } catch (cause) {
    throw mfaError(
      cause,
      "Something went wrong while loading your two-factor authentication settings. Please try again.",
      { userId }
    );
  }
}

/**
 * Deletes factors of a user through the admin API.
 *
 * @param userId - The user the factors belong to
 * @param factorIds - The factors to delete
 * @throws {ShelfError} If a deletion fails
 */
async function deleteFactors(userId: string, factorIds: string[]) {
  const admin = getSupabaseAdmin();
  for (const id of factorIds) {
    try {
      const { error } = await admin.auth.admin.mfa.deleteFactor({
        id,
        userId,
      });
      if (error) throw error;
    } catch (cause) {
      throw mfaError(
        cause,
        "Something went wrong while removing an authenticator. Please try again.",
        { userId, factorId: id }
      );
    }
  }
}

/**
 * Lists a user's verified authenticator-app factors. Unverified factors
 * (abandoned enrollments) and other factor types are left out.
 *
 * @param userId - The user's id
 * @returns The verified TOTP factors
 * @throws {ShelfError} If Supabase fails
 */
export async function listVerifiedFactors(
  userId: string
): Promise<MfaFactor[]> {
  const factors = await listAllFactors(userId);
  return factors
    .filter(
      (factor) => factor.factor_type === "totp" && factor.status === "verified"
    )
    .map((factor) => ({
      id: factor.id,
      friendlyName: factor.friendly_name ?? null,
      createdAt: factor.created_at,
    }));
}

/**
 * Whether a user has at least one verified authenticator app, which means
 * their sign-ins need a second step.
 *
 * @param userId - The user's id
 * @returns `true` when a verified TOTP factor exists
 * @throws {ShelfError} If Supabase fails
 */
export async function hasVerifiedFactor(userId: string): Promise<boolean> {
  const factors = await listVerifiedFactors(userId);
  return factors.length > 0;
}

/** The session-carrying client `getSupabaseForSession` builds. */
type SessionClient = Awaited<
  ReturnType<typeof getSupabaseForSession>
>["client"];

/**
 * Unenrolls the session user's unverified TOTP factors. Removing an unverified
 * factor needs no `aal2` session, and it ends no session.
 *
 * @param client - A client holding the user's session
 * @throws The Supabase error, for the caller to wrap
 */
async function discardAbandonedEnrollments(client: SessionClient) {
  const { data, error } = await client.auth.mfa.listFactors();
  if (error) throw error;

  const abandoned = data.all.filter(
    (factor) => factor.factor_type === "totp" && factor.status === "unverified"
  );
  for (const factor of abandoned) {
    const { error: unenrollError } = await client.auth.mfa.unenroll({
      factorId: factor.id,
    });
    if (unenrollError) throw unenrollError;
  }
}

/** The account name authenticator apps show next to the codes. */
const TOTP_ISSUER = "Shelf";

/**
 * Starts adding an authenticator app. The user's abandoned enrollments
 * (unverified TOTP factors) are discarded first, through the user's own
 * session, because an unverified factor keeps its friendly name taken.
 *
 * Adding a second factor needs an `aal2` session; Supabase refuses otherwise.
 *
 * @param args.authSession - The user's current session
 * @param args.friendlyName - The name the user gives the authenticator
 * @param args.clientIp - The visitor's IP
 * @param args.onSessionRestored - See {@link SessionRestoredOption}; it is
 *   how the restored session reaches the caller when the enrollment fails
 * @returns The new (unverified) factor id, the QR code as an image `data:` URL, the
 *   secret for manual entry, and the session the caller must store
 * @throws {ShelfError} If Supabase refuses the session or the enrollment
 */
export async function startEnrollment({
  authSession,
  friendlyName,
  clientIp,
  onSessionRestored,
}: {
  authSession: AuthSession;
  friendlyName: string;
} & ClientIpOption &
  SessionRestoredOption): Promise<{
  factorId: string;
  qrCodeImage: string;
  secret: string;
  authSession: AuthSession;
}> {
  const session = await openSession(authSession, clientIp);
  onSessionRestored?.(session.authSession);

  try {
    await discardAbandonedEnrollments(session.client);

    const { data, error } = await session.client.auth.mfa.enroll({
      factorType: "totp",
      friendlyName,
      // The name the authenticator app shows for the entry. Without it
      // Supabase uses the site's host, which reads as an address.
      issuer: TOTP_ISSUER,
    });
    if (error) throw error;

    return {
      factorId: data.id,
      qrCodeImage: qrCodeImageFor(data.totp.uri),
      secret: data.totp.secret,
      authSession: await currentSessionOf(session.client, session.authSession),
    };
  } catch (cause) {
    onSessionRestored?.(
      await currentSessionOf(session.client, session.authSession)
    );
    throw mfaError(
      cause,
      "Something went wrong while adding the authenticator. Please try again.",
      { userId: authSession.userId }
    );
  }
}

/**
 * Checks a code on a client that already holds the user's session.
 *
 * @param client - The session-carrying client
 * @param factorId - The factor the code belongs to
 * @param code - The 6-digit code
 * @param userId - For the logs
 * @returns The new `aal2` session, or `null` for a wrong or expired code
 * @throws {ShelfError} For any other failure
 */
async function verifyOnClient(
  client: SessionClient,
  factorId: string,
  code: string,
  userId: string
): Promise<AuthSession | null> {
  try {
    const { data, error } = await client.auth.mfa.challengeAndVerify({
      factorId,
      code,
    });
    if (error) throw error;

    // The verify response carries `expires_in` but no `expires_at`; the
    // cookie needs the absolute time to know when to refresh.
    const session: SupabaseAuthSession = {
      ...data,
      expires_at: Math.round(Date.now() / 1000) + data.expires_in,
    };
    return mapAuthSession(session);
  } catch (cause) {
    if (
      isAuthError(cause) &&
      cause.code &&
      REJECTED_CODE_ERRORS.has(cause.code)
    ) {
      return null;
    }
    if (cause instanceof ShelfError) throw cause;
    throw mfaError(
      cause,
      "Something went wrong while checking your code. Please try again.",
      { userId, factorId }
    );
  }
}

/**
 * Checks a code against one factor. On success Supabase upgrades the session
 * to `aal2` and issues a new token pair; the old refresh token stops working,
 * so the returned session must replace the stored one in the same request.
 *
 * Also used to finish an enrollment: the first right code verifies the factor.
 *
 * @param args.authSession - The user's current session
 * @param args.factorId - The factor the code belongs to
 * @param args.code - The 6-digit code
 * @param args.clientIp - The visitor's IP
 * @param args.onSessionRestored - See {@link SessionRestoredOption}
 * @returns The new session, or `null` for a wrong or expired code
 * @throws {ShelfError} For any other failure
 */
export async function verifyFactorCode({
  authSession,
  factorId,
  code,
  clientIp,
  onSessionRestored,
}: {
  authSession: AuthSession;
  factorId: string;
  code: string;
} & ClientIpOption &
  SessionRestoredOption): Promise<AuthSession | null> {
  const restored = await openSession(authSession, clientIp);
  onSessionRestored?.(restored.authSession);
  try {
    const verified = await verifyOnClient(
      restored.client,
      factorId,
      code,
      authSession.userId
    );
    if (!verified) {
      onSessionRestored?.(
        await currentSessionOf(restored.client, restored.authSession)
      );
    }
    return verified;
  } catch (cause) {
    onSessionRestored?.(
      await currentSessionOf(restored.client, restored.authSession)
    );
    throw cause;
  }
}

/**
 * Checks a code against each of the user's verified factors in turn, for the
 * sign-in step where the user does not say which authenticator they used.
 *
 * One client is used for every attempt: restoring the session again could
 * refresh it a second time with a refresh token that is already spent.
 *
 * @param args.authSession - The user's current session; its user's factors
 *   are tried
 * @param args.code - The 6-digit code
 * @param args.clientIp - The visitor's IP
 * @param args.onSessionRestored - See {@link SessionRestoredOption}
 * @returns The new session from the first factor that accepts the code, or
 *   `null` when none does (or the user has no verified factor). A failure
 *   after another factor already rejected the code is also `null`.
 * @throws {ShelfError} For a failure before any factor answered the code
 */
export async function verifyAnyFactorCode({
  authSession,
  code,
  clientIp,
  onSessionRestored,
}: {
  authSession: AuthSession;
  code: string;
} & ClientIpOption &
  SessionRestoredOption): Promise<AuthSession | null> {
  const { userId } = authSession;
  const factors = await listVerifiedFactors(userId);
  if (factors.length === 0) return null;

  const { client, authSession: restored } = await openSession(
    authSession,
    clientIp
  );
  onSessionRestored?.(restored);
  /** A factor has answered the code with a rejection. */
  let rejected = false;
  try {
    for (const factor of factors) {
      const verified = await verifyOnClient(client, factor.id, code, userId);
      if (verified) return verified;
      rejected = true;
    }
  } catch (cause) {
    onSessionRestored?.(await currentSessionOf(client, restored));
    // Once one factor has rejected the code, the caller has learned
    // something about it, so the check counts as answered whatever happens
    // to the factors after it. Throwing here would let the caller give the
    // attempt back and guess again for free.
    if (rejected) return null;
    throw cause;
  }
  onSessionRestored?.(await currentSessionOf(client, restored));
  return null;
}

/**
 * Removes one of the user's own authenticators through their session.
 * Supabase requires an `aal2` session to remove a verified factor.
 *
 * @param args.authSession - The user's current session
 * @param args.factorId - The factor to remove
 * @param args.clientIp - The visitor's IP
 * @param args.onSessionRestored - See {@link SessionRestoredOption}; it is
 *   how the restored session reaches the caller when the removal fails
 * @returns The session the caller must store from now on
 * @throws {ShelfError} If Supabase refuses the session or the removal
 */
export async function removeFactor({
  authSession,
  factorId,
  clientIp,
  onSessionRestored,
}: {
  authSession: AuthSession;
  factorId: string;
} & ClientIpOption &
  SessionRestoredOption): Promise<AuthSession> {
  const session = await openSession(authSession, clientIp);
  onSessionRestored?.(session.authSession);

  try {
    const { error } = await session.client.auth.mfa.unenroll({ factorId });
    if (error) throw error;
    return await currentSessionOf(session.client, session.authSession);
  } catch (cause) {
    onSessionRestored?.(
      await currentSessionOf(session.client, session.authSession)
    );
    throw mfaError(
      cause,
      "Something went wrong while removing the authenticator. Please try again.",
      { userId: authSession.userId, factorId }
    );
  }
}

/**
 * Removes every factor of a user, verified or not, through the admin API, and
 * then ends every session of the user on every device. Used for a backup-code
 * sign-in and for a staff reset.
 *
 * Sessions are ended even when listing or deleting the factors fails partway:
 * a factor that is still there may be the one an attacker holds, so no
 * session that passed it may survive. The removal failure is then thrown (a
 * failure to end the sessions is logged, so the removal failure is the one the
 * caller sees). When the removal succeeds, a failure to end the sessions is
 * thrown.
 *
 * @param userId - The user whose factors are removed
 * @throws {ShelfError} If a factor could not be listed or removed, or the
 *   sessions could not be ended
 */
export async function removeAllFactors(userId: string): Promise<void> {
  let removalFailure: unknown = null;
  try {
    const factors = await listAllFactors(userId);
    await deleteFactors(
      userId,
      factors.map((factor) => factor.id)
    );
  } catch (cause) {
    removalFailure = cause;
  }

  try {
    await endAllSessionsForUser(userId);
  } catch (cause) {
    if (!removalFailure) throw cause;
    Logger.error(cause);
  }

  if (removalFailure) throw removalFailure;
}
