/**
 * The asset screen's load guard: a load made for an earlier workspace makes
 * no request and takes no request number.
 *
 * @see {@link file://./asset-load-claim.ts}
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { claimAssetLoad } from "./asset-load-claim";

test("a load for the workspace on screen takes the next request number", () => {
  const latestRequest = { current: 4 };

  assert.equal(
    claimAssetLoad({
      loadOrgId: "org-zz-a",
      currentOrgId: "org-zz-a",
      latestRequest,
    }),
    5
  );
  assert.equal(latestRequest.current, 5);
});

test("a load made for an earlier workspace runs no request and takes no number", () => {
  const latestRequest = { current: 4 };

  assert.equal(
    claimAssetLoad({
      loadOrgId: "org-zz-a",
      currentOrgId: "org-zz-b",
      latestRequest,
    }),
    null
  );
  assert.equal(latestRequest.current, 4);
});

test("a load before the workspace is known runs no request", () => {
  const latestRequest = { current: 0 };

  assert.equal(
    claimAssetLoad({
      loadOrgId: undefined,
      currentOrgId: undefined,
      latestRequest,
    }),
    null
  );
  assert.equal(latestRequest.current, 0);
});
