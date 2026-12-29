/**
 * Tests for reading Supabase's answer about a refused access token: only
 * Supabase refusing the session itself counts as a session that ended, and a
 * token past its expiry is never checked.
 *
 * @see {@link file://./session-ended.ts}
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  accessTokenExpired,
  userCheckShowsSessionEnded,
} from "./session-ended";

describe("userCheckShowsSessionEnded", () => {
  it("is false when Supabase accepts the token", () => {
    assert.equal(userCheckShowsSessionEnded(null), false);
  });

  it("is true when Supabase no longer has the session", () => {
    assert.equal(
      userCheckShowsSessionEnded({
        status: 400,
        name: "AuthSessionMissingError",
      }),
      true
    );
  });

  it("is true when Supabase refuses the token or no longer has the user", () => {
    for (const status of [401, 403, 404]) {
      assert.equal(
        userCheckShowsSessionEnded({ status, name: "AuthApiError" }),
        true,
        `status ${status}`
      );
    }
  });

  it("is false when the network failed", () => {
    assert.equal(
      userCheckShowsSessionEnded({
        status: 0,
        name: "AuthRetryableFetchError",
      }),
      false
    );
    assert.equal(
      userCheckShowsSessionEnded({
        status: 503,
        name: "AuthRetryableFetchError",
      }),
      false
    );
  });

  it("is false for a server error or a rate limit", () => {
    assert.equal(
      userCheckShowsSessionEnded({ status: 500, name: "AuthApiError" }),
      false
    );
    assert.equal(
      userCheckShowsSessionEnded({ status: 429, name: "AuthApiError" }),
      false
    );
  });

  it("is false for an error without a status", () => {
    assert.equal(userCheckShowsSessionEnded({ name: "Error" }), false);
  });
});

describe("accessTokenExpired", () => {
  const now = 1_000_000_000_000;

  it("is false for a token with time left", () => {
    assert.equal(accessTokenExpired(now / 1000 + 3600, now), false);
  });

  it("is true for a token past its expiry", () => {
    assert.equal(accessTokenExpired(now / 1000 - 1, now), true);
  });

  it("is true for a token about to expire", () => {
    assert.equal(accessTokenExpired(now / 1000 + 5, now), true);
  });

  it("is true when the expiry is unknown", () => {
    assert.equal(accessTokenExpired(undefined, now), true);
  });
});
