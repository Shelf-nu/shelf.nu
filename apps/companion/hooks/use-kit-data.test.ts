/**
 * Tests for the kit screen's loader: which load ends the spinner when loads
 * overlap, what a load answers to the actions that reload after a change,
 * and that a kit never shows in another workspace.
 *
 * Runs under `node --test` with module mocks, so the hook renders in a plain
 * React test tree without native modules.
 *
 * @see {@link file://./use-kit-data.ts}
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { before, beforeEach, describe, it, mock } from "node:test";
import { act, createElement, useEffect } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";

const lib = (path: string) =>
  pathToFileURL(join(__dirname, "..", "lib", path)).href;

/** One request the fake server holds until the test answers it. */
type HeldRequest = {
  orgId: string;
  answer: (name: string) => void;
  fail: (message: string) => void;
};

/** Every kit request, in the order the hook sent them. */
const requests: HeldRequest[] = [];

// why: the API layer reaches the network through Supabase. The fake holds
// each request so the test decides when, and in what order, they answer.
mock.module(lib("api.ts"), {
  namedExports: {
    api: {
      kit: (kitId: string, orgId: string) =>
        new Promise((resolve) => {
          requests.push({
            orgId,
            answer: (name) =>
              resolve({ data: { kit: { id: kitId, name } }, error: null }),
            fail: (message) => resolve({ data: null, error: message }),
          });
        }),
    },
  },
});

// why: focus belongs to the native navigator. The screen stays focused in
// these tests, and a focused screen runs its focus callback again whenever
// the callback changes, which an effect on it reproduces.
mock.module("expo-router", {
  namedExports: {
    useFocusEffect: (callback: () => void | (() => void)) => {
      useEffect(() => callback(), [callback]);
    },
  },
});

let useKitData: typeof import("./use-kit-data").useKitData;

before(async () => {
  ({ useKitData } = await import("./use-kit-data"));
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  requests.length = 0;
});

/** Lets pending promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** One stable workspace object per id, as the org context hands out. */
const workspaces = {
  org_a: { id: "org_a", roles: [] },
  org_b: { id: "org_b", roles: [] },
} as unknown as Record<"org_a" | "org_b", Parameters<typeof useKitData>[1]>;

/** Renders the hook for one kit and lets the test switch workspace. */
function renderLoader(org: "org_a" | "org_b") {
  const latest: { current: ReturnType<typeof useKitData> | null } = {
    current: null,
  };
  function Probe({ orgId }: { orgId: "org_a" | "org_b" }) {
    latest.current = useKitData("kit_1", workspaces[orgId]);
    return null;
  }
  let tree: ReactTestRenderer | null = null;
  act(() => {
    tree = create(createElement(Probe, { orgId: org }));
  });
  return {
    latest,
    switchTo: (orgId: "org_a" | "org_b") =>
      act(() => {
        tree!.update(createElement(Probe, { orgId }));
      }),
  };
}

/**
 * The kit on screen. A call, so an assertion on it does not narrow the next
 * read after the hook has rendered again.
 */
const kitOn = (latest: { current: ReturnType<typeof useKitData> | null }) =>
  latest.current!.kit;

describe("loading a kit while loads overlap", () => {
  it("keeps the spinner when an overtaken load answers, and the newest ends it", async () => {
    const { latest } = renderLoader("org_a");
    const pending: { newest?: Promise<boolean | null> } = {};
    act(() => {
      pending.newest = latest.current!.fetchKit("refresh");
    });
    assert.equal(requests.length, 2);
    // The pull overtook the focus load (requests[0]).

    await act(async () => {
      requests[0].answer("ZZ Old answer");
      await settle();
    });
    assert.equal(latest.current!.isLoading, true);
    assert.equal(kitOn(latest), null);

    await act(async () => {
      requests[1].answer("ZZ Newest answer");
      await settle();
    });
    assert.equal(latest.current!.isLoading, false);
    assert.equal(latest.current!.isRefreshing, false);
    assert.equal(kitOn(latest)?.name, "ZZ Newest answer");
    assert.equal(await pending.newest, true);
  });

  it("answers false to the caller when the newest load failed, and null when overtaken", async () => {
    const { latest } = renderLoader("org_a");
    await act(async () => {
      requests[0].answer("ZZ Kit");
      await settle();
    });
    const pending: {
      first?: Promise<boolean | null>;
      second?: Promise<boolean | null>;
    } = {};
    act(() => {
      pending.first = latest.current!.fetchKit("refresh");
    });
    act(() => {
      pending.second = latest.current!.fetchKit("refresh");
    });
    await act(async () => {
      requests[1].answer("ZZ Late");
      requests[2].fail("Network request failed");
      await settle();
    });
    assert.equal(await pending.first, null);
    assert.equal(await pending.second, false);
    // A failed reload keeps the kit on screen with the error.
    assert.equal(kitOn(latest)?.name, "ZZ Kit");
    assert.equal(latest.current!.error, "Network request failed");
  });
});

describe("a first load that fails", () => {
  it("ends the spinner and shows the error", async () => {
    const { latest } = renderLoader("org_a");
    assert.equal(latest.current!.isLoading, true);
    await act(async () => {
      requests[0].fail("Kit not found");
      await settle();
    });
    assert.equal(latest.current!.isLoading, false);
    assert.equal(kitOn(latest), null);
    assert.equal(latest.current!.error, "Kit not found");
  });
});

describe("a workspace switch", () => {
  it("never shows the kit of the workspace left behind", async () => {
    const { latest, switchTo } = renderLoader("org_a");
    await act(async () => {
      requests[0].answer("ZZ Kit in A");
      await settle();
    });
    assert.equal(kitOn(latest)?.name, "ZZ Kit in A");

    switchTo("org_b");
    assert.equal(kitOn(latest), null);
    assert.equal(requests.at(-1)!.orgId, "org_b");
    await act(async () => {
      requests.at(-1)!.fail("Kit not found");
      await settle();
    });
    assert.equal(kitOn(latest), null);
    assert.equal(latest.current!.error, "Kit not found");
  });
});
