/**
 * Tests for reloading a detail screen when the server refuses an action.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * The contract under test: a refusal shows the server's sentence and then
 * reloads the record, so a screen whose record changed elsewhere stops
 * offering what the server just refused.
 *
 * @see ./refresh-on-refusal.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  detailScreenView,
  loadErrorPlacement,
  recordLoadedHere,
  NOT_REFRESHED_NOTE,
  sendThenReload,
  showsLoadErrorScreen,
  throwingWhenNotReloaded,
  withReloadNote,
  type ReloadResult,
} from "./refresh-on-refusal";

/**
 * Runs one action against a server that answers with `error`, logging what
 * the screen would do, in order.
 *
 * @param error - The server's refusal, or null to accept
 * @returns What `sendThenReload` returned, and the log
 */
async function run(error: string | null) {
  const log: string[] = [];
  const result = await sendThenReload({
    request: async () => {
      log.push("request");
      return { error };
    },
    reload: async () => {
      log.push("reload");
    },
    onRefused: (message) => {
      log.push(`refused: ${message}`);
    },
  });
  return { result, log };
}

test("a refusal shows the server's sentence, then reloads the record", async () => {
  const sentence =
    '"ZZ Tripod" is out of service and cannot be put into custody. Put it back in service first.';
  const { result, log } = await run(sentence);
  assert.equal(result, sentence);
  assert.deepEqual(log, ["request", `refused: ${sentence}`, "reload"]);
});

test("an accepted action reloads the record and shows no refusal", async () => {
  const { result, log } = await run(null);
  assert.equal(result, null);
  assert.deepEqual(log, ["request", "reload"]);
});

/**
 * Whether `sendThenReload` reports a failed reload, for a server answer and
 * what the reload resolves to.
 */
async function reportsReloadFailed(
  error: string | null,
  reloaded: ReloadResult
): Promise<boolean> {
  let told = false;
  await sendThenReload({
    request: async () => ({ error }),
    reload: async () => reloaded,
    onRefused: () => {},
    onReloadFailed: () => {
      told = true;
    },
  });
  return told;
}

test("an accepted change whose reload failed is reported, and only that", async () => {
  assert.equal(await reportsReloadFailed(null, false), true);
  // A reload a newer one overtook (null), one that worked, or one that
  // answers nothing: the screen is current or about to be.
  assert.equal(await reportsReloadFailed(null, null), false);
  assert.equal(await reportsReloadFailed(null, true), false);
  assert.equal(await reportsReloadFailed(null, undefined), false);
  // A refusal already told the member it did not go through.
  assert.equal(await reportsReloadFailed("Refused", false), false);
});

test("a result alert gains the note only when the reload failed", () => {
  const result = { title: "Asset back in service", message: "Done." };
  assert.equal(
    withReloadNote(result, false).message,
    `Done.\n\n${NOT_REFRESHED_NOTE}`
  );
  assert.equal(withReloadNote(result, false).title, result.title);
  for (const reloaded of [true, null, undefined]) {
    assert.deepEqual(withReloadNote(result, reloaded), result);
  }
});

test("a sheet's refresh throws only when the reload failed", async () => {
  await assert.rejects(throwingWhenNotReloaded(async () => false)());
  for (const reloaded of [true, null, undefined] as ReloadResult[]) {
    await throwingWhenNotReloaded(async () => reloaded)();
  }
});

test("a request that throws reaches the caller without a reload", async () => {
  let reloaded = false;
  await assert.rejects(
    sendThenReload({
      request: async () => {
        throw new Error("network down");
      },
      reload: async () => {
        reloaded = true;
      },
      onRefused: () => {},
    }),
    /network down/
  );
  assert.equal(reloaded, false);
});

test("a failed reload keeps a record that is already on screen", () => {
  assert.equal(showsLoadErrorScreen("Failed to load kit", true), false);
});

test("a failed first load shows the error view", () => {
  assert.equal(showsLoadErrorScreen("Failed to load kit", false), true);
  assert.equal(showsLoadErrorScreen(null, false), false);
});

test("a failed reload with a record on screen shows a banner over it", () => {
  assert.equal(loadErrorPlacement("Failed to load booking", true), "banner");
});

test("a failed first load shows the full error view", () => {
  assert.equal(loadErrorPlacement("Failed to load booking", false), "screen");
});

test("no error shows nothing", () => {
  assert.equal(loadErrorPlacement(null, true), "none");
  assert.equal(loadErrorPlacement(null, false), "none");
});

// ---------------------------------------------------------------------------
// A held record and a workspace switch
// ---------------------------------------------------------------------------

const here = { hasRecord: true, recordOrgId: "org-a", currentOrgId: "org-a" };
const other = { hasRecord: true, recordOrgId: "org-a", currentOrgId: "org-b" };

test("a record of this workspace with a failed reload shows a banner", () => {
  assert.equal(detailScreenView({ ...here, error: "Offline" }), "banner");
});

test("a record of another workspace with a failed reload shows the full error view", () => {
  assert.equal(detailScreenView({ ...other, error: "Not found" }), "screen");
});

test("a record of another workspace waiting on its reload shows the skeleton", () => {
  assert.equal(detailScreenView({ ...other, error: null }), "skeleton");
});

test("a record of this workspace with no error shows the record", () => {
  assert.equal(detailScreenView({ ...here, error: null }), "content");
});

test("no record shows the full error view", () => {
  assert.equal(
    detailScreenView({
      hasRecord: false,
      recordOrgId: null,
      currentOrgId: "org-a",
      error: null,
    }),
    "screen"
  );
});

test("a record of another workspace does not count as loaded for the focus reload", () => {
  assert.equal(recordLoadedHere(other), false);
  assert.equal(recordLoadedHere(here), true);
  assert.equal(recordLoadedHere({ ...here, currentOrgId: undefined }), false);
});
