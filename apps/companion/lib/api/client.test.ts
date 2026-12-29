/**
 * Tests for the access-token cache: a session read that spans the end of a
 * session, or a change of account, is never cached or used, while a token
 * refresh for the same account is.
 *
 * Also covers the upload path: `apiUpload` sends its form through
 * XMLHttpRequest and never through the global fetch. And the address a booking's
 * comments are asked for at, through the same client.
 *
 * @see {@link file://./client.ts}
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { before, beforeEach, describe, it, mock } from "node:test";

// why: React Native defines `__DEV__`; the request path logs behind it.
(globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;

/** The fake client's auth listener and pending session reads. */
const auth = {
  listener: null as null | ((event: string, session: unknown) => void),
  reads: [] as ((token: string | null, error?: Error) => void)[],
  readCount: 0,
};

/**
 * Resolves the oldest pending session read with this access token, and the
 * error supabase-js reports when its own refresh failed.
 */
function answerRead(token: string | null, error?: Error) {
  auth.reads.shift()!(token, error);
}

/** An auth event as supabase-js delivers it. */
function emit(event: string, userId: string | null) {
  auth.listener!(event, userId ? { user: { id: userId } } : null);
}

// why: the Supabase client reads SecureStore; the fake holds each session
// read open until the test answers it, so a sign-out can land in between.
mock.module(pathToFileURL(join(__dirname, "..", "supabase.ts")).href, {
  namedExports: {
    getSupabase: () => ({
      auth: {
        onAuthStateChange: (
          listener: (event: string, session: unknown) => void
        ) => {
          auth.listener = listener;
          return { data: { subscription: { unsubscribe: () => {} } } };
        },
        getSession: () => {
          auth.readCount += 1;
          return new Promise((resolve) => {
            auth.reads.push((token, error) =>
              resolve({
                data: { session: token ? { access_token: token } : null },
                error: error ?? null,
              })
            );
          });
        },
      },
    }),
    getSupabaseClientUrl: () => "https://project.supabase.test",
  },
});

// why: the active server module loads AsyncStorage and Expo config; the fake
// pins one server that never changes during these tests.
mock.module(
  pathToFileURL(join(__dirname, "..", "server", "active-server.ts")).href,
  {
    namedExports: {
      getActiveServer: () => ({
        baseUrl: "https://app.shelf.test",
        supabaseUrl: "https://project.supabase.test",
      }),
      getServerVersion: () => 1,
      subscribeToServerChange: () => () => {},
    },
  }
);

// why: Sentry is native; mismatch reports are not under test here.
mock.module(pathToFileURL(join(__dirname, "..", "sentry.ts")).href, {
  namedExports: { reportServerMismatch: () => {} },
});

// why: the user-agent string reads expo-constants (native).
mock.module(pathToFileURL(join(__dirname, "user-agent.ts")).href, {
  namedExports: { CLIENT_USER_AGENT: "shelf-companion-test" },
});

let client: typeof import("./client");
let assetMutations: typeof import("./asset-mutations");
let bookings: typeof import("./bookings");
let sessionEnd: typeof import("../server/session-end");
let forbidden: typeof import("./forbidden");

before(async () => {
  client = await import("./client");
  assetMutations = await import("./asset-mutations");
  bookings = await import("./bookings");
  sessionEnd = await import("../server/session-end");
  forbidden = await import("./forbidden");
});

beforeEach(() => {
  auth.reads.length = 0;
  auth.readCount = 0;
  // Start every test from a fresh, signed-in account with an empty cache.
  sessionEnd.runAfterSessionEnd();
  emit("SIGNED_IN", "user_a");
});

describe("getAccessToken", () => {
  it("caches a token read for the signed-in account", async () => {
    const first = client.getAccessToken();
    answerRead("token-a");
    assert.equal(await first, "token-a");

    assert.equal(await client.getAccessToken(), "token-a");
    assert.equal(auth.readCount, 1);
  });

  it("drops a read that was in flight when a session ended", async () => {
    const pending = client.getAccessToken();
    sessionEnd.runAfterSessionEnd(); // a forced sign-out: no auth event
    answerRead("token-a");

    assert.equal(await pending, null);
    const next = client.getAccessToken();
    assert.equal(auth.readCount, 2); // nothing was cached
    answerRead(null);
    await next;
  });

  it("drops a read that was in flight when another account signed in", async () => {
    const pending = client.getAccessToken();
    emit("SIGNED_IN", "user_b");
    answerRead("token-a");

    assert.equal(await pending, null);
  });

  it("keeps a read across a token refresh for the same account", async () => {
    const pending = client.getAccessToken();
    emit("TOKEN_REFRESHED", "user_a");
    answerRead("token-a2");

    assert.equal(await pending, "token-a2");
  });
});

describe("apiFetch when the account changes during the token read", () => {
  it("returns a session-changed error and does not report an expired session", async () => {
    let authErrors = 0;
    const unregister = client.onAuthError(() => {
      authErrors += 1;
    });

    const request = client.apiFetch("/api/mobile/dashboard?orgId=org_1");
    emit("SIGNED_IN", "user_b"); // another person signed in meanwhile
    answerRead("token-a");
    const result = await request;
    unregister();

    assert.equal(result.data, null);
    assert.equal(result.error, "Your session changed. Please try again.");
    assert.equal(authErrors, 0);
  });
});

describe("a read whose own refresh ends the session", () => {
  it("is reported as an expired session, not a changed one", async () => {
    let authErrors = 0;
    const unregister = client.onAuthError(() => {
      authErrors += 1;
    });

    const request = client.apiFetch("/api/mobile/dashboard?orgId=org_1");
    emit("SIGNED_OUT", null); // the refresh inside getSession failed
    answerRead(null, new Error("Invalid Refresh Token"));
    const result = await request;
    unregister();

    assert.equal(result.error, "Session expired. Please sign in again.");
    assert.equal(authErrors, 1);
  });
});

describe("a sign-out that lands during the token read", () => {
  it("is reported as a changed session, not an expired one", async () => {
    let authErrors = 0;
    const unregister = client.onAuthError(() => {
      authErrors += 1;
    });

    const request = client.apiFetch("/api/mobile/dashboard?orgId=org_1");
    emit("SIGNED_OUT", null); // the person tapped Sign out
    answerRead(null);
    const result = await request;
    unregister();

    assert.equal(result.error, "Your session changed. Please try again.");
    assert.equal(authErrors, 0);
  });
});

describe("apiFetch's automatic retry", () => {
  it("is not sent when another account signed in during the first attempt", async () => {
    const realFetch = globalThis.fetch;
    let sends = 0;
    // why: the network is the boundary under test; the first attempt fails
    // with a network error after another person signed in on the phone.
    globalThis.fetch = (async () => {
      sends += 1;
      emit("SIGNED_IN", "user_b");
      throw new TypeError("Network request failed");
    }) as typeof fetch;
    try {
      const request = client.apiFetch("/api/mobile/audits/record-scan?orgId=o");
      answerRead("token-a");
      const result = await request;

      assert.equal(result.error, "Your session changed. Please try again.");
      assert.equal(sends, 1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("apiFetch and a request it never sent", () => {
  /** Waits until the client has asked for another session read. */
  async function nextRead() {
    while (auth.reads.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  it("marks a refusal before the first attempt as not sent, and sends nothing", async () => {
    const realFetch = globalThis.fetch;
    let sends = 0;
    // why: the network is the boundary under test; it must not be reached.
    globalThis.fetch = (async () => {
      sends += 1;
      return new Response("{}");
    }) as typeof fetch;
    try {
      const request = client.apiFetch(
        "/api/mobile/asset/report-problem?orgId=o",
        {
          method: "POST",
          retry: false,
        }
      );
      answerRead(null); // no session
      const result = await request;

      assert.equal(result.error, "Session expired. Please sign in again.");
      assert.equal(result.notSent, true);
      assert.equal(sends, 0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("does not mark a retry's refusal as not sent: the first attempt went out", async () => {
    const realFetch = globalThis.fetch;
    let sends = 0;
    // why: the first attempt fails on the network after a token refresh for
    // the same account cleared the cached token, so the retry reads the
    // session again and finds none.
    globalThis.fetch = (async () => {
      sends += 1;
      emit("TOKEN_REFRESHED", "user_a");
      throw new TypeError("Network request failed");
    }) as typeof fetch;
    try {
      const request = client.apiFetch("/api/mobile/dashboard?orgId=o");
      answerRead("token-a");
      await nextRead();
      answerRead(null);
      const result = await request;

      assert.equal(sends, 1);
      assert.equal(result.error, "Session expired. Please sign in again.");
      assert.equal(result.notSent, undefined);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("sends a request marked retry: false once, even when it fails on the network", async () => {
    const realFetch = globalThis.fetch;
    let sends = 0;
    // why: the network is the boundary under test; every attempt fails.
    globalThis.fetch = (async () => {
      sends += 1;
      throw new TypeError("Network request failed");
    }) as typeof fetch;
    try {
      const request = client.apiFetch(
        "/api/mobile/asset/report-problem?orgId=o",
        {
          method: "POST",
          retry: false,
        }
      );
      answerRead("token-a");
      const result = await request;

      assert.equal(sends, 1);
      assert.equal(result.data, null);
      assert.equal(result.notSent, undefined);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("a request its caller gave up on while the session was read", () => {
  it("is never sent", async () => {
    const realFetch = globalThis.fetch;
    let sends = 0;
    // why: the network is the boundary under test; it must not be reached.
    globalThis.fetch = (async () => {
      sends += 1;
      return new Response("{}");
    }) as typeof fetch;
    try {
      const caller = new AbortController();
      const request = client.apiFetch(
        "/api/mobile/asset/report-problem?orgId=o",
        { method: "POST", retry: false, signal: caller.signal }
      );
      caller.abort(); // the report's deadline passed during the session read
      answerRead("token-a");
      const result = await request;

      assert.equal(sends, 0);
      assert.deepEqual(result, { data: null, error: null });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("reportProblem", () => {
  it("posts the report once, with its signal and no automatic retry", async () => {
    const realFetch = globalThis.fetch;
    const sent: { url: string; init: RequestInit }[] = [];
    // why: the network is the boundary under test; the first attempt fails,
    // which a request without retry: false would send again.
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      throw new TypeError("Network request failed");
    }) as unknown as typeof fetch;
    try {
      const request = assetMutations.assetMutationsApi.reportProblem(
        "org-zz",
        "asset-zz",
        "The hinge is broken"
      );
      answerRead("token-a");
      await request;

      assert.equal(sent.length, 1);
      assert.equal(
        sent[0].url,
        "https://app.shelf.test/api/mobile/asset/report-problem?orgId=org-zz"
      );
      assert.equal(sent[0].init.method, "POST");
      assert.equal(
        sent[0].init.body,
        JSON.stringify({ assetId: "asset-zz", content: "The hinge is broken" })
      );
      assert.ok(sent[0].init.signal instanceof AbortSignal);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("apiFetch and a refused request", () => {
  /** Answers every fetch with `status` and a JSON error body. */
  async function fetchAnswering(
    status: number,
    path = "/api/mobile/dashboard?orgId=org_1"
  ) {
    const realFetch = globalThis.fetch;
    const refusedPaths: string[] = [];
    let workspaceRefusals = 0;
    const unsubscribe = forbidden.onForbidden((refused) => {
      refusedPaths.push(refused);
    });
    const unsubscribeWorkspace = forbidden.onWorkspaceRefusal(() => {
      workspaceRefusals += 1;
    });
    // why: the network is the boundary under test; the server answers with
    // the mobile API's error envelope and the given status.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: "Refused" } }), {
        status,
      })) as typeof fetch;
    try {
      const request = client.apiFetch(path);
      answerRead("token-a");
      const result = await request;
      return { result, refusedPaths, workspaceRefusals };
    } finally {
      unsubscribe();
      unsubscribeWorkspace();
      globalThis.fetch = realFetch;
    }
  }

  it("tells the 403 listeners the refused path, so the workspace context re-reads /me", async () => {
    const { result, refusedPaths, workspaceRefusals } =
      await fetchAnswering(403);

    assert.equal(result.status, 403);
    assert.deepEqual(refusedPaths, ["/api/mobile/dashboard?orgId=org_1"]);
    assert.equal(workspaceRefusals, 1);
  });

  it("tells them when /me is refused, without setting off the workspace re-check that reads /me", async () => {
    const { refusedPaths, workspaceRefusals } = await fetchAnswering(
      403,
      "/api/mobile/me"
    );

    // The second-step check needs this refusal: it is the first request a
    // restored session sends.
    assert.deepEqual(refusedPaths, ["/api/mobile/me"]);
    assert.equal(workspaceRefusals, 0);
  });

  it("does not tell them about a 404", async () => {
    const { refusedPaths } = await fetchAnswering(404);

    assert.deepEqual(refusedPaths, []);
  });
});

describe("bookingsApi.bookingActivity", () => {
  it("asks for the page after the cursor, in the workspace", async () => {
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    // why: the network is the boundary under test; it records the address.
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response("{}");
    }) as typeof fetch;
    try {
      const request = bookings.bookingsApi.bookingActivity("bk_1", "org_a", {
        cursor: "abc",
      });
      answerRead("token-a");
      await request;
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.equal(urls.length, 1);
    const url = new URL(urls[0]!);
    assert.equal(url.pathname, "/api/mobile/bookings/bk_1/activity");
    assert.equal(url.searchParams.get("cursor"), "abc");
    assert.equal(url.searchParams.get("orgId"), "org_a");
  });
});

describe("apiUpload", () => {
  it("sends the form through XMLHttpRequest, not fetch, and returns the server's answer", async () => {
    const realFetch = globalThis.fetch;
    const globals = globalThis as { XMLHttpRequest?: unknown };
    const realXhr = globals.XMLHttpRequest;
    let fetchCalls = 0;
    const sent: {
      method?: string;
      url?: string;
      headers: Record<string, string>;
      body?: unknown;
      status: number;
      responseText: string;
      onload?: () => void;
    } = { headers: {}, status: 0, responseText: "" };
    // why: the network is the boundary under test. The global fetch cannot
    // send a React Native file part, so an upload must never reach it.
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("Unsupported FormDataPart implementation");
    }) as typeof fetch;
    // why: Node has no XMLHttpRequest; this one records the request and
    // answers it once the body has been sent.
    globals.XMLHttpRequest = class {
      constructor() {
        return Object.assign(sent, {
          open(method: string, url: string) {
            sent.method = method;
            sent.url = url;
          },
          setRequestHeader(name: string, value: string) {
            sent.headers[name] = value;
          },
          send(body: unknown) {
            sent.body = body;
            sent.status = 200;
            sent.responseText = '{"asset":{"id":"asset_1"}}';
            queueMicrotask(() => sent.onload?.());
          },
          abort() {},
        });
      }
    };
    try {
      const form = new FormData();
      const upload = client.apiUpload<{ asset: { id: string } }>(
        "/api/mobile/asset/update-image?orgId=o&assetId=asset_1",
        form
      );
      answerRead("token-a");
      const result = await upload;

      assert.deepEqual(result, {
        data: { asset: { id: "asset_1" } },
        error: null,
      });
      assert.equal(fetchCalls, 0);
      assert.equal(sent.method, "POST");
      assert.equal(
        sent.url,
        "https://app.shelf.test/api/mobile/asset/update-image?orgId=o&assetId=asset_1"
      );
      assert.equal(sent.body, form);
      assert.deepEqual(sent.headers, {
        Authorization: "Bearer token-a",
        "User-Agent": "shelf-companion-test",
        // Every request names what this build understands.
        "X-Shelf-Capabilities": "booking-sources",
      });
    } finally {
      globalThis.fetch = realFetch;
      globals.XMLHttpRequest = realXhr;
    }
  });
});

describe("apiFetch and a success whose body is not JSON", () => {
  it("flags it without a status, so no caller reads it as a refusal", async () => {
    const realFetch = globalThis.fetch;
    // why: the network is the boundary under test; an older server answers a
    // route it lacks with its web page, 200 and HTML.
    globalThis.fetch = (async () =>
      new Response("<!DOCTYPE html><html></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      })) as typeof fetch;
    try {
      const request = client.apiFetch("/api/mobile/bookings/bk_1/activity");
      answerRead("token-a");
      const result = await request;

      assert.deepEqual(result, {
        data: null,
        error: "Invalid response from server",
        unreadableSuccess: true,
      });
      assert.equal("status" in result, false);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
