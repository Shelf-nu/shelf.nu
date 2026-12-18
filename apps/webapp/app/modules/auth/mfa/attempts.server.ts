/**
 * Wrong-code limit for the second sign-in step.
 *
 * A user gets exactly 5 code checks per window. The 5th check also sets a
 * 15 minute lock on code entry, so if that code is wrong the user is locked
 * and a 6th check is refused. The counter lives in the database
 * (`MfaCodeLock`), so it holds across browsers, devices and server instances,
 * and it is shared by authenticator codes and backup codes.
 *
 * Caller contract: the attempt is counted BEFORE the code is verified, never
 * after. Counting after a slow verification is check-then-act, and a burst of
 * parallel guesses would all pass the check before the first failure landed.
 *
 * 1. `reserveCodeAttempt(userId)`; if `allowed` is false, refuse without
 *    verifying anything.
 * 2. Verify the code.
 * 3. On a correct code call `clearFailedCodeAttempts(userId)` (this also
 *    removes a lock set by the 5th reservation). On a wrong code do nothing.
 *
 * `getCodeLock` is a read-only view for showing "try again at".
 *
 * @see {@link file://./factors.server.ts}
 * @see {@link file://./backup-codes.server.ts}
 */
import { db } from "~/database/db.server";

/** Code checks allowed per window; the last one sets the lock. */
export const MAX_FAILED_CODE_ATTEMPTS = 5;

/** How long a lock lasts, in minutes. */
export const CODE_LOCK_MINUTES = 15;

/** The lock state of a user. `lockedUntil` is `null` when not locked. */
export type CodeLockState = { locked: boolean; lockedUntil: Date | null };

/** The result of reserving a code check. */
export type CodeAttemptReservation = {
  /** Whether the caller may verify a code now. */
  allowed: boolean;
  /** The lock end when one is set (also on the allowed 5th reservation). */
  lockedUntil: Date | null;
};

/**
 * Reads whether code entry is locked for a user, without changing anything.
 * A `lockedUntil` in the past counts as unlocked.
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
  return { locked: false, lockedUntil: null };
}

/**
 * Reserves one code check before the code is verified.
 *
 * Boundary: reservations 1 to 5 are allowed and the 5th also sets the
 * 15 minute lock; a 6th is refused. Under a parallel burst at most 5
 * reservations come back allowed in total, because each request reads a
 * distinct post-increment count from one atomic `upsert` and only counts 1 to
 * 5 are allowed. A refused reservation never extends the lock.
 *
 * An expired lock restarts the count: a conditional `updateMany` matches only
 * rows whose `lockedUntil` has passed and clears it, so it runs once per
 * expired lock and an active lock (or a row without one) never matches. That
 * reset cannot be used to dodge a lock.
 *
 * A lock that is already active is detected up front and refused without
 * incrementing. A request that slips past that read in a race still
 * increments, lands above 5 and is refused, so the limit does not depend on
 * the read.
 *
 * @param userId - The user about to enter a code
 * @param now - The current time (injectable for tests)
 * @returns Whether the check may proceed, and the lock end if one is set
 */
export async function reserveCodeAttempt(
  userId: string,
  now: Date = new Date()
): Promise<CodeAttemptReservation> {
  // Restart the count for a lock that has expired (no-op otherwise).
  await db.mfaCodeLock.updateMany({
    where: { userId, lockedUntil: { lte: now } },
    data: { failedAttempts: 0, lockedUntil: null },
  });

  const existing = await getCodeLock(userId, now);
  if (existing.locked) {
    return { allowed: false, lockedUntil: existing.lockedUntil };
  }

  const { failedAttempts } = await db.mfaCodeLock.upsert({
    where: { userId },
    create: { userId, failedAttempts: 1 },
    update: { failedAttempts: { increment: 1 } },
    select: { failedAttempts: true },
  });

  if (failedAttempts < MAX_FAILED_CODE_ATTEMPTS) {
    return { allowed: true, lockedUntil: null };
  }

  if (failedAttempts > MAX_FAILED_CODE_ATTEMPTS) {
    // Lost a race past the limit; report the lock another request set.
    const lock = await getCodeLock(userId, now);
    return { allowed: false, lockedUntil: lock.lockedUntil };
  }

  // The 5th reservation: allowed, and it sets the lock. Only one request
  // reads exactly 5, so the lock is set once.
  const lockedUntil = new Date(now.getTime() + CODE_LOCK_MINUTES * 60_000);
  await db.mfaCodeLock.updateMany({
    where: {
      userId,
      OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
    },
    data: { lockedUntil },
  });
  return { allowed: true, lockedUntil };
}

/**
 * Resets the count and removes any lock after a correct code.
 *
 * @param userId - The user whose counter is cleared
 */
export async function clearFailedCodeAttempts(userId: string): Promise<void> {
  await db.mfaCodeLock.deleteMany({ where: { userId } });
}
