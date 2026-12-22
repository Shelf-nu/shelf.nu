/**
 * Tests for assigning custody of a kit from its detail screen: a refused
 * assign shows the server's sentence and then reads the kit again, so a
 * screen whose kit changed elsewhere (a member taken out of service on the
 * web) stops offering what the server just refused.
 *
 * Runs under `node --test` with module mocks, so the hook renders in a plain
 * React test tree without native modules.
 *
 * @see {@link file://./use-kit-actions.ts}
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { before, beforeEach, describe, it, mock } from "node:test";
import { act, createElement } from "react";
import { create } from "react-test-renderer";
import type { TeamMember } from "@/lib/api";
import type { KitDetail } from "@/lib/api/types";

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
      bulkAssignKitCustody: async () => {
        log.push("request");
        return server.refusal
          ? { data: null, error: server.refusal }
          : { data: { success: true }, error: null };
      },
    },
  },
});

let useKitActions: typeof import("./use-kit-actions").useKitActions;

before(async () => {
  ({ useKitActions } = await import("./use-kit-actions"));
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  log.length = 0;
  alerts.length = 0;
  server.refusal = null;
});

const kit = { id: "kit_1", name: "ZZ Kit" } as KitDetail;
const member = { id: "tm_1", name: "Zz Manager", user: null } as TeamMember;

/**
 * Renders the hook, starts an assign to `member` and presses the confirm.
 *
 * @returns Once the assign and its reload have settled
 */
async function assignAndConfirm() {
  let handlers: ReturnType<typeof useKitActions> | null = null;
  function Probe() {
    handlers = useKitActions({
      kit,
      currentOrg: { id: "org_1" },
      fetchKit: async () => {
        log.push("reload");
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

describe("assigning custody of a kit", () => {
  it("a refusal shows the server's sentence, then reloads the kit", async () => {
    server.refusal =
      'Kit "ZZ Kit" cannot be put into custody because "ZZ Lens" is out of service. Put it back in service or remove it from the kit first.';
    await assignAndConfirm();
    assert.deepEqual(log, ["request", `alert: ${server.refusal}`, "reload"]);
  });

  it("an accepted assign reloads the kit and shows no refusal", async () => {
    await assignAndConfirm();
    assert.deepEqual(log, ["request", "reload"]);
  });
});
