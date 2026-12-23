/**
 * Tests for the asset screen's loader across a workspace switch: a load or a
 * reload that belongs to the workspace left behind writes nothing and starts
 * no request for it.
 *
 * Runs under `node --test` with module mocks, so the hook renders in a plain
 * React test tree without native modules.
 *
 * @see {@link file://./use-asset-data.ts}
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { before, beforeEach, describe, it, mock } from "node:test";
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";

const lib = (path: string) =>
  pathToFileURL(join(__dirname, "..", "lib", path)).href;

/** One request the fake server holds until the test answers it. */
type HeldRequest = {
  orgId: string;
  answer: (assetTitle: string) => void;
  fail: (message: string) => void;
};

/** Every asset request, in the order the hook sent them. */
const requests: HeldRequest[] = [];

// why: the API layer reaches the network through Supabase. The fake holds
// each request so the test decides when, and in what order, they answer.
mock.module(lib("api.ts"), {
  namedExports: {
    api: {
      asset: (assetId: string, orgId: string) =>
        new Promise((resolve) => {
          requests.push({
            orgId,
            answer: (title) =>
              resolve({
                data: { asset: { id: assetId, title } },
                error: null,
              }),
            fail: (message) => resolve({ data: null, error: message }),
          });
        }),
    },
  },
});

// why: announcements go to the native screen reader.
mock.module(lib("a11y.ts"), {
  namedExports: { announce: () => {} },
});

/** The screen's latest focus callback, so a test can bring it into view. */
let focusCallback: (() => void | (() => void)) | null = null;

// why: focus belongs to the native navigator. The mock keeps the screen's
// focus callback so a test can run it and its cleanup, as entering and
// leaving the screen do; the other tests never run it.
mock.module("expo-router", {
  namedExports: {
    useFocusEffect: (callback: () => void | (() => void)) => {
      focusCallback = callback;
    },
  },
});

let useAssetData: typeof import("./use-asset-data").useAssetData;

before(async () => {
  ({ useAssetData } = await import("./use-asset-data"));
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  requests.length = 0;
});

/** Lets pending promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Renders the hook for one asset and lets the test switch workspace. */
function renderLoader(orgId: string | undefined) {
  const latest: { current: ReturnType<typeof useAssetData> | null } = {
    current: null,
  };
  function Probe({ org }: { org: string | undefined }) {
    latest.current = useAssetData("asset_1", org);
    return null;
  }
  let tree: ReactTestRenderer | null = null;
  act(() => {
    tree = create(createElement(Probe, { org: orgId }));
  });
  return {
    latest,
    switchTo: (org: string | undefined) =>
      act(() => {
        tree!.update(createElement(Probe, { org }));
      }),
  };
}

describe("loading an asset across a workspace switch", () => {
  it("drops the answer of a load from the workspace left behind", async () => {
    const { latest, switchTo } = renderLoader("org_a");
    switchTo("org_b");
    assert.deepEqual(
      requests.map((request) => request.orgId),
      ["org_a", "org_b"]
    );

    await act(async () => {
      requests[0].answer("ZZ Asset in A");
      await settle();
    });
    assert.equal(latest.current!.asset, null);
    assert.equal(latest.current!.isLoading, true);

    await act(async () => {
      requests[1].answer("ZZ Asset in B");
      await settle();
    });
    const shown = latest.current!.asset as { title: string } | null;
    assert.equal(shown?.title, "ZZ Asset in B");
    assert.equal(latest.current!.isLoading, false);
  });

  it("drops a late answer when the next workspace has not loaded yet", async () => {
    const { latest, switchTo } = renderLoader("org_a");
    // The org context is still hydrating: no load for the next workspace
    // has claimed a newer request number.
    switchTo(undefined);
    await act(async () => {
      requests[0].answer("ZZ Asset in A");
      await settle();
    });
    assert.equal(latest.current!.asset, null);
  });

  it("starts no request for a reload kept from the workspace left behind", async () => {
    const { latest, switchTo } = renderLoader("org_a");
    const refetchFromA = latest.current!.refetchQuietly;
    switchTo("org_b");
    const sent = requests.length;

    await act(async () => {
      await refetchFromA();
    });
    assert.equal(requests.length, sent);
  });
});

describe("retrying and reloading an asset", () => {
  it("Retry clears the error and only its own answer ends the skeleton", async () => {
    const { latest } = renderLoader("org_a");
    await act(async () => {
      requests[0].fail("Offline");
      await settle();
    });
    assert.equal(latest.current!.error, "Offline");
    assert.equal(latest.current!.isLoading, false);

    // Retry while an older load is still on its way: the older answer
    // arriving first must not end the skeleton.
    await act(async () => {
      void latest.current!.fetchAsset();
      latest.current!.retryLoad();
      await settle();
    });
    assert.equal(latest.current!.error, null);
    assert.equal(latest.current!.isLoading, true);
    const [older, newest] = requests.slice(-2);

    await act(async () => {
      older.answer("ZZ Old answer");
      await settle();
    });
    assert.equal(latest.current!.isLoading, true);

    await act(async () => {
      newest.answer("ZZ Asset");
      await settle();
    });
    assert.equal(latest.current!.isLoading, false);
    const shown = latest.current!.asset as { title: string } | null;
    assert.equal(shown?.title, "ZZ Asset");
  });

  it("a quiet reload that overtakes the first load still ends the skeleton", async () => {
    const { latest } = renderLoader("org_a");
    await act(async () => {
      void latest.current!.refetchQuietly();
      await settle();
    });
    const [first, quiet] = requests;

    await act(async () => {
      first.answer("ZZ Old answer");
      await settle();
    });
    assert.equal(latest.current!.isLoading, true);

    await act(async () => {
      quiet.answer("ZZ Asset");
      await settle();
    });
    assert.equal(latest.current!.isLoading, false);
    const shown = latest.current!.asset as { title: string } | null;
    assert.equal(shown?.title, "ZZ Asset");
  });

  it("a failed reload keeps the asset on screen and shows no error", async () => {
    const { latest } = renderLoader("org_a");
    await act(async () => {
      requests[0].answer("ZZ Asset");
      await settle();
    });

    await act(async () => {
      const reload = latest.current!.refetchQuietly();
      await settle();
      requests.at(-1)!.fail("Offline");
      await reload;
    });
    const shown = latest.current!.asset as { title: string } | null;
    assert.equal(shown?.title, "ZZ Asset");
    assert.equal(latest.current!.error, null);
  });
});

describe("leaving the screen while its first load runs", () => {
  it("the skeleton ends on return after a change mark overtook the first load", async () => {
    const { markAssetChanged } = await import("../lib/asset-refresh");
    const { latest } = renderLoader("org_a");
    let leave: void | (() => void);
    act(() => {
      leave = focusCallback?.();
    });
    // Another screen marks the asset changed: a quiet load overtakes the
    // first one. Then the member leaves, which drops that quiet load too.
    act(() => markAssetChanged("asset_1"));
    assert.equal(requests.length, 2);
    act(() => {
      if (leave) leave();
    });
    await act(async () => {
      requests[0].answer("ZZ First answer");
      requests[1].answer("ZZ Quiet answer");
      await settle();
    });
    // Neither answer was the newest: the skeleton stays while out of view.
    assert.equal(latest.current!.isLoading, true);

    // Back on the screen: the change is still unseen, so a load runs and its
    // answer ends the skeleton.
    let leaveAgain: void | (() => void);
    act(() => {
      leaveAgain = focusCallback?.();
    });
    assert.equal(requests.length, 3);
    await act(async () => {
      requests[2].answer("ZZ Asset");
      await settle();
    });
    assert.equal(latest.current!.isLoading, false);
    const shown = latest.current!.asset as { title: string } | null;
    assert.equal(shown?.title, "ZZ Asset");
    act(() => {
      if (leaveAgain) leaveAgain();
    });
  });
});
