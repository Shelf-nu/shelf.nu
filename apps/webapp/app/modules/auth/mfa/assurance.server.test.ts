/**
 * Tests for the access token claim reader and the sign-in strength check.
 * Tokens are unsigned JWTs: only the payload segment is ever read.
 */
import { describe, expect, it } from "vitest";
import {
  isSignInStrongEnough,
  readAccessTokenClaims,
  SSO_SAML_AMR_METHOD,
} from "./assurance.server";

/**
 * Builds an unsigned JWT the way GoTrue shapes its access tokens.
 *
 * @param payload - the claims to encode
 * @returns a three-segment token string
 */
function tokenWithClaims(payload: Record<string, unknown>) {
  const segment = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `header.${segment}.signature`;
}

describe("isSignInStrongEnough", () => {
  it("passes a user with no verified factor", () => {
    const accessToken = tokenWithClaims({
      aal: "aal1",
      amr: [{ method: "password", timestamp: 1 }],
    });
    expect(
      isSignInStrongEnough({ accessToken, hasVerifiedFactor: false })
    ).toBe(true);
  });

  it("refuses a password session when a factor exists", () => {
    const accessToken = tokenWithClaims({
      aal: "aal1",
      amr: [{ method: "password", timestamp: 1 }],
    });
    expect(isSignInStrongEnough({ accessToken, hasVerifiedFactor: true })).toBe(
      false
    );
  });

  it("passes an aal2 session", () => {
    const accessToken = tokenWithClaims({
      aal: "aal2",
      amr: [
        { method: "totp", timestamp: 2 },
        { method: "password", timestamp: 1 },
      ],
    });
    expect(isSignInStrongEnough({ accessToken, hasVerifiedFactor: true })).toBe(
      true
    );
  });

  it("passes a SAML session even with a factor", () => {
    const accessToken = tokenWithClaims({
      aal: "aal1",
      amr: [{ method: SSO_SAML_AMR_METHOD, timestamp: 1 }],
    });
    expect(isSignInStrongEnough({ accessToken, hasVerifiedFactor: true })).toBe(
      true
    );
  });
});

describe("readAccessTokenClaims", () => {
  it("treats a token without aal as aal1", () => {
    const accessToken = tokenWithClaims({ amr: ["password"] });
    expect(readAccessTokenClaims(accessToken)).toEqual({
      aal: "aal1",
      methods: ["password"],
    });
  });

  it("treats an unreadable token as aal1 with no methods", () => {
    expect(readAccessTokenClaims("not-a-jwt")).toEqual({
      aal: "aal1",
      methods: [],
    });
    expect(readAccessTokenClaims("a.%%%.c")).toEqual({
      aal: "aal1",
      methods: [],
    });
  });

  it("reads bare-string amr entries", () => {
    const accessToken = tokenWithClaims({
      aal: "aal2",
      amr: ["totp", { method: "password" }, 5],
    });
    expect(readAccessTokenClaims(accessToken)).toEqual({
      aal: "aal2",
      methods: ["totp", "password"],
    });
  });
});
