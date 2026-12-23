/**
 * Tests for the emails sent to the current address during an email change.
 * The confirmation code must arrive, so a failed send throws and the code
 * stays out of the logs. The notice after the change never throws, because
 * the change has already happened.
 *
 * @see {@link file://./email-change-emails.server.ts}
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
  sendEmailAndWait: vi.fn(),
  loggerError: vi.fn(),
}));

// why: sending real mail is a network call
vi.mock("~/emails/mail.server", () => ({
  sendEmailAndWait: mocks.sendEmailAndWait,
}));
// why: assert failures are reported without writing to the console
vi.mock("~/utils/logger", () => ({ Logger: { error: mocks.loggerError } }));

import {
  sendEmailChangeCodeEmail,
  sendEmailChangedNotice,
} from "./email-change-emails.server";

const USER = {
  id: "user-1",
  email: "current@example.com",
  firstName: "Sam",
  displayName: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sendEmailAndWait.mockResolvedValue(true);
});

describe("sendEmailChangeCodeEmail", () => {
  it("sends the code to the current address, naming the new one, with the body kept out of logs", async () => {
    await sendEmailChangeCodeEmail({
      user: USER,
      code: "482913",
      newEmail: "new@example.com",
    });

    const [email] = mocks.sendEmailAndWait.mock.calls[0];
    expect(email.to).toBe("current@example.com");
    expect(email.subject).not.toContain("482913");
    expect(email.secretBody).toBe(true);
    for (const body of [email.text, email.html]) {
      expect(body).toContain("482913");
      expect(body).toContain("new@example.com");
      expect(body).toContain("Sam");
    }
  });

  it("throws, without the code in the error, when the email is neither sent nor queued", async () => {
    mocks.sendEmailAndWait.mockResolvedValue(false);

    const error = await sendEmailChangeCodeEmail({
      user: USER,
      code: "482913",
      newEmail: "new@example.com",
    }).catch((e: unknown) => e);

    expect(error).toMatchObject({
      name: "ShelfError",
      message: expect.stringMatching(/current address/),
    });
    expect(JSON.stringify(error)).not.toContain("482913");
  });
});

describe("sendEmailChangedNotice", () => {
  it("tells the old address where the account moved, and how to reach support", async () => {
    await sendEmailChangedNotice({ user: USER, newEmail: "new@example.com" });

    const [email] = mocks.sendEmailAndWait.mock.calls[0];
    expect(email.to).toBe("current@example.com");
    for (const body of [email.text, email.html]) {
      expect(body).toContain("new@example.com");
      expect(body).toContain("support@shelf.nu");
    }
  });

  it("logs a failed send instead of throwing", async () => {
    mocks.sendEmailAndWait.mockRejectedValue(new Error("smtp down"));

    await expect(
      sendEmailChangedNotice({ user: USER, newEmail: "new@example.com" })
    ).resolves.toBeUndefined();
    expect(mocks.loggerError).toHaveBeenCalledTimes(1);
  });
});
