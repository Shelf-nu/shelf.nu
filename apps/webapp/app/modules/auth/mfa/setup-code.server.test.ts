/**
 * The emailed setup code: only the right code, for the right user, inside its
 * window is accepted, and a new email has to wait.
 *
 * @see {@link file://./setup-code.server.ts}
 */
import { describe, expect, it, vi } from "vitest";
import {
  SETUP_CODE_MAX_AGE_MS,
  SETUP_CODE_RESEND_WAIT_MS,
  createSetupCode,
  isSetupCodePending,
  matchesSetupCode,
  secondsUntilResend,
} from "./setup-code.server";

// why: the hash is keyed with the session secret, read from the environment
vi.mock("~/utils/env", () => ({ SESSION_SECRET: "test-session-secret" }));

const NOW = 1_800_000_000_000;

describe("createSetupCode", () => {
  it("makes a 6-digit code and keeps only its hash", () => {
    const { code, slot } = createSetupCode("user-1", NOW);

    expect(code).toMatch(/^\d{6}$/);
    expect(JSON.stringify(slot)).not.toContain(code);
    expect(slot.expiresAt).toBe(NOW + SETUP_CODE_MAX_AGE_MS);
    expect(slot.sentAt).toBe(NOW);
  });
});

describe("matchesSetupCode", () => {
  it("accepts the code that was sent, spaces around it included", () => {
    const { code, slot } = createSetupCode("user-1", NOW);

    expect(matchesSetupCode({ slot, userId: "user-1", code })).toBe(true);
    expect(
      matchesSetupCode({ slot, userId: "user-1", code: ` ${code} ` })
    ).toBe(true);
  });

  it("rejects another code", () => {
    const { code, slot } = createSetupCode("user-1", NOW);
    const other = code === "000000" ? "000001" : "000000";

    expect(matchesSetupCode({ slot, userId: "user-1", code: other })).toBe(
      false
    );
  });

  it("rejects the right code for another user", () => {
    const { code, slot } = createSetupCode("user-1", NOW);

    expect(matchesSetupCode({ slot, userId: "user-2", code })).toBe(false);
  });

  it("rejects a slot whose hash is not a hash", () => {
    const { code, slot } = createSetupCode("user-1", NOW);

    expect(
      matchesSetupCode({
        slot: { ...slot, hash: "zz" },
        userId: "user-1",
        code,
      })
    ).toBe(false);
  });
});

describe("isSetupCodePending", () => {
  it("is pending until the code expires", () => {
    const { slot } = createSetupCode("user-1", NOW);

    expect(isSetupCodePending(slot, NOW + SETUP_CODE_MAX_AGE_MS - 1)).toBe(
      true
    );
    expect(isSetupCodePending(slot, NOW + SETUP_CODE_MAX_AGE_MS)).toBe(false);
    expect(isSetupCodePending(null, NOW)).toBe(false);
  });
});

describe("secondsUntilResend", () => {
  it("makes a new email wait for a minute", () => {
    const { slot } = createSetupCode("user-1", NOW);

    expect(secondsUntilResend(slot, NOW)).toBe(60);
    expect(secondsUntilResend(slot, NOW + 30_500)).toBe(30);
    expect(secondsUntilResend(slot, NOW + SETUP_CODE_RESEND_WAIT_MS)).toBe(0);
    expect(secondsUntilResend(null, NOW)).toBe(0);
  });
});
