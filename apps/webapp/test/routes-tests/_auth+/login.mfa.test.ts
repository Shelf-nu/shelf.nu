// @vitest-environment node
/**
 * Password login and two-factor authentication.
 *
 * A correct password signs a user without an authenticator straight in. A user
 * with one gets no session: the sign-in waits in the pending slot and the
 * browser goes to `/mfa-challenge`, carrying the same cookies a full sign-in
 * would, because the code page does not set them.
 *
 * @see {@link file://./../../../app/routes/_auth+/login.tsx}
 * @see {@link file://./../../../app/modules/auth/mfa/complete-sign-in.server.ts}
 */
import type { ActionFunctionArgs, AppLoadContext } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authSessionKey, pendingAuthSessionKey } from "@server/session";
import type { AuthSession } from "@server/session";
import {
  PASSWORD_ACCESS_TOKEN,
  sessionContext,
} from "@helpers/session-context";
import { hasVerifiedFactor } from "~/modules/auth/mfa/factors.server";
import { signInWithEmail } from "~/modules/auth/service.server";
import {
  getSelectedOrganization,
  setSelectedOrganizationIdCookie,
} from "~/modules/organization/context.server";
import { action } from "~/routes/_auth+/login";

// why: signing in is a Supabase call. The message constant stays real so the
// route matches what the service throws.
vi.mock("~/modules/auth/service.server", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/modules/auth/service.server")>();
  return {
    INVALID_CREDENTIALS_MESSAGE: actual.INVALID_CREDENTIALS_MESSAGE,
    signInWithEmail: vi.fn(),
  };
});

// why: the factor lookup calls the Supabase admin API; each test sets whether
// the user has an authenticator.
vi.mock("~/modules/auth/mfa/factors.server", () => ({
  hasVerifiedFactor: vi.fn(),
}));

// why: the selected workspace is read from the database; the tests pin the
// cookie it produces.
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: vi.fn(),
  setSelectedOrganizationIdCookie: vi.fn(),
}));

// why: importing the route loads ~/database/db.server, whose module-level
// connect rejects in a DB-less env. Every database read is mocked above.
vi.mock("~/database/db.server", () => ({ db: {} }));

const authSession: AuthSession = {
  accessToken: PASSWORD_ACCESS_TOKEN,
  refreshToken: "refresh-1",
  userId: "user-1",
  email: "test@example.com",
  expiresIn: 3600,
  expiresAt: 9999999999,
};

/** POSTs the login form, with the list cookies an earlier visit left. */
function login(context: AppLoadContext, redirectTo?: string) {
  const fields: Record<string, string> = {
    email: "test@example.com",
    password: "correct-password",
  };
  if (redirectTo) fields.redirectTo = redirectTo;
  return action({
    request: new Request("https://app.shelf.nu/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: "org-1_assetFilter_v2=cz1sYXB0b3A%3D",
      },
      body: new URLSearchParams(fields),
    }),
    context,
    params: {},
  } as unknown as ActionFunctionArgs) as Promise<Response>;
}

describe("login action: two-factor authentication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(signInWithEmail).mockResolvedValue(authSession);
    vi.mocked(getSelectedOrganization).mockResolvedValue({
      organizationId: "org-1",
    } as Awaited<ReturnType<typeof getSelectedOrganization>>);
    vi.mocked(setSelectedOrganizationIdCookie).mockResolvedValue(
      "selected-organization-id=org-1; Path=/"
    );
  });

  it("signs a user without an authenticator straight in", async () => {
    vi.mocked(hasVerifiedFactor).mockResolvedValue(false);
    const { store, context } = sessionContext();

    const response = await login(context, "/bookings");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/bookings");
    expect(store.get(authSessionKey)).toEqual(authSession);
    expect(store.has(pendingAuthSessionKey)).toBe(false);
    const cookies = response.headers.getSetCookie();
    expect(cookies).toContain("selected-organization-id=org-1; Path=/");
    expect(cookies).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^org-1_assetFilter_v2=;.*Max-Age=0/),
      ])
    );
  });

  it("sends a user with an authenticator to the code page without a session", async () => {
    vi.mocked(hasVerifiedFactor).mockResolvedValue(true);
    const { store, context } = sessionContext();

    const response = await login(context, "/bookings");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/mfa-challenge");
    expect(store.has(authSessionKey)).toBe(false);
    const pending = context.getPendingSession();
    expect(pending?.auth).toEqual(authSession);
    expect(pending?.redirectTo).toBe("/bookings");
    // The code page sets neither cookie, so the login response carries both.
    const cookies = response.headers.getSetCookie();
    expect(cookies).toContain("selected-organization-id=org-1; Path=/");
    expect(cookies).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^org-1_assetFilter_v2=;.*Max-Age=0/),
      ])
    );
  });

  it("parks an unsafe redirect target as the home page", async () => {
    vi.mocked(hasVerifiedFactor).mockResolvedValue(true);
    const { context } = sessionContext();

    await login(context, "https://evil.example.com");

    expect(context.getPendingSession()?.redirectTo).toBe("/");
  });
});
