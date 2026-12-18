/**
 * Tests for the Supabase MFA service: which factors count as verified, what a
 * code check returns (the new session, `null` for a wrong or expired code, a
 * thrown error for anything else), that enrollment first clears abandoned
 * factors, and that the visitor IP reaches every session-carrying client.
 *
 * @see {@link file://./factors.server.ts}
 */
import { AuthApiError } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  discardUnverifiedFactors,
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
  },
}));

// why: the session-carrying client restores a session over the network; the
// tests control the (possibly rotated) Supabase session it hands back.
const sessionClient = vi.hoisted(() => ({ session: null as unknown }));

vi.mock("~/integrations/supabase/client", () => ({
  getSupabaseAdmin: vi.fn(() => ({
    auth: { admin: { mfa: supabaseMocks.adminMfa } },
  })),
  getSupabaseForSession: vi.fn(() =>
    Promise.resolve({
      client: { auth: { mfa: supabaseMocks.userMfa } },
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
});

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
      userId: USER_ID,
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
        userId: USER_ID,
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
        userId: USER_ID,
        code: "000000",
      })
    ).resolves.toBeNull();
    expect(supabaseMocks.userMfa.challengeAndVerify).not.toHaveBeenCalled();
  });
});

describe("startEnrollment", () => {
  it("discards abandoned factors first, then returns the SVG, secret and session", async () => {
    supabaseMocks.adminMfa.listFactors.mockResolvedValue({
      data: {
        factors: [
          factor({ id: "kept" }),
          factor({ id: "abandoned", status: "unverified" }),
        ],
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
      qrCodeSvg: "<svg>qr</svg>",
      secret: "SECRET",
      authSession: { ...AUTH_SESSION, accessToken: "access-rotated" },
    });
    expect(supabaseMocks.adminMfa.deleteFactor).toHaveBeenCalledTimes(1);
    expect(supabaseMocks.adminMfa.deleteFactor).toHaveBeenCalledWith({
      id: "abandoned",
      userId: USER_ID,
    });
    expect(
      supabaseMocks.adminMfa.deleteFactor.mock.invocationCallOrder[0]
    ).toBeLessThan(supabaseMocks.userMfa.enroll.mock.invocationCallOrder[0]);
    expect(supabaseMocks.userMfa.enroll).toHaveBeenCalledWith({
      factorType: "totp",
      friendlyName: "Work phone",
    });
    expect(getSupabaseForSession).toHaveBeenCalledWith(AUTH_SESSION, {
      clientIp: CLIENT_IP,
    });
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
  it("deletes every factor of the user, verified or not", async () => {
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
  });

  it("throws a ShelfError when a delete fails", async () => {
    supabaseMocks.adminMfa.deleteFactor.mockResolvedValue({
      data: null,
      error: new AuthApiError("boom", 500, "unexpected_failure"),
    });

    await expect(removeAllFactors(USER_ID)).rejects.toMatchObject({
      name: "ShelfError",
      label: "Auth",
    });
  });
});

describe("discardUnverifiedFactors", () => {
  it("deletes only unverified factors", async () => {
    supabaseMocks.adminMfa.listFactors.mockResolvedValue({
      data: {
        factors: [
          factor({ id: "a" }),
          factor({ id: "b", status: "unverified" }),
        ],
      },
      error: null,
    });

    await discardUnverifiedFactors(USER_ID);

    expect(supabaseMocks.adminMfa.deleteFactor).toHaveBeenCalledTimes(1);
    expect(supabaseMocks.adminMfa.deleteFactor).toHaveBeenCalledWith({
      id: "b",
      userId: USER_ID,
    });
  });
});
