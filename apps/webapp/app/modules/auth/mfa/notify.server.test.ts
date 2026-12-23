/**
 * Tests for the two-factor emails. The change notification sends one email to
 * the account's address and never throws, because a mail problem must not
 * block a sign-in or a settings change. The setup code email throws when it
 * cannot be sent, because the user cannot go on without it.
 *
 * @see {@link file://./notify.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// why: env vars are read at import time by the logo and shelf.config.ts
vi.mock("~/utils/env", () => ({
  SERVER_URL: "https://app.shelf.nu",
  SUPPORT_EMAIL: "support@shelf.nu",
  SEND_ONBOARDING_EMAIL: false,
  ENABLE_PREMIUM_FEATURES: false,
  FREE_TRIAL_DAYS: "7",
  DISABLE_SIGNUP: false,
  DISABLE_SSO: false,
  ENABLE_SCIM: false,
  SHOW_HOW_DID_YOU_FIND_US: false,
  COLLECT_BUSINESS_INTEL: false,
  GEOCODING_USER_AGENT: "",
}));

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  sendEmailAndWait: vi.fn(),
  loggerError: vi.fn(),
}));

// why: the database is not available in unit tests; only the user lookup is used
vi.mock("~/database/db.server", () => ({
  db: { user: { findUnique: mocks.findUnique } },
}));
// why: sending real mail is a network call
vi.mock("~/emails/mail.server", () => ({
  sendEmailAndWait: mocks.sendEmailAndWait,
}));
// why: assert failures are reported without writing to the console
vi.mock("~/utils/logger", () => ({ Logger: { error: mocks.loggerError } }));

import { sendMfaChangedEmail, sendMfaSetupCodeEmail } from "./notify.server";

describe("sendMfaChangedEmail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue({
      email: "test@example.com",
      firstName: "Sam",
      displayName: "Sam",
    });
    mocks.sendEmailAndWait.mockResolvedValue(true);
  });

  it("sends the email for the change to the account address", async () => {
    await sendMfaChangedEmail({
      userId: "user-1",
      change: "authenticator-removed",
    });

    expect(mocks.sendEmailAndWait).toHaveBeenCalledTimes(1);
    const payload = mocks.sendEmailAndWait.mock.calls[0][0];
    expect(payload.to).toBe("test@example.com");
    expect(payload.subject).toBe(
      "An authenticator app was removed from your Shelf account"
    );
    expect(payload.html).toContain("Sam");
    expect(payload.text).toContain("Hey Sam,");
  });

  it("resolves and logs when the mail send throws", async () => {
    mocks.sendEmailAndWait.mockRejectedValue(new Error("smtp down"));
    await expect(
      sendMfaChangedEmail({ userId: "user-1", change: "authenticator-added" })
    ).resolves.toBeUndefined();
    expect(mocks.loggerError).toHaveBeenCalledTimes(1);
  });

  it("resolves and logs when the user does not exist", async () => {
    mocks.findUnique.mockResolvedValue(null);
    await expect(
      sendMfaChangedEmail({ userId: "gone", change: "backup-code-used" })
    ).resolves.toBeUndefined();
    expect(mocks.sendEmailAndWait).not.toHaveBeenCalled();
    expect(mocks.loggerError).toHaveBeenCalledTimes(1);
  });

  it("resolves and logs when the user lookup fails", async () => {
    mocks.findUnique.mockRejectedValue(new Error("db down"));
    await expect(
      sendMfaChangedEmail({ userId: "user-1", change: "reset-by-support" })
    ).resolves.toBeUndefined();
    expect(mocks.loggerError).toHaveBeenCalledTimes(1);
  });
});

describe("sendMfaSetupCodeEmail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue({
      email: "test@example.com",
      firstName: "Sam",
      displayName: "Sam",
    });
    mocks.sendEmailAndWait.mockResolvedValue(true);
  });

  it("sends the code to the account address, and keeps it out of the subject", async () => {
    await sendMfaSetupCodeEmail({ userId: "user-1", code: "482913" });

    expect(mocks.sendEmailAndWait).toHaveBeenCalledTimes(1);
    const payload = mocks.sendEmailAndWait.mock.calls[0][0];
    expect(payload.to).toBe("test@example.com");
    expect(payload.subject).not.toContain("482913");
    expect(payload.html).toContain("482913");
    expect(payload.text).toContain("482913");
    expect(payload.text).toContain("Hey Sam,");
    expect(payload.text).toContain("10 minutes");
    expect(payload.text).toContain("Was this not you?");
    expect(payload.text).toContain("The Shelf Team");
    expect(payload.secretBody).toBe(true);
  });

  it.each([
    [
      "the email is neither sent nor queued",
      () => mocks.sendEmailAndWait.mockResolvedValue(false),
    ],
    [
      "the mail send throws",
      () => mocks.sendEmailAndWait.mockRejectedValue(new Error("smtp down")),
    ],
    ["the user is not found", () => mocks.findUnique.mockResolvedValue(null)],
  ])("throws a message for the user when %s", async (_label, arrange) => {
    arrange();

    await expect(
      sendMfaSetupCodeEmail({ userId: "user-1", code: "482913" })
    ).rejects.toMatchObject({
      message: "We could not email your code. Try again in a moment.",
      // The code never travels in the error.
      additionalData: { userId: "user-1" },
    });
  });
});
