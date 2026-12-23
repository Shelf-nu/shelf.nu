/**
 * Which key the admin client authenticates with, and when it tells Supabase
 * Auth the visitor's IP. Supabase only reads `Sb-Forwarded-For` on requests
 * made with a secret key, so the header goes with the secret key or not at all.
 *
 * Also covers the session-carrying client (`getSupabaseForSession`): it takes
 * the same key and IP header, and hands back the session it ends up holding,
 * which differs from the one passed in when Supabase refreshed it.
 *
 * Supabase Auth is answered by MSW at its HTTP boundary, so the real client
 * library builds the requests.
 *
 * @see {@link file://./client.ts}
 */
// @vitest-environment node
import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { server } from "@mocks";
import { SUPABASE_URL } from "@mocks/handlers";
import {
  getSupabaseAdmin,
  getSupabaseForSession,
  isSessionRefusedError,
} from "./client";

const keys = vi.hoisted(() => ({
  SUPABASE_SECRET_KEY: undefined as string | undefined,
  SUPABASE_SERVICE_ROLE: "legacy-service-role",
}));

// why: the configured keys are read from the environment at import; each case
// picks which ones an operator has set.
vi.mock("~/utils/env", async () => ({
  SUPABASE_URL: (await import("@mocks/handlers")).SUPABASE_URL,
  SUPABASE_ANON_PUBLIC: "anon",
  get SUPABASE_SECRET_KEY() {
    return keys.SUPABASE_SECRET_KEY;
  },
  get SUPABASE_SERVICE_ROLE() {
    return keys.SUPABASE_SERVICE_ROLE;
  },
}));

/**
 * Answers a password sign-in and records the headers Shelf sent.
 *
 * @returns The recorded headers
 */
function recordSignInHeaders() {
  const seen: Headers[] = [];
  server.use(
    http.post(`${SUPABASE_URL}/auth/v1/token`, ({ request }) => {
      seen.push(request.headers);
      return HttpResponse.json(
        { error: "invalid_grant", error_description: "Invalid login" },
        { status: 400 }
      );
    })
  );
  return seen;
}

/** Signs in through the admin client as a visitor from `clientIp`. */
async function signIn(clientIp?: string | null) {
  await getSupabaseAdmin({ clientIp }).auth.signInWithPassword({
    email: "jane@example.com",
    password: "wrong",
  });
}

afterEach(() => {
  keys.SUPABASE_SECRET_KEY = undefined;
});

describe("getSupabaseAdmin", () => {
  it("uses the secret key and forwards the visitor IP when a secret key is set", async () => {
    keys.SUPABASE_SECRET_KEY = "sb_secret_test";
    const seen = recordSignInHeaders();

    await signIn("203.0.113.7");

    expect(seen[0].get("apikey")).toBe("sb_secret_test");
    expect(seen[0].get("sb-forwarded-for")).toBe("203.0.113.7");
  });

  it("sends no forwarded IP when the visitor's IP is unknown", async () => {
    keys.SUPABASE_SECRET_KEY = "sb_secret_test";
    const seen = recordSignInHeaders();

    await signIn(null);

    expect(seen[0].get("sb-forwarded-for")).toBeNull();
  });

  it("falls back to the legacy service_role key without forwarding the IP", async () => {
    const seen = recordSignInHeaders();

    await signIn("203.0.113.7");

    expect(seen[0].get("apikey")).toBe("legacy-service-role");
    expect(seen[0].get("sb-forwarded-for")).toBeNull();
  });
});

/**
 * Builds an unsigned JWT that expires `secondsFromNow` from now. The client
 * library only decodes the payload to decide whether to refresh.
 *
 * @param secondsFromNow - Seconds until `exp`; negative for an expired token
 * @returns The token
 */
function accessTokenExpiringIn(secondsFromNow: number) {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.round(Date.now() / 1000) + secondsFromNow;
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    sub: "user-1",
    exp,
  })}.${Buffer.from("signature").toString("base64url")}`;
}

/** A Shelf session whose tokens the tests pick. */
function authSessionWith(accessToken: string) {
  return {
    accessToken,
    refreshToken: "refresh-1",
    userId: "user-1",
    email: "jane@example.com",
    expiresIn: 3600,
    expiresAt: 0,
  };
}

const USER = { id: "user-1", email: "jane@example.com" };

describe("getSupabaseForSession", () => {
  it("keeps a live session and sends the key, the user token and the visitor IP", async () => {
    keys.SUPABASE_SECRET_KEY = "sb_secret_test";
    const accessToken = accessTokenExpiringIn(3600);
    const seen: Headers[] = [];
    server.use(
      http.get(`${SUPABASE_URL}/auth/v1/user`, ({ request }) => {
        seen.push(request.headers);
        return HttpResponse.json(USER);
      })
    );

    const { session } = await getSupabaseForSession(
      authSessionWith(accessToken),
      { clientIp: "203.0.113.7" }
    );

    expect(seen[0].get("apikey")).toBe("sb_secret_test");
    expect(seen[0].get("authorization")).toBe(`Bearer ${accessToken}`);
    expect(seen[0].get("sb-forwarded-for")).toBe("203.0.113.7");
    expect(session).toMatchObject({
      access_token: accessToken,
      refresh_token: "refresh-1",
      user: { id: "user-1" },
    });
  });

  it("returns the refreshed tokens when the access token has expired", async () => {
    keys.SUPABASE_SECRET_KEY = "sb_secret_test";
    const refreshedToken = accessTokenExpiringIn(3600);
    server.use(
      http.post(`${SUPABASE_URL}/auth/v1/token`, () =>
        HttpResponse.json({
          access_token: refreshedToken,
          refresh_token: "refresh-2",
          token_type: "bearer",
          expires_in: 3600,
          expires_at: Math.round(Date.now() / 1000) + 3600,
          user: USER,
        })
      )
    );

    const { session } = await getSupabaseForSession(
      authSessionWith(accessTokenExpiringIn(-60))
    );

    expect(session).toMatchObject({
      access_token: refreshedToken,
      refresh_token: "refresh-2",
      user: { id: "user-1" },
    });
  });

  it("refreshes a session whose access token is about to expire", async () => {
    keys.SUPABASE_SECRET_KEY = "sb_secret_test";
    const refreshedToken = accessTokenExpiringIn(3600);
    const spentRefreshTokens: unknown[] = [];
    server.use(
      http.get(`${SUPABASE_URL}/auth/v1/user`, () => HttpResponse.json(USER)),
      http.post(`${SUPABASE_URL}/auth/v1/token`, async ({ request }) => {
        const body = (await request.json()) as { refresh_token?: string };
        spentRefreshTokens.push(body.refresh_token);
        return HttpResponse.json({
          access_token: refreshedToken,
          refresh_token: "refresh-2",
          token_type: "bearer",
          expires_in: 3600,
          expires_at: Math.round(Date.now() / 1000) + 3600,
          user: USER,
        });
      })
    );

    // Still valid, but inside the margin in which the client library would
    // refresh by itself on the next user-scoped call.
    const { session } = await getSupabaseForSession(
      authSessionWith(accessTokenExpiringIn(30))
    );

    expect(spentRefreshTokens).toEqual(["refresh-1"]);
    expect(session).toMatchObject({
      access_token: refreshedToken,
      refresh_token: "refresh-2",
    });
  });

  it("throws when Supabase refuses the session", async () => {
    server.use(
      http.get(`${SUPABASE_URL}/auth/v1/user`, () =>
        HttpResponse.json(
          { code: "session_not_found", msg: "Session not found" },
          { status: 403 }
        )
      )
    );

    await expect(
      getSupabaseForSession(authSessionWith(accessTokenExpiringIn(3600)))
    ).rejects.toMatchObject({ name: "ShelfError", label: "Auth" });
  });
});

/**
 * Restores a session against the given Supabase answer and returns what was
 * thrown.
 *
 * @param accessToken - The access token to restore (expired ones refresh)
 * @returns The thrown value
 */
async function refusal(accessToken: string) {
  try {
    await getSupabaseForSession(authSessionWith(accessToken));
  } catch (cause) {
    return cause;
  }
  throw new Error("getSupabaseForSession did not throw");
}

describe("isSessionRefusedError", () => {
  it("recognises an ended session (session_not_found)", async () => {
    server.use(
      http.get(`${SUPABASE_URL}/auth/v1/user`, () =>
        HttpResponse.json(
          { code: "session_not_found", msg: "Session not found" },
          { status: 403, headers: { "X-Supabase-Api-Version": "2024-01-01" } }
        )
      )
    );

    const cause = await refusal(accessTokenExpiringIn(3600));

    expect(isSessionRefusedError(cause)).toBe(true);
    expect(cause).toMatchObject({ shouldBeCaptured: false });
  });

  it("recognises a refresh token Supabase no longer accepts", async () => {
    server.use(
      http.post(`${SUPABASE_URL}/auth/v1/token`, () =>
        HttpResponse.json(
          {
            code: "refresh_token_not_found",
            msg: "Invalid Refresh Token: Refresh Token Not Found",
          },
          { status: 400, headers: { "X-Supabase-Api-Version": "2024-01-01" } }
        )
      )
    );

    const cause = await refusal(accessTokenExpiringIn(-60));

    expect(isSessionRefusedError(cause)).toBe(true);
  });

  it.each([
    ["a Supabase outage", 503],
    ["a rate limit", 429],
  ])("does not treat %s as a refused session", async (_case, status) => {
    server.use(
      http.get(`${SUPABASE_URL}/auth/v1/user`, () =>
        HttpResponse.json({ msg: "unavailable" }, { status })
      )
    );

    const cause = await refusal(accessTokenExpiringIn(3600));

    expect(cause).toMatchObject({ name: "ShelfError" });
    expect(isSessionRefusedError(cause)).toBe(false);
  });

  it("is false for anything that is not a ShelfError", () => {
    expect(isSessionRefusedError(new Error("x"))).toBe(false);
    expect(isSessionRefusedError(null)).toBe(false);
  });
});
