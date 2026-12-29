/**
 * Tests for reading how a failed request ended: whether the server may have
 * applied it, and whether it has the route.
 *
 * @see ./request-outcome.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { isUnconfirmedRequest, serverLacksRoute } from "./request-outcome";

test("no answer and a 5xx leave the change open; a 4xx is a refusal", () => {
  assert.equal(isUnconfirmedRequest({}), true);
  assert.equal(isUnconfirmedRequest({ status: 500 }), true);
  assert.equal(isUnconfirmedRequest({ status: 504 }), true);
  assert.equal(isUnconfirmedRequest({ status: 400 }), false);
  assert.equal(isUnconfirmedRequest({ status: 409 }), false);
});

test("a request that never left the phone changed nothing", () => {
  assert.equal(isUnconfirmedRequest({ notSent: true }), false);
});

test("a 404 or 405 without the error body is a missing route", () => {
  assert.equal(serverLacksRoute({ status: 404 }), true);
  assert.equal(serverLacksRoute({ status: 405, errorDetails: null }), true);
  assert.equal(
    serverLacksRoute({ status: 404, errorDetails: { message: "Not found" } }),
    false
  );
  assert.equal(serverLacksRoute({ status: 502 }), false);
  assert.equal(serverLacksRoute({}), false);
});
