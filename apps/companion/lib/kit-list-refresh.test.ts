/**
 * Tests for the kits list's reload-on-return decision.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * @see ./kit-list-refresh.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  FIRST_KIT_PAGE_CURSOR,
  kitsFocusReloadPages,
  mayLoadMoreKits,
  mergeKitPages,
  nextMoreFailed,
  type KitPageAnswer,
} from "./kit-list-refresh";

test("reloads nothing when no asset changed since the rows loaded", () => {
  assert.equal(
    kitsFocusReloadPages({ changeVersion: 3, seenVersion: 3, loadedPages: 2 }),
    0
  );
});

test("reloads every page on screen after an asset changed elsewhere", () => {
  assert.equal(
    kitsFocusReloadPages({ changeVersion: 4, seenVersion: 3, loadedPages: 3 }),
    3
  );
});

test("reloads page 1 when nothing is on screen yet", () => {
  assert.equal(
    kitsFocusReloadPages({ changeVersion: 4, seenVersion: 3, loadedPages: 0 }),
    1
  );
});

// ---------------------------------------------------------------------------
// Merging page answers
// ---------------------------------------------------------------------------

type Row = { id: string; name: string };

const page = (
  n: number,
  totalPages: number,
  ...ids: string[]
): KitPageAnswer<Row> => ({
  data: {
    kits: ids.map((id) => ({ id, name: `${id}@p${n}` })),
    page: n,
    totalPages,
  },
  error: null,
});
const failedPage: KitPageAnswer<Row> = { data: null, error: "Offline" };
const cancelledPage: KitPageAnswer<Row> = { data: null, error: null };
const previous: Row[] = [
  { id: "old1", name: "old1" },
  { id: "old2", name: "old2" },
];
const cursor = { nextPage: 4, hasMore: true };

test("the first copy of a kit that shifted between pages wins", () => {
  const outcome = mergeKitPages({
    mode: "quiet",
    answers: [page(1, 3, "a", "b"), page(2, 3, "b", "c")],
    aborted: false,
    previous,
    cursor,
  });
  assert.equal(outcome.kind, "applied");
  if (outcome.kind !== "applied") return;
  assert.deepEqual(
    outcome.rows.map((row) => row.name),
    ["a@p1", "b@p1", "c@p2"]
  );
  assert.equal(outcome.error, null);
  assert.equal(outcome.fresh, true);
});

test("the cursor comes from the last page", () => {
  const outcome = mergeKitPages({
    mode: "quiet",
    answers: [page(1, 3, "a"), page(2, 3, "b")],
    aborted: false,
    previous,
    cursor,
  });
  assert.equal(outcome.kind === "applied" && outcome.cursor.nextPage, 3);
  assert.equal(outcome.kind === "applied" && outcome.cursor.hasMore, true);
  const lastPage = mergeKitPages({
    mode: "more",
    answers: [page(3, 3, "c")],
    aborted: false,
    previous,
    cursor,
  });
  assert.deepEqual(lastPage.kind === "applied" && lastPage.cursor, {
    nextPage: 4,
    hasMore: false,
  });
});

test("a load-more appends and skips a kit already on screen", () => {
  const outcome = mergeKitPages({
    mode: "more",
    answers: [page(2, 3, "old2", "c")],
    aborted: false,
    previous,
    cursor,
  });
  assert.deepEqual(
    outcome.kind === "applied" && outcome.rows.map((row) => row.id),
    ["old1", "old2", "c"]
  );
  assert.equal(outcome.kind === "applied" && outcome.fresh, false);
});

for (const mode of ["quiet", "refresh", "more"] as const) {
  test(`one failed page keeps the previous rows and cursor for ${mode}`, () => {
    const outcome = mergeKitPages({
      mode,
      answers: mode === "more" ? [failedPage] : [page(1, 3, "a"), failedPage],
      aborted: false,
      previous,
      cursor,
    });
    assert.deepEqual(outcome, {
      kind: "applied",
      rows: previous,
      error: "Offline",
      cursor,
      fresh: false,
    });
  });
}

test("a failed initial load clears the rows and resets the cursor to one page", () => {
  const outcome = mergeKitPages({
    mode: "initial",
    answers: [failedPage],
    aborted: false,
    previous,
    cursor,
  });
  assert.deepEqual(outcome, {
    kind: "applied",
    rows: [],
    error: "Offline",
    cursor: FIRST_KIT_PAGE_CURSOR,
    fresh: false,
  });
});

test("an aborted load changes nothing", () => {
  assert.deepEqual(
    mergeKitPages({
      mode: "quiet",
      answers: [page(1, 3, "a")],
      aborted: true,
      previous,
      cursor,
    }),
    { kind: "aborted" }
  );
  assert.deepEqual(
    mergeKitPages({
      mode: "initial",
      answers: [page(1, 3, "a"), cancelledPage],
      aborted: false,
      previous,
      cursor,
    }),
    { kind: "aborted" }
  );
});

// ---------------------------------------------------------------------------
// Loading the next page
// ---------------------------------------------------------------------------

const ready = {
  hasMore: true,
  loadingMore: false,
  resetPending: false,
  failedSinceDrag: false,
};

test("reaching the end loads the next page", () => {
  assert.equal(mayLoadMoreKits(ready), true);
});

test("after a failed page the end does not retry until the operator drags", () => {
  assert.equal(mayLoadMoreKits({ ...ready, failedSinceDrag: true }), false);
});

test("no next page, a page on its way, or a pending reload loads nothing", () => {
  assert.equal(mayLoadMoreKits({ ...ready, hasMore: false }), false);
  assert.equal(mayLoadMoreKits({ ...ready, loadingMore: true }), false);
  assert.equal(mayLoadMoreKits({ ...ready, resetPending: true }), false);
});

// ---------------------------------------------------------------------------
// What the banner's Retry redoes
// ---------------------------------------------------------------------------

test("only a failed next page makes Retry load the next page", () => {
  assert.equal(nextMoreFailed("more-failed"), true);
});

test("a reload starting, a success, a drag or a Retry clears it", () => {
  for (const event of [
    "reload-started",
    "load-succeeded",
    "drag",
    "retry",
  ] as const) {
    assert.equal(nextMoreFailed(event), false, event);
  }
});

test("a failed load-more then a failed reload leaves Retry redoing the reload", () => {
  assert.equal(nextMoreFailed("more-failed"), true);
  // The reload starts and fails: a failure of anything but `more` leaves the
  // flag where the reload's start put it.
  assert.equal(nextMoreFailed("reload-started"), false);
});
