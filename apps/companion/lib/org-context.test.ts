/**
 * Tests for the wiring of `OrgProvider`: that it lands through
 * `pickLandingOrg` (an inactive workspace is passed over), and that a refused
 * request or the app coming back to the foreground re-reads `/api/mobile/me`,
 * at most once per gap.
 *
 * Runs under `node --test`; the provider renders in a plain React test tree.
 * The helpers it uses (`pickLandingOrg`, the read tracker, the throttle, the
 * 403 listeners) run for real; only the network, auth, Sentry, device storage
 * and the app-state events are faked.
 *
 * @see {@link file://./org-context.tsx}
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, before, describe, it, mock } from "node:test";
import { act, createElement } from "react";
import { create } from "react-test-renderer";
import type { Organization } from "./api/types";
// The real 403 listeners, so the test fires refusals the way the API client
// does and the provider hears them through its real subscription.
import * as forbidden from "./api/forbidden";

/** What the fake `/me` answers with, set by each test. */
let meAnswer: {
  organizations: Organization[];
  lastSelectedOrganizationId: string | null;
} = { organizations: [], lastSelectedOrganizationId: null };
/** How many `/me` reads the provider made. */
let meReads = 0;

/** The answer a `/me` read gives. */
type MeResult = { data: unknown; error: string | null };
/**
 * When set, each `/me` read waits here until the test answers it, so a test
 * controls the order in which overlapping reads finish.
 */
let heldReads: ((result: MeResult) => void)[] | null = null;

/** The answer a successful `/me` read gives, from `meAnswer`. */
function meSuccess(): MeResult {
  return {
    data: { user: { id: "user-1", email: "test@example.com" }, ...meAnswer },
    error: null,
  };
}

/** A workspace as `/api/mobile/me` sends it. */
function org(id: string, inactive: boolean): Organization {
  return {
    id,
    name: id,
    type: "TEAM",
    roles: ["ADMIN"],
    barcodesEnabled: false,
    auditsEnabled: false,
    inactive,
    inactiveReason: inactive ? "lapsed" : null,
    inactiveMessage: inactive ? `${id} is inactive.` : null,
  };
}

// why: the API layer reaches the network through Supabase and SecureStore;
// `/me` is the one call the provider makes, answered from `meAnswer`.
mock.module(pathToFileURL(join(__dirname, "api.ts")).href, {
  namedExports: {
    api: {
      me: async () => {
        meReads += 1;
        const held = heldReads;
        if (held) return new Promise<MeResult>((resolve) => held.push(resolve));
        return meSuccess();
      },
    },
    onWorkspaceRefusal: forbidden.onWorkspaceRefusal,
  },
});

// why: the auth context reads the Supabase session from native storage; a
// signed-in user is all the provider needs.
mock.module(pathToFileURL(join(__dirname, "auth-context.tsx")).href, {
  namedExports: { useAuth: () => ({ user: AUTH_USER }) },
});

// why: Sentry is a native SDK; the provider only tags the scope.
mock.module(pathToFileURL(join(__dirname, "sentry.ts")).href, {
  namedExports: { setSentryUser: () => {} },
});

// why: AsyncStorage is a native module; this device has no saved choice.
mock.module("@react-native-async-storage/async-storage", {
  defaultExport: {
    getItem: async () => null,
    setItem: async () => {},
  },
});

/** The app-state listeners the provider registered, so a test can fire one. */
const appStateListeners = new Set<(state: string) => void>();

/** Tells the provider the app moved to `state`, as React Native does. */
function changeAppState(state: string) {
  for (const listener of appStateListeners) listener(state);
}

// why: AppState is a native module; the test fires its "change" events.
mock.module("react-native", {
  namedExports: {
    AppState: {
      addEventListener: (_event: string, listener: (state: string) => void) => {
        appStateListeners.add(listener);
        return { remove: () => appStateListeners.delete(listener) };
      },
    },
  },
});

/** A refused request other than `/me`. */
const REFUSED_PATH = "/api/mobile/dashboard?orgId=active-team";

/** One stable user object, so the provider reads `/me` once per mount. */
const AUTH_USER = { id: "user-1" };

let orgContext: typeof import("./org-context");
before(async () => {
  orgContext = await import("./org-context");
});

/** Renders the provider and returns a handle to what it provides. */
async function renderProvider() {
  const latest: { current: ReturnType<typeof orgContext.useOrg> | null } = {
    current: null,
  };
  function Probe() {
    latest.current = orgContext.useOrg();
    return null;
  }
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(
      createElement(orgContext.OrgProvider, null, createElement(Probe))
    );
  });
  // Let the `/me` read and the device-storage read settle.
  await act(async () => {});
  return {
    org: () => latest.current!,
    unmount: () => act(() => renderer.unmount()),
  };
}

let mounted: Awaited<ReturnType<typeof renderProvider>> | null = null;
afterEach(() => {
  mounted?.unmount();
  mounted = null;
  meReads = 0;
  heldReads = null;
});

describe("OrgProvider", () => {
  it("lands on the active workspace when the server's choice is inactive", async () => {
    meAnswer = {
      organizations: [org("lapsed-team", true), org("active-team", false)],
      lastSelectedOrganizationId: "lapsed-team",
    };

    mounted = await renderProvider();

    assert.equal(mounted.org().currentOrg?.id, "active-team");
    assert.equal(mounted.org().isLoading, false);
  });

  it("re-reads /me once for two refusals inside the gap", async () => {
    meAnswer = {
      organizations: [org("active-team", false)],
      lastSelectedOrganizationId: null,
    };
    mounted = await renderProvider();
    assert.equal(meReads, 1, "the first load");

    await act(async () => {
      forbidden.notifyForbidden(REFUSED_PATH);
      forbidden.notifyForbidden(REFUSED_PATH);
    });

    // The first refusal re-reads at once; the second falls inside the 15 s
    // gap and waits as the one trailing re-read, which unmounting cancels.
    assert.equal(meReads, 2);
  });

  it("does not re-read /me when /me itself is refused, so the re-check cannot loop", async () => {
    meAnswer = {
      organizations: [org("active-team", false)],
      lastSelectedOrganizationId: null,
    };
    mounted = await renderProvider();
    assert.equal(meReads, 1, "the first load");

    await act(async () => forbidden.notifyForbidden("/api/mobile/me"));

    assert.equal(meReads, 1);
  });

  it("re-reads /me quietly when the app comes back to the foreground", async () => {
    meAnswer = {
      organizations: [org("active-team", false)],
      lastSelectedOrganizationId: null,
    };
    heldReads = [];
    const reads = heldReads;
    mounted = await renderProvider();
    await act(async () => reads[0](meSuccess()));
    assert.equal(meReads, 1, "the first load");
    assert.equal(mounted.org().isLoading, false);

    // An add-on switched on from the web shows up on the next /me answer.
    meAnswer = {
      organizations: [{ ...org("active-team", false), barcodesEnabled: true }],
      lastSelectedOrganizationId: null,
    };
    await act(async () => changeAppState("background"));
    assert.equal(meReads, 1, "going to the background reads nothing");

    await act(async () => changeAppState("active"));
    assert.equal(reads.length, 2, "the quiet re-read started");
    assert.equal(
      mounted.org().isLoading,
      false,
      "no spinner while the quiet read waits"
    );

    await act(async () => reads[1](meSuccess()));

    assert.equal(mounted.org().currentOrg?.barcodesEnabled, true);
    assert.equal(mounted.org().isLoading, false);
  });

  it("re-reads /me once for several returns to the foreground inside the gap", async () => {
    meAnswer = {
      organizations: [org("active-team", false)],
      lastSelectedOrganizationId: null,
    };
    mounted = await renderProvider();

    await act(async () => {
      changeAppState("active");
      changeAppState("active");
      changeAppState("active");
      forbidden.notifyForbidden(REFUSED_PATH);
    });

    // One re-read now; the rest wait as the one trailing re-read, which
    // unmounting cancels.
    assert.equal(meReads, 2);
  });

  it("shows the failure when a quiet re-read overtakes the first load and fails", async () => {
    meAnswer = {
      organizations: [org("active-team", false)],
      lastSelectedOrganizationId: null,
    };
    heldReads = [];
    const reads = heldReads;
    mounted = await renderProvider();
    assert.equal(mounted.org().isLoading, true, "the first load is waiting");

    // A refusal while the first load waits starts the quiet re-read.
    await act(async () => forbidden.notifyForbidden(REFUSED_PATH));
    assert.equal(reads.length, 2);

    // The quiet re-read fails, then the overtaken first load answers.
    await act(async () => reads[1]({ data: null, error: "Network error" }));
    await act(async () => reads[0](meSuccess()));

    // The person sees why nothing loaded, not "No workspace assigned".
    assert.equal(mounted.org().error, "Network error");
    assert.equal(mounted.org().isLoading, false);
  });
});
