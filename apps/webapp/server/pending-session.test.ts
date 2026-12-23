/**
 * Tests for the pending sign-in slot: freshness window, that it grants no
 * access, and that sign-out and a full sign-in clear it.
 *
 * @see {@link file://./session.ts}
 */
import { describe, expect, it } from "vitest";
import {
  authSessionKey,
  buildSessionContext,
  isPendingAuthFresh,
  PENDING_AUTH_MAX_AGE_MS,
  pendingAuthSessionKey,
} from "./session";
import type { AuthSession, PendingAuthSession } from "./session";

const auth: AuthSession = {
  accessToken: "a",
  refreshToken: "r",
  userId: "u1",
  email: "test@example.com",
  expiresIn: 3600,
  expiresAt: 9999999999,
};

const pendingAt = (createdAt: number): PendingAuthSession => ({
  auth,
  redirectTo: "/assets",
  createdAt,
});

/** A plain in-memory stand-in for the cookie session. */
function fakeSession() {
  const store = new Map<string, unknown>();
  return {
    store,
    has: (k: string) => store.has(k),
    get: (k: string) => store.get(k),
    set: (k: string, v: unknown) => void store.set(k, v),
    unset: (k: string) => void store.delete(k),
  };
}

describe("isPendingAuthFresh", () => {
  it("is fresh at 9 minutes 59 seconds", () => {
    expect(
      isPendingAuthFresh(pendingAt(0), PENDING_AUTH_MAX_AGE_MS - 1000)
    ).toBe(true);
  });

  it("is stale at 10 minutes", () => {
    expect(isPendingAuthFresh(pendingAt(0), PENDING_AUTH_MAX_AGE_MS)).toBe(
      false
    );
  });
});

describe("pending slot in the session context", () => {
  it("keeps isAuthenticated false and getSession throwing with only a pending slot", () => {
    const s = fakeSession();
    const ctx = buildSessionContext(s);
    ctx.setPendingSession(pendingAt(Date.now()));

    expect(ctx.isAuthenticated).toBe(false);
    expect(() => ctx.getSession()).toThrow();
    expect(ctx.getPendingSession()?.auth.userId).toBe("u1");
  });

  it("returns null and clears the slot when stale", () => {
    const s = fakeSession();
    const ctx = buildSessionContext(s);
    ctx.setPendingSession(pendingAt(Date.now() - PENDING_AUTH_MAX_AGE_MS - 1));

    expect(ctx.getPendingSession()).toBeNull();
    expect(s.has(pendingAuthSessionKey)).toBe(false);
  });

  it("clearPendingSession empties the slot", () => {
    const s = fakeSession();
    const ctx = buildSessionContext(s);
    ctx.setPendingSession(pendingAt(Date.now()));
    ctx.clearPendingSession();
    expect(ctx.getPendingSession()).toBeNull();
  });

  it("setSession stores the auth slot and clears the pending slot", () => {
    const s = fakeSession();
    const ctx = buildSessionContext(s);
    ctx.setPendingSession(pendingAt(Date.now()));
    ctx.setSession(auth);

    expect(s.get(authSessionKey)).toEqual(auth);
    expect(s.has(pendingAuthSessionKey)).toBe(false);
  });

  it("destroySession clears both slots", () => {
    const s = fakeSession();
    const ctx = buildSessionContext(s);
    ctx.setSession(auth);
    ctx.setPendingSession(pendingAt(Date.now()));
    ctx.destroySession();

    expect(s.has(authSessionKey)).toBe(false);
    expect(s.has(pendingAuthSessionKey)).toBe(false);
  });
});
