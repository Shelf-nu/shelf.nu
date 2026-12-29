/**
 * account-details.general action — updateFormatPrefs intent test
 *
 * Verifies the settings action parses the four concrete format-preference
 * fields and forwards them to updateUser with the caller's id.
 *
 * @see {@link file://./account-details.general.tsx}
 */
import { OrganizationRoles } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs } from "@mocks/remix";

import { refreshAccessToken } from "~/modules/auth/service.server";
import * as userService from "~/modules/user/service.server";
import * as rolesServer from "~/utils/roles.server";
import { sendEmail } from "~/emails/mail.server";
import {
  assertEmailChangeAllowed,
  SSO_EMAIL_CHANGE_REFUSED_MESSAGE,
} from "~/modules/auth/sso-enforcement.server";
import { ShelfError } from "~/utils/error";

import {
  action,
  clientAction,
} from "~/routes/_layout+/account-details.general";

// @vitest-environment node

// why: isolate the action from the real permission check + DB write; we only
// assert the parse → updateUser wiring for the new intent.
vi.mock("~/modules/user/service.server", () => ({
  updateUser: vi.fn(),
  updateProfilePicture: vi.fn(),
  getUserByID: vi.fn(),
  getUserWithContact: vi.fn(),
  updateUserEmail: vi.fn(),
}));

vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: importing the route module transitively loads ~/database/db.server, whose
// module-level `void db.$connect()` rejects with P1001 in a DB-less test env and
// surfaces as an unhandled rejection. The updateFormatPrefs path only touches db
// through already-mocked services, so a bare stub is sufficient.
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: sendNotification pushes to an SSE emitter with no test transport.
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

// why: the deleteUser intent sends two real emails; these are also the sinks
// the recipient assertions are made against.
vi.mock("~/emails/mail.server", () => ({
  sendEmail: vi.fn(),
}));

// why: the SSO decision behind an email change has its own tests
// (sso-enforcement.server.test.ts); here only whether the action asks it before
// starting the change matters. The message constant stays real.
vi.mock("~/modules/auth/sso-enforcement.server", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("~/modules/auth/sso-enforcement.server")
    >();
  return {
    SSO_EMAIL_CHANGE_REFUSED_MESSAGE: actual.SSO_EMAIL_CHANGE_REFUSED_MESSAGE,
    assertEmailChangeAllowed: vi.fn(),
  };
});

// why: the SSO domain list for the new-email schema is read from auth.sso_domains.
vi.mock("~/utils/sso.server", () => ({
  getConfiguredSSODomains: vi.fn().mockResolvedValue([]),
}));

const { mockGenerateLink, mockVerifyOtp, mockSignOut, mockGetSupabaseAdmin } =
  vi.hoisted(() => {
    const mockGenerateLink = vi.fn();
    const mockVerifyOtp = vi.fn();
    const mockSignOut = vi.fn();
    return {
      mockGenerateLink,
      mockVerifyOtp,
      mockSignOut,
      mockGetSupabaseAdmin: vi.fn(
        (_options?: { clientIp?: string | null }) => ({
          auth: {
            verifyOtp: mockVerifyOtp,
            admin: { generateLink: mockGenerateLink, signOut: mockSignOut },
          },
        })
      ),
    };
  });
// why: starting and confirming an email change are Supabase Auth network
// calls; the spies record whether the change was started and which visitor
// address the client was built with.
vi.mock("~/integrations/supabase/client", () => ({
  getSupabaseAdmin: mockGetSupabaseAdmin,
}));

// why: refreshing the session after an email change is a Supabase call; the
// test asserts on what it is handed.
vi.mock("~/modules/auth/service.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/modules/auth/service.server")>()),
  refreshAccessToken: vi.fn(),
}));

// why: the factor lookup calls the Supabase admin API. The member in the
// email-change case has an authenticator, so a refresh that were ever treated
// as a new sign-in would show up as a pending sign-in.
vi.mock("~/modules/auth/mfa/factors.server", () => ({
  hasVerifiedFactor: vi.fn().mockResolvedValue(true),
}));

// why: emailed confirmation codes live in the database; their rules (one a
// minute, once each, bound to the new address) have their own tests in
// confirmation-code.server.test.ts. Here the fake accepts EMAILED_CODE only.
vi.mock("~/modules/auth/confirmation-code.server", () => ({
  issueConfirmationCode: vi.fn(),
  withdrawConfirmationCode: vi.fn(),
  consumeConfirmationCode: vi.fn(),
  restoreConfirmationCode: vi.fn(),
}));

// why: these send mail; the tests check who they are sent to and with what.
vi.mock("~/modules/auth/email-change-emails.server", () => ({
  sendEmailChangeCodeEmail: vi.fn(),
  sendEmailChangedNotice: vi.fn(),
}));

// why: the lock guarding authenticator codes lives in the database; the
// tests only check that an email change never touches it.
vi.mock("~/modules/auth/mfa/attempts.server", () => ({
  reserveCodeAttempt: vi.fn(),
  releaseCodeAttempt: vi.fn(),
  clearFailedCodeAttempts: vi.fn(),
}));

/** The code the fake confirmation-code table issues and accepts. */
const EMAILED_CODE = "482913";

/** What spending EMAILED_CODE returns: the moment it was spent. */
const SPENT = { spentAt: new Date("2026-12-23T12:01:00.000Z") };

beforeEach(async () => {
  const codes = await import("~/modules/auth/confirmation-code.server");
  vi.mocked(codes.issueConfirmationCode).mockResolvedValue({
    issued: true,
    code: EMAILED_CODE,
  });
  vi.mocked(codes.consumeConfirmationCode).mockImplementation((_s, typed) =>
    Promise.resolve(typed === EMAILED_CODE ? SPENT : null)
  );
});

/** Asserts the lock guarding authenticator codes was never touched. */
async function expectAuthenticatorLockUntouched() {
  const attempts = await import("~/modules/auth/mfa/attempts.server");
  expect(attempts.reserveCodeAttempt).not.toHaveBeenCalled();
  expect(attempts.releaseCodeAttempt).not.toHaveBeenCalled();
  expect(attempts.clearFailedCodeAttempts).not.toHaveBeenCalled();
}

describe("account-details.general action — updateFormatPrefs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(rolesServer.requirePermission).mockResolvedValue({} as never);
  });

  it("forwards the four concrete fields to updateUser", async () => {
    const body = new URLSearchParams({
      intent: "updateFormatPrefs",
      type: "updateFormatPrefs",
      dateFormat: "DD_MM_YYYY",
      timeFormat: "H24",
      weekStart: "MONDAY",
      timeZone: "Europe/London",
    });

    const request = new Request("http://localhost/account-details/general", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });

    const context = {
      getSession: () => ({
        userId: "user-1",
        email: "u@example.com",
      }),
    };

    await action(createActionArgs({ request, context: context as never }));

    expect(userService.updateUser).toHaveBeenCalledWith({
      id: "user-1",
      dateFormat: "DD_MM_YYYY",
      timeFormat: "H24",
      weekStart: "MONDAY",
      timeZone: "Europe/London",
    });
  });
});

describe("account-details.general action — deleteUser recipients", () => {
  /**
   * The confirmation email used `parsedData.email` — a form field validated
   * only as `z.string()` — as its `to:` address. Any authenticated user could
   * therefore make Shelf send a Shelf-branded email, from Shelf's sending
   * domain, to an address of their choosing: a spam relay borrowing our
   * deliverability reputation.
   *
   * detail.dev finding D061.
   */
  beforeEach(() => {
    vi.clearAllMocks();
    // Typed rather than `as never`: the deleteUser branch reads nothing off
    // this result, but `as never` would also accept a shape that no longer
    // matches if `requirePermission` changes. `as unknown as` is still needed
    // because this is a deliberate partial — the branch under test does not
    // touch the other fields.
    vi.mocked(rolesServer.requirePermission).mockResolvedValue({
      organizationId: "org-1",
      role: OrganizationRoles.OWNER,
    } as unknown as Awaited<ReturnType<typeof rolesServer.requirePermission>>);
  });

  /** POSTs a deletion request claiming `claimedEmail` in the form body. */
  async function requestDeletion(claimedEmail: string) {
    const body = new URLSearchParams({
      intent: "deleteUser",
      type: "deleteUser",
      email: claimedEmail,
      reason: "no longer needed",
    });

    await action(
      createActionArgs({
        request: new Request("http://localhost/account-details/general", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        }),
        context: {
          getSession: () => ({ userId: "user-1", email: "owner@example.com" }),
        } as never,
      })
    );
  }

  it("never sends to an address supplied by the form", async () => {
    await requestDeletion("victim@example.com");

    const recipients = vi.mocked(sendEmail).mock.calls.map(([args]) => args.to);

    // The attacker-chosen address must not appear as a recipient at all.
    expect(recipients).not.toContain("victim@example.com");
  });

  it("sends the confirmation to the SESSION's address", async () => {
    await requestDeletion("victim@example.com");

    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "owner@example.com",
        subject: "Delete account request received",
      })
    );
  });

  it("reports the SESSION's address to the admin, not the claimed one", async () => {
    // The admin notification is where a human reviews the request, so showing
    // it an address the account does not own is its own problem.
    await requestDeletion("victim@example.com");

    const adminCall = vi
      .mocked(sendEmail)
      .mock.calls.find(([args]) => args.subject === "Delete account request");

    expect(adminCall?.[0].text).toContain("owner@example.com");
    expect(adminCall?.[0].text).not.toContain("victim@example.com");
  });
});

describe("account-details.general action - initiateEmailChange SSO guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(rolesServer.requirePermission).mockResolvedValue({} as never);
    vi.mocked(userService.getUserByID).mockResolvedValue({
      id: "user-1",
      email: "member@sso-corp.com",
    } as never);
    // A taken address ends the action right after the code request, without
    // rendering the verification email.
    mockGenerateLink.mockResolvedValue({
      data: null,
      error: { code: "email_exists", message: "taken" },
    });
  });

  /** POSTs an email change to `newEmail` for the signed-in member. */
  async function requestEmailChange(newEmail: string) {
    const body = new URLSearchParams({
      intent: "initiateEmailChange",
      type: "initiateEmailChange",
      email: newEmail,
      confirmEmail: newEmail,
    });

    return (await action(
      createActionArgs({
        request: new Request("http://localhost/account-details/general", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        }),
        context: {
          getSession: () => ({
            userId: "user-1",
            email: "member@sso-corp.com",
          }),
        } as never,
      })
    )) as unknown as {
      data: { error?: { message: string } };
      init?: { status?: number };
    };
  }

  it("refuses a standard account that must sign in with SSO", async () => {
    vi.mocked(assertEmailChangeAllowed).mockRejectedValue(
      new ShelfError({
        cause: null,
        status: 403,
        message: SSO_EMAIL_CHANGE_REFUSED_MESSAGE,
        label: "Auth",
        shouldBeCaptured: false,
      })
    );

    const result = await requestEmailChange("member@personal.com");

    expect(assertEmailChangeAllowed).toHaveBeenCalledWith({
      userId: "user-1",
      email: "member@sso-corp.com",
    });
    expect(result.init?.status).toBe(403);
    expect(result.data.error?.message).toBe(SSO_EMAIL_CHANGE_REFUSED_MESSAGE);
    expect(mockGenerateLink).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("starts the change for an allowed account", async () => {
    vi.mocked(assertEmailChangeAllowed).mockResolvedValue(undefined);

    await requestEmailChange("member@personal.com");

    expect(mockGenerateLink).toHaveBeenCalledWith({
      type: "email_change_new",
      email: "member@sso-corp.com",
      newEmail: "member@personal.com",
    });
  });
});

describe("account-details.general action: verifyEmailChange visitor address", () => {
  const VISITOR_IP = "203.0.113.7";

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(rolesServer.requirePermission).mockResolvedValue({} as never);
    vi.mocked(assertEmailChangeAllowed).mockResolvedValue(undefined);
    vi.mocked(userService.getUserByID).mockResolvedValue({
      id: "user-1",
    } as never);
    mockVerifyOtp.mockResolvedValue({ data: {}, error: null });
    mockSignOut.mockResolvedValue({ error: null });
    vi.mocked(refreshAccessToken).mockResolvedValue({
      accessToken: "new-access-token",
    } as never);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("passes the visitor's address to Supabase for the code check and the refresh", async () => {
    // why: a self-hosted instance with one proxy in front, so the proxy's
    // X-Forwarded-For entry names the visitor.
    vi.stubEnv("FLY_APP_NAME", "");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    const body = new URLSearchParams({
      intent: "verifyEmailChange",
      type: "verifyEmailChange",
      email: "member@personal.com",
      otp: "123456",
      currentCode: EMAILED_CODE,
    });

    await action(
      createActionArgs({
        request: new Request("http://localhost/account-details/general", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "X-Forwarded-For": VISITOR_IP,
          },
          body: body.toString(),
        }),
        context: {
          getSession: () => ({
            userId: "user-1",
            email: "member@example.com",
            refreshToken: "refresh-token",
          }),
          setSession: vi.fn(),
        } as never,
      })
    );

    // Supabase counts its per-IP limits against the visitor, not this server.
    expect(mockGetSupabaseAdmin).toHaveBeenCalledWith({
      clientIp: VISITOR_IP,
    });
    expect(mockVerifyOtp).toHaveBeenCalledWith({
      email: "member@personal.com",
      token: "123456",
      type: "email_change",
    });
    expect(refreshAccessToken).toHaveBeenCalledWith("refresh-token", {
      clientIp: VISITOR_IP,
    });
  });
});

describe("account-details.general action: updateAppearance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(rolesServer.requirePermission).mockResolvedValue({} as never);
  });

  /** Posts the appearance form with the given theme value. */
  async function saveTheme(theme: string) {
    const body = new URLSearchParams({
      intent: "updateAppearance",
      type: "updateAppearance",
      theme,
    });
    const request = new Request("http://localhost/account-details/general", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const context = {
      getSession: () => ({ userId: "user-1", email: "u@example.com" }),
    };
    return (await action(
      createActionArgs({ request, context: context as never })
    )) as unknown as {
      data: { error: { additionalData?: Record<string, unknown> } | null };
      init?: { status?: number; headers?: HeadersInit };
    };
  }

  it("saves the pick in a cookie and touches no user record", async () => {
    const result = await saveTheme("dark");

    const setCookie = new Headers(result.init?.headers).get("Set-Cookie");
    expect(setCookie).toMatch(/^shelf_theme=/);
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("HttpOnly");
    expect(userService.updateUser).not.toHaveBeenCalled();

    // The cookie it sets reads back as the same pick.
    const { getThemePreference } = await import("~/utils/theme.server");
    const cookie = setCookie!.split(";")[0];
    const next = new Request("http://localhost/", {
      headers: { Cookie: cookie },
    });
    expect(await getThemePreference(next)).toBe("dark");
  });

  it("refuses an unknown theme with a validation error for the field", async () => {
    const result = await saveTheme("sepia");

    expect(result.init?.status).toBe(400);
    expect(new Headers(result.init?.headers).get("Set-Cookie")).toBeNull();
    expect(result.data.error?.additionalData?.validationErrors).toHaveProperty(
      "theme"
    );
  });
});

describe("account-details.general clientAction", () => {
  /** A submission of the appearance card, as its fetcher posts it. */
  function appearanceRequest() {
    return new Request("http://localhost/account-details/general", {
      method: "POST",
      body: new URLSearchParams({
        intent: "updateAppearance",
        type: "updateAppearance",
        theme: "dark",
      }),
    });
  }

  it("answers a theme save that got no response with a failure the card can show", async () => {
    const result = await clientAction({
      request: appearanceRequest(),
      params: {},
      serverAction: () => Promise.reject(new TypeError("Failed to fetch")),
    } as unknown as Parameters<typeof clientAction>[0]);

    const { getScanSubmitFailure } = await import(
      "~/utils/scan-submit-failure"
    );
    const response = result as { data: unknown; init: { status: number } };
    expect(getScanSubmitFailure(response.data)).not.toBeNull();
    expect(response.init.status).toBe(503);
  });
});

describe("account-details.general action: verifyEmailChange with two-factor authentication", () => {
  it("keeps the member signed in with the refreshed session, without asking for a code", async () => {
    const { sessionContext, unsignedToken } = await import(
      "@helpers/session-context"
    );
    const { authSessionKey, pendingAuthSessionKey } = await import(
      "@server/session"
    );
    const { hasVerifiedFactor } = await import(
      "~/modules/auth/mfa/factors.server"
    );
    vi.mocked(rolesServer.requirePermission).mockResolvedValue({} as never);
    vi.mocked(assertEmailChangeAllowed).mockResolvedValue(undefined);
    vi.mocked(userService.getUserByID).mockResolvedValue({
      id: "user-1",
    } as never);
    mockVerifyOtp.mockResolvedValue({ data: {}, error: null });
    mockSignOut.mockResolvedValue({ error: null });
    const aal2Token = unsignedToken({
      aal: "aal2",
      amr: [
        { method: "totp", timestamp: 2 },
        { method: "password", timestamp: 1 },
      ],
    });
    const signedIn = {
      accessToken: aal2Token,
      refreshToken: "refresh-token",
      userId: "user-1",
      email: "member@example.com",
      expiresIn: 3600,
      expiresAt: 9999999999,
    };
    // Refreshing the same Supabase session keeps its assurance level.
    const refreshed = {
      ...signedIn,
      refreshToken: "refreshed-token",
      email: "member@personal.com",
    };
    vi.mocked(refreshAccessToken).mockResolvedValue(refreshed);
    const { store, context } = sessionContext({ signedIn });

    await action(
      createActionArgs({
        request: new Request("http://localhost/account-details/general", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            intent: "verifyEmailChange",
            type: "verifyEmailChange",
            email: "member@personal.com",
            otp: "123456",
            currentCode: EMAILED_CODE,
          }).toString(),
        }),
        context,
      })
    );

    expect(store.get(authSessionKey)).toEqual(refreshed);
    expect(store.has(pendingAuthSessionKey)).toBe(false);
    expect(hasVerifiedFactor).not.toHaveBeenCalled();
    // The new address is written through the admin API, which Supabase's
    // "aal2 required" rule does not apply to.
    expect(userService.updateUserEmail).toHaveBeenCalledWith({
      userId: "user-1",
      currentEmail: "member@example.com",
      newEmail: "member@personal.com",
    });
  });
});

describe("account-details.general action: an email change needs the current address", () => {
  const CURRENT = "member@example.com";
  const NEW = "member@personal.com";
  const CODE_SCOPE = {
    userId: "user-1",
    purpose: "EMAIL_CHANGE",
    binding: NEW,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(rolesServer.requirePermission).mockResolvedValue({} as never);
    vi.mocked(assertEmailChangeAllowed).mockResolvedValue(undefined);
    vi.mocked(userService.getUserByID).mockResolvedValue({
      id: "user-1",
      firstName: "Sam",
      displayName: null,
    } as never);
    mockGenerateLink.mockResolvedValue({
      data: { properties: { email_otp: "654321" } },
      error: null,
    });
    mockVerifyOtp.mockResolvedValue({ data: {}, error: null });
    mockSignOut.mockResolvedValue({ error: null });
    vi.mocked(refreshAccessToken).mockResolvedValue({
      accessToken: "new-access-token",
    } as never);
  });

  /** POSTs the form for the signed-in member. */
  async function post(fields: Record<string, string>) {
    return (await action(
      createActionArgs({
        request: new Request("http://localhost/account-details/general", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(fields).toString(),
        }),
        context: {
          getSession: () => ({
            userId: "user-1",
            email: CURRENT,
            refreshToken: "refresh-token",
          }),
          setSession: vi.fn(),
        } as never,
      })
    )) as unknown as {
      data: {
        error?: {
          message: string;
          additionalData?: {
            validationErrors?: Record<string, { message: string }>;
          };
        };
      };
      init?: { status?: number };
    };
  }

  /** Starts a change to the new address. */
  const initiate = () =>
    post({
      intent: "initiateEmailChange",
      type: "initiateEmailChange",
      email: NEW,
      confirmEmail: NEW,
    });

  /** Confirms the change with both codes. */
  const verify = (currentCode: string) =>
    post({
      intent: "verifyEmailChange",
      type: "verifyEmailChange",
      email: NEW,
      otp: "654321",
      currentCode,
    });

  it("emails a code bound to the new address to the CURRENT address", async () => {
    const codes = await import("~/modules/auth/confirmation-code.server");
    const { sendEmailChangeCodeEmail } = await import(
      "~/modules/auth/email-change-emails.server"
    );

    await initiate();

    expect(codes.issueConfirmationCode).toHaveBeenCalledWith(CODE_SCOPE);
    expect(sendEmailChangeCodeEmail).toHaveBeenCalledWith({
      user: expect.objectContaining({ id: "user-1", email: CURRENT }),
      code: EMAILED_CODE,
      newEmail: NEW,
    });
    // The new address still gets Supabase's own code.
    expect(vi.mocked(sendEmail).mock.calls.map(([a]) => a.to)).toEqual([NEW]);
  });

  it("sends nothing to either address within a minute of the last request", async () => {
    const codes = await import("~/modules/auth/confirmation-code.server");
    const { sendEmailChangeCodeEmail } = await import(
      "~/modules/auth/email-change-emails.server"
    );
    vi.mocked(codes.issueConfirmationCode).mockResolvedValue({
      issued: false,
      waitSeconds: 30,
      locked: false,
    });

    const result = await initiate();

    expect(result.init?.status).toBe(429);
    expect(result.data.error?.message).toMatch(/in 30 seconds/);
    expect(mockGenerateLink).not.toHaveBeenCalled();
    expect(sendEmailChangeCodeEmail).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("sends nothing while too many wrong codes hold back new ones, and says so", async () => {
    const codes = await import("~/modules/auth/confirmation-code.server");
    vi.mocked(codes.issueConfirmationCode).mockResolvedValue({
      issued: false,
      waitSeconds: 600,
      locked: true,
    });

    const result = await initiate();

    expect(result.init?.status).toBe(429);
    expect(result.data.error?.message).toBe(
      "Too many wrong codes. You can ask for new codes in 10 minutes."
    );
    expect(mockGenerateLink).not.toHaveBeenCalled();
  });

  it("takes the code back when Supabase refuses the new address", async () => {
    const codes = await import("~/modules/auth/confirmation-code.server");
    mockGenerateLink.mockResolvedValue({
      data: null,
      error: { code: "email_exists", message: "taken" },
    });

    await initiate();

    expect(codes.withdrawConfirmationCode).toHaveBeenCalledWith(
      CODE_SCOPE,
      EMAILED_CODE
    );
  });

  it("changes nothing without the right code for the current address", async () => {
    const codes = await import("~/modules/auth/confirmation-code.server");

    const result = await verify("000000");

    expect(result.init?.status).toBe(400);
    expect(
      result.data.error?.additionalData?.validationErrors?.currentCode?.message
    ).toMatch(/current address/);
    // The wrong entry counts against the emailed code itself.
    expect(codes.consumeConfirmationCode).toHaveBeenCalledWith(
      CODE_SCOPE,
      "000000"
    );
    await expectAuthenticatorLockUntouched();
    expect(mockVerifyOtp).not.toHaveBeenCalled();
    expect(userService.updateUserEmail).not.toHaveBeenCalled();
  });

  it("refuses without the current-address code at all", async () => {
    const result = await post({
      intent: "verifyEmailChange",
      type: "verifyEmailChange",
      email: NEW,
      otp: "654321",
    });

    expect(result.init?.status).toBe(400);
    expect(mockVerifyOtp).not.toHaveBeenCalled();
    expect(userService.updateUserEmail).not.toHaveBeenCalled();
  });

  it("changes nothing, and locks nothing, when the code cannot be read", async () => {
    const codes = await import("~/modules/auth/confirmation-code.server");
    vi.mocked(codes.consumeConfirmationCode).mockRejectedValue(
      new Error("db down")
    );

    const result = await verify(EMAILED_CODE);

    expect(result.init?.status).toBe(500);
    await expectAuthenticatorLockUntouched();
    expect(mockVerifyOtp).not.toHaveBeenCalled();
    expect(userService.updateUserEmail).not.toHaveBeenCalled();
  });

  it.each([
    [
      "refuses",
      () =>
        mockVerifyOtp.mockResolvedValue({
          data: null,
          error: { message: "Token has expired or is invalid" },
        }),
    ],
    [
      "cannot be reached",
      () => mockVerifyOtp.mockRejectedValue(new Error("network down")),
    ],
  ])(
    "puts the current-address code back when Supabase %s the new address's code",
    async (_label, arrange) => {
      const codes = await import("~/modules/auth/confirmation-code.server");
      arrange();

      await verify(EMAILED_CODE);

      expect(codes.restoreConfirmationCode).toHaveBeenCalledWith(
        CODE_SCOPE,
        EMAILED_CODE,
        SPENT
      );
      expect(userService.updateUserEmail).not.toHaveBeenCalled();
    }
  );

  it("with both codes, spends the code, changes the email and tells the old address", async () => {
    const codes = await import("~/modules/auth/confirmation-code.server");
    const { sendEmailChangedNotice } = await import(
      "~/modules/auth/email-change-emails.server"
    );

    await verify(EMAILED_CODE);

    expect(codes.consumeConfirmationCode).toHaveBeenCalledWith(
      CODE_SCOPE,
      EMAILED_CODE
    );
    expect(codes.restoreConfirmationCode).not.toHaveBeenCalled();
    // A right emailed code leaves the authenticator lock as it was.
    await expectAuthenticatorLockUntouched();
    expect(userService.updateUserEmail).toHaveBeenCalledWith({
      userId: "user-1",
      currentEmail: CURRENT,
      newEmail: NEW,
    });
    expect(sendEmailChangedNotice).toHaveBeenCalledWith({
      user: expect.objectContaining({ id: "user-1", email: CURRENT }),
      newEmail: NEW,
    });
  });
});
