/**
 * Wrong-code limit for the second sign-in step.
 *
 * Five consecutive wrong codes lock code entry for 15 minutes, per user. The
 * counter lives in the database (`MfaCodeLock`), so it holds across browsers,
 * devices and server instances, and it is shared by authenticator codes and
 * backup codes. A correct code clears it.
 *
 * This module only counts and reports. Callers check `getCodeLock` before
 * validating a code, call `recordFailedCodeAttempt` after a wrong one and
 * `clearFailedCodeAttempts` after a right one.
 *
 * @see {@link file://./factors.server.ts}
 * @see {@link file://./backup-codes.server.ts}
 */
import { db } from "~/database/db.server";

/** Consecutive wrong entries that lock code entry. */
export const MAX_FAILED_CODE_ATTEMPTS = 5;

/** How long a lock lasts, in minutes. */
export const CODE_LOCK_MINUTES = 15;

/** The lock state of a user. `lockedUntil` is `null` when not locked. */
export type CodeLockState = { locked: boolean; lockedUntil: Date | null };

const UNLOCKED: CodeLockState = { locked: false, lockedUntil: null };

/**
 * Reads whether code entry is locked for a user. A `lockedUntil` in the past
 * counts as unlocked.
 *
 * @param userId - The user whose lock is read
 * @param now - The current time (injectable for tests)
 * @returns The lock state
 */
export async function getCodeLock(
  userId: string,
  now: Date = new Date()
): Promise<CodeLockState> {
  const row = await db.mfaCodeLock.findUnique({
    where: { userId },
    select: { lockedUntil: true },
  });
  if (row?.lockedUntil && row.lockedUntil > now) {
    return { locked: true, lockedUntil: row.lockedUntil };
  }
  return UNLOCKED;
}

/**
 * Records one wrong code and locks code entry when the limit is reached.
 *
 * Safe under parallel guesses: the increment is one atomic `upsert`, so each
 * request reads a distinct count and no failure is lost. Every statement is a
 * single conditional write; there is no read-then-write window.
 *
 * An expired lock starts the count again from the new failure. That reset is
 * a conditional `updateMany` that matches only rows whose `lockedUntil` has
 * passed, and it clears `lockedUntil` in the same write, so it happens once
 * per expired lock. A guesser cannot use it to dodge a lock: an active lock
 * (or a row with no lock yet) never matches, so the count only restarts after
 * the full 15 minutes have been served.
 *
 * @param userId - The user who entered a wrong code
 * @param now - The current time (injectable for tests)
 * @returns The lock state after this failure
 */
export async function recordFailedCodeAttempt(
  userId: string,
  now: Date = new Date()
): Promise<CodeLockState> {
  // Restart the count for a lock that has expired (no-op otherwise).
  await db.mfaCodeLock.updateMany({
    where: { userId, lockedUntil: { lte: now } },
    data: { failedAttempts: 0, lockedUntil: null },
  });

  const { failedAttempts } = await db.mfaCodeLock.upsert({
    where: { userId },
    create: { userId, failedAttempts: 1 },
    update: { failedAttempts: { increment: 1 } },
    select: { failedAttempts: true },
  });

  if (failedAttempts < MAX_FAILED_CODE_ATTEMPTS) return UNLOCKED;

  const lockedUntil = new Date(now.getTime() + CODE_LOCK_MINUTES * 60_000);
  // Set the lock only when none is active, so parallel guesses past the limit
  // cannot keep pushing an existing lock further out.
  const { count } = await db.mfaCodeLock.updateMany({
    where: {
      userId,
      OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
    },
    data: { lockedUntil },
  });
  if (count === 1) return { locked: true, lockedUntil };

  // Another request already set the lock; report its end time.
  return getCodeLock(userId, now);
}

/**
 * Resets the wrong-code count after a correct code.
 *
 * @param userId - The user whose counter is cleared
 */
export async function clearFailedCodeAttempts(userId: string): Promise<void> {
  await db.mfaCodeLock.deleteMany({ where: { userId } });
}
