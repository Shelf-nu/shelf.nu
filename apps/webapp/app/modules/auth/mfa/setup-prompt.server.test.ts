/**
 * Tests for the "turn on two-factor" prompt: who is asked after sign-in, and
 * what each answer stores.
 *
 * @see {@link file://./setup-prompt.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  upsert: vi.fn(),
  hasVerifiedFactor: vi.fn(),
  loggerError: vi.fn(),
}));

// why: the database is not available in unit tests; only the reminder upsert is used
vi.mock("~/database/db.server", () => ({
  db: { accountSetupReminder: { upsert: mocks.upsert } },
}));
// why: the authenticator lookup calls the Supabase admin API
vi.mock("./factors.server", () => ({
  hasVerifiedFactor: mocks.hasVerifiedFactor,
}));
// why: assert a failed lookup is reported without writing to the console
vi.mock("~/utils/logger", () => ({ Logger: { error: mocks.loggerError } }));

import {
  MFA_PROMPT_FACTOR_LOOKUP_TIMEOUT_MS,
  MFA_PROMPT_SNOOZE_DAYS,
  answerMfaSetupPrompt,
  getMfaSetupPrompt,
} from "./setup-prompt.server";

const NOW = new Date("2027-01-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

/** Builds an unsigned JWT carrying the given claims. */
function token(claims: Record<string, unknown>) {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(claims)}.signature`;
}

const PASSWORD_AAL1 = token({ aal: "aal1", amr: [{ method: "password" }] });

type Args = Parameters<typeof getMfaSetupPrompt>[0];

/** Asks for a user without single sign-on who never answered, with `overrides`. */
function ask(overrides: Partial<Args> = {}) {
  return getMfaSetupPrompt({
    userId: "user-1",
    accessToken: PASSWORD_AAL1,
    sso: false,
    reminder: null,
    now: NOW,
    ...overrides,
  });
}

/** A stored reminder row. */
function reminder(overrides: Partial<NonNullable<Args["reminder"]>> = {}) {
  return {
    snoozedUntil: null,
    snoozeCount: 0,
    declinedAt: null,
    ...overrides,
  };
}

describe("getMfaSetupPrompt", () => {
  beforeEach(() => {
    mocks.hasVerifiedFactor.mockReset().mockResolvedValue(false);
    mocks.loggerError.mockReset();
  });

  it("asks someone without an authenticator, without offering 'Don't ask again' the first time", async () => {
    await expect(ask()).resolves.toEqual({ show: true, canDecline: false });
    expect(mocks.hasVerifiedFactor).toHaveBeenCalledWith("user-1");
  });

  it("offers 'Don't ask again' after an earlier 'Not now'", async () => {
    await expect(
      ask({
        reminder: reminder({
          snoozeCount: 1,
          snoozedUntil: new Date(NOW.getTime() - 1),
        }),
      })
    ).resolves.toEqual({ show: true, canDecline: true });
  });

  it("offers 'Don't ask again' after an unfinished setup too", async () => {
    await expect(
      ask({
        reminder: reminder({ snoozedUntil: new Date(NOW.getTime() - 1) }),
      })
    ).resolves.toEqual({ show: true, canDecline: true });
  });

  it("does not ask someone with an authenticator whose session is still aal1 (opened before the setup)", async () => {
    mocks.hasVerifiedFactor.mockResolvedValue(true);

    await expect(ask()).resolves.toEqual({ show: false });
  });

  it("stays hidden when the authenticator lookup fails, and reports it", async () => {
    mocks.hasVerifiedFactor.mockRejectedValue(new Error("supabase down"));

    await expect(ask()).resolves.toEqual({ show: false });
    expect(mocks.loggerError).toHaveBeenCalledTimes(1);
  });

  it("stays hidden when the authenticator lookup is too slow, without holding the page", async () => {
    vi.useFakeTimers();
    try {
      mocks.hasVerifiedFactor.mockReturnValue(new Promise(() => {}));

      const result = ask();
      await vi.advanceTimersByTimeAsync(MFA_PROMPT_FACTOR_LOOKUP_TIMEOUT_MS);

      await expect(result).resolves.toEqual({ show: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not ask a session that completed the second step, without a lookup", async () => {
    await expect(
      ask({ accessToken: token({ aal: "aal2", amr: [{ method: "totp" }] }) })
    ).resolves.toEqual({ show: false });
    expect(mocks.hasVerifiedFactor).not.toHaveBeenCalled();
  });

  it("never asks a single sign-on user", async () => {
    await expect(ask({ sso: true })).resolves.toEqual({ show: false });
    await expect(
      ask({
        accessToken: token({ aal: "aal1", amr: [{ method: "sso/saml" }] }),
      })
    ).resolves.toEqual({ show: false });
    expect(mocks.hasVerifiedFactor).not.toHaveBeenCalled();
  });

  it("asks someone who signed in with an emailed code", async () => {
    await expect(
      ask({ accessToken: token({ aal: "aal1", amr: [{ method: "otp" }] }) })
    ).resolves.toEqual({ show: true, canDecline: false });
  });

  it("stays hidden while snoozed and comes back when the snooze ends", async () => {
    const snoozed = reminder({
      snoozeCount: 1,
      snoozedUntil: new Date(NOW.getTime() + 1),
    });
    await expect(ask({ reminder: snoozed })).resolves.toEqual({ show: false });
    await expect(
      ask({ reminder: snoozed, now: new Date(NOW.getTime() + 1) })
    ).resolves.toEqual({ show: true, canDecline: true });
  });

  it("never asks again after 'Don't ask again'", async () => {
    await expect(
      ask({ reminder: reminder({ declinedAt: new Date("2026-01-01") }) })
    ).resolves.toEqual({ show: false });
  });

  it("does not ask when the token cannot be read", async () => {
    await expect(ask({ accessToken: "not-a-jwt" })).resolves.toEqual({
      show: false,
    });
  });
});

describe("answerMfaSetupPrompt", () => {
  beforeEach(() => {
    mocks.upsert.mockReset().mockResolvedValue({});
  });

  const where = {
    userId_kind: { userId: "user-1", kind: "TWO_FACTOR" },
  };

  it("'Not now' hides it for 30 days and counts the snooze", async () => {
    await answerMfaSetupPrompt({
      userId: "user-1",
      answer: "snooze",
      now: NOW,
    });

    const until = new Date(NOW.getTime() + 30 * DAY_MS);
    expect(MFA_PROMPT_SNOOZE_DAYS).toBe(30);
    expect(mocks.upsert).toHaveBeenCalledWith({
      where,
      create: {
        userId: "user-1",
        kind: "TWO_FACTOR",
        snoozedUntil: until,
        snoozeCount: 1,
      },
      update: { snoozedUntil: until, snoozeCount: { increment: 1 } },
      select: { userId: true },
    });
  });

  it("'Set up' hides it for a day without counting a snooze", async () => {
    await answerMfaSetupPrompt({ userId: "user-1", answer: "setup", now: NOW });

    const until = new Date(NOW.getTime() + DAY_MS);
    expect(mocks.upsert).toHaveBeenCalledWith({
      where,
      create: { userId: "user-1", kind: "TWO_FACTOR", snoozedUntil: until },
      update: { snoozedUntil: until },
      select: { userId: true },
    });
  });

  it("'Don't ask again' records the decline", async () => {
    await answerMfaSetupPrompt({
      userId: "user-1",
      answer: "decline",
      now: NOW,
    });

    expect(mocks.upsert).toHaveBeenCalledWith({
      where,
      create: { userId: "user-1", kind: "TWO_FACTOR", declinedAt: NOW },
      update: { declinedAt: NOW },
      select: { userId: true },
    });
  });

  it("wraps a database failure in a ShelfError", async () => {
    mocks.upsert.mockRejectedValue(new Error("db down"));

    await expect(
      answerMfaSetupPrompt({ userId: "user-1", answer: "snooze", now: NOW })
    ).rejects.toMatchObject({ name: "ShelfError", status: 500 });
  });
});
