/**
 * The emailed code for adding a first authenticator.
 *
 * Adding a first authenticator decides who can sign in to the account from
 * then on, and a user without one has no second factor to confirm it with. So
 * Shelf emails a 6-digit code first: whoever holds only the browser session
 * (an unlocked laptop, a copied cookie) cannot add their own authenticator
 * without the mailbox too. It works the same for accounts with a password and
 * for those that sign in with an emailed code.
 *
 * The code is never stored. The session cookie keeps a hash of it keyed with
 * `SESSION_SECRET` and bound to the user, and the expiry. Wrong entries are
 * counted by the shared wrong-code limit, which lives in the database: the
 * cookie could be replayed, so it cannot hold the count.
 *
 * @see {@link file://./attempts.server.ts} for the wrong-code limit
 * @see {@link file://./../../../routes/_layout+/account-details.security.tsx}
 */
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import type { MfaSetupCodeSlot } from "@server/session";
import { SESSION_SECRET } from "~/utils/env";

/** How long an emailed code works: 10 minutes. */
export const SETUP_CODE_MAX_AGE_MS = 10 * 60 * 1000;

/** The shortest wait between two emails: 60 seconds. */
export const SETUP_CODE_RESEND_WAIT_MS = 60 * 1000;

/** Digits in a code. */
const SETUP_CODE_LENGTH = 6;

/**
 * Keyed hash of a code for one user, hex encoded. The user id is part of the
 * hash so a slot only ever answers for the account it was made for.
 */
function hashSetupCode(userId: string, code: string): string {
  return createHmac("sha256", SESSION_SECRET)
    .update(`mfa-setup-code:${userId}:${code}`)
    .digest("hex");
}

/**
 * Creates a new code and the slot to keep in the session for it.
 *
 * @param userId - The user the code is emailed to
 * @param now - The current time (injectable for tests)
 * @returns The code to email, and the slot to store
 */
export function createSetupCode(
  userId: string,
  now: number = Date.now()
): { code: string; slot: MfaSetupCodeSlot } {
  const code = String(randomInt(0, 10 ** SETUP_CODE_LENGTH)).padStart(
    SETUP_CODE_LENGTH,
    "0"
  );
  return {
    code,
    slot: {
      hash: hashSetupCode(userId, code),
      expiresAt: now + SETUP_CODE_MAX_AGE_MS,
      sentAt: now,
    },
  };
}

/**
 * Whether a code was sent and can still be entered.
 *
 * @param slot - The slot from the session, if any
 * @param now - The current time
 * @returns `true` when a code is waiting to be entered
 */
export function isSetupCodePending(
  slot: MfaSetupCodeSlot | null,
  now: number = Date.now()
): slot is MfaSetupCodeSlot {
  return Boolean(slot && slot.expiresAt > now);
}

/**
 * How long until another code may be emailed.
 *
 * @param slot - The slot from the session, if any
 * @param now - The current time
 * @returns Seconds to wait, `0` when a code may be sent now
 */
export function secondsUntilResend(
  slot: MfaSetupCodeSlot | null,
  now: number = Date.now()
): number {
  if (!slot) return 0;
  const waitMs = slot.sentAt + SETUP_CODE_RESEND_WAIT_MS - now;
  return waitMs > 0 ? Math.ceil(waitMs / 1000) : 0;
}

/**
 * Whether the code a user typed is the one the slot was made for.
 *
 * @param args.slot - A slot that {@link isSetupCodePending} accepted
 * @param args.userId - The signed-in user
 * @param args.code - What the user typed
 * @returns `true` for the right code
 */
export function matchesSetupCode({
  slot,
  userId,
  code,
}: {
  slot: MfaSetupCodeSlot;
  userId: string;
  code: string;
}): boolean {
  const expected = Buffer.from(slot.hash, "hex");
  const actual = Buffer.from(hashSetupCode(userId, code.trim()), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
