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
import { kitChangeVersion } from "../lib/kit-refresh";

type AlertButton = { text: string; onPress?: () => void };
type Answer = {
  data: unknown;
  error: string | null;
  errorDetails?: { message: string; reason?: string };
  status?: number;
};

const ARCHIVED_AT = "2026-12-23T10:00:00.000Z";

/** Every alert the hook showed. */
const alerts: { title: string; message: string; buttons?: AlertButton[] }[] =
  [];
/** Every request sent, with the shortfall confirmation it carried. */
const requests: string[] = [];
/** The fake server's answers, taken in order. */
const answers: Answer[] = [];

// why: Alert is a native dialog. The mock records it so a test can press a
// button and read the message.
mock.module("react-native", {
  namedExports: {
    Alert: {
      alert: (title: string, message: string, buttons?: AlertButton[]) => {
        alerts.push({ title, message, buttons });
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

// why: focus comes from the navigator, which needs native modules. The fake
// focuses on mount and lets a test blur the screen.
mock.module("expo-router", {
  namedExports: {
    useFocusEffect: (effect: () => () => void) => {
      useEffect(() => {
        blurScreen = effect();
        return blurScreen;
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
// answers the test queued.
mock.module(pathToFileURL(join(__dirname, "..", "lib", "api.ts")).href, {
  namedExports: {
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
});

/** Lets pending promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const archived = (draftBookings: { id: string; name: string }[] = []) => ({
  data: {
    asset: { id: "asset_1", archivedAt: ARCHIVED_AT },
    draftBookings,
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
    actions: null as ReturnType<typeof useArchiveActions> | null,
    /** Moves the screen to another route asset, as a deep link does. */
    moveTo: (_assetId: string) => {},
  };
  function Probe({ assetId }: { assetId: string }) {
    screen.actions = useArchiveActions({
      assetId,
      asset: screen.asset,
      setAsset: (next) => {
        screen.asset = typeof next === "function" ? next(screen.asset) : next;
      },
      currentOrg: { id: "org_1" },
      reloadAsset: () => {
        screen.reloads += 1;
        return reload();
      },
      setIsActionLoading: () => {},
    });
    return null;
  }
  act(() => {
    rendered.push(create(createElement(Probe, { assetId: "asset_1" })));
  });
  const tree = rendered[rendered.length - 1];
  screen.moveTo = (assetId) =>
    act(() => tree.update(createElement(Probe, { assetId })));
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
      },
    ]);
    assert.deepEqual(requests, []);
  });

  it("after the confirm shows the asset as archived and tells the list and the kit", async () => {
    answers.push(archived());
    const assetBefore = assetChangeVersion("asset_1");
    const kitBefore = kitChangeVersion("kit_1");
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    assert.deepEqual(requests, []);
    await press("Archive");
    assert.deepEqual(requests, ["archive asset_1 confirmed=false"]);
    assert.equal(screen.asset?.archivedAt, ARCHIVED_AT);
    assert.equal(screen.reloads, 1);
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
    assert.equal(alerts.at(-1)!.title, "Couldn't archive");
    assert.equal(
      alerts.at(-1)!.message,
      "This asset is in a reserved booking."
    );
    assert.equal(screen.asset?.archivedAt, null);
    assert.equal(screen.reloads, 1);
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
    assert.equal(screen.asset?.archivedAt, null);
    act(() => screen.actions!.handleArchive());
    assert.equal(alerts.at(-1)!.title, "Archive asset?");
  });

  it("names the drafts still holding it, and says when the reload failed", async () => {
    answers.push(archived([{ id: "booking_1", name: "ZZ Draft" }]));
    const screen = renderScreen(zzAsset(), async () => false);
    act(() => screen.actions!.handleArchive());
    await press("Archive");
    assert.equal(screen.asset?.archivedAt, ARCHIVED_AT);
    assert.equal(alerts.at(-1)!.title, "Asset archived");
    assert.equal(
      alerts.at(-1)!.message,
      "The server's archived message.\n\nThe latest details could not be loaded. Pull down to refresh."
    );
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

  it("a confirm tapped after the screen shows another asset sends nothing", async () => {
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    screen.moveTo("asset_2");
    await press("Archive");
    assert.deepEqual(requests, []);
  });

  it("a pick from an action sheet left open over another asset does nothing", () => {
    const screen = renderScreen(zzAsset());
    const staleArchive = screen.actions!.handleArchive;
    screen.moveTo("asset_2");
    act(() => staleArchive());
    assert.deepEqual(alerts, []);
  });

  it("a shortfall that arrives behind another screen asks nothing and resends nothing", async () => {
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
    assert.equal(alerts.length, 1, "only the confirm was shown");
  });

  it("shows no refusal once the screen is gone before the server answers", async () => {
    answers.push(refused("Refused."));
    const screen = renderScreen(zzAsset());
    act(() => screen.actions!.handleArchive());
    const confirm = alerts[0].buttons!.find((b) => b.text === "Archive")!;
    act(() => confirm.onPress!());
    unmountAll();
    await settle();
    assert.equal(requests.length, 1);
    assert.equal(alerts.length, 1, "only the confirm was shown");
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
    assert.equal(alerts.at(-1)!.title, "Couldn't reinstate");
    assert.equal(alerts.at(-1)!.message, "Its kit is in use.");
    assert.equal(screen.asset?.archivedAt, ARCHIVED_AT);
    assert.equal(screen.reloads, 1);
  });
});
