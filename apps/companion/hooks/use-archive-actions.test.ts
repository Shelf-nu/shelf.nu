/**
 * Tests for archiving and reinstating an asset from its detail screen: what
 * is sent, what the member is told, and that nothing lands on a screen that
 * has moved on or is gone.
 *
 * Runs under `node --test` with module mocks, so the hook renders in a plain
 * React test tree without native modules.
 *
 * @see {@link file://./use-archive-actions.ts}
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { act, createElement, useEffect } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import type { AssetDetail } from "../lib/api";
import { assetChangeVersion } from "../lib/asset-refresh";
import {
  OTHER_CHANGE_RUNNING_MESSAGE,
  SCREEN_MOVED_MESSAGE,
  SHORTFALL_ELSEWHERE_MESSAGE,
  UNCONFIRMED_NOTE,
} from "../lib/asset-archive";
import { kitChangeVersion } from "../lib/kit-refresh";

type AlertButton = { text: string; onPress?: () => void };
type AlertOptions = { cancelable?: boolean; onDismiss?: () => void };
type Answer = {
  data: unknown;
  error: string | null;
  errorDetails?: { message: string; reason?: string };
  status?: number;
  notSent?: boolean;
};

const ARCHIVED_AT = "2026-12-23T10:00:00.000Z";

/** Every alert the hook showed. */
const alerts: {
  title: string;
  message: string;
  buttons?: AlertButton[];
  options?: AlertOptions;
}[] = [];
/** Every request sent, with the shortfall confirmation it carried. */
const requests: string[] = [];
/** The fake server's answers, taken in order. */
const answers: Answer[] = [];

/** Whether the app is on screen, and who waits to hear that it is. */
const app = {
  currentState: "active",
  listeners: new Set<(state: string) => void>(),
};
/** The account generation: another number once the member signed out. */
let account = 1;
const setAppState = (state: string) => {
  app.currentState = state;
  for (const listener of [...app.listeners]) listener(state);
};

// why: Alert is a native dialog, and AppState comes from the phone. The mock
// records alerts so a test can press a button and read the message, and lets a
// test send the app to the background.
mock.module("react-native", {
  namedExports: {
    AppState: {
      get currentState() {
        return app.currentState;
      },
      addEventListener: (_type: string, listener: (state: string) => void) => {
        app.listeners.add(listener);
        return { remove: () => app.listeners.delete(listener) };
      },
    },
    Alert: {
      alert: (
        title: string,
        message: string,
        buttons?: AlertButton[],
        options?: AlertOptions
      ) => {
        alerts.push({ title, message, buttons, options });
      },
    },
  },
});

// why: haptics are native; their timing is not under test.
mock.module("expo-haptics", {
  namedExports: {
    notificationAsync: () => {},
    NotificationFeedbackType: { Success: "success" },
  },
});

/** Runs when another screen covers this one: the hook's focus cleanup. */
let blurScreen: () => void = () => {};
/** Brings the covered screen back: the hook's focus effect runs again. */
let focusScreen: () => void = () => {};

// why: focus comes from the navigator, which needs native modules. The fake
// focuses on mount and lets a test blur the screen and focus it again.
mock.module("expo-router", {
  namedExports: {
    useFocusEffect: (effect: () => () => void) => {
      useEffect(() => {
        focusScreen = () => {
          blurScreen = effect();
        };
        focusScreen();
        return () => blurScreen();
      }, [effect]);
    },
  },
});

const nextAnswer = async (request: string) => {
  requests.push(request);
  const answer = answers.shift();
  if (!answer) throw new Error(`No answer queued for ${request}`);
  return answer;
};

// why: the API layer reaches the network through Supabase. The fake gives the
// answers the test queued, and lets a test change the signed-in account.
mock.module(pathToFileURL(join(__dirname, "..", "lib", "api.ts")).href, {
  namedExports: {
    accountGeneration: { current: () => account },
    api: {
      archiveAsset: (
        _orgId: string,
        assetId: string,
        options: { confirmModelShortfall: boolean }
      ) =>
        nextAnswer(
          `archive ${assetId} confirmed=${options.confirmModelShortfall}`
        ),
      reinstateAsset: (_orgId: string, assetId: string) =>
        nextAnswer(`reinstate ${assetId}`),
    },
  },
});

let useArchiveActions: typeof import("./use-archive-actions").useArchiveActions;

before(async () => {
  ({ useArchiveActions } = await import("./use-archive-actions"));
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

const rendered: ReactTestRenderer[] = [];
const unmountAll = () =>
  act(() => {
    for (const tree of rendered.splice(0)) tree.unmount();
  });

afterEach(unmountAll);
beforeEach(() => {
  alerts.length = 0;
  requests.length = 0;
  answers.length = 0;
  account = 1;
  app.currentState = "active";
  app.listeners.clear();
});

/** Lets pending promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const archived = (draftBookingCount = 0) => ({
  data: {
    asset: { id: "asset_1", archivedAt: ARCHIVED_AT },
    draftBookingCount,
    message: "The server's archived message.",
  },
  error: null,
  status: 200,
});

const refused = (message: string, reason?: string): Answer => ({
  data: null,
  error: message,
  errorDetails: { message, reason },
  status: reason ? 409 : 400,
});

/** What `apiFetch` answers for a timed-out request: no HTTP status. */
const timedOut: Answer = { data: null, error: "Request timed out." };

/** The fields the hook reads; the rest of the payload is not under test. */
const zzAsset = (overrides: Partial<AssetDetail> = {}) =>
  ({
    id: "asset_1",
    title: "ZZ Tripod",
    type: "INDIVIDUAL",
    status: "AVAILABLE",
    custody: null,
    kit: { id: "kit_1", name: "ZZ Kit", status: "AVAILABLE" },
    archivedAt: null,
    outOfServiceAt: null,
    availableToBook: true,
    ...overrides,
  }) as AssetDetail;

/** Renders the hook on a screen that keeps the asset it is handed. */
function renderScreen(
  asset: AssetDetail,
  reload: () => Promise<boolean | null> = async () => true
) {
  const screen = {
    asset: asset as AssetDetail | null,
    reloads: 0,
    /** Every value the screen's busy flag took. */
    busy: [] as boolean[],
    actions: null as ReturnType<typeof useArchiveActions> | null,
    /** Moves the screen to another route asset, as a deep link does. */
    moveTo: (_assetId: string) => {},
    /** Switches the workspace behind the same asset route. */
    switchWorkspace: () => {},
  };
  function Probe({
    assetId,
    orgId = "org_1",
  }: {
    assetId: string;
    orgId?: string;
  }) {
    screen.actions = useArchiveActions({
      assetId,
      asset: screen.asset,
      setAsset: (next) => {
        screen.asset = typeof next === "function" ? next(screen.asset) : next;
      },
      currentOrg: { id: orgId },
      reloadAsset: () => {
        screen.reloads += 1;
        return reload();
      },
      setIsActionLoading: (busy) => screen.busy.push(busy),
    });
    return null;
  }
  act(() => {
    rendered.push(create(createElement(Probe, { assetId: "asset_1" })));
  });
  const tree = rendered[rendered.length - 1];
  screen.moveTo = (assetId) =>
    act(() => tree.update(createElement(Probe, { assetId })));
  screen.switchWorkspace = () =>
    act(() =>
      tree.update(createElement(Probe, { assetId: "asset_1", orgId: "org_2" }))
    );
  return screen;
}

/** Presses a button of the newest alert that has buttons. */
async function press(text: string) {
  const button = alerts
    .filter((alert) => alert.buttons)
    .at(-1)
    ?.buttons?.find((candidate) => candidate.text === text);
  assert.ok(button, `no "${text}" button on screen`);
  await act(async () => {
    button.onPress?.();
    await settle();
  });
}

describe("archiving an asset", () => {
  it("says why a blocked asset cannot be archived, and sends nothing", () => {
    const screen = renderScreen(zzAsset({ status: "CHECKED_OUT" }));
    act(() => screen.actions!.handleArchive());
    assert.deepEqual(alerts, [
      {
        title: "Can't archive this asset",
        message:
          "Check the asset in and release any custody before archiving it.",
        buttons: undefined,
        options: undefined,
      },
    ]);
    assert.deepEqual(requests, []);
  });

  it("a blocked tap reloads the asset, so the next one sees that its kit is free again", async () => {
    const kitWith = (status: string) =>
      zzAsset({
        kit: { id: "kit_1", name: "ZZ Kit", status } as AssetDetail["kit"],
      });
    const screen = renderScreen(kitWith("IN_CUSTODY"), async () => {
      screen.asset = kitWith("AVAILABLE");
      return true;
    });
    act(() => screen.actions!.handleArchive());
    await act(settle);
    assert.equal(alerts[0].title, "Can't archive this asset");
    assert.equal(screen.reloads, 1);

    screen.moveTo("asset_1"); // the screen renders the reloaded asset
    act(() => screen.actions!.handleArchive());
    assert.equal(alerts.at(-1)!.title, "Archive asset?");
    assert.deepEqual(requests, []);
  });

  it("after the confirm shows the asset as archived and tells the list and the kit", async () => {
    answers.push(archived());
    const assetBefore = assetChangeVersion("asset_1");
    const kitBefore = kitChangeVersion("kit_1");
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    assert.deepEqual(requests, []);
    assert.equal(
      alerts[0].message,
      `"ZZ Tripod" will be hidden from your lists and can't be booked or assigned custody. You can reinstate it any time.`
    );
    await press("Archive");
    assert.deepEqual(requests, ["archive asset_1 confirmed=false"]);
    assert.equal(screen.asset?.archivedAt, ARCHIVED_AT);
    assert.equal(screen.reloads, 1);
    assert.deepEqual(screen.busy, [true, false]);
    assert.ok(assetChangeVersion("asset_1") > assetBefore);
    assert.ok(kitChangeVersion("kit_1") > kitBefore);
    assert.equal(alerts.length, 1, "only the confirm was shown");
  });

  it("a refusal shows the server's sentence, tells the list and reloads", async () => {
    answers.push(refused("This asset is in a reserved booking."));
    const assetBefore = assetChangeVersion("asset_1");
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    await press("Archive");
    assert.equal(alerts.at(-1)!.title, `Couldn't archive "ZZ Tripod"`);
    assert.equal(
      alerts.at(-1)!.message,
      "This asset is in a reserved booking."
    );
    assert.equal(screen.asset?.archivedAt, null);
    assert.equal(screen.reloads, 1);
    assert.deepEqual(screen.busy, [true, false]);
    assert.ok(assetChangeVersion("asset_1") > assetBefore);
  });

  it("a model shortfall asks, and Archive anyway resends as confirmed", async () => {
    answers.push(refused("2 bookings fall short.", "model_shortfall"));
    answers.push(archived());
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    await press("Archive");
    assert.equal(alerts.at(-1)!.title, "Model reservations affected");
    assert.equal(alerts.at(-1)!.message, "2 bookings fall short.");
    await press("Archive anyway");
    assert.deepEqual(requests, [
      "archive asset_1 confirmed=false",
      "archive asset_1 confirmed=true",
    ]);
    assert.equal(screen.asset?.archivedAt, ARCHIVED_AT);
  });

  it("cancelling the shortfall prompt sends nothing more and frees the action", async () => {
    answers.push(refused("2 bookings fall short.", "model_shortfall"));
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    await press("Archive");
    await press("Cancel");
    assert.equal(requests.length, 1);
    assert.deepEqual(screen.busy, [true, false]);
    assert.equal(screen.asset?.archivedAt, null);
    act(() => screen.actions!.handleArchive());
    assert.equal(alerts.at(-1)!.title, "Archive asset?");
  });

  it("names the drafts still holding it before the reload ends, even if the member leaves", async () => {
    answers.push(archived(1));
    const screen = renderScreen(zzAsset(), () => new Promise(() => {}));
    act(() => screen.actions!.handleArchive());
    await press("Archive");
    assert.equal(screen.asset?.archivedAt, ARCHIVED_AT);
    assert.deepEqual(
      [alerts.at(-1)!.title, alerts.at(-1)!.message],
      ['"ZZ Tripod" archived', "The server's archived message."]
    );
  });

  it("names the drafts when the member left before the server answered", async () => {
    answers.push(archived(1));
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    const confirm = alerts[0].buttons!.find((b) => b.text === "Archive")!;
    act(() => confirm.onPress!());
    unmountAll();
    await settle();
    assert.equal(alerts.at(-1)!.title, '"ZZ Tripod" archived');
    assert.equal(screen.reloads, 0);
  });

  it("a failed reload does not put a second alert over the draft note", async () => {
    answers.push(archived(1));
    const screen = renderScreen(zzAsset(), async () => false);
    act(() => screen.actions!.handleArchive());
    await press("Archive");
    assert.equal(screen.reloads, 1);
    assert.deepEqual(
      alerts.map((alert) => alert.title),
      ["Archive asset?", '"ZZ Tripod" archived']
    );
  });

  it("asks about a shortfall once the member is back in the app", async () => {
    answers.push(
      refused("2 bookings fall short.", "model_shortfall"),
      archived()
    );
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    setAppState("background");
    await press("Archive");
    await act(async () => {
      setAppState("background");
      await settle();
    });
    assert.equal(alerts.length, 1, "nothing is asked in the background");
    await act(async () => {
      setAppState("active");
      await settle();
    });
    assert.equal(alerts.at(-1)!.title, "Model reservations affected");
    await press("Archive anyway");
    assert.equal(screen.asset?.archivedAt, ARCHIVED_AT);
    assert.equal(app.listeners.size, 0);
  });

  it("does not ask about a shortfall when coming back opens another screen", async () => {
    answers.push(refused("2 bookings fall short.", "model_shortfall"));
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    setAppState("background");
    await press("Archive");
    await act(async () => {
      blurScreen();
      setAppState("active");
      await settle();
    });
    assert.equal(alerts.at(-1)!.message, SHORTFALL_ELSEWHERE_MESSAGE);
    assert.equal(requests.length, 1);
  });

  it("does not ask about a shortfall once the account signed out", async () => {
    answers.push(refused("2 bookings fall short.", "model_shortfall"));
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    setAppState("background");
    await press("Archive");
    await act(async () => {
      account = 2;
      setAppState("active");
      await settle();
    });
    assert.equal(alerts.length, 1, "only the confirm so far");
    assert.equal(requests.length, 1);
  });

  it("Archive anyway after a sign-out sends nothing and says so", async () => {
    answers.push(
      refused("2 bookings fall short.", "model_shortfall"),
      archived()
    );
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    await press("Archive");
    assert.equal(alerts.at(-1)!.title, "Model reservations affected");
    account = 2; // signed out while the question was open
    await press("Archive anyway");
    assert.equal(alerts.at(-1)!.title, `Couldn't archive "ZZ Tripod"`);
    assert.equal(alerts.at(-1)!.message, SHORTFALL_ELSEWHERE_MESSAGE);
    assert.equal(requests.length, 1);
  });

  for (const [what, answer, reloads, title] of [
    ["a refusal", refused("Refused."), true, `Couldn't archive "ZZ Tripod"`],
    ["the draft note", archived(1), true, '"ZZ Tripod" archived'],
    ["a failed reload", archived(), false, "Saved"],
  ] as const) {
    it(`${what} waits until the member is back in the app`, async () => {
      answers.push(answer);
      const screen = renderScreen(zzAsset(), async () => reloads);
      act(() => screen.actions!.handleArchive());
      setAppState("background");
      await press("Archive");
      assert.equal(alerts.length, 1, "only the confirm so far");
      await act(async () => {
        setAppState("active");
        await settle();
      });
      assert.equal(alerts.length, 2);
      assert.equal(alerts[1].title, title);
    });
  }

  for (const [what, button, answer] of [
    ["an archive refusal", "Archive", refused("Refused.")],
    ["the draft note", "Archive", archived(1)],
    ["a reinstate refusal", "Reinstate", refused("Refused.")],
  ] as const) {
    it(`${what} is not shown once the account signed out`, async () => {
      answers.push(answer);
      const screen = renderScreen(
        zzAsset({ archivedAt: button === "Reinstate" ? ARCHIVED_AT : null })
      );
      act(() =>
        button === "Reinstate"
          ? screen.actions!.handleReinstate()
          : screen.actions!.handleArchive()
      );
      const confirm = alerts[0].buttons!.find((b) => b.text === button)!;
      act(() => confirm.onPress!());
      unmountAll();
      account = 2;
      await settle();
      assert.equal(requests.length, 1);
      assert.equal(alerts.length, 1, "only the confirm was shown");
    });
  }

  it("a failed reload is not mentioned once the account signed out", async () => {
    answers.push(archived());
    const screen = renderScreen(zzAsset(), async () => {
      account = 2;
      return false;
    });
    act(() => screen.actions!.handleArchive());
    await press("Archive");
    assert.equal(screen.reloads, 1);
    assert.equal(alerts.length, 1, "only the confirm was shown");
  });

  for (const button of ["Archive", "Reinstate"] as const) {
    it(`${button} says an expired session kept it from being sent`, async () => {
      answers.push({
        data: null,
        error: "Session expired. Please sign in again.",
        notSent: true,
      });
      const screen = renderScreen(
        zzAsset({ archivedAt: button === "Reinstate" ? ARCHIVED_AT : null })
      );
      act(() =>
        button === "Reinstate"
          ? screen.actions!.handleReinstate()
          : screen.actions!.handleArchive()
      );
      const confirm = alerts[0].buttons!.find((b) => b.text === button)!;
      act(() => confirm.onPress!());
      // The session check signs the member out before it answers.
      account = 2;
      unmountAll();
      setAppState("background");
      await settle();
      assert.equal(alerts.length, 1, "nothing is shown in the background");
      setAppState("active");
      await settle();
      assert.equal(
        alerts.at(-1)!.title,
        `Couldn't ${button.toLowerCase()} "ZZ Tripod"`
      );
      assert.equal(
        alerts.at(-1)!.message,
        "Session expired. Please sign in again."
      );
    });
  }

  for (const [button, archivedAt, request] of [
    ["Archive", null, "archive asset_1 confirmed=false"],
    ["Reinstate", ARCHIVED_AT, "reinstate asset_1"],
  ] as const) {
    it(`${button} is sent when another screen opened behind its confirm`, async () => {
      answers.push(
        archivedAt
          ? {
              data: { asset: { id: "asset_1", archivedAt: null } },
              error: null,
            }
          : archived()
      );
      const screen = renderScreen(zzAsset({ archivedAt }));
      act(() =>
        archivedAt
          ? screen.actions!.handleReinstate()
          : screen.actions!.handleArchive()
      );
      blurScreen();
      await press(button);
      assert.deepEqual(requests, [request]);
      assert.equal(alerts.length, 1, "the confirm named the asset");
    });

    it(`${button} says nothing when a newer load overtook its reload`, async () => {
      answers.push(
        archivedAt
          ? {
              data: { asset: { id: "asset_1", archivedAt: null } },
              error: null,
            }
          : archived()
      );
      const screen = renderScreen(zzAsset({ archivedAt }), async () => null);
      act(() =>
        archivedAt
          ? screen.actions!.handleReinstate()
          : screen.actions!.handleArchive()
      );
      await press(button);
      assert.equal(screen.reloads, 1);
      assert.equal(alerts.length, 1, "only the confirm was shown");
    });
  }

  it("says so when a change to another asset is still being sent", async () => {
    answers.push(archived());
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    const confirm = alerts[0].buttons!.find((b) => b.text === "Archive")!;
    act(() => confirm.onPress!());
    screen.asset = zzAsset({ id: "asset_2", title: "ZZ Lamp" });
    screen.moveTo("asset_2");
    act(() => screen.actions!.handleArchive());
    act(() => screen.actions!.handleReinstate());
    assert.deepEqual(
      alerts.slice(1).map((alert) => [alert.title, alert.message]),
      [
        [`Couldn't archive "ZZ Lamp"`, OTHER_CHANGE_RUNNING_MESSAGE],
        [`Couldn't reinstate "ZZ Lamp"`, OTHER_CHANGE_RUNNING_MESSAGE],
      ]
    );
    await act(settle);
    act(() => screen.actions!.handleArchive());
    assert.equal(alerts.at(-1)!.title, "Archive asset?");
    assert.deepEqual(requests, ["archive asset_1 confirmed=false"]);
  });

  it("without a draft, a failed reload still says the archive was saved", async () => {
    answers.push(archived());
    const screen = renderScreen(zzAsset(), async () => false);
    act(() => screen.actions!.handleArchive());
    await press("Archive");
    assert.equal(screen.asset?.archivedAt, ARCHIVED_AT);
    assert.equal(alerts.at(-1)!.title, "Saved");
  });

  it("a second confirm while one runs sends nothing", async () => {
    answers.push(archived());
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    const confirm = alerts[0].buttons!.find((b) => b.text === "Archive")!;
    await act(async () => {
      confirm.onPress!();
      confirm.onPress!();
      await settle();
    });
    assert.equal(requests.length, 1);
  });

  it("a confirm tapped after the screen shows another asset sends nothing and says so", async () => {
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    screen.moveTo("asset_2");
    await press("Archive");
    assert.deepEqual(requests, []);
    assert.deepEqual(
      [alerts.at(-1)!.title, alerts.at(-1)!.message],
      [`Couldn't archive "ZZ Tripod"`, SCREEN_MOVED_MESSAGE]
    );
  });

  it("closing the shortfall prompt without a button (Android) ends the attempt", async () => {
    answers.push(refused("2 bookings fall short.", "model_shortfall"));
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    await press("Archive");
    const { options } = alerts.at(-1)!;
    assert.equal(options?.cancelable, true);
    await act(async () => {
      options!.onDismiss!();
      await settle();
    });
    assert.equal(requests.length, 1);
    assert.deepEqual(screen.busy, [true, false]);
    // The action works again.
    act(() => screen.actions!.handleArchive());
    assert.equal(alerts.at(-1)!.title, "Archive asset?");
  });

  it("a request without an answer does not claim the archive failed", async () => {
    answers.push(timedOut);
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    await press("Archive");
    assert.equal(
      alerts.at(-1)!.title,
      `Couldn't confirm the change to "ZZ Tripod"`
    );
    assert.equal(
      alerts.at(-1)!.message,
      `Request timed out. ${UNCONFIRMED_NOTE}`
    );
    assert.equal(screen.reloads, 1);
  });

  it("Reinstate works while the reload behind an archive still runs", async () => {
    answers.push(archived(), {
      data: { asset: { id: "asset_1", archivedAt: null } },
      error: null,
      status: 200,
    });
    let finishReload: (loaded: boolean) => void = () => {};
    const slowReload = new Promise<boolean>((resolve) => {
      finishReload = resolve;
    });
    const screen = renderScreen(zzAsset(), () => slowReload);
    act(() => screen.actions!.handleArchive());
    await press("Archive");
    screen.moveTo("asset_1"); // the screen renders the archived state
    act(() => screen.actions!.handleReinstate());
    await press("Reinstate");
    assert.deepEqual(requests, [
      "archive asset_1 confirmed=false",
      "reinstate asset_1",
    ]);
    await act(async () => {
      finishReload(true);
      await settle();
    });
  });

  it("a refusal that arrives after a workspace switch names the asset and reloads nothing", async () => {
    answers.push(refused("Refused."));
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    const confirm = alerts[0].buttons!.find((b) => b.text === "Archive")!;
    act(() => confirm.onPress!());
    screen.switchWorkspace();
    await act(settle);
    assert.equal(requests.length, 1);
    assert.deepEqual(
      [alerts.at(-1)!.title, alerts.at(-1)!.message],
      [`Couldn't archive "ZZ Tripod"`, "Refused."]
    );
    assert.equal(screen.reloads, 0);
  });

  it("a pick from an action sheet left open over another workspace does nothing", () => {
    const screen = renderScreen(zzAsset());
    const staleArchive = screen.actions!.handleArchive;
    screen.switchWorkspace();
    act(() => staleArchive());
    assert.deepEqual(alerts, []);
  });

  it("a pick from an action sheet left open over another asset does nothing", () => {
    const screen = renderScreen(zzAsset());
    const staleArchive = screen.actions!.handleArchive;
    screen.moveTo("asset_2");
    act(() => staleArchive());
    assert.deepEqual(alerts, []);
  });

  it("a shortfall that arrives behind another screen says so, asks nothing and resends nothing", async () => {
    answers.push(refused("2 bookings fall short.", "model_shortfall"));
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    const confirm = alerts[0].buttons!.find((b) => b.text === "Archive")!;
    await act(async () => {
      confirm.onPress!();
      blurScreen();
      await settle();
    });
    assert.deepEqual(requests, ["archive asset_1 confirmed=false"]);
    assert.equal(alerts.length, 2);
    assert.deepEqual(
      [alerts.at(-1)!.title, alerts.at(-1)!.message],
      [`Couldn't archive "ZZ Tripod"`, SHORTFALL_ELSEWHERE_MESSAGE]
    );
  });

  it("asks about a shortfall again once the member is back on the screen", async () => {
    answers.push(
      refused("2 bookings fall short.", "model_shortfall"),
      archived()
    );
    const screen = renderScreen(zzAsset());
    act(() => {
      blurScreen();
      focusScreen();
    });
    act(() => screen.actions!.handleArchive());
    await press("Archive");
    assert.equal(alerts.at(-1)!.title, "Model reservations affected");
    await press("Archive anyway");
    assert.equal(requests.length, 2);
    assert.equal(screen.asset?.archivedAt, ARCHIVED_AT);
  });

  it("a refusal that arrives once the screen is gone still names the asset", async () => {
    answers.push(refused("Refused."));
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    const confirm = alerts[0].buttons!.find((b) => b.text === "Archive")!;
    act(() => confirm.onPress!());
    unmountAll();
    await settle();
    assert.equal(requests.length, 1);
    assert.deepEqual(
      [alerts.at(-1)!.title, alerts.at(-1)!.message],
      [`Couldn't archive "ZZ Tripod"`, "Refused."]
    );
    assert.equal(screen.reloads, 0);
  });
});

describe("reinstating an asset", () => {
  it("shows it as active, and says when the reload behind it failed", async () => {
    answers.push({
      data: { asset: { id: "asset_1", archivedAt: null } },
      error: null,
      status: 200,
    });
    const screen = renderScreen(
      zzAsset({ archivedAt: ARCHIVED_AT }),
      async () => false
    );
    act(() => screen.actions!.handleReinstate());
    await press("Reinstate");
    assert.deepEqual(requests, ["reinstate asset_1"]);
    assert.equal(screen.asset?.archivedAt, null);
    assert.equal(alerts.at(-1)!.title, "Saved");
    assert.equal(screen.actions!.isReinstating, false);
  });

  it("a second confirm while one runs sends nothing", async () => {
    const accepted = {
      data: { asset: { id: "asset_1", archivedAt: null } },
      error: null,
      status: 200,
    };
    answers.push(accepted, accepted);
    const screen = renderScreen(zzAsset({ archivedAt: ARCHIVED_AT }));
    act(() => screen.actions!.handleReinstate());
    const confirm = alerts[0].buttons!.find((b) => b.text === "Reinstate")!;
    await act(async () => {
      confirm.onPress!();
      confirm.onPress!();
      await settle();
    });
    assert.deepEqual(requests, ["reinstate asset_1"]);
  });

  it("a confirm tapped after the screen shows another asset sends nothing and says so", async () => {
    const screen = renderScreen(zzAsset({ archivedAt: ARCHIVED_AT }));
    act(() => screen.actions!.handleReinstate());
    screen.moveTo("asset_2");
    await press("Reinstate");
    assert.deepEqual(requests, []);
    assert.deepEqual(
      [alerts.at(-1)!.title, alerts.at(-1)!.message],
      [`Couldn't reinstate "ZZ Tripod"`, SCREEN_MOVED_MESSAGE]
    );
  });

  it("shows it is running, and touches nothing after a workspace switch", async () => {
    answers.push({
      data: { asset: { id: "asset_1", archivedAt: null } },
      error: null,
      status: 200,
    });
    const screen = renderScreen(zzAsset({ archivedAt: ARCHIVED_AT }));
    act(() => screen.actions!.handleReinstate());
    const confirm = alerts[0].buttons!.find((b) => b.text === "Reinstate")!;
    act(() => confirm.onPress!());
    assert.equal(screen.actions!.isReinstating, true);
    screen.switchWorkspace();
    await act(settle);
    assert.equal(requests.length, 1);
    assert.equal(screen.reloads, 0);
    assert.equal(screen.asset?.archivedAt, ARCHIVED_AT);
    assert.equal(screen.actions!.isReinstating, false);
  });

  it("a request without an answer does not claim the reinstate failed", async () => {
    answers.push(timedOut);
    const screen = renderScreen(zzAsset({ archivedAt: ARCHIVED_AT }));
    act(() => screen.actions!.handleReinstate());
    await press("Reinstate");
    assert.equal(
      alerts.at(-1)!.title,
      `Couldn't confirm the change to "ZZ Tripod"`
    );
    assert.equal(screen.reloads, 1);
  });

  it("Archive opens while the reload behind a reinstate still runs", async () => {
    answers.push({
      data: { asset: { id: "asset_1", archivedAt: null } },
      error: null,
      status: 200,
    });
    let finishReload: (loaded: boolean) => void = () => {};
    const slowReload = new Promise<boolean>((resolve) => {
      finishReload = resolve;
    });
    const screen = renderScreen(
      zzAsset({ archivedAt: ARCHIVED_AT }),
      () => slowReload
    );
    act(() => screen.actions!.handleReinstate());
    await press("Reinstate");
    screen.moveTo("asset_1"); // the screen renders the active state
    act(() => screen.actions!.handleArchive());
    assert.equal(alerts.at(-1)!.title, "Archive asset?");
    await act(async () => {
      finishReload(true);
      await settle();
    });
  });

  it("the confirm says an out-of-service asset stays out of service", () => {
    const screen = renderScreen(
      zzAsset({ archivedAt: ARCHIVED_AT, outOfServiceAt: ARCHIVED_AT })
    );
    act(() => screen.actions!.handleReinstate());
    assert.match(alerts[0].message, /out of service/);
  });

  it("a refusal shows the server's sentence and reloads", async () => {
    answers.push(refused("Its kit is in use."));
    const screen = renderScreen(zzAsset({ archivedAt: ARCHIVED_AT }));
    act(() => screen.actions!.handleReinstate());
    await press("Reinstate");
    assert.equal(alerts.at(-1)!.title, `Couldn't reinstate "ZZ Tripod"`);
    assert.equal(alerts.at(-1)!.message, "Its kit is in use.");
    assert.equal(screen.asset?.archivedAt, ARCHIVED_AT);
    assert.equal(screen.reloads, 1);
  });
});
