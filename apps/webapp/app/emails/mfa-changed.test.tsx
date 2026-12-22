/**
 * Rendering tests for the two-factor authentication security email: each
 * change carries its own subject and key sentence in both the HTML and the
 * plain text, and every copy carries the greeting, the not-you notice, the
 * link to the security page and the sign-off.
 *
 * @see {@link file://./mfa-changed.tsx}
 */
import { describe, expect, it, vi } from "vitest";

// why: env vars are read at import time; the logo and shelf.config.ts import
// from this module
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

import {
  MFA_CHANGE_COPY,
  mfaChangedEmailHtml,
  mfaChangedEmailText,
} from "./mfa-changed";
import type { MfaChange } from "./mfa-changed";

const SECURITY_URL = "https://app.shelf.nu/account-details/security";
const NOTICE =
  "Was this not you? Someone else may have access to your account. Reset your password right away, then contact our support team.";

const CASES: Array<{ change: MfaChange; subject: string; sentence: string }> = [
  {
    change: "authenticator-added",
    subject: "An authenticator app was added to your Shelf account",
    sentence:
      "When you sign in, we will now ask for a 6-digit code from that app after your password.",
  },
  {
    change: "authenticator-removed",
    subject: "An authenticator app was removed from your Shelf account",
    sentence: "Codes from that app can no longer be used to sign in.",
  },
  {
    change: "backup-codes-regenerated",
    subject: "New backup codes were created for your Shelf account",
    sentence: "Your previous backup codes no longer work.",
  },
  {
    change: "backup-code-used",
    subject: "A backup code was used to sign in to your Shelf account",
    sentence:
      "To stay protected, set up two-factor authentication again from your security settings.",
  },
  {
    change: "reset-by-support",
    subject: "Two-factor authentication was reset on your Shelf account",
    sentence:
      "Shelf support has reset two-factor authentication on your account.",
  },
];

describe("two-factor authentication changed email", () => {
  it.each(CASES)(
    "carries the subject and key sentence for $change in HTML and text",
    async ({ change, subject, sentence }) => {
      expect(MFA_CHANGE_COPY[change].subject).toBe(subject);

      const html = await mfaChangedEmailHtml({ firstName: "Sam", change });
      const text = mfaChangedEmailText({ firstName: "Sam", change });
      const visible =
        new DOMParser().parseFromString(html, "text/html").body.textContent ??
        "";

      for (const body of [visible, text]) {
        expect(body).toContain("Hey Sam,");
        expect(body).toContain(sentence);
        expect(body).toContain(NOTICE);
        expect(body).toContain("The Shelf Team");
      }
      expect(html).toContain(`href="${SECURITY_URL}"`);
      expect(text).toContain(SECURITY_URL);
    }
  );

  it("greets without a name when none is known", async () => {
    const html = await mfaChangedEmailHtml({
      firstName: "",
      change: "authenticator-added",
    });
    const text = mfaChangedEmailText({
      firstName: "",
      change: "authenticator-added",
    });
    expect(text).toContain("Hey,");
    expect(html).not.toContain("Hey undefined");
  });

  it("contains no em or en dash", async () => {
    for (const { change } of CASES) {
      const html = await mfaChangedEmailHtml({ firstName: "Sam", change });
      const text = mfaChangedEmailText({ firstName: "Sam", change });
      expect(html).not.toMatch(/[\u2013\u2014]|&mdash;|&ndash;/);
      expect(text).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
