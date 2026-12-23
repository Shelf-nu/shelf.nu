// @vitest-environment node
/**
 * The authenticator-code step of sign-in (`/mfa-challenge`).
 *
 * The page only works on a fresh pending sign-in, never takes a user from the
 * form or the URL, refuses code entry while the wrong-code limit is reached
 * without checking the code, stores the new tokens Supabase issues for a
 * correct code, and turns two-factor authentication off after a backup code.
 *
 * @see {@link file://./../../../app/routes/_auth+/mfa-challenge.tsx}
 */
import type {
  ActionFunctionArgs,
  AppLoadContext,
  LoaderFunctionArgs,
} from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthSession, PendingAuthSession } from "@server/session";
import {
  authSessionKey,
  buildSessionContext,
  PENDING_AUTH_MAX_AGE_MS,
  pendingAuthSessionKey,
} from "@server/session";
import {
  clearFailedCodeAttempts,
  getCodeLock,
  releaseCodeAttempt,
  reserveCodeAttempt,
} from "~/modules/auth/mfa/attempts.server";
import {
  consumeBackupCode,
  restoreBackupCodes,
  withdrawBackupCodes,
} from "~/modules/auth/mfa/backup-codes.server";
import {
  listVerifiedFactors,
  removeAllFactors,
  restoreSession,
  verifyAnyFactorCode,
} from "~/modules/auth/mfa/factors.server";
import { sendMfaChangedEmail } from "~/modules/auth/mfa/notify.server";
import { endSessionByRefreshToken } from "~/modules/auth/service.server";
import { action, loader } from "~/routes/_auth+/mfa-challenge";
import { SESSION_REFUSED_REASON } from "~/integrations/supabase/client";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";

// why: code checks are Supabase MFA calls and the full reset is an admin API
// call; each test sets how they answer.
vi.mock("~/modules/auth/mfa/factors.server", () => ({
  verifyAnyFactorCode: vi.fn(),
  removeAllFactors: vi.fn(),
  restoreSession: vi.fn(),
  listVerifiedFactors: vi.fn(),
}));

// why: the wrong-code counter lives in the database; each test sets whether
// a check is allowed.
vi.mock("~/modules/auth/mfa/attempts.server", () => ({
  reserveCodeAttempt: vi.fn(),
  releaseCodeAttempt: vi.fn(),
  clearFailedCodeAttempts: vi.fn(),
  getCodeLock: vi.fn(),
}));

// why: backup codes live in the database; each test sets whether the typed
// code is one of the user's.
vi.mock("~/modules/auth/mfa/backup-codes.server", () => ({
  consumeBackupCode: vi.fn(),
  withdrawBackupCodes: vi.fn(),
  restoreBackupCodes: vi.fn(),
}));

// why: the security email sends mail; the tests only check it is asked for.
vi.mock("~/modules/auth/mfa/notify.server", () => ({
  sendMfaChangedEmail: vi.fn(),
}));

// why: ending a Supabase session deletes its row in the auth schema.
vi.mock("~/modules/auth/service.server", () => ({
  endSessionByRefreshToken: vi.fn(),
}));

// why: importing the route loads ~/database/db.server, whose module-level
// connect rejects in a DB-less env. Every database access is mocked above.
vi.mock("~/database/db.server", () => ({ db: {} }));

const USER_ID = "user-1";

const firstFactorSession: AuthSession = {
  accessToken: "aal1-access",
  refreshToken: "aal1-refresh",
  userId: USER_ID,
  email: "test@example.com",
  expiresIn: 3600,
  expiresAt: 9999999999,
};

const aal2Session: AuthSession = {
  ...firstFactorSession,
  accessToken: "aal2-access",
  refreshToken: "aal2-refresh",
};

/** An in-memory cookie session and a load context built over it. */
function contextWith({
  pending,
  signedIn = false,
}: {
  pending?: PendingAuthSession;
  signedIn?: boolean;
} = {}) {
  const store = new Map<string, unknown>();
  if (pending) store.set(pendingAuthSessionKey, pending);
  if (signedIn) store.set(authSessionKey, aal2Session);
  const session = {
    has: (k: string) => store.has(k),
    get: (k: string) => store.get(k),
    set: (k: string, v: unknown) => void store.set(k, v),
    unset: (k: string) => void store.delete(k),
  };
  const context = buildSessionContext(session) as unknown as AppLoadContext;
  return { store, context };
}

/** A pending sign-in created `ageMs` ago. */
function pendingSignIn(
  redirectTo = "/assets",
  ageMs = 60_000
): PendingAuthSession {
  return {
    auth: firstFactorSession,
    redirectTo,
    createdAt: Date.now() - ageMs,
  };
}

/** Runs the loader against the given context. */
function load(context: AppLoadContext) {
  return loader({
    request: new Request("https://app.shelf.nu/mfa-challenge"),
    context,
    params: {},
  } as LoaderFunctionArgs);
}

/** POSTs the given fields to the action. */
function post(context: AppLoadContext, fields: Record<string, string>) {
  return action({
    request: new Request("https://app.shelf.nu/mfa-challenge", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Forwarded-For": "203.0.113.7",
      },
      body: new URLSearchParams(fields),
    }),
    context,
    params: {},
  } as ActionFunctionArgs);
}

/** The redirect target of a response, or `null` when it is not a redirect. */
function redirectTarget(result: unknown): string | null {
  if (result instanceof Response && result.status >= 300) {
    return result.headers.get("Location");
  }
  return null;
}

/** The status and body of a `data()` result from the action. */
function dataResult(result: unknown) {
  const value = result as {
    init: { status?: number } | null;
    data: {
      error: { message: string } | null;
      lockedUntil?: string | null;
    };
  };
  return { status: value.init?.status, body: value.data };
}

/** The token of an allowed reservation, as `reserveCodeAttempt` returns it. */
/** The remaining backup codes, as taken out of use during a recovery. */
const WITHDRAWN = [
  {
    id: "code-1",
    codeHash: "hash-1",
    createdAt: new Date("2026-12-01T10:00:00.000Z"),
  },
];

const RESERVED = { attempt: 1, at: new Date("2026-12-18T12:00:00.000Z") };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(reserveCodeAttempt).mockResolvedValue({
    allowed: true,
    lockedUntil: null,
    reserved: RESERVED,
  });
  vi.mocked(getCodeLock).mockResolvedValue({
    locked: false,
    lockedUntil: null,
  });
  // A refund applies and leaves no lock unless a test says otherwise.
  vi.mocked(releaseCodeAttempt).mockResolvedValue(null);
  vi.mocked(withdrawBackupCodes).mockResolvedValue(WITHDRAWN);
  // An authenticator is still there after a failed removal unless a test
  // says otherwise.
  vi.mocked(listVerifiedFactors).mockResolvedValue([
    {
      id: "factor-1",
      friendlyName: "Phone",
      createdAt: "2026-12-01T10:00:00.000Z",
    },
  ]);
  // The pending session is live and not refreshed unless a test says so.
  vi.mocked(restoreSession).mockImplementation(({ authSession }) =>
    Promise.resolve(authSession)
  );
});

describe("mfa-challenge loader", () => {
  it("sends a signed-in user home", async () => {
    const { context } = contextWith({ signedIn: true });

    expect(redirectTarget(await load(context))).toBe("/");
  });

  it("sends a visitor without a pending sign-in back to login", async () => {
    const { context } = contextWith();

    expect(redirectTarget(await load(context))).toBe("/login?mfa_expired=true");
  });

  it("sends a visitor whose pending sign-in is older than 10 minutes back to login", async () => {
    const { context, store } = contextWith({
      pending: pendingSignIn("/assets", 11 * 60_000),
    });

    expect(redirectTarget(await load(context))).toBe("/login?mfa_expired=true");
    expect(store.has(pendingAuthSessionKey)).toBe(false);
  });

  it("returns the pending user's email and lock state", async () => {
    const lockedUntil = new Date(Date.now() + 10 * 60_000);
    vi.mocked(getCodeLock).mockResolvedValue({ locked: true, lockedUntil });
    const { context } = contextWith({ pending: pendingSignIn() });

    const result = (await load(context)) as {
      email: string;
      lock: { locked: boolean; lockedUntil: string | null };
    };

    expect(getCodeLock).toHaveBeenCalledWith(USER_ID);
    expect(result.email).toBe("test@example.com");
    expect(result.lock).toEqual({
      locked: true,
      lockedUntil: lockedUntil.toISOString(),
    });
  });
});

describe("mfa-challenge action: verify-code", () => {
  it("stores the new tokens and follows the carried redirect", async () => {
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(aal2Session);
    const { context, store } = contextWith({ pending: pendingSignIn() });
    // why: a self-hosted instance with one proxy in front, so the proxy's
    // X-Forwarded-For entry names the visitor.
    vi.stubEnv("FLY_APP_NAME", "");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");

    let result: unknown;
    try {
      result = await post(context, {
        intent: "verify-code",
        code: "123456",
      });
    } finally {
      vi.unstubAllEnvs();
    }

    expect(redirectTarget(result)).toBe("/assets");
    // Only the pending sign-in's tokens are used, and Supabase counts its
    // per-IP limits against the visitor.
    expect(verifyAnyFactorCode).toHaveBeenCalledWith({
      authSession: firstFactorSession,
      code: "123456",
      clientIp: "203.0.113.7",
      onSessionRestored: expect.any(Function),
    });
    expect(store.get(authSessionKey)).toEqual(aal2Session);
    expect(store.has(pendingAuthSessionKey)).toBe(false);
    expect(clearFailedCodeAttempts).toHaveBeenCalledWith(USER_ID);
  });

  it("still signs in when resetting the wrong-code counter fails", async () => {
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(aal2Session);
    vi.mocked(clearFailedCodeAttempts).mockRejectedValueOnce(
      new Error("database down")
    );
    // why: the failure is reported through the logger; the test checks it is
    // reported, without writing a log line.
    const logged = vi.spyOn(Logger, "error").mockImplementation(() => {});
    const { context, store } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "verify-code",
      code: "123456",
    });

    expect(redirectTarget(result)).toBe("/assets");
    expect(store.get(authSessionKey)).toEqual(aal2Session);
    expect(store.has(pendingAuthSessionKey)).toBe(false);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it("sends the visitor back to login when Supabase no longer accepts the pending session", async () => {
    vi.mocked(verifyAnyFactorCode).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Your session could not be restored. Please sign in again.",
        additionalData: { userId: USER_ID, reason: SESSION_REFUSED_REASON },
        label: "Auth",
        shouldBeCaptured: false,
      })
    );
    const { context, store } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "verify-code",
      code: "123456",
    });

    expect(redirectTarget(result)).toBe("/login?mfa_expired=true");
    expect(store.has(pendingAuthSessionKey)).toBe(false);
    expect(store.has(authSessionKey)).toBe(false);
    expect(clearFailedCodeAttempts).not.toHaveBeenCalled();
    expect(releaseCodeAttempt).not.toHaveBeenCalled();
  });

  it("keeps the pending sign-in and answers 500 when Supabase fails for another reason", async () => {
    vi.mocked(verifyAnyFactorCode).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Your session could not be restored. Please sign in again.",
        additionalData: { userId: USER_ID },
        label: "Auth",
      })
    );
    const { context, store } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "verify-code",
      code: "123456",
    });

    expect(dataResult(result).status).toBe(500);
    expect(store.has(pendingAuthSessionKey)).toBe(true);
    // No code was answered, so the attempt does not count.
    expect(releaseCodeAttempt).toHaveBeenCalledWith(USER_ID, RESERVED);
  });

  it("reports the lock still in force when the refund changes nothing", async () => {
    const lockEnd = new Date(Date.now() + 15 * 60 * 1000);
    // Another check used up the limit while this one was waiting.
    vi.mocked(releaseCodeAttempt).mockResolvedValue(lockEnd);
    vi.mocked(verifyAnyFactorCode).mockRejectedValue(
      new ShelfError({ cause: null, message: "rate limited", label: "Auth" })
    );
    const { context } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "verify-code",
      code: "123456",
    });

    const { status, body } = dataResult(result);
    expect(status).toBe(500);
    expect(body.lockedUntil).toBe(lockEnd.toISOString());
  });

  it("lands on / when the carried redirect points off-site", async () => {
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(aal2Session);
    const { context } = contextWith({
      pending: pendingSignIn("https://evil.example"),
    });

    const result = await post(context, {
      intent: "verify-code",
      code: "123456",
    });

    expect(redirectTarget(result)).toBe("/");
  });

  it("counts a wrong code and answers 400 without signing in", async () => {
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(null);
    const { context, store } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "verify-code",
      code: "000000",
    });

    const { status, body } = dataResult(result);
    expect(status).toBe(400);
    expect(body.error?.message).toBe(
      "That code is not valid. Check your authenticator app and try again."
    );
    expect(reserveCodeAttempt).toHaveBeenCalledWith(USER_ID);
    expect(clearFailedCodeAttempts).not.toHaveBeenCalled();
    expect(store.has(authSessionKey)).toBe(false);
    expect(store.has(pendingAuthSessionKey)).toBe(true);
  });

  it("keeps the refreshed pending tokens when the code is rejected", async () => {
    const refreshed: AuthSession = {
      ...firstFactorSession,
      accessToken: "aal1-access-refreshed",
      refreshToken: "aal1-refresh-refreshed",
    };
    // The check refreshed the pending session, then rejected the code.
    vi.mocked(verifyAnyFactorCode).mockImplementation(
      ({ onSessionRestored }) => {
        onSessionRestored?.(refreshed);
        return Promise.resolve(null);
      }
    );
    const pending = pendingSignIn("/bookings");
    const { context, store } = contextWith({ pending });

    const result = await post(context, {
      intent: "verify-code",
      code: "000000",
    });

    expect(dataResult(result).status).toBe(400);
    // Same start time and destination: a refresh never extends the window.
    expect(store.get(pendingAuthSessionKey)).toEqual({
      ...pending,
      auth: refreshed,
    });
    expect(store.has(authSessionKey)).toBe(false);
  });

  it("reports the lock set by the attempt that used up the limit", async () => {
    const lockedUntil = new Date(Date.now() + 15 * 60_000);
    vi.mocked(reserveCodeAttempt).mockResolvedValue({
      allowed: true,
      lockedUntil,
      reserved: RESERVED,
    });
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(null);
    const { context } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "verify-code",
      code: "000000",
    });

    expect(dataResult(result).body.lockedUntil).toBe(lockedUntil.toISOString());
  });

  it("refuses a correct code while locked, without asking Supabase", async () => {
    const lockedUntil = new Date(Date.now() + 15 * 60_000);
    vi.mocked(reserveCodeAttempt).mockResolvedValue({
      allowed: false,
      lockedUntil,
    });
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(aal2Session);
    const { context, store } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "verify-code",
      code: "123456",
    });

    const { status, body } = dataResult(result);
    expect(status).toBe(429);
    expect(body.lockedUntil).toBe(lockedUntil.toISOString());
    expect(verifyAnyFactorCode).not.toHaveBeenCalled();
    expect(consumeBackupCode).not.toHaveBeenCalled();
    expect(store.has(authSessionKey)).toBe(false);
  });

  it("rejects a code that is not 6 digits without counting it", async () => {
    const { context } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "verify-code",
      code: "12ab",
    });

    expect(dataResult(result).status).toBe(400);
    expect(reserveCodeAttempt).not.toHaveBeenCalled();
    expect(verifyAnyFactorCode).not.toHaveBeenCalled();
  });

  it("sends a stale pending sign-in back to login without checking the code", async () => {
    const { context } = contextWith({
      pending: pendingSignIn("/assets", PENDING_AUTH_MAX_AGE_MS + 60_000),
    });

    const result = await post(context, {
      intent: "verify-code",
      code: "123456",
    });

    expect(redirectTarget(result)).toBe("/login?mfa_expired=true");
    expect(reserveCodeAttempt).not.toHaveBeenCalled();
    expect(verifyAnyFactorCode).not.toHaveBeenCalled();
  });

  it("sends a visitor with no pending sign-in back to login", async () => {
    const { context } = contextWith();

    const result = await post(context, {
      intent: "verify-code",
      code: "123456",
    });

    expect(redirectTarget(result)).toBe("/login?mfa_expired=true");
    expect(verifyAnyFactorCode).not.toHaveBeenCalled();
  });
});

describe("mfa-challenge action: use-backup-code", () => {
  it("turns two-factor off, ends the pending sign-in and lands on login", async () => {
    vi.mocked(consumeBackupCode).mockResolvedValue(true);
    const { context, store } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "use-backup-code",
      backupCode: "abcd-efgh",
    });

    expect(redirectTarget(result)).toBe("/login?mfa_reset=true");
    expect(consumeBackupCode).toHaveBeenCalledWith(USER_ID, "abcd-efgh");
    expect(removeAllFactors).toHaveBeenCalledWith(USER_ID);
    expect(withdrawBackupCodes).toHaveBeenCalledWith(USER_ID);
    expect(restoreBackupCodes).not.toHaveBeenCalled();
    expect(clearFailedCodeAttempts).toHaveBeenCalledWith(USER_ID);
    expect(sendMfaChangedEmail).toHaveBeenCalledWith({
      userId: USER_ID,
      change: "backup-code-used",
    });
    expect(store.has(pendingAuthSessionKey)).toBe(false);
    expect(store.has(authSessionKey)).toBe(false);
  });

  it("counts a wrong backup code and answers 400", async () => {
    vi.mocked(consumeBackupCode).mockResolvedValue(false);
    const { context } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "use-backup-code",
      backupCode: "wrong-code",
    });

    const { status, body } = dataResult(result);
    expect(status).toBe(400);
    expect(body.error?.message).toBe("That backup code is not valid.");
    expect(reserveCodeAttempt).toHaveBeenCalledWith(USER_ID);
    expect(removeAllFactors).not.toHaveBeenCalled();
    expect(clearFailedCodeAttempts).not.toHaveBeenCalled();
  });

  it("refuses a correct backup code while locked, without using it", async () => {
    vi.mocked(reserveCodeAttempt).mockResolvedValue({
      allowed: false,
      lockedUntil: new Date(Date.now() + 15 * 60_000),
    });
    vi.mocked(consumeBackupCode).mockResolvedValue(true);
    const { context } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "use-backup-code",
      backupCode: "abcd-efgh",
    });

    expect(dataResult(result).status).toBe(429);
    expect(consumeBackupCode).not.toHaveBeenCalled();
    expect(verifyAnyFactorCode).not.toHaveBeenCalled();
    expect(removeAllFactors).not.toHaveBeenCalled();
  });

  it("sends the visitor to sign in again when the authenticators could not be removed", async () => {
    vi.mocked(consumeBackupCode).mockResolvedValue(true);
    vi.mocked(removeAllFactors).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "admin API down",
        label: "Auth",
      })
    );
    // why: the failure is reported through the logger; the test checks it
    // is reported, without writing a log line.
    const logged = vi.spyOn(Logger, "error").mockImplementation(() => {});
    const { context, store } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "use-backup-code",
      backupCode: "abcd-efgh",
    });

    // The removal ends the user's sessions even when it fails, so the
    // pending sign-in cannot be used for another try.
    expect(redirectTarget(result)).toBe("/login?mfa_reset_failed=true");
    expect(store.has(pendingAuthSessionKey)).toBe(false);
    // The other backup codes are put back: an authenticator is left, and
    // the user cannot use it.
    expect(restoreBackupCodes).toHaveBeenCalledWith(USER_ID, WITHDRAWN);
    expect(store.has(authSessionKey)).toBe(false);
    expect(sendMfaChangedEmail).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it.each([
    ["no authenticator is left", () => Promise.resolve([]), false],
    [
      "the authenticators left cannot be read",
      () => Promise.reject(new Error("admin API down")),
      true,
    ],
  ])(
    "after a failed removal, when %s, puts the codes back: %s",
    async (_label, factorsLeft, restored) => {
      vi.mocked(consumeBackupCode).mockResolvedValue(true);
      vi.mocked(removeAllFactors).mockRejectedValue(
        new Error("sign-out failed")
      );
      vi.mocked(listVerifiedFactors).mockImplementation(factorsLeft);
      // why: the failure is reported through the logger, not the console
      const logged = vi.spyOn(Logger, "error").mockImplementation(() => {});
      const { context } = contextWith({ pending: pendingSignIn() });

      const result = await post(context, {
        intent: "use-backup-code",
        backupCode: "abcd-efgh",
      });

      expect(redirectTarget(result)).toBe("/login?mfa_reset_failed=true");
      expect(vi.mocked(restoreBackupCodes).mock.calls.length > 0).toBe(
        restored
      );
      logged.mockRestore();
    }
  );

  it("deletes the remaining backup codes before it removes the authenticators", async () => {
    vi.mocked(consumeBackupCode).mockResolvedValue(true);
    const order: string[] = [];
    vi.mocked(withdrawBackupCodes).mockImplementation(() => {
      order.push("codes");
      return Promise.resolve(WITHDRAWN);
    });
    vi.mocked(removeAllFactors).mockImplementation(() => {
      order.push("factors");
      return Promise.resolve();
    });
    const { context } = contextWith({ pending: pendingSignIn() });

    await post(context, { intent: "use-backup-code", backupCode: "abcd-efgh" });

    expect(order).toEqual(["codes", "factors"]);
  });

  it("leaves two-factor on when the remaining backup codes cannot be deleted", async () => {
    vi.mocked(consumeBackupCode).mockResolvedValue(true);
    vi.mocked(withdrawBackupCodes).mockRejectedValueOnce(
      new Error("database down")
    );
    const { context, store } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "use-backup-code",
      backupCode: "abcd-efgh",
    });

    const { status, body } = dataResult(result);
    expect(status).toBe(500);
    expect(body.error?.message).toBe(
      "We could not turn off two-factor authentication. Try another backup code or contact support."
    );
    // Codes that outlive the authenticators could open a later setup, so
    // nothing is removed while they are still there.
    expect(removeAllFactors).not.toHaveBeenCalled();
    expect(sendMfaChangedEmail).not.toHaveBeenCalled();
    expect(store.has(pendingAuthSessionKey)).toBe(true);
  });

  it("ends the sign-in without reading the code when the pending session is no longer accepted", async () => {
    vi.mocked(restoreSession).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Your session could not be restored. Please sign in again.",
        additionalData: { userId: USER_ID, reason: SESSION_REFUSED_REASON },
        label: "Auth",
      })
    );
    const { context, store } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "use-backup-code",
      backupCode: "abcd-efgh",
    });

    expect(redirectTarget(result)).toBe("/login?mfa_expired=true");
    expect(store.has(pendingAuthSessionKey)).toBe(false);
    // A session ended elsewhere must not be able to turn two-factor off.
    expect(consumeBackupCode).not.toHaveBeenCalled();
    expect(removeAllFactors).not.toHaveBeenCalled();
    expect(releaseCodeAttempt).not.toHaveBeenCalled();
  });

  it("gives the attempt back when the session check fails without an answer", async () => {
    vi.mocked(restoreSession).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Your session could not be restored. Please sign in again.",
        additionalData: { userId: USER_ID },
        label: "Auth",
      })
    );
    const { context, store } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "use-backup-code",
      backupCode: "abcd-efgh",
    });

    expect(dataResult(result).status).toBe(500);
    expect(consumeBackupCode).not.toHaveBeenCalled();
    expect(releaseCodeAttempt).toHaveBeenCalledWith(USER_ID, RESERVED);
    expect(store.has(pendingAuthSessionKey)).toBe(true);
  });

  it("keeps the refreshed pending tokens when the backup code is wrong", async () => {
    const refreshed: AuthSession = {
      ...firstFactorSession,
      accessToken: "aal1-access-refreshed",
      refreshToken: "aal1-refresh-refreshed",
    };
    vi.mocked(restoreSession).mockResolvedValue(refreshed);
    vi.mocked(consumeBackupCode).mockResolvedValue(false);
    const pending = pendingSignIn();
    const { context, store } = contextWith({ pending });

    const result = await post(context, {
      intent: "use-backup-code",
      backupCode: "abcd-efgh",
    });

    expect(dataResult(result).status).toBe(400);
    expect(store.get(pendingAuthSessionKey)).toEqual({
      ...pending,
      auth: refreshed,
    });
    expect(releaseCodeAttempt).not.toHaveBeenCalled();
  });

  it("still lands on login when the wrong-code counter cannot be reset", async () => {
    vi.mocked(consumeBackupCode).mockResolvedValue(true);
    vi.mocked(removeAllFactors).mockResolvedValue(undefined);
    vi.mocked(clearFailedCodeAttempts).mockRejectedValueOnce(
      new Error("database down")
    );
    // why: the failure is reported through the logger; the test checks it
    // is reported, without writing a log line.
    const logged = vi.spyOn(Logger, "error").mockImplementation(() => {});
    const { context, store } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, {
      intent: "use-backup-code",
      backupCode: "abcd-efgh",
    });

    expect(redirectTarget(result)).toBe("/login?mfa_reset=true");
    expect(store.has(pendingAuthSessionKey)).toBe(false);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });
});

describe("mfa-challenge action: cancel", () => {
  it("clears the pending sign-in and goes back to login", async () => {
    const { context, store } = contextWith({ pending: pendingSignIn() });

    const result = await post(context, { intent: "cancel" });

    expect(redirectTarget(result)).toBe("/login");
    expect(store.has(pendingAuthSessionKey)).toBe(false);
    expect(store.has(authSessionKey)).toBe(false);
  });

  it("ends the pending Supabase session", async () => {
    const { context } = contextWith({ pending: pendingSignIn() });

    await post(context, { intent: "cancel" });

    expect(endSessionByRefreshToken).toHaveBeenCalledWith("aal1-refresh");
  });

  it("goes back to login without ending anything when there is no pending sign-in", async () => {
    const { context } = contextWith();

    const result = await post(context, { intent: "cancel" });

    expect(redirectTarget(result)).toBe("/login");
    expect(endSessionByRefreshToken).not.toHaveBeenCalled();
  });
});
