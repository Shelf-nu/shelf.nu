// @vitest-environment node
/**
 * Tests for the "turn on two-factor" prompt: who is asked after sign-in, how
 * little each page load looks up, and what each answer stores.
 *
 * @see {@link file://./setup-prompt.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  upsert: vi.fn(),
  hasVerifiedFactor: vi.fn(),
  loggerError: vi.fn(),
}));

// why: the database is not available in unit tests; only the reminder row is used
vi.mock("~/database/db.server", () => ({
  db: {
    accountSetupReminder: {
      findUnique: mocks.findUnique,
      upsert: mocks.upsert,
    },
  },
}));
// why: the authenticator lookup calls the Supabase admin API
vi.mock("./factors.server", () => ({
  hasVerifiedFactor: mocks.hasVerifiedFactor,
}));
// why: assert a failed lookup is reported without writing to the console
vi.mock("~/utils/logger", () => ({ Logger: { error: mocks.loggerError } }));

import {
  accountSetupReminderCookie,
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

/** A request carrying `cookie` as its Cookie header, if given. */
function requestWith(cookie?: string) {
  return new Request("https://localhost/assets", {
    headers: cookie ? { Cookie: cookie } : {},
  });
}

/** The `name=value` pair of a `Set-Cookie` header, as a browser sends it back. */
function cookiePair(setCookie: string) {
  return setCookie.split(";")[0];
}

/** Reads a `Set-Cookie` header back into the stored value. */
async function readCookie(setCookie: string) {
  return accountSetupReminderCookie.parse(cookiePair(setCookie)) as Promise<{
    userId: string;
    hiddenUntil: string;
  }>;
}

type Args = Parameters<typeof getMfaSetupPrompt>[0];

/** Asks for a user without single sign-on, with `overrides`. */
function ask(overrides: Partial<Args> = {}) {
  return getMfaSetupPrompt({
    request: requestWith(),
    userId: "user-1",
    accessToken: PASSWORD_AAL1,
    sso: false,
    now: NOW,
    ...overrides,
  });
}

/** A stored reminder row. */
function reminder(
  overrides: Partial<{
    snoozedUntil: Date | null;
    snoozeCount: number;
    declinedAt: Date | null;
  }> = {}
) {
  return { snoozedUntil: null, snoozeCount: 0, declinedAt: null, ...overrides };
}

describe("getMfaSetupPrompt", () => {
  beforeEach(() => {
    mocks.findUnique.mockReset().mockResolvedValue(null);
    mocks.hasVerifiedFactor.mockReset().mockResolvedValue(false);
    mocks.loggerError.mockReset();
  });

  it("asks someone who never answered, without offering 'Don't ask again' the first time", async () => {
    await expect(ask()).resolves.toEqual({
      prompt: { show: true, canDecline: false },
      headers: [],
    });
    expect(mocks.hasVerifiedFactor).toHaveBeenCalledWith("user-1");
  });

  it("offers 'Don't ask again' once the person answered before", async () => {
    mocks.findUnique.mockResolvedValue(
      reminder({ snoozeCount: 1, snoozedUntil: new Date(NOW.getTime() - 1) })
    );
    expect((await ask()).prompt).toEqual({ show: true, canDecline: true });

    mocks.findUnique.mockResolvedValue(
      reminder({ snoozedUntil: new Date(NOW.getTime() - 1) })
    );
    expect((await ask()).prompt).toEqual({ show: true, canDecline: true });
  });

  it("looks nothing up for a session that completed the second step, or single sign-on", async () => {
    for (const overrides of [
      { accessToken: token({ aal: "aal2", amr: [{ method: "totp" }] }) },
      { sso: true },
      { accessToken: token({ aal: "aal1", amr: [{ method: "sso/saml" }] }) },
      { accessToken: "not-a-jwt" },
    ]) {
      await expect(ask(overrides)).resolves.toEqual({
        prompt: { show: false },
        headers: [],
      });
    }
    expect(mocks.findUnique).not.toHaveBeenCalled();
    expect(mocks.hasVerifiedFactor).not.toHaveBeenCalled();
  });

  it("asks someone who signed in with an emailed code", async () => {
    const result = await ask({
      accessToken: token({ aal: "aal1", amr: [{ method: "otp" }] }),
    });
    expect(result.prompt).toEqual({ show: true, canDecline: false });
  });

  it("while snoozed, stays hidden and tells the browser until when", async () => {
    const snoozedUntil = new Date(NOW.getTime() + 3 * DAY_MS);
    mocks.findUnique.mockResolvedValue(
      reminder({ snoozeCount: 1, snoozedUntil })
    );

    const result = await ask();

    expect(result.prompt).toEqual({ show: false });
    expect(result.headers).toHaveLength(1);
    expect(result.headers[0]).toContain("Max-Age=259200");
    await expect(readCookie(result.headers[0])).resolves.toEqual({
      userId: "user-1",
      hiddenUntil: snoozedUntil.toISOString(),
    });
    expect(mocks.hasVerifiedFactor).not.toHaveBeenCalled();
  });

  it("skips the database read while this browser's cookie says hidden", async () => {
    mocks.findUnique.mockResolvedValue(
      reminder({ snoozedUntil: new Date(NOW.getTime() + DAY_MS) })
    );
    const [setCookie] = (await ask()).headers;
    mocks.findUnique.mockClear();

    const result = await ask({ request: requestWith(cookiePair(setCookie)) });

    expect(result).toEqual({ prompt: { show: false }, headers: [] });
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it("ignores a cookie that belongs to another user or has run out", async () => {
    mocks.findUnique.mockResolvedValue(
      reminder({ snoozedUntil: new Date(NOW.getTime() + DAY_MS) })
    );
    const [setCookie] = (await ask()).headers;
    mocks.findUnique.mockReset().mockResolvedValue(null);

    const otherUser = await ask({
      userId: "user-2",
      request: requestWith(cookiePair(setCookie)),
    });
    expect(otherUser.prompt).toEqual({ show: true, canDecline: false });

    const later = await ask({
      now: new Date(NOW.getTime() + 2 * DAY_MS),
      request: requestWith(cookiePair(setCookie)),
    });
    expect(later.prompt).toEqual({ show: true, canDecline: false });
  });

  it("ignores a cookie the server did not sign, and reads the row instead", async () => {
    const forged = `account-setup-reminder=${Buffer.from(
      encodeURIComponent(
        JSON.stringify({
          userId: "user-1",
          hiddenUntil: "9999-12-31T00:00:00.000Z",
        })
      )
    ).toString("base64")}`;

    const result = await ask({ request: requestWith(forged) });

    expect(result.prompt).toEqual({ show: true, canDecline: false });
    expect(mocks.findUnique).toHaveBeenCalledTimes(1);
  });

  it("never asks again after 'Don't ask again', and caches that for a long time", async () => {
    mocks.findUnique.mockResolvedValue(
      reminder({ declinedAt: new Date("2026-01-01") })
    );

    const result = await ask();

    expect(result.prompt).toEqual({ show: false });
    const { hiddenUntil } = await readCookie(result.headers[0]);
    expect(new Date(hiddenUntil).getTime()).toBeGreaterThan(
      NOW.getTime() + 300 * DAY_MS
    );
  });

  it("does not ask someone with an authenticator whose session is still aal1, and checks again after a day", async () => {
    mocks.hasVerifiedFactor.mockResolvedValue(true);

    const result = await ask();

    expect(result.prompt).toEqual({ show: false });
    const { hiddenUntil } = await readCookie(result.headers[0]);
    expect(hiddenUntil).toBe(new Date(NOW.getTime() + DAY_MS).toISOString());
  });

  it("stays hidden for this page, without caching, when a lookup fails", async () => {
    mocks.hasVerifiedFactor.mockRejectedValue(new Error("supabase down"));
    await expect(ask()).resolves.toEqual({
      prompt: { show: false },
      headers: [],
    });

    mocks.findUnique.mockRejectedValue(new Error("db down"));
    await expect(ask()).resolves.toEqual({
      prompt: { show: false },
      headers: [],
    });
    expect(mocks.loggerError).toHaveBeenCalledTimes(2);
  });

  it("stays hidden when the authenticator lookup is too slow, without holding the page", async () => {
    vi.useFakeTimers();
    try {
      mocks.hasVerifiedFactor.mockReturnValue(new Promise(() => {}));

      const result = ask();
      await vi.advanceTimersByTimeAsync(MFA_PROMPT_FACTOR_LOOKUP_TIMEOUT_MS);

      await expect(result).resolves.toEqual({
        prompt: { show: false },
        headers: [],
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("answerMfaSetupPrompt", () => {
  beforeEach(() => {
    mocks.upsert.mockReset().mockResolvedValue({});
  });

  const where = {
    userId_kind: { userId: "user-1", kind: "TWO_FACTOR" },
  };

  it("'Not now' hides it for 7 days, counts the snooze, and returns the cookie", async () => {
    const setCookie = await answerMfaSetupPrompt({
      userId: "user-1",
      answer: "snooze",
      now: NOW,
    });

    const until = new Date(NOW.getTime() + 7 * DAY_MS);
    expect(MFA_PROMPT_SNOOZE_DAYS).toBe(7);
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
    await expect(readCookie(setCookie)).resolves.toEqual({
      userId: "user-1",
      hiddenUntil: until.toISOString(),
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
