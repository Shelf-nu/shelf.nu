// @vitest-environment node
/**
 * The Security tab of account settings (`/account-details/security`).
 *
 * A signed-in user adds, lists and removes their own authenticator apps and
 * manages their backup codes. The tests pin who may use the page (never an
 * SSO user), that every code check goes through the wrong-code limit before
 * the code is checked, that the tokens Supabase issues for a correct code
 * replace the stored ones, that a factor id from the form is only acted on
 * when it is one of the user's own, and that backup codes are created only
 * with the first authenticator and cleared with the last one.
 *
 * @see {@link file://./../../../app/routes/_layout+/account-details.security.tsx}
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionContext } from "@helpers/session-context";
import type { AuthSession } from "@server/session";
import { authSessionKey, mfaEnrollmentSessionKey } from "@server/session";
import {
  consumeConfirmationCode,
  issueConfirmationCode,
  restoreConfirmationCode,
  withdrawConfirmationCode,
} from "~/modules/auth/confirmation-code.server";
import {
  clearFailedCodeAttempts,
  getCodeLock,
  releaseCodeAttempt,
  reserveCodeAttempt,
} from "~/modules/auth/mfa/attempts.server";
import {
  clearBackupCodes,
  countBackupCodes,
  generateBackupCodes,
} from "~/modules/auth/mfa/backup-codes.server";
import type { MfaFactor } from "~/modules/auth/mfa/factors.server";
import {
  listVerifiedFactors,
  removeFactor,
  startEnrollment,
  verifyAnyFactorCode,
  verifyFactorCode,
} from "~/modules/auth/mfa/factors.server";
import {
  sendMfaChangedEmail,
  sendMfaSetupCodeEmail,
} from "~/modules/auth/mfa/notify.server";
import { getUserByID } from "~/modules/user/service.server";
import { action, loader } from "~/routes/_layout+/account-details.security";
import { ShelfError } from "~/utils/error";

// why: the factor calls are Supabase MFA network calls; each test sets how
// Supabase answers.
vi.mock("~/modules/auth/mfa/factors.server", () => ({
  listVerifiedFactors: vi.fn(),
  startEnrollment: vi.fn(),
  verifyFactorCode: vi.fn(),
  verifyAnyFactorCode: vi.fn(),
  removeFactor: vi.fn(),
}));

// why: the wrong-code counter lives in the database; each test sets whether
// a check is allowed.
vi.mock("~/modules/auth/mfa/attempts.server", () => ({
  reserveCodeAttempt: vi.fn(),
  releaseCodeAttempt: vi.fn(),
  clearFailedCodeAttempts: vi.fn(),
  getCodeLock: vi.fn(),
}));

// why: emailed confirmation codes live in the database; their rules (one a
// minute, once each) have their own tests in confirmation-code.server.test.ts.
vi.mock("~/modules/auth/confirmation-code.server", () => ({
  issueConfirmationCode: vi.fn(),
  withdrawConfirmationCode: vi.fn(),
  consumeConfirmationCode: vi.fn(),
  restoreConfirmationCode: vi.fn(),
}));

// why: backup codes live in the database.
vi.mock("~/modules/auth/mfa/backup-codes.server", () => ({
  generateBackupCodes: vi.fn(),
  countBackupCodes: vi.fn(),
  clearBackupCodes: vi.fn(),
}));

// why: the security email sends mail; the tests only check it is asked for.
vi.mock("~/modules/auth/mfa/notify.server", () => ({
  sendMfaChangedEmail: vi.fn(),
  sendMfaSetupCodeEmail: vi.fn(),
}));

// why: whether the user signs in with SSO is read from the database.
vi.mock("~/modules/user/service.server", () => ({
  getUserByID: vi.fn(),
}));

// why: the permission check reads the user's workspace roles from the
// database; it is the same check the other account tabs make.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn().mockResolvedValue({}),
}));

// why: importing the route loads ~/database/db.server, whose module-level
// connect rejects in a DB-less env. Every database access is mocked above.
vi.mock("~/database/db.server", () => ({ db: {} }));

const USER_ID = "user-1";
const VISITOR_IP = "203.0.113.7";

const signedIn: AuthSession = {
  accessToken: "signed-in-access",
  refreshToken: "signed-in-refresh",
  userId: USER_ID,
  email: "test@example.com",
  expiresIn: 3600,
  expiresAt: 9999999999,
};

/** The new session Supabase issues for a correct code. */
const verifiedSession: AuthSession = {
  ...signedIn,
  accessToken: "verified-access",
  refreshToken: "verified-refresh",
};

/** The session handed back after a removal. */
const afterRemovalSession: AuthSession = {
  ...signedIn,
  accessToken: "after-removal-access",
  refreshToken: "after-removal-refresh",
};

const phone: MfaFactor = {
  id: "factor-phone",
  friendlyName: "Phone",
  createdAt: "2026-12-01T10:00:00.000Z",
};

const tablet: MfaFactor = {
  id: "factor-tablet",
  friendlyName: "Tablet",
  createdAt: "2026-12-02T10:00:00.000Z",
};

const TEN_CODES = Array.from({ length: 10 }, (_, i) => `AAAA${i}-BBBB${i}`);

/** Runs the loader for a signed-in user. */
function load() {
  const { context } = sessionContext({ signedIn });
  return loader({
    request: new Request("https://app.shelf.nu/account-details/security"),
    context,
    params: {},
  } as LoaderFunctionArgs);
}

/**
 * Posts the form to the action for a signed-in user.
 *
 * @param fields - The form fields
 * @param seed - Session slots to start from. By default the session holds
 *   `factor-new` as the factor this session started adding, which is what
 *   `confirm-enrollment` requires.
 * @returns The action's answer and the session store after it
 */
async function post(
  fields: Record<string, string>,
  seed: Record<string, unknown> = { [mfaEnrollmentSessionKey]: "factor-new" }
) {
  const { context, store } = sessionContext({ signedIn });
  for (const [key, value] of Object.entries(seed)) store.set(key, value);
  const result = await action({
    request: new Request("https://app.shelf.nu/account-details/security", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Forwarded-For": VISITOR_IP,
      },
      body: new URLSearchParams(fields),
    }),
    context,
    params: {},
  } as ActionFunctionArgs);
  return { result, store };
}

/** The status and body of an action result, `data()` or a plain payload. */
function read(result: unknown) {
  if (result && typeof result === "object" && "init" in result) {
    const value = result as {
      init: { status?: number } | null;
      data: Record<string, unknown> & {
        error: {
          message: string;
          additionalData?: Record<string, unknown>;
        } | null;
      };
    };
    return { status: value.init?.status ?? 200, body: value.data };
  }
  return {
    status: 200,
    body: result as Record<string, unknown> & { error: null },
  };
}

/** The redirect target of a response, or `null` when it is not a redirect. */
function redirectTarget(result: unknown): string | null {
  if (result instanceof Response && result.status >= 300) {
    return result.headers.get("Location");
  }
  return null;
}

/** The token of an allowed reservation, as `reserveCodeAttempt` returns it. */
const RESERVED = { attempt: 1, at: new Date("2026-12-18T12:00:00.000Z") };

/** The code the fake confirmation-code table issues and accepts. */
const EMAILED_CODE = "482913";

/** What spending EMAILED_CODE returns: the moment it was spent. */
const SPENT = { spentAt: new Date("2026-12-18T12:01:00.000Z") };

/** The scope of the setup code. */
const SETUP_SCOPE = { userId: USER_ID, purpose: "MFA_SETUP" };

beforeEach(() => {
  vi.clearAllMocks();
  // why: a self-hosted instance with one proxy in front, so the proxy's
  // X-Forwarded-For entry names the visitor whose IP Supabase must see.
  vi.stubEnv("FLY_APP_NAME", "");
  vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
  vi.mocked(getUserByID).mockResolvedValue({ sso: false } as never);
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
  vi.mocked(countBackupCodes).mockResolvedValue(0);
  vi.mocked(listVerifiedFactors).mockResolvedValue([]);
  vi.mocked(generateBackupCodes).mockResolvedValue(TEN_CODES);
  vi.mocked(issueConfirmationCode).mockResolvedValue({
    issued: true,
    code: EMAILED_CODE,
  });
  vi.mocked(consumeConfirmationCode).mockImplementation((_scope, typed) =>
    Promise.resolve(typed === EMAILED_CODE ? SPENT : null)
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("account-details.security loader", () => {
  it("sends an SSO user to the general tab", async () => {
    vi.mocked(getUserByID).mockResolvedValue({ sso: true } as never);

    expect(redirectTarget(await load())).toBe("/account-details/general");
    expect(listVerifiedFactors).not.toHaveBeenCalled();
  });

  it("lists the user's authenticators and how many backup codes are left", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(countBackupCodes).mockResolvedValue(7);

    const result = (await load()) as {
      factors: MfaFactor[];
      backupCodesRemaining: number;
    };

    expect(listVerifiedFactors).toHaveBeenCalledWith(USER_ID);
    expect(result.factors).toEqual([phone]);
    expect(result.backupCodesRemaining).toBe(7);
    // The codes themselves never leave the server outside the action that
    // created them.
    expect(JSON.stringify(result)).not.toContain("AAAA");
  });
});

describe("account-details.security action: who may use it", () => {
  it("refuses an SSO user who posts directly", async () => {
    vi.mocked(getUserByID).mockResolvedValue({ sso: true } as never);

    const { result } = await post({
      intent: "start-enrollment",
      friendlyName: "Phone",
    });

    const { status, body } = read(result);
    expect(status).toBe(403);
    expect(body.error?.message).toBeTruthy();
    expect(startEnrollment).not.toHaveBeenCalled();
  });
});

describe("account-details.security action: send-setup-code", () => {
  it("emails the code the database issued, and never returns it", async () => {
    const { result } = await post({ intent: "send-setup-code" });

    expect(read(result).body).toMatchObject({ setupCodeSent: true });
    expect(issueConfirmationCode).toHaveBeenCalledWith(SETUP_SCOPE);
    expect(sendMfaSetupCodeEmail).toHaveBeenCalledWith({
      userId: USER_ID,
      code: EMAILED_CODE,
    });
    expect(JSON.stringify(read(result).body)).not.toContain(EMAILED_CODE);
  });

  it("issues and sends nothing to a user who already has an authenticator", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);

    const { result } = await post({ intent: "send-setup-code" });

    expect(read(result).status).toBe(400);
    expect(issueConfirmationCode).not.toHaveBeenCalled();
    expect(sendMfaSetupCodeEmail).not.toHaveBeenCalled();
  });

  it("makes a second email wait, by the database's record of the last one", async () => {
    vi.mocked(issueConfirmationCode).mockResolvedValue({
      issued: false,
      waitSeconds: 40,
      locked: false,
    });

    const { result } = await post({ intent: "send-setup-code" });

    const { status, body } = read(result);
    expect(status).toBe(429);
    expect(body.error?.message).toMatch(/in 40 seconds/);
    expect(sendMfaSetupCodeEmail).not.toHaveBeenCalled();
  });

  it("says when too many wrong codes hold back the next one, in minutes", async () => {
    vi.mocked(issueConfirmationCode).mockResolvedValue({
      issued: false,
      waitSeconds: 14 * 60 - 5,
      locked: true,
    });

    const { result } = await post({ intent: "send-setup-code" });

    const { status, body } = read(result);
    expect(status).toBe(429);
    expect(body.error?.message).toBe(
      "Too many wrong codes. You can ask for a new code in 14 minutes."
    );
    expect(sendMfaSetupCodeEmail).not.toHaveBeenCalled();
  });

  it("takes the code back when the email could not be sent", async () => {
    vi.mocked(sendMfaSetupCodeEmail).mockRejectedValueOnce(
      new ShelfError({
        cause: null,
        message: "We could not email your code. Try again in a moment.",
        label: "Auth",
      })
    );

    const { result } = await post({ intent: "send-setup-code" });

    const { status, body } = read(result);
    expect(status).toBe(500);
    expect(body.error?.message).toMatch(/could not email your code/i);
    // So the next request can send a code at once.
    expect(withdrawConfirmationCode).toHaveBeenCalledWith(
      SETUP_SCOPE,
      EMAILED_CODE
    );
  });
});

describe("account-details.security action: start-enrollment", () => {
  it("starts an enrollment, stores the session Supabase hands back and returns the QR code", async () => {
    const rotated = { ...signedIn, accessToken: "rotated-access" };
    vi.mocked(startEnrollment).mockResolvedValue({
      factorId: "factor-new",
      qrCodeImage: "data:image/gif;base64,AAAA",
      secret: "SECRET",
      authSession: rotated,
    });

    const { result, store } = await post({
      intent: "start-enrollment",
      friendlyName: "  Phone  ",
      emailCode: EMAILED_CODE,
    });

    // No authenticator yet: the emailed code is the proof, and no
    // authenticator code is checked.
    expect(verifyAnyFactorCode).not.toHaveBeenCalled();
    // Spending the code is the check.
    expect(consumeConfirmationCode).toHaveBeenCalledWith(
      SETUP_SCOPE,
      EMAILED_CODE
    );
    // The emailed code keeps its own count; the lock that guards
    // authenticator codes is left alone.
    expect(reserveCodeAttempt).not.toHaveBeenCalled();
    expect(releaseCodeAttempt).not.toHaveBeenCalled();
    expect(clearFailedCodeAttempts).not.toHaveBeenCalled();
    expect(restoreConfirmationCode).not.toHaveBeenCalled();
    expect(startEnrollment).toHaveBeenCalledWith({
      authSession: signedIn,
      friendlyName: "Phone",
      clientIp: VISITOR_IP,
      onSessionRestored: expect.any(Function),
    });
    expect(store.get(authSessionKey)).toEqual(rotated);
    // Only this factor can be confirmed later.
    expect(store.get(mfaEnrollmentSessionKey)).toBe("factor-new");
    expect(read(result).body).toMatchObject({
      factorId: "factor-new",
      qrCodeImage: "data:image/gif;base64,AAAA",
      secret: "SECRET",
    });
  });

  it("asks a user without an authenticator for the emailed code, without counting an attempt", async () => {
    const { result } = await post({
      intent: "start-enrollment",
      friendlyName: "Phone",
    });

    const { status, body } = read(result);
    expect(status).toBe(400);
    const validation = body.error?.additionalData?.["validationErrors"] as
      | Record<string, { message: string }>
      | undefined;
    expect(validation?.emailCode?.message).toMatch(/emailed/i);
    expect(reserveCodeAttempt).not.toHaveBeenCalled();
    expect(startEnrollment).not.toHaveBeenCalled();
  });

  it("starts nothing for a code the database refuses (wrong, expired, spent, out of tries or never sent)", async () => {
    const { result } = await post({
      intent: "start-enrollment",
      friendlyName: "Phone",
      emailCode: "000000",
    });

    const { status, body } = read(result);
    expect(status).toBe(400);
    expect(body.error?.message).toMatch(/not valid, has expired/i);
    // The refusal counts against the emailed code itself, not the lock that
    // guards authenticator codes.
    expect(consumeConfirmationCode).toHaveBeenCalledWith(SETUP_SCOPE, "000000");
    expect(reserveCodeAttempt).not.toHaveBeenCalled();
    expect(startEnrollment).not.toHaveBeenCalled();
  });

  it("does not let a failure to read the emailed code lock authenticator codes", async () => {
    vi.mocked(consumeConfirmationCode).mockRejectedValue(new Error("db down"));
    const { result } = await post({
      intent: "start-enrollment",
      friendlyName: "Phone",
      emailCode: EMAILED_CODE,
    });

    expect(read(result).status).toBe(500);
    expect(reserveCodeAttempt).not.toHaveBeenCalled();
    expect(startEnrollment).not.toHaveBeenCalled();
  });

  it("puts the emailed code back when the enrollment could not be started", async () => {
    vi.mocked(startEnrollment).mockRejectedValue(
      new ShelfError({ cause: null, message: "enroll failed", label: "Auth" })
    );
    const { result } = await post({
      intent: "start-enrollment",
      friendlyName: "Phone",
      emailCode: EMAILED_CODE,
    });

    expect(read(result).status).toBe(500);
    // Back with its original expiry, so a retry needs no new email.
    expect(restoreConfirmationCode).toHaveBeenCalledWith(
      SETUP_SCOPE,
      EMAILED_CODE,
      SPENT
    );
  });

  it("refuses a name already used by one of the user's authenticators", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);

    const { result } = await post({
      intent: "start-enrollment",
      friendlyName: "phone",
      currentCode: "123456",
    });

    const { status, body } = read(result);
    expect(status).toBe(400);
    const validation = body.error?.additionalData?.["validationErrors"] as
      | Record<string, { message: string }>
      | undefined;
    expect(validation?.friendlyName?.message).toMatch(/already/i);
    expect(startEnrollment).not.toHaveBeenCalled();
  });

  it("asks a user who has an authenticator for a current code, without counting an attempt", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);

    const submissions: Record<string, string>[] = [
      { intent: "start-enrollment", friendlyName: "Tablet" },
      { intent: "start-enrollment", friendlyName: "Tablet", currentCode: "12" },
    ];
    for (const fields of submissions) {
      const { result } = await post(fields);
      const { status, body } = read(result);
      expect(status).toBe(400);
      const validation = body.error?.additionalData?.["validationErrors"] as
        | Record<string, { message: string }>
        | undefined;
      expect(validation?.currentCode?.message).toBe(
        "Enter a code from one of your authenticator apps."
      );
    }
    expect(reserveCodeAttempt).not.toHaveBeenCalled();
    expect(verifyAnyFactorCode).not.toHaveBeenCalled();
    expect(startEnrollment).not.toHaveBeenCalled();
  });

  it("starts nothing for a wrong current code", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(null);

    const { result, store } = await post({
      intent: "start-enrollment",
      friendlyName: "Tablet",
      currentCode: "000000",
    });

    expect(read(result).status).toBe(400);
    expect(reserveCodeAttempt).toHaveBeenCalledWith(USER_ID);
    expect(startEnrollment).not.toHaveBeenCalled();
    expect(store.get(authSessionKey)).toEqual(signedIn);
  });

  it("refuses with 429 while code entry is locked, without checking the current code", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(reserveCodeAttempt).mockResolvedValue({
      allowed: false,
      lockedUntil: new Date("2026-12-18T12:15:00.000Z"),
    });

    const { result } = await post({
      intent: "start-enrollment",
      friendlyName: "Tablet",
      currentCode: "123456",
    });

    expect(read(result).status).toBe(429);
    expect(verifyAnyFactorCode).not.toHaveBeenCalled();
    expect(startEnrollment).not.toHaveBeenCalled();
  });

  it("starts the enrollment with the new session from a right current code", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(verifiedSession);
    vi.mocked(startEnrollment).mockResolvedValue({
      factorId: "factor-new",
      qrCodeImage: "data:image/gif;base64,AAAA",
      secret: "SECRET",
      authSession: verifiedSession,
    });

    const { store } = await post({
      intent: "start-enrollment",
      friendlyName: "Tablet",
      currentCode: "123456",
    });

    expect(verifyAnyFactorCode).toHaveBeenCalledWith({
      authSession: signedIn,
      code: "123456",
      clientIp: VISITOR_IP,
      onSessionRestored: expect.any(Function),
    });
    expect(clearFailedCodeAttempts).toHaveBeenCalledWith(USER_ID);
    expect(startEnrollment).toHaveBeenCalledWith({
      authSession: verifiedSession,
      friendlyName: "Tablet",
      clientIp: VISITOR_IP,
      onSessionRestored: expect.any(Function),
    });
    expect(store.get(authSessionKey)).toEqual(verifiedSession);
  });

  it("refuses an empty name and one longer than 40 characters", async () => {
    for (const friendlyName of ["   ", "x".repeat(41)]) {
      const { result } = await post({
        intent: "start-enrollment",
        friendlyName,
      });
      expect(read(result).status).toBe(400);
    }
    expect(startEnrollment).not.toHaveBeenCalled();
  });
});

describe("account-details.security action: confirm-enrollment", () => {
  it("stores the new session and returns 10 backup codes to a user without backup codes", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([]);
    vi.mocked(countBackupCodes).mockResolvedValue(0);
    vi.mocked(verifyFactorCode).mockResolvedValue(verifiedSession);

    const { result, store } = await post({
      intent: "confirm-enrollment",
      factorId: "factor-new",
      otp: "123456",
    });

    expect(verifyFactorCode).toHaveBeenCalledWith({
      authSession: signedIn,
      factorId: "factor-new",
      code: "123456",
      clientIp: VISITOR_IP,
      onSessionRestored: expect.any(Function),
    });
    expect(store.get(authSessionKey)).toEqual(verifiedSession);
    expect(clearFailedCodeAttempts).toHaveBeenCalledWith(USER_ID);
    expect(generateBackupCodes).toHaveBeenCalledWith(USER_ID);
    expect(read(result).body.backupCodes).toEqual(TEN_CODES);
    expect(sendMfaChangedEmail).toHaveBeenCalledWith({
      userId: USER_ID,
      change: "authenticator-added",
    });
  });

  it("forgets the factor once it is confirmed", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([]);
    vi.mocked(verifyFactorCode).mockResolvedValue(verifiedSession);
    vi.mocked(generateBackupCodes).mockResolvedValue(TEN_CODES);

    const { store } = await post({
      intent: "confirm-enrollment",
      factorId: "factor-new",
      otp: "123456",
    });

    expect(store.has(mfaEnrollmentSessionKey)).toBe(false);
  });

  it("keeps the existing backup codes of a user who still has some", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(countBackupCodes).mockResolvedValue(7);
    vi.mocked(verifyFactorCode).mockResolvedValue(verifiedSession);

    const { result, store } = await post({
      intent: "confirm-enrollment",
      factorId: "factor-new",
      otp: "123456",
    });

    expect(store.get(authSessionKey)).toEqual(verifiedSession);
    expect(generateBackupCodes).not.toHaveBeenCalled();
    expect(read(result).body.backupCodes).toBeUndefined();
  });

  it("gives a new set to a user who has an authenticator but no codes left", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(countBackupCodes).mockResolvedValue(0);
    vi.mocked(verifyFactorCode).mockResolvedValue(verifiedSession);

    const { result } = await post({
      intent: "confirm-enrollment",
      factorId: "factor-new",
      otp: "123456",
    });

    expect(generateBackupCodes).toHaveBeenCalledWith(USER_ID);
    expect(read(result).body.backupCodes).toEqual(TEN_CODES);
  });

  it("replaces backup codes left over from an earlier setup when a first authenticator is added", async () => {
    // No authenticator, yet codes exist: a clean-up failed when two-factor
    // was last turned off. Those codes must not survive the new setup.
    vi.mocked(listVerifiedFactors).mockResolvedValue([]);
    vi.mocked(countBackupCodes).mockResolvedValue(4);
    vi.mocked(verifyFactorCode).mockResolvedValue(verifiedSession);

    const { result } = await post({
      intent: "confirm-enrollment",
      factorId: "factor-new",
      otp: "123456",
    });

    expect(generateBackupCodes).toHaveBeenCalledWith(USER_ID);
    expect(read(result).body.backupCodes).toEqual(TEN_CODES);
  });

  it("gives the attempt back when the check fails without an answer", async () => {
    vi.mocked(verifyFactorCode).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Too many requests. Wait a moment and try again.",
        label: "Auth",
        status: 429,
      })
    );

    const { result } = await post({
      intent: "confirm-enrollment",
      factorId: "factor-new",
      otp: "123456",
    });

    expect(read(result).status).toBe(429);
    expect(reserveCodeAttempt).toHaveBeenCalledWith(USER_ID);
    expect(releaseCodeAttempt).toHaveBeenCalledWith(USER_ID, RESERVED);
    expect(read(result).body.lockedUntil).toBeNull();
  });

  it("reports the lock still in force when the refund changes nothing", async () => {
    const lockEnd = new Date(Date.now() + 15 * 60 * 1000);
    // Another check used up the limit while this one was waiting.
    vi.mocked(releaseCodeAttempt).mockResolvedValue(lockEnd);
    vi.mocked(verifyFactorCode).mockRejectedValue(
      new ShelfError({ cause: null, message: "rate limited", label: "Auth" })
    );

    const { result } = await post({
      intent: "confirm-enrollment",
      factorId: "factor-new",
      otp: "123456",
    });

    const { status, body } = read(result);
    expect(status).toBe(500);
    expect(body.lockedUntil).toBe(lockEnd.toISOString());
  });

  it("still answers confirmed when the backup codes cannot be created", async () => {
    vi.mocked(countBackupCodes).mockResolvedValue(0);
    vi.mocked(generateBackupCodes).mockRejectedValue(new Error("db down"));
    vi.mocked(verifyFactorCode).mockResolvedValue(verifiedSession);

    const { result, store } = await post({
      intent: "confirm-enrollment",
      factorId: "factor-new",
      otp: "123456",
    });

    // The authenticator is already active: an error here would strand the
    // user on a form that can never succeed.
    const { status, body } = read(result);
    expect(status).toBe(200);
    expect(body.confirmed).toBe(true);
    expect(body.backupCodes).toBeUndefined();
    expect(body.backupCodesFailed).toBe(true);
    expect(store.get(authSessionKey)).toEqual(verifiedSession);
    expect(sendMfaChangedEmail).toHaveBeenCalledWith({
      userId: USER_ID,
      change: "authenticator-added",
    });
  });

  it("still answers confirmed when the wrong-code counter cannot be reset", async () => {
    vi.mocked(countBackupCodes).mockResolvedValue(3);
    vi.mocked(clearFailedCodeAttempts).mockRejectedValueOnce(
      new Error("db down")
    );
    vi.mocked(verifyFactorCode).mockResolvedValue(verifiedSession);

    const { result } = await post({
      intent: "confirm-enrollment",
      factorId: "factor-new",
      otp: "123456",
    });

    const { status, body } = read(result);
    expect(status).toBe(200);
    expect(body.confirmed).toBe(true);
    expect(body.backupCodesFailed).toBe(false);
  });

  it.each([
    ["was started elsewhere", { [mfaEnrollmentSessionKey]: "factor-other" }],
    ["was never started in this session", {}],
  ])(
    "refuses a factor that %s, without checking the code or counting an attempt",
    async (_label, seed) => {
      const { result } = await post(
        {
          intent: "confirm-enrollment",
          factorId: "factor-new",
          otp: "123456",
        },
        seed
      );

      const { status, body } = read(result);
      expect(status).toBe(400);
      expect(body.error?.message).toBe(
        "This setup is no longer active. Start again."
      );
      expect(reserveCodeAttempt).not.toHaveBeenCalled();
      expect(verifyFactorCode).not.toHaveBeenCalled();
    }
  );

  it("refuses a factor that is already verified, without counting an attempt", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);

    const { result } = await post(
      { intent: "confirm-enrollment", factorId: phone.id, otp: "123456" },
      { [mfaEnrollmentSessionKey]: phone.id }
    );

    expect(read(result).status).toBe(404);
    expect(reserveCodeAttempt).not.toHaveBeenCalled();
    expect(verifyFactorCode).not.toHaveBeenCalled();
    expect(sendMfaChangedEmail).not.toHaveBeenCalled();
  });

  it("keeps the refreshed session when the code is rejected", async () => {
    const refreshed: AuthSession = {
      ...signedIn,
      accessToken: "signed-in-access-refreshed",
      refreshToken: "signed-in-refresh-refreshed",
    };
    // The check refreshed the session, then rejected the code.
    vi.mocked(verifyFactorCode).mockImplementation(({ onSessionRestored }) => {
      onSessionRestored?.(refreshed);
      return Promise.resolve(null);
    });

    const { result, store } = await post({
      intent: "confirm-enrollment",
      factorId: "factor-new",
      otp: "000000",
    });

    expect(read(result).status).toBe(400);
    expect(store.get(authSessionKey)).toEqual(refreshed);
  });

  it("answers a wrong code with an error and changes nothing", async () => {
    vi.mocked(verifyFactorCode).mockResolvedValue(null);

    const { result, store } = await post({
      intent: "confirm-enrollment",
      factorId: "factor-new",
      otp: "000000",
    });

    expect(read(result).status).toBe(400);
    expect(store.get(authSessionKey)).toEqual(signedIn);
    expect(reserveCodeAttempt).toHaveBeenCalledWith(USER_ID);
    expect(clearFailedCodeAttempts).not.toHaveBeenCalled();
    expect(generateBackupCodes).not.toHaveBeenCalled();
    expect(sendMfaChangedEmail).not.toHaveBeenCalled();
  });

  it("refuses with 429 while code entry is locked, without checking the code", async () => {
    const lockedUntil = new Date("2026-12-18T12:15:00.000Z");
    vi.mocked(reserveCodeAttempt).mockResolvedValue({
      allowed: false,
      lockedUntil,
    });

    const { result } = await post({
      intent: "confirm-enrollment",
      factorId: "factor-new",
      otp: "123456",
    });

    const { status, body } = read(result);
    expect(status).toBe(429);
    expect(body.lockedUntil).toBe(lockedUntil.toISOString());
    expect(verifyFactorCode).not.toHaveBeenCalled();
  });

  it("refuses a code that is not 6 digits without counting it", async () => {
    const { result } = await post({
      intent: "confirm-enrollment",
      factorId: "factor-new",
      otp: "12ab",
    });

    expect(read(result).status).toBe(400);
    expect(reserveCodeAttempt).not.toHaveBeenCalled();
  });
});

describe("account-details.security action: remove-authenticator", () => {
  it("refuses a factor that is not one of the user's, without checking the code", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);

    const { result } = await post({
      intent: "remove-authenticator",
      factorId: "someone-elses-factor",
      otp: "123456",
    });

    expect(read(result).status).toBe(404);
    expect(reserveCodeAttempt).not.toHaveBeenCalled();
    expect(verifyAnyFactorCode).not.toHaveBeenCalled();
    expect(removeFactor).not.toHaveBeenCalled();
  });

  it("changes nothing for a wrong code", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(null);

    const { result, store } = await post({
      intent: "remove-authenticator",
      factorId: phone.id,
      otp: "000000",
    });

    expect(read(result).status).toBe(400);
    expect(reserveCodeAttempt).toHaveBeenCalledWith(USER_ID);
    expect(removeFactor).not.toHaveBeenCalled();
    expect(clearBackupCodes).not.toHaveBeenCalled();
    expect(store.get(authSessionKey)).toEqual(signedIn);
    expect(sendMfaChangedEmail).not.toHaveBeenCalled();
  });

  it("refuses with 429 while code entry is locked, without checking the code", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(reserveCodeAttempt).mockResolvedValue({
      allowed: false,
      lockedUntil: new Date("2026-12-18T12:15:00.000Z"),
    });

    const { result } = await post({
      intent: "remove-authenticator",
      factorId: phone.id,
      otp: "123456",
    });

    expect(read(result).status).toBe(429);
    expect(verifyAnyFactorCode).not.toHaveBeenCalled();
    expect(removeFactor).not.toHaveBeenCalled();
  });

  it("deletes the backup codes before it removes the last authenticator, and stops when that fails", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(verifiedSession);
    vi.mocked(clearBackupCodes).mockRejectedValueOnce(
      new Error("database down")
    );

    const { result } = await post({
      intent: "remove-authenticator",
      factorId: phone.id,
      otp: "123456",
    });

    expect(read(result).status).toBe(500);
    // Codes that outlive the authenticator could open a later setup.
    expect(removeFactor).not.toHaveBeenCalled();
    expect(sendMfaChangedEmail).not.toHaveBeenCalled();
  });

  it("removes the last authenticator with the new session and clears the backup codes", async () => {
    // The list loaded before the removal decides whether it was the last one.
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(verifiedSession);
    vi.mocked(removeFactor).mockResolvedValue(afterRemovalSession);

    const { result, store } = await post({
      intent: "remove-authenticator",
      factorId: phone.id,
      otp: "123456",
    });

    expect(read(result).status).toBe(200);
    expect(verifyAnyFactorCode).toHaveBeenCalledWith({
      authSession: signedIn,
      code: "123456",
      clientIp: VISITOR_IP,
      onSessionRestored: expect.any(Function),
    });
    expect(clearFailedCodeAttempts).toHaveBeenCalledWith(USER_ID);
    // Removing a verified factor needs the aal2 session the code produced.
    expect(removeFactor).toHaveBeenCalledWith({
      authSession: verifiedSession,
      factorId: phone.id,
      clientIp: VISITOR_IP,
      onSessionRestored: expect.any(Function),
    });
    expect(store.get(authSessionKey)).toEqual(afterRemovalSession);
    expect(clearBackupCodes).toHaveBeenCalledWith(USER_ID);
    expect(listVerifiedFactors).toHaveBeenCalledTimes(1);
    expect(sendMfaChangedEmail).toHaveBeenCalledWith({
      userId: USER_ID,
      change: "authenticator-removed",
    });
  });

  it("keeps the backup codes while another authenticator remains", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone, tablet]);
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(verifiedSession);
    vi.mocked(removeFactor).mockResolvedValue(afterRemovalSession);

    await post({
      intent: "remove-authenticator",
      factorId: phone.id,
      otp: "123456",
    });

    expect(removeFactor).toHaveBeenCalled();
    expect(clearBackupCodes).not.toHaveBeenCalled();
    expect(listVerifiedFactors).toHaveBeenCalledTimes(1);
  });

  it("reports the failure when removing the last authenticator fails after its backup codes were deleted", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(verifiedSession);
    vi.mocked(removeFactor).mockRejectedValue(
      new ShelfError({ cause: null, message: "unenroll failed", label: "Auth" })
    );

    const { result } = await post({
      intent: "remove-authenticator",
      factorId: phone.id,
      otp: "123456",
    });

    // The codes go first by design; the user still holds the authenticator
    // and can generate a new set with it.
    expect(read(result).status).toBe(500);
    expect(clearBackupCodes).toHaveBeenCalledWith(USER_ID);
    expect(sendMfaChangedEmail).not.toHaveBeenCalled();
  });
});

describe("account-details.security action: regenerate-backup-codes", () => {
  it("returns a new set for a correct code and stores the new session", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(verifiedSession);

    const { result, store } = await post({
      intent: "regenerate-backup-codes",
      otp: "123456",
    });

    expect(reserveCodeAttempt).toHaveBeenCalledWith(USER_ID);
    expect(store.get(authSessionKey)).toEqual(verifiedSession);
    expect(clearFailedCodeAttempts).toHaveBeenCalledWith(USER_ID);
    expect(read(result).body.backupCodes).toEqual(TEN_CODES);
    expect(sendMfaChangedEmail).toHaveBeenCalledWith({
      userId: USER_ID,
      change: "backup-codes-regenerated",
    });
  });

  it("refuses with 429 while code entry is locked, without checking the code", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(reserveCodeAttempt).mockResolvedValue({
      allowed: false,
      lockedUntil: new Date("2026-12-18T12:15:00.000Z"),
    });

    const { result } = await post({
      intent: "regenerate-backup-codes",
      otp: "123456",
    });

    expect(read(result).status).toBe(429);
    expect(verifyAnyFactorCode).not.toHaveBeenCalled();
    expect(generateBackupCodes).not.toHaveBeenCalled();
  });

  it("creates nothing for a wrong code", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([phone]);
    vi.mocked(verifyAnyFactorCode).mockResolvedValue(null);

    const { result } = await post({
      intent: "regenerate-backup-codes",
      otp: "000000",
    });

    expect(read(result).status).toBe(400);
    expect(generateBackupCodes).not.toHaveBeenCalled();
    expect(clearFailedCodeAttempts).not.toHaveBeenCalled();
    expect(sendMfaChangedEmail).not.toHaveBeenCalled();
  });

  it("refuses a user without an authenticator, without counting an attempt", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([]);

    const { result } = await post({
      intent: "regenerate-backup-codes",
      otp: "123456",
    });

    expect(read(result).status).toBe(400);
    expect(reserveCodeAttempt).not.toHaveBeenCalled();
    expect(generateBackupCodes).not.toHaveBeenCalled();
  });
});
