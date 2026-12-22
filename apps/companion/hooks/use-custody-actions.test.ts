/**
 * Tests for assigning custody of one asset from its detail screen: a refused
 * assign shows the server's sentence, marks the asset changed and then reads
 * it again, so a screen whose asset changed elsewhere stops offering what the
 * server just refused.
 *
 * Runs under `node --test` with module mocks, so the hook renders in a plain
 * React test tree without native modules.
 *
 * @see {@link file://./use-custody-actions.ts}
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { before, beforeEach, describe, it, mock } from "node:test";
import { act, createElement } from "react";
import { create } from "react-test-renderer";
import { assetChangeVersion } from "../lib/asset-refresh";
import type { AssetDetail, TeamMember } from "@/lib/api";

type AlertButton = { text: string; onPress?: () => void };

/** What the screen did, in order. */
const log: string[] = [];
/** Every alert the hook showed. */
const alerts: { title: string; message: string; buttons?: AlertButton[] }[] =
  [];
/** How the fake server answers an assign: an error sentence, or null. */
const server = { refusal: null as string | null };

const lib = (path: string) =>
  pathToFileURL(join(__dirname, "..", "lib", path)).href;

// why: Alert is a native dialog. The mock records it so a test can press the
// confirm button and read the refusal.
mock.module("react-native", {
  namedExports: {
    Alert: {
      alert: (title: string, message: string, buttons?: AlertButton[]) => {
        alerts.push({ title, message, buttons });
        if (!buttons) log.push(`alert: ${message}`);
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
// the assign with the refusal the test sets.
mock.module(lib("api.ts"), {
  namedExports: {
    api: {
      assignCustody: async () => {
        log.push("request");
        return server.refusal
          ? { data: null, error: server.refusal }
          : {
              data: {
                asset: {
                  id: "asset_1",
                  title: "ZZ Tripod",
                  status: "IN_CUSTODY",
                  custody: { custodian: { id: "tm_1", name: "ZZ Holder" } },
                },
              },
              error: null,
            };
      },
    },
  },
});

let useCustodyActions: typeof import("./use-custody-actions").useCustodyActions;

before(async () => {
  ({ useCustodyActions } = await import("./use-custody-actions"));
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

beforeEach(() => {
  versionAtStart = assetChangeVersion("asset_1");
  log.length = 0;
  alerts.length = 0;
  server.refusal = null;
});

const asset = { id: "asset_1", title: "ZZ Tripod" } as AssetDetail;
const member = { id: "tm_1", name: "Zz Manager", user: null } as TeamMember;

/**
 * Renders the hook, starts an assign to `member` and presses the confirm.
 *
 * @returns Once the assign and its reload have settled
 */
async function assignAndConfirm() {
  let handlers: ReturnType<typeof useCustodyActions> | null = null;
  function Probe() {
    handlers = useCustodyActions({
      asset,
      currentOrg: { id: "org_1" },
      fetchAsset: async () => {
        log.push("fetch (not quiet)");
      },
      reloadAsset: async () => {
        log.push(`reload (asset ${markedState()})`);
      },
    });
    return null;
  }
  act(() => {
    create(createElement(Probe));
  });
  act(() => {
    handlers!.handleAssignCustody(member);
  });
  const confirm = alerts[0].buttons!.find((b) => b.text === "Assign")!;
  await act(async () => {
    confirm.onPress!();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("assigning custody of an asset", () => {
  it("a refusal shows the server's sentence, marks the asset changed, then reloads it", async () => {
    server.refusal =
      '"ZZ Tripod" is out of service and cannot be put into custody. Put it back in service first.';
    await assignAndConfirm();
    assert.deepEqual(log, [
      "request",
      `alert: ${server.refusal}`,
      "reload (asset marked)",
    ]);
  });

  it("an accepted assign marks the asset changed and reloads it quietly", async () => {
    await assignAndConfirm();
    assert.deepEqual(log, ["request", "reload (asset marked)"]);
  });
});
