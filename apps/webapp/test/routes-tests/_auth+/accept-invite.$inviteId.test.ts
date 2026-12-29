/**
 * Accept-invite route — the displayed invite must be the accepted invite.
 *
 * The loader renders the organization name from the URL's `inviteId`. The
 * action used to accept whatever invite the JWT in the form body named, and
 * nothing tied the two together. So a crafted link could show one workspace
 * and join another:
 *
 *   /accept-invite/<invite-the-victim-trusts>?token=<attacker's own invite>
 *
 * `updateInviteStatus` performs no session check — it acts purely on the id it
 * is given, then the route signs the browser in as that invite's
 * `inviteeEmail`. So an unauthenticated victim accepting a swapped token lands
 * in the ATTACKER's account, not merely the wrong organization.
 *
 * Every legitimately-generated link signs the same id it puts in the path
 * (`jwt.sign({ id: invite.id })` alongside `/accept-invite/${invite.id}` in
 * both `invite-template.tsx` and `helpers.ts`), so requiring equality cannot
 * break a real invite — pinned by the happy-path test below.
 *
 * detail.dev finding D070.
 *
 * Accepting also creates an email/password account for an invitee who has
 * none. An address the SSO decision refuses for its domain could never use
 * that account, so it is told to use SSO before anything is created; an SSO
 * account (refused only for being SSO) still accepts.
 *
 * @see {@link file://./../../../app/routes/_auth+/accept-invite.$inviteId.tsx}
 */

const { mockInviteFindFirst } = vi.hoisted(() => ({
  mockInviteFindFirst: vi.fn(),
}));
// why: preventing Prisma from trying to connect to a real database during
// tests; the invite lookup supplies the address the SSO decision is asked about
vi.mock("~/database/db.server", () => ({
  db: { invite: { findFirst: mockInviteFindFirst } },
}));

const { mockGetLegacyLoginDecision } = vi.hoisted(() => ({
  mockGetLegacyLoginDecision: vi.fn(),
}));
// why: the decision has its own tests (sso-enforcement.server.test.ts); here
// only what acceptance does with its answer matters.
vi.mock("~/modules/auth/sso-enforcement.server", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("~/modules/auth/sso-enforcement.server")
    >();
  return {
    createSsoRequiredError: actual.createSsoRequiredError,
    getLegacyLoginDecision: mockGetLegacyLoginDecision,
  };
});

// why: mocking Remix's data() so the action's error path returns a readable
// Response rather than an internal payload object
const createDataMock = vi.hoisted(() => {
  return () =>
    vi.fn((body: unknown, init?: ResponseInit) => {
      return new Response(JSON.stringify(body), {
        status: init?.status || 200,
        headers: { "Content-Type": "application/json" },
      });
    });
});

vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  return { ...actual, data: createDataMock() };
});

// why: acceptance is the sink under test — assert it is never reached, and
// never actually mutate an invite
vi.mock("~/modules/invite/service.server", () => ({
  updateInviteStatus: vi.fn(),
  checkUserAndInviteMatch: vi.fn(),
}));

// why: external auth — no Supabase in tests. Returning null takes the
// "already registered" branch, which redirects without touching a session.
vi.mock("~/modules/auth/service.server", () => ({
  signInWithEmail: vi.fn().mockResolvedValue(null),
}));

// why: only sets a cookie header on the success path
vi.mock("~/modules/organization/context.server", () => ({
  setSelectedOrganizationIdCookie: vi.fn().mockResolvedValue("org-cookie"),
}));

// why: the factor lookup calls the Supabase admin API; each test sets whether
// the invitee has an authenticator (none unless a test says otherwise).
vi.mock("~/modules/auth/mfa/factors.server", () => ({
  hasVerifiedFactor: vi.fn(),
}));

import {
  PASSWORD_ACCESS_TOKEN,
  sessionContext,
} from "@helpers/session-context";
import { authSessionKey, pendingAuthSessionKey } from "@server/session";
import { hasVerifiedFactor } from "~/modules/auth/mfa/factors.server";
import { signInWithEmail } from "~/modules/auth/service.server";
import { updateInviteStatus } from "~/modules/invite/service.server";
import { action } from "~/routes/_auth+/accept-invite.$inviteId";
// The real secret, stubbed by test/setup-test-env.ts — signing with the same
// value the route verifies with keeps this a test of the id check, not of JWT.
import { INVITE_TOKEN_SECRET } from "~/utils/env";
import jwt from "~/utils/jsonwebtoken.server";

// @vitest-environment node

/** Signs a token naming `inviteId`, exactly as `inviteUser` does. */
function tokenFor(inviteId: string, secret: string = INVITE_TOKEN_SECRET) {
  return jwt.sign({ id: inviteId }, secret, { expiresIn: "7d" });
}

/**
 * Invokes the action for `/accept-invite/:inviteId` with a token in the body,
 * and any extra request headers.
 */
function accept({
  inviteId,
  token,
  headers = {},
}: {
  inviteId: string;
  token: string;
  headers?: Record<string, string>;
}) {
  return action({
    request: new Request(`https://app.shelf.nu/accept-invite/${inviteId}`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ token }),
    }),
    params: { inviteId },
    context: {
      isAuthenticated: false,
      getSession: () => ({ userId: "user-1" }),
      setSession: vi.fn(),
    },
  } as unknown as Parameters<typeof action>[0]);
}

describe("accept-invite action", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockInviteFindFirst.mockResolvedValue({
      inviteeEmail: "invitee@example.com",
    });
    mockGetLegacyLoginDecision.mockResolvedValue({ allowed: true });
    vi.mocked(hasVerifiedFactor).mockResolvedValue(false);
    (updateInviteStatus as any).mockResolvedValue({
      status: "ACCEPTED",
      organizationId: "org-1",
      inviteeEmail: "invitee@example.com",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses a token naming a different invite than the URL", async () => {
    // The victim sees the organization behind `trusted-invite`; the token
    // would have joined them to the attacker's.
    await accept({
      inviteId: "trusted-invite",
      token: tokenFor("attacker-invite"),
    });

    // The assertion that matters: acceptance never happens.
    expect(updateInviteStatus).not.toHaveBeenCalled();
  });

  it("does not echo the invite the token named", async () => {
    const result = await accept({
      inviteId: "trusted-invite",
      token: tokenFor("attacker-invite"),
    });

    expect(await (result as unknown as Response).text()).not.toContain(
      "attacker-invite"
    );
  });

  it("accepts when the token names the invite in the URL", async () => {
    // Every real link signs the same id it puts in the path, so this is the
    // shape all genuine invites take.
    await accept({ inviteId: "real-invite", token: tokenFor("real-invite") });

    expect(updateInviteStatus).toHaveBeenCalledTimes(1);
    expect((updateInviteStatus as any).mock.calls[0][0]).toMatchObject({
      id: "real-invite",
    });
  });

  it("still rejects a token signed with the wrong secret", async () => {
    await accept({
      inviteId: "real-invite",
      token: tokenFor("real-invite", "not-the-secret"),
    });

    expect(updateInviteStatus).not.toHaveBeenCalled();
  });

  /**
   * `updateInviteStatus` keys the account on the normalised address, so the
   * sign-in has to use the same form. A stored invite can still hold the
   * capitals of the CSV row it came from.
   */
  it("signs in with the normalised address when the stored invite holds capitals", async () => {
    (updateInviteStatus as any).mockResolvedValue({
      status: "ACCEPTED",
      organizationId: "org-1",
      inviteeEmail: "Invitee@Example.com",
    });

    await accept({ inviteId: "real-invite", token: tokenFor("real-invite") });

    expect(signInWithEmail).toHaveBeenCalledWith(
      "invitee@example.com",
      expect.any(String),
      { clientIp: null }
    );
  });

  it("passes the visitor's address to Supabase when it signs the invitee in", async () => {
    // why: a self-hosted instance with one proxy in front, so the proxy's
    // X-Forwarded-For entry names the visitor.
    vi.stubEnv("FLY_APP_NAME", "");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");

    await accept({
      inviteId: "real-invite",
      token: tokenFor("real-invite"),
      headers: { "X-Forwarded-For": "203.0.113.7" },
    });

    // Supabase counts its per-IP limits against the visitor, not this server.
    expect(signInWithEmail).toHaveBeenCalledWith(
      "invitee@example.com",
      expect.any(String),
      { clientIp: "203.0.113.7" }
    );
  });

  it("forgets the list settings the browser kept when it signs the invitee in", async () => {
    vi.mocked(signInWithEmail).mockResolvedValueOnce({
      userId: "user-1",
      accessToken: PASSWORD_ACCESS_TOKEN,
    } as never);

    const response = (await action({
      request: new Request("https://app.shelf.nu/accept-invite/real-invite", {
        method: "POST",
        headers: {
          Cookie: "org-9_bookingFilter_v2=cz1aWg%3D%3D; user-prefs=e30%3D",
        },
        body: new URLSearchParams({ token: tokenFor("real-invite") }),
      }),
      params: { inviteId: "real-invite" },
      context: { isAuthenticated: false, setSession: vi.fn() },
    } as unknown as Parameters<typeof action>[0])) as unknown as Response;

    expect(response.headers.getSetCookie()).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^org-9_bookingFilter_v2=;.*Max-Age=0/),
        expect.stringMatching(/^user-prefs=.*Max-Age=0/),
      ])
    );
  });

  it("tells an invitee on an SSO domain to use SSO before creating anything", async () => {
    mockGetLegacyLoginDecision.mockResolvedValue({
      allowed: false,
      reason: "sso_domain",
    });

    const result = (await accept({
      inviteId: "real-invite",
      token: tokenFor("real-invite"),
    })) as unknown as Response;

    expect(result.status).toBe(403);
    expect(await result.text()).toContain("Please use Login with SSO.");
    expect(mockGetLegacyLoginDecision).toHaveBeenCalledWith(
      "invitee@example.com"
    );
    // The assertion that matters: no account is created, no sign-in tried.
    expect(updateInviteStatus).not.toHaveBeenCalled();
    expect(signInWithEmail).not.toHaveBeenCalled();
  });

  it("still accepts for an existing SSO account", async () => {
    // An SSO user is only attached to the workspace, then signs in with SSO.
    mockGetLegacyLoginDecision.mockResolvedValue({
      allowed: false,
      reason: "sso_account",
    });

    await accept({ inviteId: "real-invite", token: tokenFor("real-invite") });

    expect(updateInviteStatus).toHaveBeenCalledTimes(1);
  });

  describe("two-factor authentication", () => {
    const invitee = {
      accessToken: PASSWORD_ACCESS_TOKEN,
      refreshToken: "refresh-1",
      userId: "user-1",
      email: "invitee@example.com",
      expiresIn: 3600,
      expiresAt: 9999999999,
    };

    /** Accepts the invite over an in-memory cookie session. */
    async function acceptSignedOut() {
      vi.mocked(signInWithEmail).mockResolvedValueOnce(invitee);
      const { store, context } = sessionContext({
        extra: { getSession: () => ({ userId: "user-1" }) },
      });
      const response = (await action({
        request: new Request("https://app.shelf.nu/accept-invite/real-invite", {
          method: "POST",
          headers: { Cookie: "org-9_bookingFilter_v2=cz1aWg%3D%3D" },
          body: new URLSearchParams({ token: tokenFor("real-invite") }),
        }),
        params: { inviteId: "real-invite" },
        context,
      } as unknown as Parameters<typeof action>[0])) as unknown as Response;
      return { store, context, response };
    }

    /** The cookies acceptance sends whether or not a code is still owed. */
    function expectAcceptCookies(response: Response) {
      const cookies = response.headers.getSetCookie();
      expect(cookies).toContain("org-cookie");
      expect(cookies).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^org-9_bookingFilter_v2=;.*Max-Age=0/),
        ])
      );
    }

    it("signs an invitee without an authenticator straight in", async () => {
      const { store, response } = await acceptSignedOut();

      expect(response.headers.get("Location")).toBe(
        "/onboarding?organizationId=org-1"
      );
      expect(store.get(authSessionKey)).toEqual(invitee);
      expect(store.has(pendingAuthSessionKey)).toBe(false);
      expectAcceptCookies(response);
    });

    it("sends an invitee with an authenticator to the code page without a session", async () => {
      vi.mocked(hasVerifiedFactor).mockResolvedValue(true);

      const { store, context, response } = await acceptSignedOut();

      expect(response.headers.get("Location")).toBe("/mfa-challenge");
      expect(store.has(authSessionKey)).toBe(false);
      const pending = context.getPendingSession();
      expect(pending?.auth).toEqual(invitee);
      expect(pending?.redirectTo).toBe("/onboarding?organizationId=org-1");
      expectAcceptCookies(response);
    });
  });
});
