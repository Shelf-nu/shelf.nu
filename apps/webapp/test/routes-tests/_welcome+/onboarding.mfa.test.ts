// @vitest-environment node

/**
 * Onboarding and two-factor authentication.
 *
 * Setting a password during onboarding signs the person in again with it. That
 * re-login is a first-factor sign-in, so a user with an authenticator gets no
 * full session from it: the rest of onboarding still runs once, and the
 * browser goes to `/mfa-challenge` with the page's normal destination parked
 * in the pending slot.
 *
 * @see {@link file://./../../../app/routes/_welcome+/onboarding.tsx}
 * @see {@link file://./../../../app/modules/auth/mfa/complete-sign-in.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PASSWORD_ACCESS_TOKEN,
  sessionContext,
} from "@helpers/session-context";
import { createActionArgs } from "@mocks/remix";
import type { AuthSession } from "@server/session";
import { authSessionKey, pendingAuthSessionKey } from "@server/session";

import { hasVerifiedFactor } from "~/modules/auth/mfa/factors.server";
import { signInWithEmail } from "~/modules/auth/service.server";
import { upsertBusinessIntel } from "~/modules/business-intel/service.server";
import { serializeSignupIntent } from "~/modules/signup-intent/cookie.server";
import { getUserByID, updateUser } from "~/modules/user/service.server";
import { action } from "~/routes/_welcome+/onboarding";
import { createStripeCustomer } from "~/utils/stripe.server";

// why: preventing Prisma from trying to connect to a real database during tests
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: business intel is collected so the whole action runs; the welcome
// email stays off.
vi.mock("~/config/shelf.config", () => ({
  config: {
    collectBusinessIntel: true,
    sendOnboardingEmail: false,
  },
}));

// why: the account update and the attribution write touch the database.
vi.mock("~/modules/user/service.server", () => ({
  getUserByID: vi.fn(),
  updateUser: vi.fn(),
}));
vi.mock("~/modules/business-intel/service.server", () => ({
  upsertBusinessIntel: vi.fn(),
}));
// why: the invited-user branch resolves the workspace name from the database.
vi.mock("~/modules/organization/service.server", () => ({
  getOrganizationById: vi.fn(),
}));
// why: creating the Stripe customer calls Stripe; the tests count the calls.
vi.mock("~/utils/stripe.server", () => ({
  createStripeCustomer: vi.fn(),
}));
// why: the re-login after setting a password is a Supabase call.
vi.mock("~/modules/auth/service.server", () => ({
  signInWithEmail: vi.fn(),
  getAuthUserById: vi.fn(),
}));
// why: the factor lookup calls the Supabase admin API; each test sets whether
// the user has an authenticator.
vi.mock("~/modules/auth/mfa/factors.server", () => ({
  hasVerifiedFactor: vi.fn(),
}));

const USER = {
  id: "user-123",
  email: "test@example.com",
  firstName: "Test",
  lastName: "Person",
  createdWithInvite: false,
  onboarded: false,
  userOrganizations: [],
};

/** The session the person had before onboarding set their password. */
const sessionBeforePassword: AuthSession = {
  accessToken: PASSWORD_ACCESS_TOKEN,
  refreshToken: "refresh-before",
  userId: USER.id,
  email: USER.email,
  expiresIn: 3600,
  expiresAt: 9999999999,
};

/** The session the re-login with the new password opens. */
const sessionAfterPassword: AuthSession = {
  ...sessionBeforePassword,
  refreshToken: "refresh-after",
};

/** Where onboarding sends a Team trial signup. */
const TEAM_TRIAL_DESTINATION = "/select-plan?plan=team&trial=true";

/** Submits onboarding with a new password and a Team trial intent. */
async function submitWithPassword() {
  const { store, context } = sessionContext({
    signedIn: sessionBeforePassword,
  });
  const intentCookie = (
    await serializeSignupIntent({ plan: "team", trial: true })
  ).split(";")[0];
  const request = new Request("http://localhost:3000/onboarding", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: intentCookie,
    },
    body: new URLSearchParams({
      username: "test-person",
      firstName: USER.firstName,
      lastName: USER.lastName,
      userSignedUpWithPassword: "false",
      password: "correct-horse-battery",
      confirmPassword: "correct-horse-battery",
      jobTitle: "Operations Manager",
      teamSize: "Small team (2-10)",
      companyName: "ZZ Test Co",
      referralSource: "Google search",
    }),
  });
  const response = (await action(
    createActionArgs({ context, request, params: {} })
  )) as Response;
  return { store, context, response };
}

describe("onboarding action: two-factor authentication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getUserByID).mockResolvedValue(USER as never);
    vi.mocked(updateUser).mockResolvedValue({
      ...USER,
      customerId: null,
    } as never);
    vi.mocked(upsertBusinessIntel).mockResolvedValue({} as never);
    vi.mocked(createStripeCustomer).mockResolvedValue({} as never);
    vi.mocked(signInWithEmail).mockResolvedValue(sessionAfterPassword);
  });

  it("signs a user without an authenticator in with the new session", async () => {
    vi.mocked(hasVerifiedFactor).mockResolvedValue(false);

    const { store, response } = await submitWithPassword();

    expect(response.status).toBe(302);
    // The optional "protect your account" step carries the destination along.
    expect(response.headers.get("Location")).toBe(
      `/secure-account?next=${encodeURIComponent(TEAM_TRIAL_DESTINATION)}`
    );
    expect(store.get(authSessionKey)).toEqual(sessionAfterPassword);
    expect(store.has(pendingAuthSessionKey)).toBe(false);
    expect(createStripeCustomer).toHaveBeenCalledTimes(1);
  });

  it("offers the optional authenticator step to a non-SSO user without one", async () => {
    vi.mocked(hasVerifiedFactor).mockResolvedValue(false);

    const { response } = await submitWithPassword();

    expect(response.headers.get("Location")).toBe(
      `/secure-account?next=${encodeURIComponent(TEAM_TRIAL_DESTINATION)}`
    );
    // The same cookies as the plain redirect: the intent cookie is consumed.
    const intentCookie = response.headers
      .getSetCookie()
      .find((value) => value.startsWith("signup-intent="));
    expect(intentCookie).toContain("Max-Age=0");
  });

  it("sends an SSO user straight to the destination", async () => {
    vi.mocked(updateUser).mockResolvedValue({
      ...USER,
      sso: true,
      customerId: null,
    } as never);
    vi.mocked(hasVerifiedFactor).mockResolvedValue(false);

    const { response } = await submitWithPassword();

    expect(response.headers.get("Location")).toBe(TEAM_TRIAL_DESTINATION);
    // Only the sign-in's own check ran; the optional step asked nothing more.
    expect(hasVerifiedFactor).toHaveBeenCalledTimes(1);
  });

  it("does not block onboarding when the factor lookup fails", async () => {
    // The sign-in's own check succeeds; only the optional step's lookup fails.
    vi.mocked(hasVerifiedFactor)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("unavailable"));

    const { response } = await submitWithPassword();

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(TEAM_TRIAL_DESTINATION);
  });

  it("finishes onboarding once, then sends a user with an authenticator to the code page", async () => {
    vi.mocked(hasVerifiedFactor).mockResolvedValue(true);

    const { store, context, response } = await submitWithPassword();

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/mfa-challenge");
    // Neither the old session nor the new one is a full sign-in now.
    expect(store.has(authSessionKey)).toBe(false);
    const pending = context.getPendingSession();
    expect(pending?.auth).toEqual(sessionAfterPassword);
    expect(pending?.redirectTo).toBe(TEAM_TRIAL_DESTINATION);
    // The rest of onboarding ran exactly once.
    expect(updateUser).toHaveBeenCalledTimes(1);
    expect(upsertBusinessIntel).toHaveBeenCalledTimes(1);
    expect(createStripeCustomer).toHaveBeenCalledTimes(1);
    // The intent cookie is consumed on this response, as on a full sign-in.
    const intentCookie = response.headers
      .getSetCookie()
      .find((value) => value.startsWith("signup-intent="));
    expect(intentCookie).toContain("Max-Age=0");
  });
});
