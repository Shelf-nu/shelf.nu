/**
 * Tests for the app's second sign-in step: when a code is owed, how a typed
 * code is checked against the person's authenticators, and how a burst of
 * refused requests is folded into one check.
 *
 * @see {@link file://./mfa.ts}
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { before, beforeEach, describe, it, mock } from "node:test";

// why: React Native defines `__DEV__`; the failure logs sit behind it.
(globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;

/** An error shaped like the ones supabase-js returns. */
type FakeAuthError = { message: string; status?: number; code?: string };

/** What the fake Supabase client answers, set per test. */
const fake = {
  assurance: null as
    | null
    | {
        data: { currentLevel: string | null; nextLevel: string | null } | null;
        error: FakeAuthError | null;
      }
    | (() => Promise<never>),
  assuranceJwts: [] as (string | undefined)[],
  session: { access_token: "token-aal1" } as { access_token: string } | null,
  factors: {
    data: { totp: [{ id: "factor_a" }, { id: "factor_b" }] } as {
      totp: { id: string }[];
    } | null,
    error: null as FakeAuthError | null,
  },
  verifyAnswers: new Map<string, { error: FakeAuthError | null } | "throw">(),
  verifyCalls: [] as { factorId: string; code: string }[],
  listCalls: 0,
};

// why: the Supabase client reads SecureStore and talks to the network; the
// fake answers each auth call with what the test set up.
mock.module(pathToFileURL(join(__dirname, "supabase.ts")).href, {
  namedExports: {
    getSupabase: () => ({
      auth: {
        getSession: async () => ({
          data: { session: fake.session },
          error: null,
        }),
        mfa: {
          getAuthenticatorAssuranceLevel: async (jwt?: string) => {
            fake.assuranceJwts.push(jwt);
            if (typeof fake.assurance === "function") return fake.assurance();
            return fake.assurance;
          },
          listFactors: async () => {
            fake.listCalls += 1;
            return fake.factors;
          },
          challengeAndVerify: async (params: {
            factorId: string;
            code: string;
          }) => {
            fake.verifyCalls.push(params);
            const answer = fake.verifyAnswers.get(params.factorId);
            if (answer === "throw")
              throw new TypeError("Network request failed");
            return answer ?? { data: null, error: { message: "unset" } };
          },
        },
      },
    }),
  },
});

let mfa: typeof import("./mfa");

before(async () => {
  mfa = await import("./mfa");
});

beforeEach(() => {
  fake.assurance = null;
  fake.assuranceJwts = [];
  fake.session = { access_token: "token-aal1" };
  fake.factors = {
    data: { totp: [{ id: "factor_a" }, { id: "factor_b" }] },
    error: null,
  };
  fake.verifyAnswers = new Map();
  fake.verifyCalls = [];
  fake.listCalls = 0;
});

/** Sets what `getAuthenticatorAssuranceLevel` reports. */
function assurance(currentLevel: string | null, nextLevel: string | null) {
  fake.assurance = { data: { currentLevel, nextLevel }, error: null };
}

const WRONG_CODE: FakeAuthError = {
  message: "Invalid TOTP code entered",
  status: 422,
  code: "mfa_verification_failed",
};

describe("needsMfaCode", () => {
  it("is owed for a password-only session of a person with an authenticator", async () => {
    assurance("aal1", "aal2");
    assert.equal(await mfa.needsMfaCode(), "owed");
  });

  it("is not owed once the code was entered", async () => {
    assurance("aal2", "aal2");
    assert.equal(await mfa.needsMfaCode(), "not-owed");
  });

  it("is not owed for a person without an authenticator", async () => {
    assurance("aal1", "aal1");
    assert.equal(await mfa.needsMfaCode(), "not-owed");
  });

  it("is unknown when Supabase answers with an error", async () => {
    fake.assurance = { data: null, error: { message: "boom", status: 500 } };
    assert.equal(await mfa.needsMfaCode(), "unknown");
  });

  it("is unknown when the lookup throws", async () => {
    fake.assurance = () =>
      Promise.reject(new TypeError("Network request failed"));
    assert.equal(await mfa.needsMfaCode(), "unknown");
  });

  it("reads the stored session by default", async () => {
    assurance("aal1", "aal1");
    await mfa.needsMfaCode();
    assert.deepEqual(fake.assuranceJwts, [undefined]);
  });

  it("asks the server about the person's authenticators when asked for a fresh answer", async () => {
    assurance("aal1", "aal2");
    assert.equal(await mfa.needsMfaCode({ fresh: true }), "owed");
    assert.deepEqual(fake.assuranceJwts, ["token-aal1"]);
  });

  it("is not owed on a fresh lookup with no session", async () => {
    fake.session = null;
    assurance("aal1", "aal2");
    assert.equal(await mfa.needsMfaCode({ fresh: true }), "not-owed");
    assert.deepEqual(fake.assuranceJwts, []);
  });
});

describe("secondStepOwed", () => {
  it("is not owed without a session", async () => {
    assurance("aal1", "aal2");
    assert.equal(await mfa.secondStepOwed(null), "not-owed");
    assert.deepEqual(fake.assuranceJwts, []);
  });

  it("never asks an SSO session for a code, without looking it up", async () => {
    assurance("aal1", "aal2");
    const session = { user: { is_sso_user: true } };
    assert.equal(await mfa.secondStepOwed(session), "not-owed");
    assert.deepEqual(fake.assuranceJwts, []);
  });

  it("follows needsMfaCode for any other session", async () => {
    assurance("aal1", "aal2");
    assert.equal(await mfa.secondStepOwed({ user: {} }), "owed");
    assurance("aal2", "aal2");
    assert.equal(await mfa.secondStepOwed({ user: {} }), "not-owed");
    fake.assurance = { data: null, error: { message: "boom", status: 500 } };
    assert.equal(await mfa.secondStepOwed({ user: {} }), "unknown");
  });

  it("passes a fresh lookup through", async () => {
    assurance("aal1", "aal2");
    await mfa.secondStepOwed({ user: {} }, { fresh: true });
    assert.deepEqual(fake.assuranceJwts, ["token-aal1"]);
  });
});

describe("verifyMfaCode", () => {
  for (const input of ["", "12345", "1234567", "12a456", "123 456"]) {
    it(`refuses "${input}" before any network call`, async () => {
      const { error } = await mfa.verifyMfaCode(input);
      assert.equal(error, mfa.MFA_CODE_FORMAT_ERROR);
      assert.equal(fake.listCalls, 0);
      assert.deepEqual(fake.verifyCalls, []);
    });
  }

  it("trims the code before checking it", async () => {
    fake.verifyAnswers.set("factor_a", { error: null });
    const { error } = await mfa.verifyMfaCode(" 123456 ");
    assert.equal(error, null);
    assert.deepEqual(fake.verifyCalls, [
      { factorId: "factor_a", code: "123456" },
    ]);
  });

  it("tries each authenticator until one accepts the code", async () => {
    fake.verifyAnswers.set("factor_a", { error: WRONG_CODE });
    fake.verifyAnswers.set("factor_b", { error: null });
    const { error } = await mfa.verifyMfaCode("123456");
    assert.equal(error, null);
    assert.deepEqual(
      fake.verifyCalls.map((call) => call.factorId),
      ["factor_a", "factor_b"]
    );
  });

  it("says the code is wrong when no authenticator accepts it", async () => {
    fake.verifyAnswers.set("factor_a", { error: WRONG_CODE });
    fake.verifyAnswers.set("factor_b", { error: WRONG_CODE });
    const { error } = await mfa.verifyMfaCode("123456");
    assert.equal(error, "That code is not correct. Try again.");
  });

  it("stops at a rate limit (HTTP 429) without trying further authenticators", async () => {
    fake.verifyAnswers.set("factor_a", {
      error: { message: "Too many requests", status: 429 },
    });
    fake.verifyAnswers.set("factor_b", { error: null });
    const { error } = await mfa.verifyMfaCode("123456");
    assert.equal(error, "Too many attempts. Wait a minute and try again.");
    assert.deepEqual(
      fake.verifyCalls.map((call) => call.factorId),
      ["factor_a"]
    );
  });

  it("treats Supabase's rate-limit error code as a rate limit", async () => {
    fake.verifyAnswers.set("factor_a", {
      error: { message: "Rate limited", code: "over_request_rate_limit" },
    });
    const { error } = await mfa.verifyMfaCode("123456");
    assert.equal(error, "Too many attempts. Wait a minute and try again.");
  });

  it("reports a connection problem when a check fails for another reason", async () => {
    fake.verifyAnswers.set("factor_a", { error: WRONG_CODE });
    fake.verifyAnswers.set("factor_b", "throw");
    const { error } = await mfa.verifyMfaCode("123456");
    assert.equal(
      error,
      "Could not verify the code. Check your connection and try again."
    );
  });

  it("reports a connection problem when the authenticators cannot be listed", async () => {
    fake.factors = { data: null, error: { message: "offline" } };
    const { error } = await mfa.verifyMfaCode("123456");
    assert.equal(
      error,
      "Could not verify the code. Check your connection and try again."
    );
    assert.deepEqual(fake.verifyCalls, []);
  });

  it("reports a connection problem when there is no authenticator to check", async () => {
    fake.factors = { data: { totp: [] }, error: null };
    const { error } = await mfa.verifyMfaCode("123456");
    assert.equal(
      error,
      "Could not verify the code. Check your connection and try again."
    );
  });
});

describe("createSecondStepRecheck", () => {
  /** A clock the test moves by hand. */
  function clock() {
    let time = 1_000;
    return {
      now: () => time,
      advance: (ms: number) => {
        time += ms;
      },
    };
  }

  it("runs one check for a burst of refusals", async () => {
    const time = clock();
    let runs = 0;
    let finish: () => void = () => {};
    const recheck = mfa.createSecondStepRecheck({
      gapMs: 10_000,
      now: time.now,
      run: () => {
        runs += 1;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
    });

    recheck.request();
    recheck.request();
    recheck.request();
    finish();
    await Promise.resolve();
    recheck.request();

    assert.equal(runs, 1);
  });

  it("runs again once the gap has passed", async () => {
    const time = clock();
    let runs = 0;
    const recheck = mfa.createSecondStepRecheck({
      gapMs: 10_000,
      now: time.now,
      run: async () => {
        runs += 1;
      },
    });

    recheck.request();
    await new Promise((resolve) => setImmediate(resolve));
    time.advance(10_000);
    recheck.request();

    assert.equal(runs, 2);
  });

  it("does not start a second check while one is still running, however long it takes", async () => {
    const time = clock();
    let runs = 0;
    let finish: () => void = () => {};
    const recheck = mfa.createSecondStepRecheck({
      gapMs: 10_000,
      now: time.now,
      run: () => {
        runs += 1;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
    });

    recheck.request();
    time.advance(60_000);
    recheck.request();
    assert.equal(runs, 1);

    finish();
    await new Promise((resolve) => setImmediate(resolve));
    recheck.request();
    assert.equal(runs, 2);
  });

  it("survives a check that rejects", async () => {
    const time = clock();
    let runs = 0;
    const recheck = mfa.createSecondStepRecheck({
      gapMs: 10_000,
      now: time.now,
      run: async () => {
        runs += 1;
        throw new Error("boom");
      },
    });

    recheck.request();
    await new Promise((resolve) => setImmediate(resolve));
    time.advance(10_000);
    recheck.request();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(runs, 2);
  });
});
