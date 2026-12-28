/**
 * Tests for what the asset screen tells a member when a change is accepted
 * but the reload right after it fails: the change went through, so the member
 * is told it was saved and that the screen could not be refreshed, instead of
 * being left looking at the old state with no message.
 *
 * Renders `useAssetData` with the action hooks the asset screen wires to it,
 * and the kit screen's `useKitActions`, under `node --test` with module mocks.
 *
 * @see {@link file://./use-asset-data.ts}
 * @see {@link file://./use-custody-actions.ts}
 * @see {@link file://./use-service-actions.ts}
 * @see {@link file://./use-kit-actions.ts}
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";

type AlertButton = { text: string; onPress?: () => void };

/** Every alert shown, in order. */
const alerts: { title: string; message?: string; buttons?: AlertButton[] }[] =
  [];
/** How the fake server answers the next asset reads, in order. */
const assetAnswers: ("ok" | "held" | "fail")[] = [];

const lib = (path: string) =>
  pathToFileURL(join(__dirname, "..", "lib", path)).href;

// why: Alert is a native dialog. The mock records it so a test can confirm
// an action and read the notice.
mock.module("react-native", {
  namedExports: {
    Platform: { OS: "android" },
    Alert: {
      alert: (title: string, message?: string, buttons?: AlertButton[]) => {
        alerts.push({ title, message, buttons });
      },
    },
  },
});

// why: haptics are native; their timing is not under test.
mock.module("expo-haptics", {
  namedExports: {
    impactAsync: () => {},
    notificationAsync: () => {},
    ImpactFeedbackStyle: { Light: "light" },
    NotificationFeedbackType: { Success: "success", Error: "error" },
  },
});

/** The screen's latest focus callback, so a test can bring it back into view. */
let focusCallback: (() => void | (() => void)) | null = null;
/** Cleanups of the focus callbacks a test ran: leaving the screen. */
const focusCleanups: (() => void)[] = [];

// why: focus belongs to the native navigator. The mock keeps the screen's
// focus callback so a test can run it, as returning to the screen does.
mock.module("expo-router", {
  namedExports: {
    useFocusEffect: (callback: () => void | (() => void)) => {
      focusCallback = callback;
    },
  },
});

// why: announcements go to the native screen reader.
mock.module(lib("a11y.ts"), {
  namedExports: { announce: () => {} },
});

// why: the API layer reaches the network through Supabase. The fake accepts
// every change and answers the asset reads as the test queues them.
mock.module(lib("api.ts"), {
  namedExports: {
    api: {
      asset: async (assetId: string) => {
        const answer = assetAnswers.shift();
        if (answer === "fail") {
          return { data: null, error: "Network request failed" };
        }
        const held = answer === "held";
        return {
          data: {
            asset: {
              id: assetId,
              title: "ZZ Tripod",
              status: held ? "IN_CUSTODY" : "AVAILABLE",
              custody: held
                ? { custodian: { id: "tm_1", name: "ZZ Holder" } }
                : null,
            },
          },
          error: null,
        };
      },
      assignQuantityCustody: async () => ({
        data: { success: true },
        error: null,
      }),
      bulkAssignKitCustody: async () => ({
        data: { success: true },
        error: null,
      }),
      bulkReleaseKitCustody: async () => ({
        data: { success: true },
        error: null,
      }),
      bulkUpdateKitLocation: async () => ({
        data: { success: true },
        error: null,
      }),
      assignCustody: async () => ({
        data: {
          asset: {
            id: "asset_1",
            title: "ZZ Tripod",
            status: "IN_CUSTODY",
            custody: { custodian: { id: "tm_1", name: "ZZ Holder" } },
          },
        },
        error: null,
      }),
      releaseCustody: async () => ({ data: { success: true }, error: null }),
      putBackInService: async () => ({
        data: { asset: { id: "asset_1", outOfServiceAt: null } },
        error: null,
      }),
      takeOutOfService: async () => ({
        data: {
          asset: {
            id: "asset_1",
            outOfServiceAt: "2026-12-22T09:00:00.000Z",
            outOfServiceReason: "Leg clamp broken",
            outOfServiceUntil: null,
          },
          modelReservationsShort: 0,
        },
        error: null,
      }),
    },
  },
});

let useAssetData: typeof import("./use-asset-data").useAssetData;
let useCustodyActions: typeof import("./use-custody-actions").useCustodyActions;
let useServiceActions: typeof import("./use-service-actions").useServiceActions;
let useKitActions: typeof import("./use-kit-actions").useKitActions;

before(async () => {
  ({ useAssetData } = await import("./use-asset-data"));
  ({ useCustodyActions } = await import("./use-custody-actions"));
  ({ useServiceActions } = await import("./use-service-actions"));
  ({ useKitActions } = await import("./use-kit-actions"));
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

const rendered: ReactTestRenderer[] = [];
beforeEach(() => {
  alerts.length = 0;
  assetAnswers.length = 0;
});
afterEach(() => {
  act(() => {
    for (const cleanup of focusCleanups.splice(0)) cleanup();
    for (const tree of rendered.splice(0)) tree.unmount();
  });
});

/** Lets pending promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Renders the asset screen's data and action hooks, wired as the screen does.
 *
 * @param first - How the first read answers: `held` puts the asset in custody
 */
async function renderScreen(first: "ok" | "held" = "ok") {
  const latest: {
    data: ReturnType<typeof useAssetData> | null;
    custody: ReturnType<typeof useCustodyActions> | null;
    service: ReturnType<typeof useServiceActions> | null;
  } = { data: null, custody: null, service: null };
  function Probe() {
    const data = useAssetData("asset_1", "org_1");
    latest.data = data;
    latest.custody = useCustodyActions({
      asset: data.asset,
      currentOrg: { id: "org_1" },
      reloadAsset: data.refetchQuietly,
    });
    latest.service = useServiceActions({
      asset: data.asset,
      currentOrg: { id: "org_1" },
      reloadAsset: data.refetchQuietly,
    });
    return null;
  }
  assetAnswers.push(first);
  await act(async () => {
    rendered.push(create(createElement(Probe)));
    await settle();
  });
  return latest;
}

/** Presses the button named `text` on the last alert that has buttons. */
async function press(text: string) {
  const confirm = alerts
    .filter((alert) => alert.buttons)
    .at(-1)!
    .buttons!.find((button) => button.text === text)!;
  await act(async () => {
    confirm.onPress!();
    await settle();
  });
}

const savedNotice = (alert: { title: string; message?: string }) =>
  alert.title === "Saved" && /could not be loaded/.test(alert.message ?? "");

/** An action's own result that also says the screen could not be refreshed. */
const resultWithNote =
  (title: string) => (alert: { title: string; message?: string }) =>
    alert.title === title && /could not be loaded/.test(alert.message ?? "");

const member = { id: "tm_1", name: "ZZ Holder", user: null } as never;

describe("a change is accepted but the reload after it fails", () => {
  it("an assign tells the member it was saved", async () => {
    const screen = await renderScreen();
    assert.equal(screen.data!.asset?.status, "AVAILABLE");
    assetAnswers.push("fail");
    act(() => screen.custody!.handleAssignCustody(member));
    await press("Assign");
    assert.ok(alerts.some(savedNotice), JSON.stringify(alerts));
  });

  it("an assign whose reload works says nothing more", async () => {
    const screen = await renderScreen();
    assetAnswers.push("ok");
    act(() => screen.custody!.handleAssignCustody(member));
    await press("Assign");
    assert.equal(alerts.some(savedNotice), false);
  });

  it("a release tells the member it was saved", async () => {
    const screen = await renderScreen("held");
    assetAnswers.push("fail");
    act(() => screen.custody!.handleReleaseCustody());
    await press("Release");
    assert.ok(alerts.some(savedNotice), JSON.stringify(alerts));
  });

  it("the next focus loads the asset again after the reload failed", async () => {
    const screen = await renderScreen("held");
    assetAnswers.push("fail");
    act(() => screen.custody!.handleReleaseCustody());
    await press("Release");
    assert.equal(screen.data!.asset?.status, "IN_CUSTODY");
    // Back on the screen: the asset on screen is known to be old.
    assetAnswers.push("ok");
    await act(async () => {
      const cleanup = focusCallback?.();
      if (cleanup) focusCleanups.push(cleanup);
      await settle();
    });
    assert.equal(screen.data!.asset?.status, "AVAILABLE");
  });

  it("a quantity assign from the sheet tells the member it was saved", async () => {
    const screen = await renderScreen();
    assetAnswers.push("fail");
    let closed = false;
    await act(async () => {
      await screen.custody!.performAssignQuantity(member, 2, () => {
        closed = true;
      });
    });
    assert.equal(closed, true);
    assert.ok(alerts.some(savedNotice), JSON.stringify(alerts));
  });

  it("a take-out adds to its result that the screen could not be refreshed", async () => {
    const screen = await renderScreen();
    assetAnswers.push("fail");
    await act(async () => {
      await screen.service!.performTakeOutOfService({
        reason: "Leg clamp broken",
        until: null,
      });
    });
    assert.ok(
      alerts.some(resultWithNote("Asset out of service")),
      JSON.stringify(alerts)
    );
  });

  it("a put-back adds to its result that the screen could not be refreshed", async () => {
    const screen = await renderScreen();
    assetAnswers.push("fail");
    act(() => screen.service!.handlePutBackInService());
    await press("Put back in service");
    assert.ok(
      alerts.some(resultWithNote("Asset back in service")),
      JSON.stringify(alerts)
    );
  });

  it("a put-back whose reload works shows its result unchanged", async () => {
    const screen = await renderScreen();
    assetAnswers.push("ok");
    act(() => screen.service!.handlePutBackInService());
    await press("Put back in service");
    const result = alerts.find(
      (alert) => alert.title === "Asset back in service"
    );
    assert.ok(result);
    assert.equal(/could not be loaded/.test(result.message ?? ""), false);
  });
});

describe("a kit change is accepted but the reload after it fails", () => {
  /**
   * Renders the kit screen's actions over a reload that answers `reloaded`.
   *
   * @param reloaded - false: the screen's newest load failed; null: a newer
   *   load overtook it; true: it worked
   */
  function renderKitActions(reloaded: boolean | null = false) {
    const latest: { current: ReturnType<typeof useKitActions> | null } = {
      current: null,
    };
    function Probe() {
      latest.current = useKitActions({
        kit: {
          id: "kit_1",
          name: "ZZ Kit",
          custody: { custodian: { id: "tm_1", name: "ZZ Holder" } },
        } as never,
        currentOrg: { id: "org_1" },
        fetchKit: async () => reloaded,
      });
      return null;
    }
    act(() => {
      rendered.push(create(createElement(Probe)));
    });
    return latest;
  }

  it("an assign tells the member it was saved", async () => {
    const actions = renderKitActions();
    act(() => actions.current!.handleAssignCustody(member));
    await press("Assign");
    assert.ok(alerts.some(savedNotice), JSON.stringify(alerts));
  });

  it("a release tells the member it was saved", async () => {
    const actions = renderKitActions();
    act(() => actions.current!.handleReleaseCustody());
    await press("Release");
    assert.ok(alerts.some(savedNotice), JSON.stringify(alerts));
  });

  it("says nothing more when the reload worked or a newer one overtook it", async () => {
    for (const reloaded of [true, null]) {
      alerts.length = 0;
      const actions = renderKitActions(reloaded);
      act(() => actions.current!.handleAssignCustody(member));
      await press("Assign");
      act(() => actions.current!.handleReleaseCustody());
      await press("Release");
      assert.equal(alerts.some(savedNotice), false, String(reloaded));
    }
  });

  it("a location change tells the member it was saved", async () => {
    const actions = renderKitActions();
    act(() =>
      actions.current!.handleUpdateLocation({
        id: "loc_1",
        name: "ZZ Shelf",
      } as never)
    );
    await press("Move");
    assert.ok(alerts.some(savedNotice), JSON.stringify(alerts));
  });
});
