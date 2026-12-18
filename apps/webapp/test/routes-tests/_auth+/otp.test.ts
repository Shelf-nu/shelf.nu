import type { ActionFunctionArgs, AppLoadContext } from "react-router";

import {
  PASSWORD_ACCESS_TOKEN,
  sessionContext,
} from "@helpers/session-context";
import { USER_EMAIL, USER_ID, ORGANIZATION_ID } from "@mocks/user";
import { authSessionKey, pendingAuthSessionKey } from "@server/session";

import { hasVerifiedFactor } from "~/modules/auth/mfa/factors.server";

import { verifyOtpAndSignin } from "~/modules/auth/service.server";
import {
  getSelectedOrganization,
  setSelectedOrganizationIdCookie,
} from "~/modules/organization/context.server";
import { createUser, findUserById } from "~/modules/user/service.server";
import { generateUniqueUsername } from "~/modules/user/utils.server";
import { detectFormatPrefsFromHints } from "~/utils/date-format";

import { action } from "~/routes/_auth+/otp";

// @vitest-environment node
// 👋 see https://vitest.dev/guide/environment.html#environments-for-specific-files

// why: exercise the OTP signup action without hitting Supabase/Prisma; we only
// assert the format-pref detection is wired into the createUser call.
vitest.mock("~/modules/auth/service.server", () => ({
  verifyOtpAndSignin: vitest.fn(),
}));
// why: the factor lookup calls the Supabase admin API; each test sets whether
// the user has an authenticator (none unless a test says otherwise).
vitest.mock("~/modules/auth/mfa/factors.server", () => ({
  hasVerifiedFactor: vitest.fn(),
}));
vitest.mock("~/modules/user/service.server", () => ({
  createUser: vitest.fn(),
  findUserById: vitest.fn(),
}));
vitest.mock("~/modules/user/utils.server", () => ({
  generateUniqueUsername: vitest.fn(),
}));
vitest.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: vitest.fn(),
  setSelectedOrganizationIdCookie: vitest.fn(),
}));
// why: importing the otp route transitively loads ~/database/db.server, whose
// module-level `void db.$connect()` rejects with P1001 in a DB-less test env and
// surfaces as an unhandled rejection. The action reaches db only through the
// already-mocked services, so a bare stub is sufficient.
vitest.mock("~/database/db.server", () => ({ db: {} }));
// why: keep the pure detector real elsewhere but pin its output so the assertion
// is deterministic regardless of the host ICU/locale data.
vitest.mock("~/utils/date-format", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, detectFormatPrefsFromHints: vitest.fn() };
});

const username = `test-user-${USER_ID}`;
const DETECTED = {
  dateFormat: "YYYY_MM_DD",
  timeFormat: "H24",
  weekStart: "MONDAY",
  timeZone: "Asia/Tokyo",
} as const;

/**
 * Builds the otp action's args for a request, over an in-memory cookie
 * session so a test can read which slot the sign-in wrote.
 */
function actionArgs(
  request: Request,
  context: AppLoadContext = sessionContext().context
): ActionFunctionArgs {
  return { request, context, params: {} } as ActionFunctionArgs;
}

describe("otp action — format pref detection", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // @ts-expect-error missing vitest type
    verifyOtpAndSignin.mockResolvedValue({
      userId: USER_ID,
      email: USER_EMAIL,
      accessToken: PASSWORD_ACCESS_TOKEN,
    });
    vitest.mocked(hasVerifiedFactor).mockResolvedValue(false);
    // @ts-expect-error missing vitest type — user does not exist yet → signup branch
    findUserById.mockResolvedValue(null);
    // @ts-expect-error missing vitest type
    generateUniqueUsername.mockResolvedValue(username);
    // @ts-expect-error missing vitest type
    createUser.mockResolvedValue({ id: USER_ID });
    // @ts-expect-error missing vitest type
    getSelectedOrganization.mockResolvedValue({
      organizationId: ORGANIZATION_ID,
    });
    // @ts-expect-error missing vitest type
    setSelectedOrganizationIdCookie.mockResolvedValue("org-cookie");
    // @ts-expect-error missing vitest type
    detectFormatPrefsFromHints.mockReturnValue(DETECTED);
  });

  it("detects prefs from the request and passes them to createUser on signup", async () => {
    const formData = new FormData();
    formData.append("email", USER_EMAIL);
    formData.append("otp", "123456");

    const request = new Request("http://localhost/otp", {
      method: "POST",
      headers: {
        "accept-language": "ja-JP",
        // A present + valid CH-time-zone cookie makes the detected timezone
        // authoritative, so the full detected prefs are stamped on the new user.
        cookie: "CH-time-zone=Asia%2FTokyo",
      },
      body: formData,
    });
    await action(actionArgs(request));

    expect(detectFormatPrefsFromHints).toHaveBeenCalledTimes(1);
    expect(createUser).toHaveBeenCalledWith(
      expect.objectContaining({ formatPrefs: DETECTED })
    );
  });

  it("stamps a null timezone when the CH-time-zone cookie is absent (no UTC-fallback lock-in)", async () => {
    // Without the cookie the detected timezone is NOT authoritative, so it must
    // be persisted as null — the user's real zone is filled by the lazy backfill
    // on a later request that carries the cookie, rather than stuck on "UTC".
    const formData = new FormData();
    formData.append("email", USER_EMAIL);
    formData.append("otp", "123456");

    const request = new Request("http://localhost/otp", {
      method: "POST",
      headers: { "accept-language": "ja-JP" }, // no CH-time-zone cookie
      body: formData,
    });
    await action(actionArgs(request));

    expect(createUser).toHaveBeenCalledWith(
      expect.objectContaining({
        formatPrefs: { ...DETECTED, timeZone: null },
      })
    );
  });
});

describe("otp action — account resolution", () => {
  /** A sign-in request for the address as the person typed it. */
  function otpRequest(email: string) {
    const formData = new FormData();
    formData.append("email", email);
    formData.append("otp", "123456");
    return new Request("http://localhost/otp", {
      method: "POST",
      body: formData,
    });
  }

  beforeEach(() => {
    vitest.clearAllMocks();
    // why: the verified auth session is the identity; the address case the
    // person typed does not change which auth user they are.
    // @ts-expect-error missing vitest type
    verifyOtpAndSignin.mockResolvedValue({
      userId: USER_ID,
      email: USER_EMAIL,
      accessToken: PASSWORD_ACCESS_TOKEN,
    });
    vitest.mocked(hasVerifiedFactor).mockResolvedValue(false);
    // @ts-expect-error missing vitest type
    generateUniqueUsername.mockResolvedValue(username);
    // @ts-expect-error missing vitest type
    getSelectedOrganization.mockResolvedValue({
      organizationId: ORGANIZATION_ID,
    });
    // @ts-expect-error missing vitest type
    setSelectedOrganizationIdCookie.mockResolvedValue("org-cookie");
    // @ts-expect-error missing vitest type
    detectFormatPrefsFromHints.mockReturnValue(DETECTED);
  });

  it("passes the visitor's address to Supabase with the code check", async () => {
    // why: a self-hosted instance with one proxy in front, so the proxy's
    // X-Forwarded-For entry names the visitor.
    vitest.stubEnv("FLY_APP_NAME", "");
    vitest.stubEnv("TRUSTED_PROXY_HOPS", "1");
    // @ts-expect-error missing vitest type
    findUserById.mockResolvedValue({ id: USER_ID, onboarded: true });
    const request = otpRequest(USER_EMAIL);
    request.headers.set("X-Forwarded-For", "203.0.113.7");

    try {
      await action(actionArgs(request));
    } finally {
      vitest.unstubAllEnvs();
    }

    // Supabase counts its per-IP limits against the visitor, not this server.
    expect(verifyOtpAndSignin).toHaveBeenCalledWith(USER_EMAIL, "123456", {
      clientIp: "203.0.113.7",
    });
  });

  it("signs an existing account in without creating another, whatever case is typed", async () => {
    // why: the account already exists for this auth user.
    // @ts-expect-error missing vitest type
    findUserById.mockResolvedValue({ id: USER_ID, onboarded: true });

    await action(actionArgs(otpRequest(USER_EMAIL.toUpperCase())));

    expect(findUserById).toHaveBeenCalledWith(USER_ID);
    expect(createUser).not.toHaveBeenCalled();
  });

  it("forgets the list settings the browser kept from an earlier account", async () => {
    // @ts-expect-error missing vitest type
    findUserById.mockResolvedValue({ id: USER_ID, onboarded: true });
    const request = otpRequest(USER_EMAIL);
    request.headers.set(
      "Cookie",
      "org-9_bookingFilter_v2=cz1aWg%3D%3D; user-prefs=e30%3D"
    );

    const response = (await action(actionArgs(request))) as Response;
    const setCookies = response.headers.getSetCookie();

    expect(setCookies).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^org-9_bookingFilter_v2=;.*Max-Age=0/),
        expect.stringMatching(/^user-prefs=.*Max-Age=0/),
      ])
    );
  });

  it("carries on when a concurrent sign-in created the account first", async () => {
    // why: first read finds nothing, the create then loses the race, and the
    // second read finds the row the other request wrote.
    vitest
      .mocked(findUserById)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: USER_ID, onboarded: false });
    // @ts-expect-error missing vitest type
    createUser.mockRejectedValue(new Error("Unique constraint failed on id"));

    const response = await action(actionArgs(otpRequest(USER_EMAIL)));

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
  });

  it("reports the failure when the account still does not exist", async () => {
    // @ts-expect-error missing vitest type
    findUserById.mockResolvedValue(null);
    // @ts-expect-error missing vitest type
    createUser.mockRejectedValue(new Error("database unavailable"));

    const response = await action(actionArgs(otpRequest(USER_EMAIL)));

    expect(response).not.toBeInstanceOf(Response);
    expect(findUserById).toHaveBeenCalledTimes(2);
  });
});

describe("otp action: two-factor authentication", () => {
  /** A login with the email code, carrying an earlier visit's list cookie. */
  function loginRequest() {
    const formData = new FormData();
    formData.append("email", USER_EMAIL);
    formData.append("otp", "123456");
    return new Request("http://localhost/otp?mode=login", {
      method: "POST",
      headers: { Cookie: "org-9_bookingFilter_v2=cz1aWg%3D%3D" },
      body: formData,
    });
  }

  beforeEach(() => {
    vitest.clearAllMocks();
    // @ts-expect-error missing vitest type
    verifyOtpAndSignin.mockResolvedValue({
      userId: USER_ID,
      email: USER_EMAIL,
      accessToken: PASSWORD_ACCESS_TOKEN,
    });
    // @ts-expect-error missing vitest type
    findUserById.mockResolvedValue({ id: USER_ID, onboarded: true });
    // @ts-expect-error missing vitest type
    getSelectedOrganization.mockResolvedValue({
      organizationId: ORGANIZATION_ID,
    });
    // @ts-expect-error missing vitest type
    setSelectedOrganizationIdCookie.mockResolvedValue("org-cookie");
  });

  /** The cookies a sign-in sends whether or not a code is still owed. */
  function expectSignInCookies(response: Response) {
    const cookies = response.headers.getSetCookie();
    expect(cookies).toContain("org-cookie");
    expect(cookies).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^org-9_bookingFilter_v2=;.*Max-Age=0/),
      ])
    );
  }

  it("signs a user without an authenticator straight in", async () => {
    vitest.mocked(hasVerifiedFactor).mockResolvedValue(false);
    const { store, context } = sessionContext();

    const response = (await action(
      actionArgs(loginRequest(), context)
    )) as Response;

    expect(response.headers.get("Location")).toBe("/");
    expect(store.get(authSessionKey)).toMatchObject({ userId: USER_ID });
    expect(store.has(pendingAuthSessionKey)).toBe(false);
    expectSignInCookies(response);
  });

  it("sends a user with an authenticator to the code page without a session", async () => {
    vitest.mocked(hasVerifiedFactor).mockResolvedValue(true);
    const { store, context } = sessionContext();

    const response = (await action(
      actionArgs(loginRequest(), context)
    )) as Response;

    expect(response.headers.get("Location")).toBe("/mfa-challenge");
    expect(store.has(authSessionKey)).toBe(false);
    const pending = context.getPendingSession();
    expect(pending?.auth.userId).toBe(USER_ID);
    expect(pending?.redirectTo).toBe("/");
    expectSignInCookies(response);
  });
});
