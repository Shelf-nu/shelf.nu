/**
 * Tests for the kits list's failed-load bookkeeping: what Retry loads and
 * when the next page is held back, through the hook the screen calls.
 *
 * Runs under `node --test`, rendering the hook in a plain React test tree.
 *
 * @see {@link file://./use-kit-list-retry.ts}
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { act, createElement } from "react";
import { create } from "react-test-renderer";
import { mayLoadMoreKits } from "@/lib/kit-list-refresh";

let useKitListRetry: typeof import("./use-kit-list-retry").useKitListRetry;

before(async () => {
  ({ useKitListRetry } = await import("./use-kit-list-retry"));
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

/** Renders the hook and returns what it hands the screen. */
function renderRetry() {
  const latest: { current: ReturnType<typeof useKitListRetry> | null } = {
    current: null,
  };
  function Probe() {
    latest.current = useKitListRetry();
    return null;
  }
  act(() => {
    create(createElement(Probe));
  });
  return latest.current!;
}

/** Whether the end of the list loads the next page, all else ready. */
const endLoadsMore = (retry: ReturnType<typeof useKitListRetry>) =>
  mayLoadMoreKits({
    hasMore: true,
    loadingMore: false,
    resetPending: false,
    failedSinceDrag: retry.moreFailed(),
  });

describe("the kits list after a failed load", () => {
  it("Retry after a failed next page loads that page, once", () => {
    const retry = renderRetry();
    retry.record("more-failed");
    assert.equal(endLoadsMore(retry), false);
    assert.equal(retry.takeRetryMode(), "more");
    // Asking again lifts the hold; a second Retry reloads page 1.
    assert.equal(endLoadsMore(retry), true);
    assert.equal(retry.takeRetryMode(), "refresh");
  });

  it("Retry after a failed next page and then a failed reload redoes the reload", () => {
    const retry = renderRetry();
    retry.record("more-failed");
    retry.record("reload-started");
    assert.equal(retry.takeRetryMode(), "refresh");
  });

  it("a drag after a failed next page lets the end load it again", () => {
    const retry = renderRetry();
    retry.record("more-failed");
    retry.record("drag");
    assert.equal(endLoadsMore(retry), true);
    assert.equal(retry.takeRetryMode(), "refresh");
  });

  it("a load that succeeds clears the failure", () => {
    const retry = renderRetry();
    retry.record("more-failed");
    retry.record("load-succeeded");
    assert.equal(endLoadsMore(retry), true);
    assert.equal(retry.takeRetryMode(), "refresh");
  });
});
