/**
 * Tests for the "turn on two-factor" prompt: who is asked after sign-in, and
 * what each answer stores.
 *
 * @see {@link file://./setup-prompt.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ update: vi.fn() }));

// why: the database is not available in unit tests; only the user update is used
vi.mock("~/database/db.server", () => ({
  db: { user: { update: mocks.update } },
}));

import {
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

/** A password user who never answered the prompt. */
function user(
  overrides: Partial<Parameters<typeof getMfaSetupPrompt>[0]["user"]> = {}
) {
  return {
    sso: false,
    mfaPromptSnoozedUntil: null,
    mfaPromptSnoozeCount: 0,
    mfaPromptDeclinedAt: null,
    ...overrides,
  };
}

describe("getMfaSetupPrompt", () => {
  it("asks a password user without an authenticator, without offering 'Don't ask again' the first time", () => {
    expect(
      getMfaSetupPrompt({ accessToken: PASSWORD_AAL1, user: user(), now: NOW })
    ).toEqual({ show: true, canDecline: false });
  });

  it("offers 'Don't ask again' once the prompt was put off before", () => {
    expect(
      getMfaSetupPrompt({
        accessToken: PASSWORD_AAL1,
        user: user({
          mfaPromptSnoozeCount: 1,
          mfaPromptSnoozedUntil: new Date(NOW.getTime() - 1),
        }),
        now: NOW,
      })
    ).toEqual({ show: true, canDecline: true });
  });

  it("does not ask a session that completed the second step (the user has an authenticator)", () => {
    expect(
      getMfaSetupPrompt({
        accessToken: token({ aal: "aal2", amr: [{ method: "totp" }] }),
        user: user(),
        now: NOW,
      })
    ).toEqual({ show: false });
  });

  it("never asks a single sign-on user", () => {
    expect(
      getMfaSetupPrompt({
        accessToken: PASSWORD_AAL1,
        user: user({ sso: true }),
        now: NOW,
      })
    ).toEqual({ show: false });
    expect(
      getMfaSetupPrompt({
        accessToken: token({ aal: "aal1", amr: [{ method: "sso/saml" }] }),
        user: user(),
        now: NOW,
      })
    ).toEqual({ show: false });
  });

  it("stays hidden while snoozed and comes back when the snooze ends", () => {
    const snoozed = user({
      mfaPromptSnoozeCount: 1,
      mfaPromptSnoozedUntil: new Date(NOW.getTime() + 1),
    });
    expect(
      getMfaSetupPrompt({ accessToken: PASSWORD_AAL1, user: snoozed, now: NOW })
    ).toEqual({ show: false });
    expect(
      getMfaSetupPrompt({
        accessToken: PASSWORD_AAL1,
        user: snoozed,
        now: new Date(NOW.getTime() + 1),
      })
    ).toEqual({ show: true, canDecline: true });
  });

  it("never asks again after 'Don't ask again'", () => {
    expect(
      getMfaSetupPrompt({
        accessToken: PASSWORD_AAL1,
        user: user({ mfaPromptDeclinedAt: new Date("2026-01-01") }),
        now: NOW,
      })
    ).toEqual({ show: false });
  });

  it("does not ask when the token cannot be read", () => {
    expect(
      getMfaSetupPrompt({ accessToken: "not-a-jwt", user: user(), now: NOW })
    ).toEqual({ show: false });
  });
});

describe("answerMfaSetupPrompt", () => {
  beforeEach(() => {
    mocks.update.mockReset().mockResolvedValue({});
  });

  it("'Not now' hides it for 30 days and counts the snooze", async () => {
    await answerMfaSetupPrompt({
      userId: "user-1",
      answer: "snooze",
      now: NOW,
    });

    expect(MFA_PROMPT_SNOOZE_DAYS).toBe(30);
    expect(mocks.update).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: {
        mfaPromptSnoozedUntil: new Date(NOW.getTime() + 30 * DAY_MS),
        mfaPromptSnoozeCount: { increment: 1 },
      },
      select: { id: true },
    });
  });

  it("'Set up' hides it for a day without counting a snooze, so an unfinished setup is asked again tomorrow", async () => {
    await answerMfaSetupPrompt({ userId: "user-1", answer: "setup", now: NOW });

    expect(mocks.update).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { mfaPromptSnoozedUntil: new Date(NOW.getTime() + DAY_MS) },
      select: { id: true },
    });
  });

  it("'Don't ask again' records the decline", async () => {
    await answerMfaSetupPrompt({
      userId: "user-1",
      answer: "decline",
      now: NOW,
    });

    expect(mocks.update).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { mfaPromptDeclinedAt: NOW },
      select: { id: true },
    });
  });

  it("wraps a database failure in a ShelfError", async () => {
    mocks.update.mockRejectedValue(new Error("db down"));

    await expect(
      answerMfaSetupPrompt({ userId: "user-1", answer: "snooze", now: NOW })
    ).rejects.toMatchObject({ name: "ShelfError", status: 500 });
  });
});
