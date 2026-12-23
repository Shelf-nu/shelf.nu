/**
 * Tests for `completeSignIn`: a sign-in strong enough on its own becomes a
 * full session, one that still owes an authenticator code is parked in the
 * pending slot and grants nothing, and a failed factor lookup sets no session.
 *
 * @see {@link file://./complete-sign-in.server.ts}
 */
import type { AppLoadContext } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthSession } from "@server/session";
import {
  authSessionKey,
  buildSessionContext,
  pendingAuthSessionKey,
} from "@server/session";
import { ShelfError } from "~/utils/error";
import { completeSignIn } from "./complete-sign-in.server";
import { hasVerifiedFactor } from "./factors.server";

// why: the factor lookup is a Supabase admin API call; each test sets whether
// the user has a verified authenticator.
vi.mock("./factors.server", () => ({
  hasVerifiedFactor: vi.fn(),
}));

/** Builds an unsigned JWT carrying the given claims. */
function token(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256" })}.${encode(claims)}.signature`;
}

const passwordToken = token({
  aal: "aal1",
  amr: [{ method: "password", timestamp: 1 }],
});
const samlToken = token({
  aal: "aal1",
  amr: [{ method: "sso/saml", timestamp: 1 }],
});

/** A session as Supabase issues it after the first factor. */
function authSession(accessToken: string): AuthSession {
  return {
    accessToken,
    refreshToken: "refresh-1",
    userId: "user-1",
    email: "test@example.com",
    expiresIn: 3600,
    expiresAt: 9999999999,
  };
}

/** An in-memory cookie session and a load context built over it. */
function contextOverFakeSession() {
  const store = new Map<string, unknown>();
  const session = {
    has: (k: string) => store.has(k),
    get: (k: string) => store.get(k),
    set: (k: string, v: unknown) => void store.set(k, v),
    unset: (k: string) => void store.delete(k),
  };
  const context = buildSessionContext(session) as unknown as AppLoadContext;
  return { store, context };
}

describe("completeSignIn", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("signs a user without an authenticator straight in", async () => {
    vi.mocked(hasVerifiedFactor).mockResolvedValue(false);
    const { store, context } = contextOverFakeSession();
    const auth = authSession(passwordToken);

    const result = await completeSignIn({
      context,
      authSession: auth,
      redirectTo: "/assets",
    });

    expect(result).toEqual({ destination: "/assets", pending: false });
    expect(store.get(authSessionKey)).toEqual(auth);
    expect(store.has(pendingAuthSessionKey)).toBe(false);
  });

  it("parks a user with an authenticator in the pending slot without signing them in", async () => {
    vi.mocked(hasVerifiedFactor).mockResolvedValue(true);
    const { store, context } = contextOverFakeSession();
    const auth = authSession(passwordToken);
    const before = Date.now();

    const result = await completeSignIn({
      context,
      authSession: auth,
      redirectTo: "/assets",
    });

    expect(result).toEqual({ destination: "/mfa-challenge", pending: true });
    expect(store.has(authSessionKey)).toBe(false);
    expect(context.isAuthenticated).toBe(false);
    const pending = context.getPendingSession();
    expect(pending?.auth).toEqual(auth);
    expect(pending?.redirectTo).toBe("/assets");
    expect(pending?.createdAt).toBeGreaterThanOrEqual(before);
  });

  it("drops a full session already in the browser when it parks a pending sign-in", async () => {
    vi.mocked(hasVerifiedFactor).mockResolvedValue(true);
    const { store, context } = contextOverFakeSession();
    // Someone else is already signed in on this browser.
    const otherUser = { ...authSession(passwordToken), userId: "user-2" };
    store.set(authSessionKey, otherUser);
    const auth = authSession(passwordToken);

    const result = await completeSignIn({
      context,
      authSession: auth,
      redirectTo: "/assets",
    });

    expect(result.pending).toBe(true);
    expect(store.has(authSessionKey)).toBe(false);
    expect(context.getPendingSession()?.auth).toEqual(auth);
  });

  it("signs a SAML sign-in straight in even when the user has an authenticator", async () => {
    vi.mocked(hasVerifiedFactor).mockResolvedValue(true);
    const { store, context } = contextOverFakeSession();
    const auth = authSession(samlToken);

    const result = await completeSignIn({
      context,
      authSession: auth,
      redirectTo: "/assets",
    });

    expect(result).toEqual({ destination: "/assets", pending: false });
    expect(store.get(authSessionKey)).toEqual(auth);
    expect(store.has(pendingAuthSessionKey)).toBe(false);
  });

  it("sets no session when the factor lookup fails", async () => {
    vi.mocked(hasVerifiedFactor).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Supabase is down",
        label: "Auth",
      })
    );
    const { store, context } = contextOverFakeSession();

    await expect(
      completeSignIn({
        context,
        authSession: authSession(passwordToken),
        redirectTo: "/assets",
      })
    ).rejects.toThrow("Supabase is down");

    expect(store.has(authSessionKey)).toBe(false);
    expect(store.has(pendingAuthSessionKey)).toBe(false);
  });
});
