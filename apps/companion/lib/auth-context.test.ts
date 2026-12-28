/**
 * Tests for the second sign-in step in `AuthProvider`: a session that still
 * owes the code from an authenticator app is held back (`session` null,
 * `mfaPending` true) after a password sign-in, on launch and after a refused
 * request, and handed out once the code is verified. Also the sign-out after a
 * request the server could not authenticate, once Supabase confirms the
 * session ended.
 *
 * Runs under `node --test`; the provider renders in a plain React test tree.
 * `lib/mfa.ts`, the session-storage sign-in helper and the 403 listeners run
 * for real; only Supabase, the server module and Sentry are faked.
 *
 * @see {@link file://./auth-context.tsx}
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { act, createElement } from "react";
import { create } from "react-test-renderer";
// The real 403 and 401 listeners, so the test refuses requests the way the
// API client does and the provider hears them through its real subscriptions.
import * as forbidden from "./api/forbidden";
import { notifyAuthError } from "./api/auth-error";

// why: React Native defines `__DEV__`; the provider and lib/mfa.ts log behind it.
(globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;

/** A session as the fake Supabase client stores it. */
type FakeSession = {
  access_token: string;
  /** The level the access token carries. */
  aal: "aal1" | "aal2";
  user: {
    id: string;
    is_sso_user?: boolean;
    /** The verified authenticators the stored copy of the user knows of. */
    factors: { id: string; status: "verified" }[];
  };
};

/** Builds a session for `test-user`. */
function session(
  aal: "aal1" | "aal2",
  options: { factors?: number; sso?: boolean } = {}
): FakeSession {
  return {
    access_token: `token-${aal}`,
    aal,
    user: {
      id: "test-user",
      is_sso_user: options.sso,
      factors: Array.from({ length: options.factors ?? 0 }, (_, i) => ({
        id: `factor_${i}`,
        status: "verified" as const,
      })),
    },
  };
}

/** The fake Supabase client's state, reset before each test. */
const fake = {
  stored: null as FakeSession | null,
  /** Whether the server knows of an authenticator (fresh lookups). */
  serverHasFactor: false,
  listener: null as null | ((event: string, s: FakeSession | null) => void),
  /** The JWT of each assurance lookup; undefined for a stored-session read. */
  assuranceJwts: [] as (string | undefined)[],
  /** The session the next password sign-in produces, or an error. */
  nextSignIn: null as FakeSession | null,
  /** Makes every assurance lookup answer with an error. */
  assuranceFails: false,
  /**
   * Holds every assurance lookup until the test releases it. The answer is
   * worked out when the lookup starts, from the session stored at that time.
   */
  holdAssurance: false,
  /** Releases each held lookup, in the order they started. */
  heldAssurance: [] as (() => void)[],
  /** What the next token refresh answers: null when it works. */
  refreshError: null as null | { status?: number; name: string },
  /** How many token refreshes ran. */
  refreshes: 0,
};

/** Emits an auth event as supabase-js does, storing its session first. */
function emit(event: string, next: FakeSession | null) {
  fake.stored = next;
  fake.listener?.(event, next);
}

// why: the Supabase client reads SecureStore and talks to the network; the
// fake keeps one stored session and answers assurance lookups from it (or,
// for a fresh lookup, from what the "server" knows).
mock.module(pathToFileURL(join(__dirname, "supabase.ts")).href, {
  namedExports: {
    getSupabase: () => ({
      auth: {
        getSession: async () => ({
          data: { session: fake.stored },
          error: null,
        }),
        onAuthStateChange: (
          listener: (event: string, s: FakeSession | null) => void
        ) => {
          fake.listener = listener;
          return { data: { subscription: { unsubscribe: () => {} } } };
        },
        startAutoRefresh: async () => {},
        refreshSession: async () => {
          fake.refreshes += 1;
          return {
            data: { session: fake.refreshError ? null : fake.stored },
            error: fake.refreshError,
          };
        },
        signInWithPassword: async () => {
          const next = fake.nextSignIn;
          if (!next) {
            return {
              data: { session: null },
              error: { message: "Invalid login credentials" },
            };
          }
          emit("SIGNED_IN", next);
          return { data: { session: next }, error: null };
        },
        mfa: {
          getAuthenticatorAssuranceLevel: async (jwt?: string) => {
            fake.assuranceJwts.push(jwt);
            const answer = (() => {
              if (fake.assuranceFails) {
                return {
                  data: null,
                  error: { message: "Network request failed" },
                };
              }
              const current = fake.stored;
              if (!current) {
                return {
                  data: { currentLevel: null, nextLevel: null },
                  error: null,
                };
              }
              const hasFactor = jwt
                ? fake.serverHasFactor
                : current.user.factors.length > 0;
              return {
                data: {
                  currentLevel: current.aal,
                  nextLevel: hasFactor ? "aal2" : current.aal,
                },
                error: null,
              };
            })();
            if (fake.holdAssurance) {
              await new Promise<void>((release) =>
                fake.heldAssurance.push(release)
              );
            }
            return answer;
          },
        },
      },
    }),
    getSupabaseClientUrl: () => "https://project.supabase.test",
    blockStoredSession: async () => true,
    currentSessionStorageKey: () => "test-session-key",
    persistedSessionRemover: () => async () => true,
    prepareStoredSessionForSignIn: async () => true,
  },
});

// why: the server module loads AsyncStorage and Expo config; one server that
// never changes is all these tests need, and the sign-out ends the session
// the way a local sign-out does (a SIGNED_OUT event).
mock.module(pathToFileURL(join(__dirname, "server", "index.ts")).href, {
  namedExports: {
    getServerVersion: () => 1,
    subscribeToServerChange: () => () => {},
    runBeforeSessionEnd: async () => {},
    endSessionOnDevice: async () => {
      emit("SIGNED_OUT", null);
      return "complete";
    },
    signOutMayClearState: () => true,
  },
});

// why: Sentry is a native SDK; sign-out reports are not under test here.
mock.module(pathToFileURL(join(__dirname, "sentry.ts")).href, {
  namedExports: { reportSignOutIncomplete: () => {} },
});

let authContext: typeof import("./auth-context");
before(async () => {
  authContext = await import("./auth-context");
});

beforeEach(() => {
  fake.stored = null;
  fake.serverHasFactor = false;
  fake.listener = null;
  fake.assuranceJwts = [];
  fake.nextSignIn = null;
  fake.assuranceFails = false;
  fake.holdAssurance = false;
  fake.heldAssurance = [];
  fake.refreshError = null;
  fake.refreshes = 0;
});

/** Renders the provider and returns a handle to what it provides. */
async function renderProvider() {
  const latest: {
    current: ReturnType<typeof authContext.useAuth> | null;
  } = { current: null };
  /** Every state the provider rendered, oldest first. */
  const history: { isLoading: boolean; mfaPending: boolean }[] = [];
  function Probe() {
    latest.current = authContext.useAuth();
    history.push({
      isLoading: latest.current.isLoading,
      mfaPending: latest.current.mfaPending,
    });
    return null;
  }
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(
      createElement(authContext.AuthProvider, null, createElement(Probe))
    );
  });
  // Let the session restore and its second-step check settle.
  await act(async () => {});
  return {
    auth: () => latest.current!,
    history,
    unmount: () => act(() => renderer.unmount()),
  };
}

let mounted: Awaited<ReturnType<typeof renderProvider>> | null = null;
afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

describe("AuthProvider on launch", () => {
  it("holds back a restored session that owes the code", async () => {
    fake.stored = session("aal1", { factors: 1 });

    mounted = await renderProvider();

    assert.equal(mounted.auth().isLoading, false);
    assert.equal(mounted.auth().mfaPending, true);
    assert.equal(mounted.auth().session, null);
    assert.equal(mounted.auth().user, null);
  });

  it("hands out a restored session that needs no code", async () => {
    fake.stored = session("aal1");

    mounted = await renderProvider();

    assert.equal(mounted.auth().mfaPending, false);
    assert.equal(mounted.auth().session?.user.id, "test-user");
  });

  it("hands out a restored session that already passed the code step", async () => {
    fake.stored = session("aal2", { factors: 1 });

    mounted = await renderProvider();

    assert.equal(mounted.auth().mfaPending, false);
    assert.equal(mounted.auth().session?.user.id, "test-user");
  });

  it("never asks an SSO session for a code, and does not look it up", async () => {
    fake.stored = session("aal1", { factors: 1, sso: true });

    mounted = await renderProvider();

    assert.equal(mounted.auth().mfaPending, false);
    assert.equal(mounted.auth().session?.user.id, "test-user");
    assert.deepEqual(fake.assuranceJwts, []);
  });
});

describe("AuthProvider sign-in", () => {
  it("reports mfaRequired and holds the session back when the code is owed", async () => {
    mounted = await renderProvider();
    fake.nextSignIn = session("aal1", { factors: 1 });

    let result: unknown;
    await act(async () => {
      result = await mounted!.auth().signIn("test@example.com", "password");
    });

    assert.deepEqual(result, { error: null, mfaRequired: true });
    assert.equal(mounted.auth().mfaPending, true);
    assert.equal(mounted.auth().session, null);
  });

  it("reports no code owed for a person without an authenticator", async () => {
    mounted = await renderProvider();
    fake.nextSignIn = session("aal1");

    let result: unknown;
    await act(async () => {
      result = await mounted!.auth().signIn("test@example.com", "password");
    });

    assert.deepEqual(result, { error: null, mfaRequired: false });
    assert.equal(mounted.auth().session?.user.id, "test-user");
  });

  it("returns the error of a failed sign-in", async () => {
    mounted = await renderProvider();

    let result: unknown;
    await act(async () => {
      result = await mounted!.auth().signIn("test@example.com", "wrong");
    });

    assert.deepEqual(result, {
      error: "Invalid login credentials",
      mfaRequired: false,
    });
    assert.equal(mounted.auth().mfaPending, false);
  });

  it("hands the session out once the code is verified", async () => {
    fake.stored = session("aal1", { factors: 1 });
    mounted = await renderProvider();
    assert.equal(mounted.auth().mfaPending, true);

    await act(async () => {
      emit("MFA_CHALLENGE_VERIFIED", session("aal2", { factors: 1 }));
    });

    assert.equal(mounted.auth().mfaPending, false);
    assert.equal(mounted.auth().session?.access_token, "token-aal2");
  });

  it("signs out of a session that owes the code, back to signed out", async () => {
    fake.stored = session("aal1", { factors: 1 });
    mounted = await renderProvider();

    await act(async () => {
      await mounted!.auth().signOut();
    });

    assert.equal(mounted.auth().mfaPending, false);
    assert.equal(mounted.auth().session, null);
  });
});

describe("AuthProvider and a refused request", () => {
  it("asks the server once for a burst of refusals and holds the session back when a code is owed", async () => {
    // The stored copy of the user predates an authenticator added on the web.
    fake.stored = session("aal1");
    mounted = await renderProvider();
    assert.equal(mounted.auth().session?.user.id, "test-user");
    fake.assuranceJwts = [];
    fake.serverHasFactor = true;

    await act(async () => {
      forbidden.notifyForbidden("/api/mobile/me");
      forbidden.notifyForbidden("/api/mobile/dashboard?orgId=org_1");
      forbidden.notifyForbidden("/api/mobile/assets?orgId=org_1");
    });

    assert.deepEqual(fake.assuranceJwts, ["token-aal1"]);
    assert.equal(mounted.auth().mfaPending, true);
    assert.equal(mounted.auth().session, null);
  });

  it("keeps the session when the refusal had another cause", async () => {
    fake.stored = session("aal1");
    mounted = await renderProvider();

    await act(async () => {
      forbidden.notifyForbidden("/api/mobile/dashboard?orgId=org_1");
    });

    assert.equal(mounted.auth().mfaPending, false);
    assert.equal(mounted.auth().session?.user.id, "test-user");
  });
});

describe("AuthProvider re-checks for the same person", () => {
  it("keeps the code owed when a re-check cannot reach an answer", async () => {
    fake.stored = session("aal1", { factors: 1 });
    mounted = await renderProvider();
    assert.equal(mounted.auth().mfaPending, true);
    fake.assuranceFails = true;

    await act(async () => {
      forbidden.notifyForbidden("/api/mobile/me");
    });

    assert.equal(mounted.auth().mfaPending, true);
    assert.equal(mounted.auth().session, null);
  });

  it("lets a person's first session through when its check cannot reach an answer", async () => {
    fake.stored = session("aal1", { factors: 1 });
    fake.assuranceFails = true;

    mounted = await renderProvider();

    assert.equal(mounted.auth().mfaPending, false);
    assert.equal(mounted.auth().session?.user.id, "test-user");
  });

  it("drops the answer of a check that a newer one overtook", async () => {
    fake.stored = session("aal1", { factors: 1 });
    mounted = await renderProvider();
    assert.equal(mounted.auth().mfaPending, true);
    fake.holdAssurance = true;

    await act(async () => {
      // The older check starts on the password-only session and would answer
      // "owed"; the newer one starts after the code was verified.
      emit("TOKEN_REFRESHED", session("aal1", { factors: 1 }));
      emit("MFA_CHALLENGE_VERIFIED", session("aal2", { factors: 1 }));
    });
    const [older, newer] = fake.heldAssurance;
    await act(async () => newer());
    await act(async () => older());

    assert.equal(mounted.auth().mfaPending, false);
    assert.equal(mounted.auth().session?.access_token, "token-aal2");
  });

  it("stays owed through a token refresh without showing the loading state", async () => {
    fake.stored = session("aal1", { factors: 1 });
    mounted = await renderProvider();
    assert.equal(mounted.auth().mfaPending, true);
    fake.holdAssurance = true;
    const rendersBefore = mounted.history.length;

    await act(async () => {
      emit("TOKEN_REFRESHED", session("aal1", { factors: 1 }));
    });
    await act(async () => fake.heldAssurance[0]());

    const during = mounted.history.slice(rendersBefore);
    assert.ok(during.length > 0);
    for (const state of during) {
      assert.deepEqual(state, { isLoading: false, mfaPending: true });
    }
  });
});

describe("AuthProvider and a request it could not authenticate", () => {
  it("signs out when Supabase refuses to refresh the session", async () => {
    fake.stored = session("aal2", { factors: 1 });
    mounted = await renderProvider();
    assert.ok(mounted.auth().session);
    fake.refreshError = { status: 400, name: "AuthApiError" };

    await act(async () => {
      notifyAuthError();
      notifyAuthError();
    });

    assert.equal(fake.refreshes, 1);
    assert.equal(mounted.auth().session, null);
    assert.equal(mounted.auth().mfaPending, false);
  });

  it("stays signed in when the refresh works", async () => {
    fake.stored = session("aal2", { factors: 1 });
    mounted = await renderProvider();

    await act(async () => {
      notifyAuthError();
    });

    assert.equal(fake.refreshes, 1);
    assert.equal(mounted.auth().session?.access_token, "token-aal2");
  });

  it("stays signed in when the refresh cannot reach Supabase", async () => {
    fake.stored = session("aal2", { factors: 1 });
    mounted = await renderProvider();
    fake.refreshError = { status: 0, name: "AuthRetryableFetchError" };

    await act(async () => {
      notifyAuthError();
    });

    assert.equal(fake.refreshes, 1);
    assert.equal(mounted.auth().session?.access_token, "token-aal2");
  });

  it("does nothing while signed out", async () => {
    mounted = await renderProvider();

    await act(async () => {
      notifyAuthError();
    });

    assert.equal(fake.refreshes, 0);
  });
});
