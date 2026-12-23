/**
 * Wrong-code limit for the second sign-in step.
 *
 * A user gets exactly 5 code checks per window. The 5th check also sets a
 * 15 minute lock on code entry, so if that code is wrong the user is locked
 * and a 6th check is refused. The counter lives in the database
 * (`MfaCodeLock`), so it holds across browsers and server instances, and it is
 * shared by authenticator codes and backup codes. It covers the code checks
 * Shelf's web routes make: the mobile app checks codes with Supabase directly,
 * where only Supabase's own rate limits apply.
 *
 * Caller contract: the attempt is counted BEFORE the code is verified, never
 * after. A check that fails without an answer (an outage, a rate limit) gives
 * its attempt back with `releaseCodeAttempt`. Counting after a slow verification is check-then-act, and a burst of
 * parallel guesses would all pass the check before the first failure landed.
 *
 * 1. `reserveCodeAttempt(userId)`; if `allowed` is false, refuse without
 *    verifying anything.
 * 2. Verify the code.
 * 3. On a correct code call `clearFailedCodeAttempts(userId)` (this also
 *    removes a lock set by the 5th reservation). On a wrong code do nothing.
 *
 * A reservation is ONE SQL statement that decides allowed or refused, counts
 * and sets the lock together. There is no window between counting and locking,
 * so no write can be lost in between and leave a row that counts 5 without a
 * lock. The database clock (`now()`) decides every lock check inside that
 * statement, so server instances with skewed clocks agree. `getCodeLock` is a
 * read-only view for showing "try again at" and compares with the app clock.
 *
 * @see {@link file://./factors.server.ts}
 * @see {@link file://./backup-codes.server.ts}
 */
import { db } from "~/database/db.server";
import { ShelfError } from "~/utils/error";

/** Code checks allowed per window; the last one sets the lock. */
export const MAX_FAILED_CODE_ATTEMPTS = 5;

/** How long a lock lasts, in minutes. */
export const CODE_LOCK_MINUTES = 15;

/** The lock state of a user. `lockedUntil` is `null` when not locked. */
export type CodeLockState = { locked: boolean; lockedUntil: Date | null };

/** The result of reserving a code check. */
export type CodeAttemptReservation =
  | {
      /** The caller may verify a code now. */
      allowed: true;
      /** The lock end, set only by the allowed 5th reservation. */
      lockedUntil: Date | null;
      /**
       * Identifies this reservation: the count it produced and when. Only
       * `releaseCodeAttempt` reads it.
       */
      reserved: { attempt: number; at: Date };
    }
  | {
      /** The caller must refuse without verifying. */
      allowed: false;
      /** When code entry opens again; always set on a refusal. */
      lockedUntil: Date;
    };

/** A row returned by the reservation statement. */
type ReservedRow = {
  failedAttempts: number;
  lockedUntil: Date | null;
  updatedAt: Date;
};

/** How often a refusal is re-evaluated when its lock vanishes in between. */
const MAX_RESERVE_TRIES = 3;

/**
 * Reads whether code entry is locked for a user, without changing anything.
 * A `lockedUntil` in the past (by the app clock) counts as unlocked.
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
 * reservations come back allowed in total. A refusal never changes the count
 * or the lock, and always carries the lock end.
 *
 * It is one atomic upsert (see the comment above the SQL). Fails closed: a
 * database error throws and never returns `allowed: true`.
 *
 * @param userId - The user about to enter a code
 * @returns Whether the check may proceed, and the lock end when one is set
 * @throws {ShelfError} If the database cannot decide; treat as refused
 */
export async function reserveCodeAttempt(
  userId: string
): Promise<CodeAttemptReservation> {
  try {
    for (let attempt = 0; attempt < MAX_RESERVE_TRIES; attempt++) {
      // One statement decides everything from the row as it was before it.
      // Timestamps are `timestamp(3)` without zone holding UTC (Prisma), so
      // the database clock is taken in UTC: `timezone('UTC', now())`.
      //
      // - No row: insert with count 1.
      // - Row with an active lock (`lockedUntil > now`): the `WHERE` of the
      //   `DO UPDATE` excludes it, nothing is written and no row returns.
      //   That zero-row result is the refusal.
      // - Otherwise the effective previous count is 0 when a lock existed
      //   (it has expired) or when the stored count is already at the limit
      //   with no lock (a state to repair), else the stored count. The new
      //   count is that plus one. Reaching the limit sets the lock in the
      //   same write, so no state can count the limit without a lock.
      // `updatedAt` is set here because Prisma's `@updatedAt` does not apply
      // to raw SQL.
      const rows = await db.$queryRaw<ReservedRow[]>`
        INSERT INTO "MfaCodeLock" ("userId", "failedAttempts", "lockedUntil", "updatedAt")
        VALUES (${userId}, 1, NULL, timezone('UTC', now()))
        ON CONFLICT ("userId") DO UPDATE SET
          "failedAttempts" = (
            CASE
              WHEN "MfaCodeLock"."lockedUntil" IS NOT NULL
                OR "MfaCodeLock"."failedAttempts" >= ${MAX_FAILED_CODE_ATTEMPTS}::int
              THEN 0
              ELSE "MfaCodeLock"."failedAttempts"
            END
          ) + 1,
          "lockedUntil" = CASE
            WHEN (
              CASE
                WHEN "MfaCodeLock"."lockedUntil" IS NOT NULL
                  OR "MfaCodeLock"."failedAttempts" >= ${MAX_FAILED_CODE_ATTEMPTS}::int
                THEN 0
                ELSE "MfaCodeLock"."failedAttempts"
              END
            ) + 1 >= ${MAX_FAILED_CODE_ATTEMPTS}::int
            THEN timezone('UTC', now()) + make_interval(mins => ${CODE_LOCK_MINUTES}::int)
            ELSE NULL
          END,
          "updatedAt" = timezone('UTC', now())
        WHERE "MfaCodeLock"."lockedUntil" IS NULL
          OR "MfaCodeLock"."lockedUntil" <= timezone('UTC', now())
        RETURNING "failedAttempts", "lockedUntil", "updatedAt"
      `;

      if (rows.length > 0) {
        const [row] = rows;
        return {
          allowed: true,
          lockedUntil: row.lockedUntil,
          reserved: { attempt: row.failedAttempts, at: row.updatedAt },
        };
      }

      // Refused: read the lock end for display only.
      const lock = await db.mfaCodeLock.findUnique({
        where: { userId },
        select: { lockedUntil: true },
      });
      if (lock?.lockedUntil) {
        return { allowed: false, lockedUntil: lock.lockedUntil };
      }
      // The lock was cleared or expired between the two statements: decide
      // again.
    }
    throw new Error("Lock state kept changing during the reservation");
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Could not check the sign-in code limit. Please try again.",
      additionalData: { userId },
      label: "Auth",
    });
  }
}

/**
 * Gives back one reserved code check that never got an answer: Supabase or
 * the database failed before the code could be accepted or rejected. Without
 * this, an outage would use up the user's checks and lock them out.
 *
 * Call it only for a reservation that came back `allowed` and whose check
 * threw. It never applies to a rejected code. The lock is removed with it,
 * because only the last allowed reservation sets the lock and giving one back
 * puts the count under the limit again.
 *
 * Nothing is given back once the counter has moved on: the row must still
 * hold the count and the time this reservation wrote. A later reservation, a
 * reset by a correct code, or a lock built up since then all leave the row
 * different, so a refund that arrives late can never undo them. The cost is
 * that of two parallel checks failing without an answer only the later one is
 * given back, which errs on the side of counting.
 *
 * Because the refund may change nothing, the lock is read again afterwards
 * and returned: a caller reports that, never an assumed "unlocked".
 *
 * @param userId - The user whose reservation is given back
 * @param reserved - The `reserved` value of that reservation
 * @param now - The current time (injectable for tests)
 * @returns The end of the lock in force after the refund, or `null`
 */
export async function releaseCodeAttempt(
  userId: string,
  reserved: { attempt: number; at: Date },
  now: Date = new Date()
): Promise<Date | null> {
  await db.mfaCodeLock.updateMany({
    where: { userId, failedAttempts: reserved.attempt, updatedAt: reserved.at },
    data: { failedAttempts: { decrement: 1 }, lockedUntil: null },
  });
  return (await getCodeLock(userId, now)).lockedUntil;
}

/**
 * Resets the count and removes any lock after a correct code.
 *
 * @param userId - The user whose counter is cleared
 */
export async function clearFailedCodeAttempts(userId: string): Promise<void> {
  await db.mfaCodeLock.deleteMany({ where: { userId } });
}
