/** Tests for the refused-response listeners the workspace and auth contexts use. */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  notifyForbidden,
  onForbidden,
  onWorkspaceRefusal,
  recheckAfterRefusal,
} from "./forbidden";

test("calls each listener once per refusal, with its path, until it unsubscribes", () => {
  const calls: string[] = [];
  const offA = onForbidden((path) => calls.push(`a ${path}`));
  const offB = onForbidden((path) => calls.push(`b ${path}`));

  notifyForbidden("/api/mobile/one");
  offA();
  notifyForbidden("/api/mobile/two");
  offB();
  notifyForbidden("/api/mobile/three");

  assert.deepEqual(calls, [
    "a /api/mobile/one",
    "b /api/mobile/one",
    "b /api/mobile/two",
  ]);
});

test("a refusal of /me itself never sets off the re-check that reads /me", () => {
  assert.equal(recheckAfterRefusal("/api/mobile/me"), false);
  assert.equal(recheckAfterRefusal("/api/mobile/me?x=1"), false);
  assert.equal(recheckAfterRefusal("/api/mobile/dashboard?orgId=o"), true);
  // Only the exact path: a longer one is another route.
  assert.equal(recheckAfterRefusal("/api/mobile/me-something"), true);
});

test("the workspace listener hears every refusal except one of /me", () => {
  let workspaceCalls = 0;
  const off = onWorkspaceRefusal(() => {
    workspaceCalls += 1;
  });

  notifyForbidden("/api/mobile/dashboard?orgId=o");
  notifyForbidden("/api/mobile/me");
  notifyForbidden("/api/mobile/me?x=1");
  off();
  notifyForbidden("/api/mobile/dashboard?orgId=o");

  assert.equal(workspaceCalls, 1);
});
