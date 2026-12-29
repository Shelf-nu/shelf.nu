/**
 * Tests for the Supabase MFA service: which factors count as verified, what a
 * code check returns (the new session, `null` for a wrong or expired code, a
 * thrown error for anything else), that enrollment first clears abandoned
 * factors through the user's own session, that a full reset ends every
 * session of the user, and that the visitor IP reaches every session-carrying
 * client.
 *
 * @see {@link file://./factors.server.ts}
 */
import { AuthApiError } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasVerifiedFactor,
  listVerifiedFactors,
  removeAllFactors,
  removeFactor,
  startEnrollment,
  verifyAnyFactorCode,
  verifyFactorCode,
} from "./factors.server";

// why: every function here ends in a Supabase Auth network call; the spies
// stand in for the admin API and for the user-scoped `auth.mfa` API.
const supabaseMocks = vi.hoisted(() => ({
  adminMfa: { listFactors: vi.fn(), deleteFactor: vi.fn() },
  userMfa: {
    enroll: vi.fn(),
    challengeAndVerify: vi.fn(),
    unenroll: vi.fn(),
    listFactors: vi.fn(),
  },
}));

// why: ending every session of a user is raw SQL against GoTrue's auth
// schema; the spy records the call (and its bound user id) instead of running
// it. `endAllSessionsForUser` itself stays real.
const dbMocks = vi.hoisted(() => ({ $executeRaw: vi.fn() }));
vi.mock("~/database/db.server", () => ({ db: dbMocks }));

// why: the session-carrying client restores a session over the network; the
// tests control the (possibly rotated) Supabase session it hands back.
const sessionClient = vi.hoisted(() => ({
  /** The session the client is restored with. */
  session: null as unknown,
  /**
   * The session the client holds after its calls, when a call refreshed it
   * on the way. `null` means it still holds the restored one.
   */
  afterCalls: null as unknown,
}));

vi.mock("~/integrations/supabase/client", () => ({
  getSupabaseAdmin: vi.fn(() => ({
    auth: { admin: { mfa: supabaseMocks.adminMfa } },
  })),
  getSupabaseForSession: vi.fn(() =>
    Promise.resolve({
      client: {
        auth: {
          mfa: supabaseMocks.userMfa,
          getSession: () =>
            Promise.resolve({
              data: {
                session: sessionClient.afterCalls ?? sessionClient.session,
              },
              error: null,
            }),
        },
      },
      session: sessionClient.session,
    })
  ),
}));

const { getSupabaseForSession } = await import(
  "~/integrations/supabase/client"
);

const USER_ID = "user-1";
const CLIENT_IP = "203.0.113.7";

/** The session the caller holds before any call. */
const AUTH_SESSION = {
  accessToken: "access-old",
  refreshToken: "refresh-old",
  userId: USER_ID,
  email: "test@example.com",
  expiresIn: 3600,
  expiresAt: 1_000,
};

/** Builds a factor shaped as the admin API lists it. */
function factor(overrides: Record<string, unknown>) {
  return {
    id: "factor-1",
    friendly_name: "Phone",
    factor_type: "totp",
    status: "verified",
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

/** What `challengeAndVerify` returns on a right code: a new token pair. */
const VERIFIED = {
  access_token: "access-new",
  refresh_token: "refresh-new",
  token_type: "bearer",
  expires_in: 3600,
  user: { id: USER_ID, email: "test@example.com" },
};

/**
 * The Supabase session the session-carrying client holds, shaped as
 * `setSession` returns it.
 *
 * @param accessToken - The access token it holds
 * @param refreshToken - The refresh token it holds
 */
function heldSession(accessToken: string, refreshToken: string) {
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: 1_000,
    user: { id: USER_ID, email: "test@example.com" },
  };
}

const WRONG_CODE = new AuthApiError(
  "Invalid TOTP code entered",
  422,
  "mfa_verification_failed"
);

beforeEach(() => {
  vi.clearAllMocks();
  sessionClient.session = heldSession("access-old", "refresh-old");
  sessionClient.afterCalls = null;
  supabaseMocks.adminMfa.listFactors.mockResolvedValue({
    data: { factors: [factor({})] },
    error: null,
  });
  supabaseMocks.adminMfa.deleteFactor.mockResolvedValue({
    data: { id: "factor-1" },
    error: null,
  });
  supabaseMocks.userMfa.enroll.mockResolvedValue({
    data: {
      id: "factor-new",
      type: "totp",
      totp: {
        qr_code: "data:image/svg+xml;utf-8,<svg>qr</svg>",
        secret: "SECRET",
        uri: "otpauth://totp/x",
      },
    },
    error: null,
  });
  supabaseMocks.userMfa.challengeAndVerify.mockResolvedValue({
    data: VERIFIED,
    error: null,
  });
  supabaseMocks.userMfa.unenroll.mockResolvedValue({
    data: { id: "factor-1" },
    error: null,
  });
  supabaseMocks.userMfa.listFactors.mockResolvedValue({
    data: { all: [], totp: [], phone: [], webauthn: [] },
    error: null,
  });
  dbMocks.$executeRaw.mockResolvedValue(2);
});

/**
 * Whether `endAllSessionsForUser` ran for the user: its SQL binds the user id.
 *
 * @param userId - The user whose sessions should have been ended
 * @returns `true` when the raw delete ran with that user id bound
 */
function sessionsEndedFor(userId: string) {
  return dbMocks.$executeRaw.mock.calls.some((call: unknown[]) =>
    call.slice(1).includes(userId)
  );
}

describe("listVerifiedFactors", () => {
  it("keeps only verified authenticator-app factors", async () => {
    supabaseMocks.adminMfa.listFactors.mockResolvedValue({
      data: {
        factors: [
          factor({ id: "a", friendly_name: "Phone" }),
          factor({ id: "b", status: "unverified" }),
          factor({ id: "c", factor_type: "phone" }),
          factor({ id: "d", factor_type: "webauthn" }),
          factor({ id: "e", friendly_name: undefined }),
        ],
      },
      error: null,
    });

    await expect(listVerifiedFactors(USER_ID)).resolves.toEqual([
      { id: "a", friendlyName: "Phone", createdAt: "2026-12-01T00:00:00Z" },
      { id: "e", friendlyName: null, createdAt: "2026-12-01T00:00:00Z" },
    ]);
    expect(supabaseMocks.adminMfa.listFactors).toHaveBeenCalledWith({
      userId: USER_ID,
    });
  });

  it("throws a ShelfError when Supabase fails", async () => {
    supabaseMocks.adminMfa.listFactors.mockResolvedValue({
      data: null,
      error: new AuthApiError("boom", 500, "unexpected_failure"),
    });

    await expect(listVerifiedFactors(USER_ID)).rejects.toMatchObject({
      name: "ShelfError",
      label: "Auth",
    });
  });
});

describe("hasVerifiedFactor", () => {
  it("is true with a verified factor and false with only unverified ones", async () => {
    await expect(hasVerifiedFactor(USER_ID)).resolves.toBe(true);

    supabaseMocks.adminMfa.listFactors.mockResolvedValue({
      data: { factors: [factor({ status: "unverified" })] },
      error: null,
    });
    await expect(hasVerifiedFactor(USER_ID)).resolves.toBe(false);
  });
});

describe("verifyFactorCode", () => {
  it("returns the new session Supabase issued, not the one passed in", async () => {
    const result = await verifyFactorCode({
      authSession: AUTH_SESSION,
      factorId: "factor-1",
      code: "123456",
      clientIp: CLIENT_IP,
    });

    expect(result).toMatchObject({
      accessToken: "access-new",
      refreshToken: "refresh-new",
      userId: USER_ID,
      email: "test@example.com",
      expiresIn: 3600,
    });
    expect(result?.expiresAt).toBeGreaterThan(Date.now() / 1000);
    expect(supabaseMocks.userMfa.challengeAndVerify).toHaveBeenCalledWith({
      factorId: "factor-1",
      code: "123456",
    });
    expect(getSupabaseForSession).toHaveBeenCalledWith(AUTH_SESSION, {
      clientIp: CLIENT_IP,
    });
  });

  it("returns null for a wrong code", async () => {
    supabaseMocks.userMfa.challengeAndVerify.mockResolvedValue({
      data: null,
      error: WRONG_CODE,
    });

    await expect(
      verifyFactorCode({
        authSession: AUTH_SESSION,
        factorId: "factor-1",
        code: "000000",
      })
    ).resolves.toBeNull();
  });

  it("hands over the session it restored, even when the code is rejected", async () => {
    sessionClient.session = heldSession("access-rotated", "refresh-new");
    supabaseMocks.userMfa.challengeAndVerify.mockResolvedValue({
      data: null,
      error: WRONG_CODE,
    });
    const onSessionRestored = vi.fn();

    await expect(
      verifyFactorCode({
        authSession: AUTH_SESSION,
        factorId: "factor-1",
        code: "000000",
        onSessionRestored,
      })
    ).resolves.toBeNull();

    expect(onSessionRestored).toHaveBeenCalledWith(
      expect.objectContaining({
        accessToken: "access-rotated",
        refreshToken: "refresh-new",
      })
    );
  });

  it("returns null for an expired challenge", async () => {
    supabaseMocks.userMfa.challengeAndVerify.mockResolvedValue({
      data: null,
      error: new AuthApiError("expired", 422, "mfa_challenge_expired"),
    });

    await expect(
      verifyFactorCode({
        authSession: AUTH_SESSION,
        factorId: "factor-1",
        code: "000000",
      })
    ).resolves.toBeNull();
  });

  it("throws for any other failure, without Sentry capture for a rate limit", async () => {
    supabaseMocks.userMfa.challengeAndVerify.mockResolvedValue({
      data: null,
      error: new AuthApiError("slow down", 429, "over_request_rate_limit"),
    });
    await expect(
      verifyFactorCode({
        authSession: AUTH_SESSION,
        factorId: "factor-1",
        code: "000000",
      })
    ).rejects.toMatchObject({ label: "Auth", shouldBeCaptured: false });

    supabaseMocks.userMfa.challengeAndVerify.mockResolvedValue({
      data: null,
      error: new AuthApiError("not found", 404, "mfa_factor_not_found"),
    });
    await expect(
      verifyFactorCode({
        authSession: AUTH_SESSION,
        factorId: "factor-1",
        code: "000000",
      })
    ).rejects.toMatchObject({ label: "Auth", shouldBeCaptured: true });
  });
});

describe("verifyAnyFactorCode", () => {
  it("counts as rejected when a factor fails after another one rejected the code", async () => {
    supabaseMocks.adminMfa.listFactors.mockResolvedValue({
      data: { factors: [factor({ id: "a" }), factor({ id: "b" })] },
      error: null,
    });
    supabaseMocks.userMfa.challengeAndVerify
      .mockResolvedValueOnce({ data: null, error: WRONG_CODE })
      .mockResolvedValueOnce({ data: null, error: new Error("rate limited") });

    // Throwing here would let the caller give the attempt back, although the
    // first factor has already said the code is wrong.
    await expect(
      verifyAnyFactorCode({ authSession: AUTH_SESSION, code: "000000" })
    ).resolves.toBeNull();
  });

  it("throws when the first factor fails before any answered", async () => {
    supabaseMocks.adminMfa.listFactors.mockResolvedValue({
      data: { factors: [factor({ id: "a" }), factor({ id: "b" })] },
      error: null,
    });
    supabaseMocks.userMfa.challengeAndVerify.mockResolvedValueOnce({
      data: null,
      error: new Error("rate limited"),
    });

    await expect(
      verifyAnyFactorCode({ authSession: AUTH_SESSION, code: "000000" })
    ).rejects.toMatchObject({ name: "ShelfError" });
  });

  it("hands over the session a call refreshed on the way, when the code is rejected", async () => {
    supabaseMocks.adminMfa.listFactors.mockResolvedValue({
      data: { factors: [factor({ id: "a" })] },
      error: null,
    });
    supabaseMocks.userMfa.challengeAndVerify.mockResolvedValue({
      data: null,
      error: WRONG_CODE,
    });
    sessionClient.afterCalls = heldSession("access-later", "refresh-later");
    const onSessionRestored = vi.fn();

    await verifyAnyFactorCode({
      authSession: AUTH_SESSION,
      code: "000000",
      onSessionRestored,
    });

    expect(onSessionRestored).toHaveBeenLastCalledWith(
      expect.objectContaining({
        accessToken: "access-later",
        refreshToken: "refresh-later",
      })
    );
  });

  it("tries each verified factor and returns the session of the one that matches", async () => {
    supabaseMocks.adminMfa.listFactors.mockResolvedValue({
      data: {
        factors: [
          factor({ id: "a" }),
          factor({ id: "b", status: "unverified" }),
          factor({ id: "c" }),
        ],
      },
      error: null,
    });
    supabaseMocks.userMfa.challengeAndVerify
      .mockResolvedValueOnce({ data: null, error: WRONG_CODE })
      .mockResolvedValueOnce({ data: VERIFIED, error: null });

    const result = await verifyAnyFactorCode({
      authSession: AUTH_SESSION,
      code: "123456",
      clientIp: CLIENT_IP,
    });

    expect(result).toMatchObject({ accessToken: "access-new" });
    expect(
      supabaseMocks.userMfa.challengeAndVerify.mock.calls.map(
        ([args]) => args.factorId
      )
    ).toEqual(["a", "c"]);
    expect(getSupabaseForSession).toHaveBeenCalledWith(AUTH_SESSION, {
      clientIp: CLIENT_IP,
    });
  });

  it("returns null when no factor accepts the code", async () => {
    supabaseMocks.userMfa.challengeAndVerify.mockResolvedValue({
      data: null,
      error: WRONG_CODE,
    });

    await expect(
      verifyAnyFactorCode({
        authSession: AUTH_SESSION,
        code: "000000",
      })
    ).resolves.toBeNull();
  });

  it("returns null without calling Supabase when the user has no verified factor", async () => {
    supabaseMocks.adminMfa.listFactors.mockResolvedValue({
      data: { factors: [] },
      error: null,
    });

    await expect(
      verifyAnyFactorCode({
        authSession: AUTH_SESSION,
        code: "000000",
      })
    ).resolves.toBeNull();
    expect(supabaseMocks.userMfa.challengeAndVerify).not.toHaveBeenCalled();
  });
});

describe("startEnrollment", () => {
  it("returns the session a call refreshed on the way", async () => {
    supabaseMocks.userMfa.listFactors.mockResolvedValue({
      data: { all: [] },
      error: null,
    });
    supabaseMocks.userMfa.enroll.mockResolvedValue({
      data: {
        id: "factor-new",
        totp: { uri: "otpauth://totp/Shelf:test?secret=ABC", secret: "ABC" },
      },
      error: null,
    });
    sessionClient.afterCalls = heldSession("access-later", "refresh-later");

    const result = await startEnrollment({
      authSession: AUTH_SESSION,
      friendlyName: "Phone",
    });

    expect(result.authSession).toMatchObject({
      accessToken: "access-later",
      refreshToken: "refresh-later",
    });
  });

  it("hands over the session it restored when the enrollment fails", async () => {
    sessionClient.session = heldSession("access-rotated", "refresh-new");
    supabaseMocks.userMfa.listFactors.mockResolvedValue({
      data: { all: [] },
      error: null,
    });
    supabaseMocks.userMfa.enroll.mockResolvedValue({
      data: null,
      error: new Error("enroll failed"),
    });
    const onSessionRestored = vi.fn();

    await expect(
      startEnrollment({
        authSession: AUTH_SESSION,
        friendlyName: "Phone",
        onSessionRestored,
      })
    ).rejects.toMatchObject({ name: "ShelfError" });

    expect(onSessionRestored).toHaveBeenCalledWith(
      expect.objectContaining({
        accessToken: "access-rotated",
        refreshToken: "refresh-new",
      })
    );
  });

  it("discards abandoned factors through the session, then returns the SVG, secret and session", async () => {
    supabaseMocks.userMfa.listFactors.mockResolvedValue({
      data: {
        all: [
          factor({ id: "kept" }),
          factor({ id: "abandoned", status: "unverified" }),
        ],
        totp: [factor({ id: "kept" })],
        phone: [],
        webauthn: [],
      },
      error: null,
    });
    sessionClient.session = heldSession("access-rotated", "refresh-old");

    const result = await startEnrollment({
      authSession: AUTH_SESSION,
      friendlyName: "Work phone",
      clientIp: CLIENT_IP,
    });

    expect(result).toEqual({
      factorId: "factor-new",
      qrCodeImage: expect.stringMatching(/^data:image\/gif;base64,/),
      secret: "SECRET",
      authSession: { ...AUTH_SESSION, accessToken: "access-rotated" },
    });
    expect(supabaseMocks.userMfa.unenroll).toHaveBeenCalledTimes(1);
    expect(supabaseMocks.userMfa.unenroll).toHaveBeenCalledWith({
      factorId: "abandoned",
    });
    expect(
      supabaseMocks.userMfa.unenroll.mock.invocationCallOrder[0]
    ).toBeLessThan(supabaseMocks.userMfa.enroll.mock.invocationCallOrder[0]);
    expect(supabaseMocks.adminMfa.deleteFactor).not.toHaveBeenCalled();
    expect(sessionsEndedFor(USER_ID)).toBe(false);
    expect(supabaseMocks.userMfa.enroll).toHaveBeenCalledWith({
      factorType: "totp",
      friendlyName: "Work phone",
      issuer: "Shelf",
    });
    expect(getSupabaseForSession).toHaveBeenCalledWith(AUTH_SESSION, {
      clientIp: CLIENT_IP,
    });
  });

  it("does not enroll when an abandoned factor cannot be discarded", async () => {
    supabaseMocks.userMfa.listFactors.mockResolvedValue({
      data: {
        all: [factor({ id: "abandoned", status: "unverified" })],
        totp: [],
        phone: [],
        webauthn: [],
      },
      error: null,
    });
    supabaseMocks.userMfa.unenroll.mockResolvedValue({
      data: null,
      error: new AuthApiError("boom", 500, "unexpected_failure"),
    });

    await expect(
      startEnrollment({ authSession: AUTH_SESSION, friendlyName: "Phone" })
    ).rejects.toMatchObject({ name: "ShelfError", label: "Auth" });
    expect(supabaseMocks.userMfa.enroll).not.toHaveBeenCalled();
  });

  it("throws a ShelfError when Supabase refuses the enrollment", async () => {
    supabaseMocks.userMfa.enroll.mockResolvedValue({
      data: null,
      error: new AuthApiError("conflict", 422, "mfa_factor_name_conflict"),
    });

    await expect(
      startEnrollment({ authSession: AUTH_SESSION, friendlyName: "Phone" })
    ).rejects.toMatchObject({ name: "ShelfError", label: "Auth" });
  });
});

describe("removeFactor", () => {
  it("unenrolls through the user's session and returns the session it holds", async () => {
    sessionClient.session = heldSession("access-old", "refresh-rotated");

    await expect(
      removeFactor({
        authSession: AUTH_SESSION,
        factorId: "factor-1",
        clientIp: CLIENT_IP,
      })
    ).resolves.toEqual({ ...AUTH_SESSION, refreshToken: "refresh-rotated" });
    expect(supabaseMocks.userMfa.unenroll).toHaveBeenCalledWith({
      factorId: "factor-1",
    });
    expect(getSupabaseForSession).toHaveBeenCalledWith(AUTH_SESSION, {
      clientIp: CLIENT_IP,
    });
  });

  it("throws a ShelfError when Supabase refuses", async () => {
    supabaseMocks.userMfa.unenroll.mockResolvedValue({
      data: null,
      error: new AuthApiError("needs aal2", 403, "insufficient_aal"),
    });

    await expect(
      removeFactor({ authSession: AUTH_SESSION, factorId: "factor-1" })
    ).rejects.toMatchObject({ name: "ShelfError", label: "Auth" });
  });
});

describe("removeAllFactors", () => {
  it("deletes every factor of the user, verified or not, then ends all their sessions", async () => {
    supabaseMocks.adminMfa.listFactors.mockResolvedValue({
      data: {
        factors: [
          factor({ id: "a" }),
          factor({ id: "b", status: "unverified" }),
        ],
      },
      error: null,
    });

    await removeAllFactors(USER_ID);

    expect(supabaseMocks.adminMfa.deleteFactor).toHaveBeenCalledWith({
      id: "a",
      userId: USER_ID,
    });
    expect(supabaseMocks.adminMfa.deleteFactor).toHaveBeenCalledWith({
      id: "b",
      userId: USER_ID,
    });
    expect(sessionsEndedFor(USER_ID)).toBe(true);
    expect(
      supabaseMocks.adminMfa.deleteFactor.mock.invocationCallOrder[1]
    ).toBeLessThan(dbMocks.$executeRaw.mock.invocationCallOrder[0]);
  });

  it("still ends all sessions, then throws, when a delete fails partway", async () => {
    supabaseMocks.adminMfa.listFactors.mockResolvedValue({
      data: { factors: [factor({ id: "a" }), factor({ id: "b" })] },
      error: null,
    });
    supabaseMocks.adminMfa.deleteFactor
      .mockResolvedValueOnce({ data: { id: "a" }, error: null })
      .mockResolvedValueOnce({
        data: null,
        error: new AuthApiError("boom", 500, "unexpected_failure"),
      });

    await expect(removeAllFactors(USER_ID)).rejects.toMatchObject({
      name: "ShelfError",
      label: "Auth",
      additionalData: { factorId: "b" },
    });
    expect(sessionsEndedFor(USER_ID)).toBe(true);
  });

  it("still ends all sessions, then throws, when the factors cannot be listed", async () => {
    supabaseMocks.adminMfa.listFactors.mockResolvedValue({
      data: null,
      error: new AuthApiError("boom", 500, "unexpected_failure"),
    });

    await expect(removeAllFactors(USER_ID)).rejects.toMatchObject({
      name: "ShelfError",
      label: "Auth",
    });
    expect(sessionsEndedFor(USER_ID)).toBe(true);
  });

  it("throws when the sessions cannot be ended", async () => {
    dbMocks.$executeRaw.mockRejectedValue(new Error("db down"));

    await expect(removeAllFactors(USER_ID)).rejects.toMatchObject({
      name: "ShelfError",
      message: "Something went wrong while logging out the user.",
    });
  });
});
