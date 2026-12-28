/**
 * Tests for reading a token refresh after a refused request: only Supabase
 * refusing the session itself counts as a session that ended.
 *
 * @see {@link file://./session-ended.ts}
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { refreshShowsSessionEnded } from "./session-ended";

describe("refreshShowsSessionEnded", () => {
  it("is false when the refresh worked", () => {
    assert.equal(refreshShowsSessionEnded(null), false);
  });

  it("is true when Supabase refuses the refresh token", () => {
    assert.equal(
      refreshShowsSessionEnded({ status: 400, name: "AuthApiError" }),
      true
    );
  });

  it("is true when Supabase no longer has the session", () => {
    assert.equal(
      refreshShowsSessionEnded({ status: 403, name: "AuthApiError" }),
      true
    );
  });

  it("is true when there is no session left to refresh", () => {
    assert.equal(
      refreshShowsSessionEnded({
        status: 400,
        name: "AuthSessionMissingError",
      }),
      true
    );
  });

  it("is false when the network failed", () => {
    assert.equal(
      refreshShowsSessionEnded({ status: 0, name: "AuthRetryableFetchError" }),
      false
    );
    assert.equal(
      refreshShowsSessionEnded({ name: "AuthRetryableFetchError" }),
      false
    );
  });

  it("is false for a server error or a rate limit", () => {
    assert.equal(
      refreshShowsSessionEnded({ status: 502, name: "AuthApiError" }),
      false
    );
    assert.equal(
      refreshShowsSessionEnded({ status: 429, name: "AuthApiError" }),
      false
    );
  });

  it("is false for an error without a status", () => {
    assert.equal(refreshShowsSessionEnded({ name: "Error" }), false);
  });
});
