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
  /** A clock and a timer queue the test moves by hand. */
  function clock() {
    let time = 1_000;
    let nextId = 1;
    const timers = new Map<number, { at: number; fn: () => void }>();
    return {
      now: () => time,
      setTimer: (fn: () => void, ms: number) => {
        const id = nextId++;
        timers.set(id, { at: time + ms, fn });
        return id;
      },
      clearTimer: (id: number) => {
        timers.delete(id);
      },
      pendingTimers: () => timers.size,
      /** Moves the clock without giving due timers their turn. */
      skip: (ms: number) => {
        time += ms;
      },
      /** Moves the clock and fires every timer that came due. */
      advance: (ms: number) => {
        time += ms;
        for (const [id, timer] of [...timers]) {
          if (timer.at <= time) {
            timers.delete(id);
            timer.fn();
          }
        }
      },
    };
  }

  /** Lets settled promises run their callbacks. */
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  /** A recheck over the hand-moved clock, counting its runs. */
  function recheckOver(
    time: ReturnType<typeof clock>,
    run?: () => Promise<void>
  ) {
    const state = { runs: 0, finish: () => {} };
    const recheck = mfa.createSecondStepRecheck<number>({
      gapMs: 10_000,
      now: time.now,
      setTimer: time.setTimer,
      clearTimer: time.clearTimer,
      run: () => {
        state.runs += 1;
        return run
          ? run()
          : new Promise<void>((resolve) => {
              state.finish = resolve;
            });
      },
    });
    return { recheck, state };
  }

  it("starts one check for a burst of refusals", () => {
    const time = clock();
    const { recheck, state } = recheckOver(time);

    recheck.request();
    recheck.request();
    recheck.request();

    assert.equal(state.runs, 1);
  });

  it("runs at once when the gap has passed since the last check", async () => {
    const time = clock();
    const { recheck, state } = recheckOver(time, async () => {});

    recheck.request();
    await settle();
    time.advance(10_000);
    recheck.request();

    assert.equal(state.runs, 2);
    assert.equal(time.pendingTimers(), 0);
  });

  it("runs one more check after the gap for a refusal that arrived inside it", async () => {
    const time = clock();
    const { recheck, state } = recheckOver(time, async () => {});

    recheck.request();
    await settle();
    time.advance(2_000);
    recheck.request();
    recheck.request();
    assert.equal(state.runs, 1);
    assert.equal(time.pendingTimers(), 1);

    time.advance(7_999);
    assert.equal(state.runs, 1);
    time.advance(1);
    assert.equal(state.runs, 2);
    assert.equal(time.pendingTimers(), 0);
  });

  it("does not start a second check while one is still running, and runs the remembered one afterwards", async () => {
    const time = clock();
    const { recheck, state } = recheckOver(time);

    recheck.request();
    time.advance(60_000);
    recheck.request();
    assert.equal(state.runs, 1);

    state.finish();
    await settle();
    // The gap has long passed, so the remembered check is due at once.
    time.advance(0);
    assert.equal(state.runs, 2);
  });

  it("keeps the gap after a check that started before its timer fired", async () => {
    const time = clock();
    const { recheck, state } = recheckOver(time, async () => {});

    recheck.request();
    await settle();
    time.advance(2_000);
    // Remembered: a timer is set for the end of the gap.
    recheck.request();
    // The gap passes before that timer gets to run, and a refusal starts a
    // check directly.
    time.skip(8_500);
    recheck.request();
    await settle();
    assert.equal(state.runs, 2);

    // A refusal inside the new gap, then the overdue timer's turn.
    recheck.request();
    time.advance(0);
    assert.equal(state.runs, 2);

    time.advance(10_000);
    assert.equal(state.runs, 3);
  });

  it("runs nothing more when no refusal followed the check", async () => {
    const time = clock();
    const { recheck, state } = recheckOver(time, async () => {});

    recheck.request();
    await settle();
    time.advance(60_000);

    assert.equal(state.runs, 1);
    assert.equal(time.pendingTimers(), 0);
  });

  it("drops the remembered check and ignores requests once cancelled", async () => {
    const time = clock();
    const { recheck, state } = recheckOver(time, async () => {});

    recheck.request();
    await settle();
    recheck.request();
    assert.equal(time.pendingTimers(), 1);

    recheck.cancel();
    assert.equal(time.pendingTimers(), 0);
    time.advance(60_000);
    recheck.request();

    assert.equal(state.runs, 1);
  });

  it("survives a check that rejects", async () => {
    const time = clock();
    const { recheck, state } = recheckOver(time, async () => {
      throw new Error("boom");
    });

    recheck.request();
    await settle();
    time.advance(10_000);
    recheck.request();
    await settle();

    assert.equal(state.runs, 2);
  });
});
