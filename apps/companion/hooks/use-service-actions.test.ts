/**
 * Tests for taking an asset out of service and putting it back from its
 * detail screen: each action marks the asset changed and reads it again,
 * after a refusal too, and a refused take-out keeps the sheet open so it can
 * show the server's sentence.
 *
 * Runs under `node --test` with module mocks, so the hook renders in a plain
 * React test tree without native modules.
 *
 * @see {@link file://./use-service-actions.ts}
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { assetChangeVersion } from "../lib/asset-refresh";
import { kitChangeVersion } from "../lib/kit-refresh";

type AlertButton = { text: string; onPress?: () => void };

/** What the screen did, in order. */
const log: string[] = [];
/** Every alert the hook showed. */
const alerts: { title: string; message: string; buttons?: AlertButton[] }[] =
  [];
/** How the fake server answers: an error sentence, or null to accept. */
const server = {
  refusal: null as string | null,
  /** Makes the put-back request throw instead of answering. */
  throwOnPutBack: false,
};

const lib = (path: string) =>
  pathToFileURL(join(__dirname, "..", "lib", path)).href;

// why: Alert is a native dialog. The mock records it so a test can press the
// confirm button and read the refusal.
/**
 * The platform the hook reads. iOS by default, where the take-out result waits
 * for the sheet to close; a test sets "android" before rendering the hook.
 */
const platform = { OS: "ios" as "ios" | "android" };

// why: Platform decides whether the result waits for the sheet's close event,
// and a test switches it.
mock.module("react-native", {
  namedExports: {
    Platform: platform,
    Alert: {
      alert: (title: string, message: string, buttons?: AlertButton[]) => {
        alerts.push({ title, message, buttons });
        if (!buttons) log.push(`alert: ${title}`);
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

// why: the API layer reaches the network through Supabase. The fake answers
// with the refusal the test sets.
mock.module(lib("api.ts"), {
  namedExports: {
    api: {
      takeOutOfService: async () => {
        log.push("request");
        return server.refusal
          ? { data: null, error: server.refusal }
          : {
              data: {
                asset: {
                  id: "asset_1",
                  outOfServiceAt: "2026-12-21T09:00:00.000Z",
                  outOfServiceReason: "Leg clamp broken",
                  outOfServiceUntil: null,
                },
                modelReservationsShort: 2,
              },
              error: null,
            };
      },
      putBackInService: async () => {
        log.push("request");
        if (server.throwOnPutBack) throw new Error("socket closed");
        return server.refusal
          ? { data: null, error: server.refusal }
          : {
              data: { asset: { id: "asset_1", outOfServiceAt: null } },
              error: null,
            };
      },
    },
  },
});

let useServiceActions: typeof import("./use-service-actions").useServiceActions;

before(async () => {
  ({ useServiceActions } = await import("./use-service-actions"));
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

/** The asset's real change version when the current test began. */
let versionAtStart = 0;
/**
 * Whether the real change signal (lib/asset-refresh.ts) moved for the asset
 * since the test began, which is what the list, booking and detail screens
 * read on focus.
 */
const markedState = () =>
  assetChangeVersion("asset_1") > versionAtStart ? "marked" : "not marked";

/** Every tree a test rendered, unmounted after it. */
const rendered: ReactTestRenderer[] = [];

// Unmounting runs the hook's cleanup, which cancels a take-out result still
// waiting for its sheet to close, so its fallback timer cannot add an alert
// to a later test's log.
afterEach(() => {
  act(() => {
    for (const tree of rendered.splice(0)) tree.unmount();
  });
});

beforeEach(() => {
  versionAtStart = assetChangeVersion("asset_1");
  log.length = 0;
  alerts.length = 0;
  server.refusal = null;
  server.throwOnPutBack = false;
  platform.OS = "ios";
});

/**
 * Renders the hook and exposes its latest result.
 *
 * @param kit - The kit the asset belongs to, if any
 * @param reload - Replaces the logged reload, to hold it open
 */
function renderActions(
  kit: { id: string } | null = null,
  reload?: () => Promise<void>
) {
  const latest: { current: ReturnType<typeof useServiceActions> | null } = {
    current: null,
  };
  function Probe() {
    latest.current = useServiceActions({
      asset: { id: "asset_1", title: "ZZ Tripod", kit },
      currentOrg: { id: "org_1" },
      reloadAsset:
        reload ??
        (async () => {
          log.push(`reload (asset ${markedState()})`);
        }),
    });
    return null;
  }
  act(() => {
    rendered.push(create(createElement(Probe)));
  });
  return latest;
}

/** Lets pending promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("taking an asset out of service", () => {
  it("a refusal returns the server's sentence to the open sheet, marks the asset changed and reloads it", async () => {
    server.refusal = '"ZZ Tripod" is already out of service.';
    const actions = renderActions();
    act(() => actions.current!.setShowTakeOutSheet(true));
    let returned: string | null = null;
    await act(async () => {
      returned = await actions.current!.performTakeOutOfService({
        reason: "Leg clamp broken",
        until: null,
      });
    });
    assert.equal(returned, server.refusal);
    assert.deepEqual(log, ["request", "reload (asset marked)"]);
    assert.equal(actions.current!.showTakeOutSheet, true);
  });

  it("an accepted take-out closes the sheet, marks the asset changed and reloads, and confirms only once the sheet has closed", async () => {
    const actions = renderActions();
    act(() => actions.current!.setShowTakeOutSheet(true));
    await act(async () => {
      await actions.current!.performTakeOutOfService({
        reason: "Leg clamp broken",
        until: null,
      });
    });
    assert.deepEqual(log, ["request", "reload (asset marked)"]);
    assert.equal(actions.current!.showTakeOutSheet, false);
    // The sheet is still animating away: it stays mounted and no alert is up.
    assert.equal(actions.current!.isTakeOutSheetClosing, true);

    act(() => actions.current!.onTakeOutSheetDismissed());
    assert.deepEqual(log, [
      "request",
      "reload (asset marked)",
      "alert: Asset out of service",
    ]);
    assert.equal(
      alerts.at(-1)!.message,
      "Nothing new can start on it until it is put back in service. 2 model reservations are now short of units."
    );
    assert.equal(actions.current!.isTakeOutSheetClosing, false);
  });

  it("an accepted take-out confirms from the fallback timer when the sheet never reports it closed", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const actions = renderActions();
      act(() => actions.current!.setShowTakeOutSheet(true));
      await act(async () => {
        await actions.current!.performTakeOutOfService({
          reason: "Leg clamp broken",
          until: null,
        });
      });
      assert.equal(log.includes("alert: Asset out of service"), false);
      act(() => mock.timers.tick(1000));
      assert.equal(log.at(-1), "alert: Asset out of service");
      assert.equal(actions.current!.isTakeOutSheetClosing, false);
    } finally {
      mock.timers.reset();
    }
  });
});

describe("an asset in a kit", () => {
  it("taking it out or putting it back tells the kit too", async () => {
    const kitBefore = kitChangeVersion("kit_1");
    const actions = renderActions({ id: "kit_1" });
    await act(async () => {
      await actions.current!.performTakeOutOfService({
        reason: "Leg clamp broken",
        until: null,
      });
    });
    const afterTakeOut = kitChangeVersion("kit_1");
    assert.ok(afterTakeOut > kitBefore);

    act(() => actions.current!.handlePutBackInService());
    const confirm = alerts
      .filter((alert) => alert.buttons)
      .at(-1)!
      .buttons!.find((b) => b.text === "Put back in service")!;
    await act(async () => {
      confirm.onPress!();
      await settle();
    });
    assert.ok(kitChangeVersion("kit_1") > afterTakeOut);
  });
});

describe("an asset in a kit, refused", () => {
  it("a refused take-out or put-back still tells the kit", async () => {
    server.refusal = "It changed elsewhere.";
    const kitBefore = kitChangeVersion("kit_1");
    const actions = renderActions({ id: "kit_1" });
    await act(async () => {
      await actions.current!.performTakeOutOfService({
        reason: "Leg clamp broken",
        until: null,
      });
    });
    const afterTakeOut = kitChangeVersion("kit_1");
    assert.ok(afterTakeOut > kitBefore);

    act(() => actions.current!.handlePutBackInService());
    const confirm = alerts
      .filter((alert) => alert.buttons)
      .at(-1)!
      .buttons!.find((b) => b.text === "Put back in service")!;
    await act(async () => {
      confirm.onPress!();
      await settle();
    });
    assert.ok(kitChangeVersion("kit_1") > afterTakeOut);
  });
});

describe("taking an asset out of service twice in one tick", () => {
  it("sends one request and both confirms get its answer", async () => {
    const actions = renderActions();
    act(() => actions.current!.setShowTakeOutSheet(true));
    const answers: (string | null)[] = [];
    await act(async () => {
      const input = { reason: "Leg clamp broken", until: null };
      const first = actions.current!.performTakeOutOfService(input);
      const second = actions.current!.performTakeOutOfService(input);
      answers.push(await first, await second);
    });
    assert.equal(log.filter((entry) => entry === "request").length, 1);
    assert.deepEqual(answers, [null, null]);
  });

  it("sends again once the first take-out has answered", async () => {
    server.refusal = "Give a reason of at least 3 characters.";
    const actions = renderActions();
    act(() => actions.current!.setShowTakeOutSheet(true));
    const input = { reason: "Leg clamp broken", until: null };
    let first: string | null = null;
    await act(async () => {
      first = await actions.current!.performTakeOutOfService(input);
    });
    assert.equal(first, server.refusal);
    server.refusal = null;
    let second: string | null = "not answered";
    await act(async () => {
      second = await actions.current!.performTakeOutOfService(input);
    });
    assert.equal(log.filter((entry) => entry === "request").length, 2);
    assert.equal(second, null);
  });
});

describe("taking an asset out of service on Android", () => {
  it("shows the result right away, since Android reports no sheet close", async () => {
    platform.OS = "android";
    const actions = renderActions();
    act(() => actions.current!.setShowTakeOutSheet(true));
    await act(async () => {
      await actions.current!.performTakeOutOfService({
        reason: "Leg clamp broken",
        until: null,
      });
    });
    // No close event to wait for: the result shows once the reload behind
    // the closing sheet has answered, so it can say whether the screen is
    // current.
    assert.deepEqual(log, [
      "request",
      "reload (asset marked)",
      "alert: Asset out of service",
    ]);
    assert.equal(actions.current!.isTakeOutSheetClosing, false);
    assert.equal(actions.current!.showTakeOutSheet, false);
  });

  it("shows no result once the screen is gone before the reload answers", async () => {
    platform.OS = "android";
    let finishReload: () => void = () => {};
    const actions = renderActions(
      null,
      () =>
        new Promise<void>((resolve) => {
          finishReload = resolve;
        })
    );
    let done: Promise<string | null> | null = null;
    await act(async () => {
      done = actions.current!.performTakeOutOfService({
        reason: "Leg clamp broken",
        until: null,
      });
      await settle();
    });
    // The member leaves while the reload is still on its way.
    act(() => {
      for (const tree of rendered.splice(0)) tree.unmount();
    });
    finishReload();
    await done;
    await settle();
    assert.equal(log.includes("alert: Asset out of service"), false);
  });
});

describe("putting an asset back in service", () => {
  it("shows no error once the screen is gone before a dropped request fails", async () => {
    server.throwOnPutBack = true;
    const actions = renderActions();
    act(() => actions.current!.handlePutBackInService());
    const confirm = alerts[0].buttons!.find(
      (b) => b.text === "Put back in service"
    )!;
    act(() => {
      confirm.onPress!();
      for (const tree of rendered.splice(0)) tree.unmount();
    });
    await settle();
    assert.equal(log.includes("alert: Couldn't put it back in service"), false);
  });

  it("shows no refusal once the screen is gone before the server answers", async () => {
    server.refusal = '"ZZ Tripod" is already in service.';
    let finishReload: () => void = () => {};
    const actions = renderActions(
      null,
      () =>
        new Promise<void>((resolve) => {
          finishReload = resolve;
        })
    );
    act(() => actions.current!.handlePutBackInService());
    const confirm = alerts[0].buttons!.find(
      (b) => b.text === "Put back in service"
    )!;
    // The member leaves before the refusal is shown: the request is sent in
    // the same tick as the confirm, and the screen goes before it answers.
    act(() => {
      confirm.onPress!();
      for (const tree of rendered.splice(0)) tree.unmount();
    });
    await settle();
    finishReload();
    await settle();
    assert.equal(log.includes("alert: Couldn't put it back in service"), false);
  });

  it("shows no result once the screen is gone before the reload answers", async () => {
    let finishReload: () => void = () => {};
    const actions = renderActions(
      null,
      () =>
        new Promise<void>((resolve) => {
          finishReload = resolve;
        })
    );
    act(() => actions.current!.handlePutBackInService());
    const confirm = alerts[0].buttons!.find(
      (b) => b.text === "Put back in service"
    )!;
    await act(async () => {
      confirm.onPress!();
      await settle();
    });
    // The member leaves while the reload is still on its way.
    act(() => {
      for (const tree of rendered.splice(0)) tree.unmount();
    });
    finishReload();
    await settle();
    await settle();
    assert.equal(log.includes("alert: Asset back in service"), false);
  });

  it("a refusal shows the server's sentence, marks the asset changed, then reloads it", async () => {
    server.refusal = '"ZZ Tripod" is already in service.';
    const actions = renderActions();
    act(() => actions.current!.handlePutBackInService());
    const confirm = alerts[0].buttons!.find(
      (b) => b.text === "Put back in service"
    )!;
    await act(async () => {
      confirm.onPress!();
      await settle();
    });
    assert.deepEqual(log, [
      "request",
      "alert: Couldn't put it back in service",
      "reload (asset marked)",
    ]);
    assert.equal(alerts.at(-1)!.message, server.refusal);
    assert.equal(actions.current!.isPuttingBack, false);
  });

  it("a second confirm while a put-back runs sends nothing", async () => {
    const actions = renderActions();
    act(() => actions.current!.handlePutBackInService());
    act(() => actions.current!.handlePutBackInService());
    const confirms = alerts
      .filter((alert) => alert.buttons)
      .map(
        (alert) => alert.buttons!.find((b) => b.text === "Put back in service")!
      );
    await act(async () => {
      confirms[0].onPress!();
      confirms[1].onPress!();
      await settle();
    });
    assert.equal(log.filter((entry) => entry === "request").length, 1);
    assert.equal(actions.current!.isPuttingBack, false);
  });

  it("a put-back that throws releases the action, so it can be sent again", async () => {
    server.throwOnPutBack = true;
    const actions = renderActions();
    act(() => actions.current!.handlePutBackInService());
    const confirm = alerts[0].buttons!.find(
      (b) => b.text === "Put back in service"
    )!;
    await act(async () => {
      confirm.onPress!();
      await settle();
    });
    assert.equal(actions.current!.isPuttingBack, false);
    // The member is told it did not go through, never that it did, and
    // nothing reloads behind a request that never answered.
    assert.equal(alerts.at(-1)!.title, "Couldn't put it back in service");
    assert.equal(alerts.at(-1)!.message, "Something went wrong. Try again.");
    assert.equal(log.includes("alert: Asset back in service"), false);
    assert.equal(
      log.some((entry) => entry.startsWith("reload")),
      false
    );

    server.throwOnPutBack = false;
    act(() => actions.current!.handlePutBackInService());
    const again = alerts
      .at(-1)!
      .buttons!.find((b) => b.text === "Put back in service")!;
    await act(async () => {
      again.onPress!();
      await settle();
    });
    assert.equal(log.filter((entry) => entry === "request").length, 2);
  });

  it("an accepted put-back marks the asset changed, reloads it, then confirms", async () => {
    const actions = renderActions();
    act(() => actions.current!.handlePutBackInService());
    const confirm = alerts[0].buttons!.find(
      (b) => b.text === "Put back in service"
    )!;
    await act(async () => {
      confirm.onPress!();
      await settle();
    });
    assert.deepEqual(log, [
      "request",
      "reload (asset marked)",
      "alert: Asset back in service",
    ]);
    assert.equal(
      alerts.at(-1)!.message,
      "Its reason and expected-back date are cleared."
    );
    assert.equal(actions.current!.isPuttingBack, false);
  });
});
