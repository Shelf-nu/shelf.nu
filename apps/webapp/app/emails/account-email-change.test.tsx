/**
 * The notice sent to the old address after an email change, on an instance
 * that has no support address configured: the notice still tells the owner
 * what to do, without an empty address in the sentence.
 *
 * @see {@link file://./account-email-change.tsx}
 */
import { describe, expect, it, vi } from "vitest";

// why: SUPPORT_EMAIL is optional configuration; this instance leaves it unset.
// The other values are read at import time by the logo and shelf.config.ts.
vi.mock("~/utils/env", () => ({
  SERVER_URL: "https://app.shelf.nu",
  SUPPORT_EMAIL: undefined,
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
  emailChangedEmailHtml,
  emailChangedEmailText,
} from "./account-email-change";

describe("email changed notice without a support address", () => {
  it("asks the owner to contact support, naming no address", async () => {
    const props = { firstName: "Sam", newEmail: "new@example.com" };

    for (const body of [
      emailChangedEmailText(props),
      await emailChangedEmailHtml(props),
    ]) {
      expect(body).toContain("Contact our support team right away.");
      expect(body).not.toContain("undefined");
    }
  });
});
