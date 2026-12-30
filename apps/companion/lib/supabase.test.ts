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

import {
  ACTIVE_SERVER_STORAGE_KEY,
  type ServerConfig,
} from "./server/contract";
import {
  endSessionOnDevice,
  type SessionEndOutcome,
} from "./server/end-session";
import { onBeforeSessionEnd, runBeforeSessionEnd } from "./server/session-end";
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

/** The server record the app stored, if any: what a restart connects to. */
let storedServer: string | null = null;

// why: AsyncStorage is native; no session is ever blocked in these tests.
mock.module("@react-native-async-storage/async-storage", {
  defaultExport: {
    getItem: async (key: string) =>
      key === ACTIVE_SERVER_STORAGE_KEY ? storedServer : null,
    setItem: async () => {},
    removeItem: async () => {},
    getAllKeys: async () => [],
    removeMany: async () => {},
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
const answers: Record<
  "refresh" | "password" | "user" | "logout",
  Answer | "offline"
> = {
  refresh: { status: 200, body: {} },
  password: { status: 200, body: {} },
  user: { status: 200, body: {} },
  logout: { status: 204, body: null },
};

/** Answers for the next refresh requests, each used once, before `answers`. */
let nextRefreshAnswers: Answer[] = [];

/** Every request that left the phone, as `<method> <url>`, and when. */
let requests: { sent: string; at: number }[] = [];
/** While set, a refresh request gets its answer only once this resolves. */
let refreshAnswered: Promise<void> | null = null;

/** When each refresh request left the phone for one server. */
function refreshTimes(config: ServerConfig): number[] {
  const url = `POST ${config.supabaseUrl}/auth/v1/token?grant_type=refresh_token`;
  return requests.filter(({ sent }) => sent === url).map(({ at }) => at);
}

/** How many refresh requests left the phone for one server. */
function refreshesSentTo(config: ServerConfig): number {
  return refreshTimes(config).length;
}

/**
 * Holds the answer to every refresh request sent from now on.
 *
 * @returns Lets the server answer, with what `answers` holds by then
 */
function holdRefreshAnswers(): () => void {
  let answer = () => {};
  refreshAnswered = new Promise((resolve) => {
    answer = resolve;
  });
  return () => {
    refreshAnswered = null;
    answer();
  };
}

/** Waits for a held answer, or rejects as `fetch` does once it is aborted. */
async function answeredOrAborted(signal?: AbortSignal | null) {
  await Promise.race([
    refreshAnswered,
    new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    }),
  ]);
}

/** The error body Supabase Auth sends. */
function refusal(status: number, code: string, message: string): Answer {
  return { status, body: { code: status, error_code: code, msg: message } };
}

/** Numbers the tests, because Supabase never issues a refresh token twice. */
let testNumber = 0;

/** A session as Supabase Auth issues it; `name` marks its tokens. */
function issuedSession(name: string, expiresInSeconds = 3600) {
  return {
    access_token: `access-${name}`,
    refresh_token: `refresh-${name}#${testNumber}`,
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

/**
 * The refresh token stored on the phone, without the test's number, or null
 * when signed out.
 */
function storedRefreshToken(key: string): string | null {
  const count = Number(keychain.get(`${key}_chunks`) ?? 0);
  if (count === 0) return null;
  const parts = Array.from({ length: count }, (_, i) =>
    keychain.get(`${key}_chunk_${i}`)
  );
  return JSON.parse(parts.join("")).refresh_token.split("#")[0];
}

/** Lets the simulated clock run, with the work each timer sets off. */
async function pass(seconds: number) {
  for (let elapsed = 0; elapsed < seconds * 1000; elapsed += 200) {
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(200);
  }
  await new Promise((resolve) => setImmediate(resolve));
}

/** Lets the clock run until the work is done, for at most three minutes. */
async function settled<T>(work: Promise<T>): Promise<T> {
  let done = false;
  void work.finally(() => {
    done = true;
  });
  for (let i = 0; i < 900 && !done; i++) await pass(0.2);
  return work;
}

let supabase: typeof import("./supabase");
let activeServer: typeof import("./server/active-server");
/** The client {@link watch} saw last in this test, if any. */
let running: ReturnType<typeof supabase.rebuildSupabase> | null = null;
/** The auth events of that client. */
let events: string[] = [];
/** The access token of its last event: who the app shows as signed in. */
let shownAs: string | null = null;

/** Records what the app would show from now on: the events of this client. */
function watch(client: ReturnType<typeof supabase.rebuildSupabase>) {
  running = client;
  events = [];
  client.auth.onAuthStateChange((event, session) => {
    events.push(event);
    shownAs = session?.access_token ?? null;
  });
  return client;
}

/** Starts the app: a new client that finds only what the phone stored. */
function startApp(config = CLOUD) {
  // Another server first, because the app keeps a client it already has.
  supabase.rebuildSupabase(server("other"));
  return watch(supabase.rebuildSupabase(config));
}

/** Signs out the way the app does, and how long that took. */
async function signOut(client: ReturnType<typeof startApp>) {
  const startedAt = Date.now();
  const outcome: SessionEndOutcome = await settled(
    runBeforeSessionEnd().then(() =>
      endSessionOnDevice(client, supabase.persistedSessionRemover())
    )
  );
  return { outcome, seconds: (Date.now() - startedAt) / 1000 };
}

/**
 * Signs in as the app does, and forgets the events so far.
 *
 * @returns How many seconds that took
 */
async function signInAsNext(client: ReturnType<typeof startApp>) {
  const startedAt = Date.now();
  answers.password = { status: 200, body: issuedSession("next") };
  const { error } = await settled(
    supabase.prepareStoredSessionForSignIn().then(() =>
      client.auth.signInWithPassword({
        email: "next@shelf.test",
        password: "secret",
      })
    )
  );
  assert.equal(error, null);
  assert.equal(shownAs, "access-next");
  events = [];
  return (Date.now() - startedAt) / 1000;
}

before(async () => {
  supabase = await import("./supabase");
  activeServer = await import("./server/active-server");
});

beforeEach(() => {
  testNumber += 1;
  mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: Date.UTC(2026, 0, 1),
  });
  // why: supabase-js logs every failed refresh to the console.
  mock.method(console, "error", () => {});
  // why: no network in tests; the answers come from `answers`.
  mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    requests.push({ sent: `${init.method} ${input}`, at: Date.now() });
    const kind = input.includes("grant_type=refresh_token")
      ? "refresh"
      : input.includes("grant_type=password")
      ? "password"
      : input.includes("/logout")
      ? "logout"
      : "user";
    if (kind === "refresh") await answeredOrAborted(init.signal);
    const once = kind === "refresh" ? nextRefreshAnswers.shift() : undefined;
    const answer = once ?? answers[kind];
    if (answer === "offline") throw new TypeError("Network request failed");
    const { status, body } = answer;
    return new Response(
      typeof body === "string" || body === null ? body : JSON.stringify(body),
      { status }
    );
  });
  keychain.clear();
  storedServer = null;
  requests = [];
  refreshAnswered = null;
  nextRefreshAnswers = [];
  answers.refresh = { status: 200, body: issuedSession("refreshed") };
  answers.logout = { status: 204, body: null };
});

afterEach(async () => {
  if (running) {
    // Let the client finish what it started, so it cannot reach the next test.
    answers.refresh = refusal(400, "refresh_token_not_found", "Not Found");
    await pass(30);
    await running.auth.stopAutoRefresh();
    running = null;
  }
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
    const refreshFetch = createTokenRefreshFetch({
      signingOut: false,
      signingIn: new AbortController(),
    });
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

describe("a refresh and the session it was made for", () => {
  for (const status of [429, 500, 503]) {
    it(`leaves a session stored between two retries alone (${status})`, async () => {
      storeSession(CLOUD_KEY, issuedSession("stored", -60));
      answers.refresh = refusal(status, "unavailable", "Try later");
      const client = startApp();
      void client.auth.getSession();
      await pass(52);

      answers.refresh = { status: 200, body: issuedSession("refreshed") };
      const sent = refreshesSentTo(CLOUD);
      await signInAsNext(client);
      await pass(60);

      assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-next");
      assert.equal(shownAs, "access-next");
      assert.equal(refreshesSentTo(CLOUD), sent);
    });
  }

  it("leaves a session stored while the answer was on its way alone", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored", -60));
    const answer = holdRefreshAnswers();
    const client = startApp();
    await pass(1);
    assert.equal(refreshesSentTo(CLOUD), 1);

    await signInAsNext(client);
    answer();
    await pass(60);

    assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-next");
    assert.equal(shownAs, "access-next");
    assert.equal(events.includes("TOKEN_REFRESHED"), false);
    const { data } = await client.auth.getSession();
    assert.equal(data.session?.access_token, "access-next");
  });

  it("leaves the stored session alone when an older refresh is refused", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored", -60));
    const answer = holdRefreshAnswers();
    const client = startApp();
    await pass(1);

    await signInAsNext(client);
    answers.refresh = refusal(400, "refresh_token_not_found", "Not Found");
    answer();
    await pass(60);

    assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-next");
    assert.equal(shownAs, "access-next");
    assert.equal(events.includes("SIGNED_OUT"), false);
  });

  it("stores nothing once the session was removed", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored", -60));
    const answer = holdRefreshAnswers();
    const client = startApp();
    await pass(1);

    const signedOut = signOut(client);
    await pass(1);
    answer();
    await signedOut;
    await pass(60);

    assert.deepEqual([...keychain.keys()], []);
    assert.equal(shownAs, null);
    assert.equal((await client.auth.getSession()).data.session, null);
  });

  it("keeps the next session through a 500 after a sign-out", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored"));
    const client = startApp();
    await signOut(client);
    await signInAsNext(client);

    answers.refresh = refusal(500, "unexpected_failure", "Database is down");
    await pass(3600);
    assert.ok(refreshesSentTo(CLOUD) > 0);
    assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-next");
    assert.equal(events.includes("SIGNED_OUT"), false);
  });

  it("still applies when nothing else happened to the session", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored", -60));
    const answer = holdRefreshAnswers();
    startApp();
    await pass(20);
    answer();
    await pass(1);

    assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-refreshed");
    assert.equal(shownAs, "access-refreshed");
  });
});

describe("password sign-in", () => {
  it("ends the old session on this phone only", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored"));
    await signInAsNext(startApp());

    const logouts = requests.filter(({ sent }) => sent.includes("/logout"));
    assert.deepEqual(
      logouts.map(({ sent }) => sent),
      [`POST ${CLOUD.supabaseUrl}/auth/v1/logout?scope=local`]
    );
  });

  it("does not wait for a refresh that gets no answer", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored", -60));
    const answer = holdRefreshAnswers();
    const client = startApp();
    await pass(1);

    const seconds = await signInAsNext(client);
    answer();
    assert.ok(seconds <= 3, `took ${seconds} seconds`);
  });

  it("does not wait for a refresh that is retried", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored", -60));
    answers.refresh = refusal(500, "unexpected_failure", "Database is down");
    const client = startApp();
    await pass(1);

    const seconds = await signInAsNext(client);
    assert.ok(seconds <= 3, `took ${seconds} seconds`);
  });

  it("goes ahead when a listener fails on the end of the old session", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored"));
    const client = startApp();
    client.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT") throw new Error("listener failed");
    });

    await signInAsNext(client);
    assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-next");
  });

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
  /** An app left open, on its stored server, until its token has expired. */
  async function openWithExpiredToken() {
    storedServer = JSON.stringify(CLOUD);
    storeSession(CLOUD_KEY, issuedSession("stored", 3600));
    startApp();
    await activeServer.hydrateActiveServer();
    await pass(1);
    mock.timers.setTime(Date.now() + 7_200_000);
    answers.refresh = { status: 200, body: issuedSession("refreshed") };
  }

  it("clears the stored session", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored"));
    const outcome = await endSessionOnDevice(
      startApp(),
      supabase.persistedSessionRemover()
    );

    assert.equal(outcome, "revoked");
    assert.deepEqual([...keychain.keys()], []);
  });

  for (const [name, answer] of [
    ["a 429", refusal(429, "over_request_rate_limit", "Slow down")],
    ["a 500", refusal(500, "unexpected_failure", "Database is down")],
    ["a 503", refusal(503, "unavailable", "Try later")],
    ["no network", "offline"],
  ] as const) {
    it(`does not wait for a refresh that keeps failing with ${name}`, async () => {
      storeSession(CLOUD_KEY, issuedSession("stored", 100));
      answers.refresh = answer;
      const client = startApp();
      await pass(60);
      // Screens that wait for a token while the refresh is retried.
      for (let i = 0; i < 3; i++) void client.auth.getSession();
      await pass(3);

      const { outcome, seconds } = await signOut(client);
      assert.ok(seconds <= 15, `took ${seconds} seconds`);
      assert.ok(outcome === "revoked" || outcome === "local", outcome);
      assert.deepEqual([...keychain.keys()], []);

      answers.refresh = { status: 200, body: issuedSession("refreshed") };
      await pass(60);
      assert.deepEqual([...keychain.keys()], []);
      assert.equal(shownAs, null);
    });
  }

  it("does not wait when the server fails again after one last refresh", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored", -60));
    const answer = holdRefreshAnswers();
    const client = startApp();
    for (let i = 0; i < 3; i++) void client.auth.getSession();
    await pass(1);

    const signedOut = signOut(client);
    await pass(1);
    // Short-lived enough that the next read wants to renew it again.
    nextRefreshAnswers = [{ status: 200, body: issuedSession("renewed", 60) }];
    answers.refresh = refusal(500, "unexpected_failure", "Database is down");
    answer();

    const { seconds } = await signedOut;
    assert.ok(seconds <= 15, `took ${seconds} seconds`);
    assert.deepEqual([...keychain.keys()], []);
  });

  for (const { how, end } of [
    { how: "sign-out", end: () => signOut(supabase.getSupabase()) },
    {
      how: "server switch",
      end: () => settled(activeServer.setActiveServer(DEDICATED)),
    },
  ]) {
    it(`sends the logout request of a ${how} when one refresh fails`, async () => {
      await openWithExpiredToken();
      nextRefreshAnswers = [refusal(503, "unavailable", "Try later")];
      await end();
      watch(supabase.getSupabase());

      assert.ok(requests.some(({ sent }) => sent.includes("/logout")));
      assert.deepEqual([...keychain.keys()], []);
    });

    it(`gets a token for the last requests of a ${how} when one refresh fails`, async () => {
      await openWithExpiredToken();
      let token: string | undefined;
      const unregister = onBeforeSessionEnd(async () => {
        const { data } = await supabase.getSupabase().auth.getSession();
        token = data.session?.access_token;
      });
      nextRefreshAnswers = [refusal(503, "unavailable", "Try later")];
      await end();
      unregister();
      watch(supabase.getSupabase());

      assert.equal(token, "access-refreshed");
      assert.ok(requests.some(({ sent }) => sent.includes("/logout")));
      assert.deepEqual([...keychain.keys()], []);
    });
  }

  it("renews an expired token first, so the server can end the session too", async () => {
    await openWithExpiredToken();
    const { outcome } = await signOut(supabase.getSupabase());

    assert.equal(outcome, "revoked");
    assert.equal(refreshesSentTo(CLOUD), 1);
    assert.ok(requests.some(({ sent }) => sent.includes("/logout")));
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

describe("a restart with a stored server", () => {
  /** Starts on the bundled server, then connects to the stored one. */
  async function restart(stored: ServerConfig) {
    storedServer = JSON.stringify(stored);
    // The bundled URL may end in a slash; the stored one never does.
    const bundled = { ...CLOUD, supabaseUrl: `${CLOUD.supabaseUrl}/` };
    const first = startApp(bundled);
    await activeServer.hydrateActiveServer();
    return { first, client: watch(supabase.getSupabase()) };
  }

  it("keeps one client when the stored server is the one already connected", async () => {
    const { first, client } = await restart(CLOUD);
    assert.equal(client, first);
  });

  it("builds a new client for another server or another key", async () => {
    const sameKey = { ...DEDICATED, supabaseAnonKey: CLOUD.supabaseAnonKey };
    const other = await restart(sameKey);
    assert.notEqual(other.client, other.first);
    const rotated = await restart({ ...CLOUD, supabaseAnonKey: "rotated" });
    assert.notEqual(rotated.client, rotated.first);
  });

  it("leaves the next session alone when an older refresh is answered late", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored", -60));
    const answer = holdRefreshAnswers();
    const { client } = await restart(CLOUD);
    await pass(1);

    await signInAsNext(client);
    answer();
    await pass(60);
    assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-next");
  });

  for (const status of [429, 500, 503]) {
    it(`stores nothing once the session was removed (${status})`, async () => {
      storeSession(CLOUD_KEY, issuedSession("stored", 100));
      answers.refresh = refusal(status, "unavailable", "Try later");
      const { client } = await restart(CLOUD);
      await pass(33);
      await signOut(client);

      answers.refresh = { status: 200, body: issuedSession("refreshed") };
      await pass(60);
      assert.deepEqual([...keychain.keys()], []);
    });
  }
});

describe("a server switch", () => {
  for (const { what, change, keepsClient } of [
    {
      what: "another address",
      change: { baseUrl: "https://moved.shelf.test" },
      keepsClient: true,
    },
    {
      what: "another key",
      change: { supabaseAnonKey: "anon-rotated" },
      keepsClient: false,
    },
  ]) {
    it(`keeps the next session after the server got ${what}`, async () => {
      storedServer = JSON.stringify(CLOUD);
      storeSession(CLOUD_KEY, issuedSession("stored", -60));
      answers.refresh = refusal(500, "unexpected_failure", "Database is down");
      const before = startApp();
      await activeServer.hydrateActiveServer();
      await pass(5);

      await settled(activeServer.setActiveServer({ ...CLOUD, ...change }));
      assert.deepEqual([...keychain.keys()], []);
      const client = watch(supabase.getSupabase());
      assert.equal(client === before, keepsClient);

      await signInAsNext(client);
      answers.refresh = { status: 200, body: issuedSession("refreshed") };
      await pass(60);
      assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-next");

      storeSession(CLOUD_KEY, issuedSession("next", -60));
      answers.refresh = refusal(500, "unexpected_failure", "Database is down");
      const sentBefore = refreshesSentTo(CLOUD);
      await pass(60);
      assert.ok(refreshesSentTo(CLOUD) > sentBefore);
      assert.equal(storedRefreshToken(CLOUD_KEY), "refresh-next");
    });
  }

  it("stops refreshing for a server it left while still starting", async () => {
    startApp();
    startApp(DEDICATED);
    await pass(1);

    storeSession(CLOUD_KEY, issuedSession("cloud", -60));
    await pass(60);
    assert.equal(refreshesSentTo(CLOUD), 0);
  });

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

  it("keeps the new server's session through a 500 after a sign-out", async () => {
    storeSession(CLOUD_KEY, issuedSession("cloud"));
    await signOut(startApp());

    storeSession(DEDICATED_KEY, issuedSession("dedicated", -60));
    answers.refresh = refusal(500, "unexpected_failure", "Database is down");
    startApp(DEDICATED);
    await pass(60);

    assert.ok(refreshesSentTo(DEDICATED) > 0);
    assert.equal(storedRefreshToken(DEDICATED_KEY), "refresh-dedicated");
    assert.equal(events.includes("SIGNED_OUT"), false);
  });

  it("stores nothing for the server that was left", async () => {
    storeSession(CLOUD_KEY, issuedSession("stored", -60));
    const answer = holdRefreshAnswers();
    const client = startApp();
    await pass(1);

    const signedOut = signOut(client);
    await pass(1);
    answer();
    await signedOut;
    startApp(DEDICATED);
    await pass(60);

    assert.equal(refreshesSentTo(CLOUD), 1);
    assert.deepEqual([...keychain.keys()], []);
  });
});
