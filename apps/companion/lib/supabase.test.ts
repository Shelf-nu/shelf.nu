/**
 * Tests for how the live Supabase client treats the answers of Supabase Auth:
 * which failed token refresh keeps the stored session, and which one signs the
 * person out. Also the sign-in, sign-out, token check and server switch that
 * share the client.
 *
 * supabase-js, the client wiring and the session storage run for real. Only
 * the phone's key-value stores and the network are faked, and time is
 * simulated, because supabase-js retries a refresh for up to 30 seconds.
 *
 * Under node, supabase-js loads its own auth-js. Metro bundles the auth-js
 * hoisted to the root `node_modules`, which can be another version, so repeat
 * a check that depends on auth-js in the app itself.
 *
 * @see {@link file://./supabase.ts}
 * @see {@link file://./session-storage.ts}
 */
import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it, mock } from "node:test";

import type { ServerConfig } from "./server/contract";
import { endSessionOnDevice } from "./server/end-session";
import { userCheckShowsSessionEnded } from "./session-ended";
import { createTokenRefreshFetch } from "./token-refresh-fetch";

// why: React Native defines `__DEV__`; the storage logs behind it.
(globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;

/** The phone's keychain: what is still here is what a restart finds. */
const keychain = new Map<string, string>();

// why: SecureStore is native; a Map keeps what the app stores.
mock.module("expo-secure-store", {
  namedExports: {
    getItemAsync: async (key: string) => keychain.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => {
      keychain.set(key, value);
    },
    deleteItemAsync: async (key: string) => {
      keychain.delete(key);
    },
  },
});

// why: AsyncStorage is native; no session is ever blocked in these tests.
mock.module("@react-native-async-storage/async-storage", {
  defaultExport: {
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
    getAllKeys: async () => [],
  },
});

// why: React Native cannot load under node; only the platform name is read.
mock.module("react-native", {
  namedExports: { Platform: { OS: "ios" } },
});

const CLOUD = server("cloud");
const DEDICATED = server("dedicated");
const CLOUD_KEY = "sb-cloud-auth-token";
const DEDICATED_KEY = "sb-dedicated-auth-token";

/** A server the app can connect to. */
function server(ref: string): ServerConfig {
  return {
    baseUrl: `https://${ref}.shelf.test`,
    supabaseUrl: `https://${ref}.supabase.test`,
    supabaseAnonKey: `anon-${ref}`,
    name: ref,
    isCloud: ref === "cloud",
    ssoEnabled: true,
    passwordLoginEnabled: true,
  };
}

/** One answer of the fake Supabase Auth: a status and its body. */
type Answer = { status: number; body: unknown };

/** What the fake Supabase Auth answers, per kind of request. */
const answers: Record<"refresh" | "password" | "user" | "logout", Answer> = {
  refresh: { status: 200, body: {} },
  password: { status: 200, body: {} },
  user: { status: 200, body: {} },
  logout: { status: 204, body: null },
};

/** Every request that left the phone, as `<method> <url>`, and when. */
let requests: { sent: string; at: number }[] = [];

/** When each refresh request left the phone for one server. */
function refreshTimes(config: ServerConfig): number[] {
  const url = `POST ${config.supabaseUrl}/auth/v1/token?grant_type=refresh_token`;
  return requests.filter(({ sent }) => sent === url).map(({ at }) => at);
}

/** How many refresh requests left the phone for one server. */
function refreshesSentTo(config: ServerConfig): number {
  return refreshTimes(config).length;
}

/** The error body Supabase Auth sends. */
function refusal(status: number, code: string, message: string): Answer {
  return { status, body: { code: status, error_code: code, msg: message } };
}

/** A session as Supabase Auth issues it; `name` marks its tokens. */
function issuedSession(name: string, expiresInSeconds = 3600) {
  return {
    access_token: `access-${name}`,
    refresh_token: `refresh-${name}`,
    token_type: "bearer",
    expires_in: expiresInSeconds,
    expires_at: Math.floor(Date.now() / 1000) + expiresInSeconds,
    // Long enough to be stored in several pieces, as a real session is.
    user: { id: "person-1", user_metadata: { about: "x".repeat(4500) } },
  };
}

/** Stores a session on the phone in the layout the app reads. */
function storeSession(key: string, session: { access_token: string }) {
  const value = JSON.stringify(session);
  const chunks = value.match(/[\s\S]{1,2000}/g)!;
  chunks.forEach((chunk, i) => keychain.set(`${key}_chunk_${i}`, chunk));
  keychain.set(`${key}_chunks`, String(chunks.length));
}

/** The refresh token stored on the phone, or null when signed out. */
function storedRefreshToken(key: string): string | null {
  const count = Number(keychain.get(`${key}_chunks`) ?? 0);
  if (count === 0) return null;
  const parts = Array.from({ length: count }, (_, i) =>
    keychain.get(`${key}_chunk_${i}`)
  );
  return JSON.parse(parts.join("")).refresh_token;
}

/** Lets the simulated clock run, with the work each timer sets off. */
async function pass(seconds: number) {
  for (let elapsed = 0; elapsed < seconds * 1000; elapsed += 200) {
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(200);
  }
  await new Promise((resolve) => setImmediate(resolve));
}

let supabase: typeof import("./supabase");
/** The client {@link startApp} built last in this test, if any. */
let running: ReturnType<typeof supabase.rebuildSupabase> | null = null;
/** The auth events of that client. */
let events: string[] = [];

/** Starts the app: a new client that finds only what the phone stored. */
function startApp(config = CLOUD) {
  const client = supabase.rebuildSupabase(config);
  running = client;
  events = [];
  client.auth.onAuthStateChange((event) => {
    events.push(event);
  });
  return client;
}

before(async () => {
  supabase = await import("./supabase");
});

beforeEach(() => {
  mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: Date.UTC(2026, 0, 1),
  });
  // why: supabase-js logs every failed refresh to the console.
  mock.method(console, "error", () => {});
  // why: no network in tests; the answers come from `answers`.
  mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    requests.push({ sent: `${init.method} ${input}`, at: Date.now() });
    const kind = input.includes("grant_type=refresh_token")
      ? "refresh"
      : input.includes("grant_type=password")
      ? "password"
      : input.includes("/logout")
      ? "logout"
      : "user";
    const { status, body } = answers[kind];
    return new Response(
      typeof body === "string" || body === null ? body : JSON.stringify(body),
      { status }
    );
  });
  keychain.clear();
  requests = [];
  answers.refresh = { status: 200, body: issuedSession("refreshed") };
  answers.logout = { status: 204, body: null };
});

afterEach(async () => {
  await running?.auth.stopAutoRefresh();
  running = null;
  mock.timers.reset();
  mock.restoreAll();
});

describe("a token refresh Supabase Auth could not answer", () => {
  it("keeps the person signed in through a 500, a 429 and a restart", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored", -60));

    answers.refresh = refusal(500, "unexpected_failure", "Database is down");
    startApp();
    await pass(60);
    assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-stored");

    answers.refresh = refusal(429, "over_request_rate_limit", "Slow down");
    startApp();
    await pass(60);
    assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-stored");
    assert.equal(events.includes("SIGNED_OUT"), false);

    answers.refresh = { status: 200, body: issuedSession("refreshed") };
    const { data } = await startApp().auth.getSession();
    assert.equal(data.session?.access_token, "access-refreshed");
    assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-refreshed");
  });

  for (const answer of [
    refusal(408, "request_timeout", "Timed out"),
    refusal(409, "conflict", "Too many concurrent token refresh requests"),
    refusal(429, "over_request_rate_limit", "Request rate limit reached"),
    { status: 429, body: "<html>Too many requests</html>" },
    refusal(500, "unexpected_failure", "Internal error"),
    { status: 500, body: "<html>Internal error</html>" },
    { status: 503, body: "<html>Unavailable</html>" },
    { status: 522, body: "<html>Connection timed out</html>" },
  ]) {
    const kind = typeof answer.body === "string" ? "a page" : "JSON";
    it(`keeps the session on a ${answer.status} with ${kind}, and refreshes it later`, async () => {
      storeSession(CLOUD_KEY, issuedSession("stored", 3600));
      startApp();
      answers.refresh = answer;

      // The running app refreshes in the last 90 seconds of the hour.
      await pass(3600);
      assert.ok(refreshesSentTo(CLOUD) > 0);
      assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-stored");
      assert.equal(events.includes("SIGNED_OUT"), false);

      answers.refresh = { status: 200, body: issuedSession("refreshed") };
      await pass(60);
      assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-refreshed");
      assert.equal(events.at(-1), "TOKEN_REFRESHED");
    });
  }
});

describe("a rate-limited token refresh", () => {
  it("is sent at most once every five seconds until the limit lifts", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored", -60));
    answers.refresh = refusal(429, "over_request_rate_limit", "Slow down");
    startApp();
    await pass(300);
    const sent = refreshTimes(CLOUD);
    const gaps = sent.slice(1).map((at, i) => at - sent[i]);
    assert.ok(sent.length > 1);
    assert.ok(Math.min(...gaps) >= 5_000, `gaps: ${gaps}`);

    answers.refresh = { status: 200, body: issuedSession("refreshed") };
    await pass(60);
    assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-refreshed");
  });

  it("holds up opening the app for a few seconds only", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored", -60));
    answers.refresh = refusal(429, "over_request_rate_limit", "Slow down");
    let opened = false;
    void startApp()
      .auth.getSession()
      .then(({ data }) => {
        opened = data.session !== null;
      });
    await pass(1);
    answers.refresh = { status: 200, body: issuedSession("refreshed") };
    await pass(6);

    assert.equal(opened, true);
  });

  it("stops waiting when the phone's clock is set back", async () => {
    const refreshFetch = createTokenRefreshFetch();
    const refresh = () =>
      refreshFetch(
        `${CLOUD.supabaseUrl}/auth/v1/token?grant_type=refresh_token`,
        { method: "POST" }
      );
    answers.refresh = refusal(429, "over_request_rate_limit", "Slow down");
    await refresh();
    await refresh();
    assert.equal(refreshesSentTo(CLOUD), 1);

    mock.timers.setTime(Date.now() - 3_600_000);
    await refresh();
    assert.equal(refreshesSentTo(CLOUD), 2);
  });
});

describe("a refresh token Supabase Auth refuses", () => {
  for (const answer of [
    refusal(400, "refresh_token_not_found", "Refresh Token Not Found"),
    refusal(400, "session_expired", "Session Expired"),
    refusal(401, "bad_jwt", "Invalid token"),
    refusal(403, "session_not_found", "Session not found"),
  ]) {
    const { error_code: code } = answer.body as { error_code: string };
    it(`signs the person out on a ${answer.status} (${code})`, async () => {
      storeSession(CLOUD_KEY, issuedSession("stored", -60));
      answers.refresh = answer;
      startApp();
      await pass(1);

      assert.deepEqual([...keychain.keys()], []);
      assert.equal(events.includes("SIGNED_OUT"), true);
      assert.equal(refreshesSentTo(CLOUD), 1);
    });
  }
});

describe("password sign-in", () => {
  it("reports Supabase's own error for a 500 and a 429", async () => {
    const { auth } = startApp();
    const credentials = { email: "person@shelf.test", password: "secret" };

    answers.password = refusal(500, "unexpected_failure", "Database is down");
    const failed = await auth.signInWithPassword(credentials);
    assert.equal(failed.error?.status, 500);
    assert.equal(failed.error?.message, "Database is down");

    answers.password = refusal(429, "over_request_rate_limit", "Slow down");
    const limited = await auth.signInWithPassword(credentials);
    assert.equal(limited.error?.status, 429);
    assert.equal(limited.error?.message, "Slow down");
  });

  it("stores the new session", async () => {
    answers.password = { status: 200, body: issuedSession("signed-in") };
    const { error } = await startApp().auth.signInWithPassword({
      email: "person@shelf.test",
      password: "secret",
    });

    assert.equal(error, null);
    assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-signed-in");
  });
});

describe("sign-out", () => {
  it("clears the stored session", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored"));
    const outcome = await endSessionOnDevice(
      startApp(),
      supabase.persistedSessionRemover()
    );

    assert.equal(outcome, "revoked");
    assert.deepEqual([...keychain.keys()], []);
  });

  it("clears an expired session while Supabase Auth is down", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored", -60));
    answers.refresh = refusal(500, "unexpected_failure", "Database is down");
    let finished = false;
    void endSessionOnDevice(
      startApp(),
      supabase.persistedSessionRemover()
    ).then(() => {
      finished = true;
    });
    await pass(120);

    assert.equal(finished, true);
    assert.deepEqual([...keychain.keys()], []);
  });
});

describe("checkAccessToken", () => {
  it("passes on Supabase's answer and leaves the stored session alone", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored"));
    startApp();

    answers.user = refusal(403, "session_not_found", "Session not found");
    const ended = await supabase.checkAccessToken("access-stored");
    assert.equal(userCheckShowsSessionEnded(ended.error), true);

    answers.user = refusal(500, "unexpected_failure", "Database is down");
    const down = await supabase.checkAccessToken("access-stored");
    assert.equal(down.error?.status, 500);
    assert.equal(userCheckShowsSessionEnded(down.error), false);

    assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-stored");
  });
});

describe("a server switch", () => {
  it("refreshes against the new server only", async () => {
    storeSession(CLOUD_KEY, issuedSession("cloud", -60));
    storeSession(DEDICATED_KEY, issuedSession("dedicated", -60));
    answers.refresh = refusal(429, "over_request_rate_limit", "Slow down");
    startApp();
    await pass(1);
    const sentToCloud = refreshesSentTo(CLOUD);

    answers.refresh = { status: 200, body: issuedSession("refreshed") };
    const { data } = await startApp(DEDICATED).auth.getSession();
    await pass(1);

    assert.equal(data.session?.access_token, "access-refreshed");
    assert.equal(refreshesSentTo(DEDICATED), 1);
    assert.equal(refreshesSentTo(CLOUD), sentToCloud);
  });
});
