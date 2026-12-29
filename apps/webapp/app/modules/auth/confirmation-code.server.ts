/**
 * Emailed confirmation codes for sensitive account changes.
 *
 * Some changes decide who controls an account: adding a first authenticator
 * app, and moving the account to a new email address. Holding a signed-in
 * session is not enough for them. Shelf emails a 6-digit code to the
 * account's current address, and the change goes through only with that
 * code.
 *
 * Everything that makes the code trustworthy is kept in the database, keyed
 * by user and purpose (`AccountConfirmationCode`), never in the session
 * cookie, because a cookie can be replayed:
 *
 * - Only a keyed hash of the code is stored (HMAC with `SESSION_SECRET`),
 *   bound to the user, the purpose and, when given, what the code confirms
 *   (such as the new email address), so a code answers for nothing else.
 * - A new code is issued at most once a minute per user and purpose. The
 *   claim is one atomic statement, so parallel requests cannot both send.
 *   A spent code keeps its row, so the minute counts from the last send
 *   whether or not the code was used.
 * - Checking a code is one statement that either marks it spent or counts a
 *   wrong entry against it, so a code works once and of two requests with
 *   it only one gets past.
 * - Wrong entries are counted per user and purpose, across reissued codes.
 *   After {@link CONFIRMATION_CODE_MAX_ATTEMPTS} the code is refused even
 *   when right, and the next code waits
 *   {@link CONFIRMATION_CODE_LOCKOUT_MINUTES} minutes from the last send, so
 *   asking for new codes never buys more guesses. A right code, or the end
 *   of that wait, starts the count again. This count is separate from the
 *   wrong-code lock that guards authenticator codes and never touches it.
 *
 * @see {@link file://./../../routes/_layout+/account-details.security.tsx}
 * @see {@link file://./../../routes/_layout+/account-details.general.tsx}
 */
import { createHmac, randomInt } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { AccountConfirmationPurpose } from "@prisma/client";
import { db } from "~/database/db.server";
import { SESSION_SECRET } from "~/utils/env";
import { ShelfError } from "~/utils/error";

/** How long an emailed code works, in minutes. */
export const CONFIRMATION_CODE_MINUTES = 10;

/** The shortest wait between two codes for the same purpose, in seconds. */
export const CONFIRMATION_CODE_RESEND_SECONDS = 60;

/** Wrong entries, across reissued codes, before code entry stops. */
export const CONFIRMATION_CODE_MAX_ATTEMPTS = 5;

/** The wait, from the last send, for a new code once the tries are used. */
export const CONFIRMATION_CODE_LOCKOUT_MINUTES = 15;

/** Digits in a code. */
const CODE_LENGTH = 6;

/** What a code is for, and what it confirms. */
type CodeScope = {
  /** The user the code was sent to */
  userId: string;
  /** What the code confirms */
  purpose: AccountConfirmationPurpose;
  /**
   * The value the code is tied to, such as the requested new email address.
   * A code issued for one value is refused for another.
   */
  binding?: string;
};

/** The answer of {@link issueConfirmationCode}. */
export type IssuedConfirmationCode =
  | {
      /** A new code was stored; it is the caller's to email. */
      issued: true;
      /** The plain code. Never log it or return it to the browser. */
      code: string;
    }
  | {
      /** Too soon for another code; nothing changed. */
      issued: false;
      /** Seconds until another code may be issued. */
      waitSeconds: number;
      /**
       * Whether the wait is the lockout after too many wrong entries, rather
       * than the minute between two codes.
       */
      locked: boolean;
    };

/**
 * The wait before the row's code may be replaced: the lockout once the wrong
 * entries are used up, else the minute between two codes. Shared by the claim
 * and the wait so both read the same rule.
 */
const replaceAfter = Prisma.sql`make_interval(secs => CASE
  WHEN "AccountConfirmationCode"."failedAttempts" >= ${CONFIRMATION_CODE_MAX_ATTEMPTS}::int
  THEN ${CONFIRMATION_CODE_LOCKOUT_MINUTES * 60}::int
  ELSE ${CONFIRMATION_CODE_RESEND_SECONDS}::int END)`;

/**
 * Keyed hash of a code within its scope, hex encoded.
 *
 * @param scope - The user, purpose and binding the code belongs to
 * @param code - The plain code, already trimmed
 */
function hashCode({ userId, purpose, binding }: CodeScope, code: string) {
  return createHmac("sha256", SESSION_SECRET)
    .update(
      `account-confirmation:${purpose}:${userId}:${(
        binding ?? ""
      ).toLowerCase()}:${code}`
    )
    .digest("hex");
}

/**
 * Issues a new code for a user and purpose, replacing any earlier one, unless
 * one was issued less than a minute ago, or the wrong entries are used up and
 * the lockout has not passed.
 *
 * One atomic upsert decides it: a row still inside its wait is left alone and
 * the statement returns nothing. The count of wrong entries carries over to
 * the new code, and starts again only once a lockout has passed. Timestamps
 * are taken from the database clock in UTC, like every Prisma `timestamp(3)`
 * column.
 *
 * @param scope - The user, purpose and binding of the code
 * @returns The plain code to email, or how long to wait
 * @throws {ShelfError} When the database cannot decide
 */
export async function issueConfirmationCode(
  scope: CodeScope
): Promise<IssuedConfirmationCode> {
  const code = String(randomInt(0, 10 ** CODE_LENGTH)).padStart(
    CODE_LENGTH,
    "0"
  );
  try {
    const claimed = await db.$queryRaw<{ sentAt: Date }[]>`
      INSERT INTO "AccountConfirmationCode" ("userId", "purpose", "codeHash", "expiresAt", "sentAt")
      VALUES (
        ${scope.userId},
        ${scope.purpose}::"AccountConfirmationPurpose",
        ${hashCode(scope, code)},
        timezone('UTC', now()) + make_interval(mins => ${CONFIRMATION_CODE_MINUTES}::int),
        timezone('UTC', now())
      )
      ON CONFLICT ("userId", "purpose") DO UPDATE SET
        "codeHash" = EXCLUDED."codeHash",
        "expiresAt" = EXCLUDED."expiresAt",
        "sentAt" = EXCLUDED."sentAt",
        "failedAttempts" = CASE
          WHEN "AccountConfirmationCode"."failedAttempts" >= ${CONFIRMATION_CODE_MAX_ATTEMPTS}::int
          THEN 0 ELSE "AccountConfirmationCode"."failedAttempts" END,
        "spentAt" = NULL
      WHERE "AccountConfirmationCode"."sentAt"
        <= timezone('UTC', now()) - ${replaceAfter}
      RETURNING "sentAt"
    `;
    if (claimed.length > 0) {
      return { issued: true, code };
    }

    // Refused: say how long until the next one, by the same clock and rule.
    const [row] = await db.$queryRaw<
      { waitSeconds: number; locked: boolean }[]
    >`
      SELECT
        CEIL(EXTRACT(EPOCH FROM (
          "sentAt" + ${replaceAfter} - timezone('UTC', now())
        )))::int AS "waitSeconds",
        "failedAttempts" >= ${CONFIRMATION_CODE_MAX_ATTEMPTS}::int AS "locked"
      FROM "AccountConfirmationCode"
      WHERE "userId" = ${scope.userId}
        AND "purpose" = ${scope.purpose}::"AccountConfirmationPurpose"
    `;
    return {
      issued: false,
      waitSeconds: Math.max(1, row?.waitSeconds ?? 1),
      locked: row?.locked ?? false,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "We could not create your code. Try again in a moment.",
      additionalData: { userId: scope.userId, purpose: scope.purpose },
      label: "Auth",
    });
  }
}

/**
 * Takes back a code that could not be emailed, so the user can ask for
 * another at once. The code always stops working. Its send time is cleared
 * only while tries remain, in the same statement, so wrong entries made
 * while the email was failing still hold back the next code. The row and its
 * count stay. Only the row holding this very code is changed: a newer code
 * issued in the meantime stays.
 *
 * @param scope - The user, purpose and binding of the code
 * @param code - The plain code that was not sent
 */
export async function withdrawConfirmationCode(
  scope: CodeScope,
  code: string
): Promise<void> {
  await db.$executeRaw`
    UPDATE "AccountConfirmationCode" SET
      "expiresAt" = to_timestamp(0) AT TIME ZONE 'UTC',
      "sentAt" = CASE
        WHEN "failedAttempts" >= ${CONFIRMATION_CODE_MAX_ATTEMPTS}::int
        THEN "sentAt" ELSE to_timestamp(0) AT TIME ZONE 'UTC' END
    WHERE "userId" = ${scope.userId}
      AND "purpose" = ${scope.purpose}::"AccountConfirmationPurpose"
      AND "codeHash" = ${hashCode(scope, code)}
  `;
}

/** A code that {@link consumeConfirmationCode} spent. */
export type SpentConfirmationCode = {
  /**
   * When this request spent it. It names this one spending, so only this
   * request can put the code back.
   */
  spentAt: Date;
};

/**
 * Checks a code, in one statement that either marks the live code spent and
 * starts the count of wrong entries again (right code), or adds a wrong entry
 * (anything else). Of two
 * requests with the same code, only one gets it. This is the decision: a
 * caller acts only on a code this returned, and puts it back with
 * {@link restoreConfirmationCode} when the change then fails.
 *
 * A code already spent, expired, or out of wrong entries is refused, and a
 * refusal then counts nothing.
 *
 * @param scope - The user, purpose and binding of the code
 * @param code - What the user typed
 * @returns The spent code, or `null` when it was not the live one
 */
export async function consumeConfirmationCode(
  scope: CodeScope,
  code: string
): Promise<SpentConfirmationCode | null> {
  const typedHash = hashCode(scope, code.trim());
  const [row] = await db.$queryRaw<{ spentAt: Date | null }[]>`
    UPDATE "AccountConfirmationCode" SET
      "spentAt" = CASE WHEN "codeHash" = ${typedHash}
        THEN timezone('UTC', now()) END,
      "failedAttempts" = CASE WHEN "codeHash" = ${typedHash}
        THEN 0 ELSE "failedAttempts" + 1 END
    WHERE "userId" = ${scope.userId}
      AND "purpose" = ${scope.purpose}::"AccountConfirmationPurpose"
      AND "spentAt" IS NULL
      AND "expiresAt" > timezone('UTC', now())
      AND "failedAttempts" < ${CONFIRMATION_CODE_MAX_ATTEMPTS}::int
    RETURNING "spentAt"
  `;
  return row?.spentAt ? { spentAt: row.spentAt } : null;
}

/**
 * Makes a code spent by a change that then failed usable again, so the user
 * can retry without a new email. It keeps its original expiry. Only the
 * spending named by `spent` is undone: a code issued in the meantime has
 * replaced the row, and is left alone.
 *
 * @param scope - The user, purpose and binding of the code
 * @param code - The code as the user typed it
 * @param spent - What {@link consumeConfirmationCode} returned for it
 */
export async function restoreConfirmationCode(
  scope: CodeScope,
  code: string,
  spent: SpentConfirmationCode
): Promise<void> {
  await db.accountConfirmationCode.updateMany({
    where: {
      userId: scope.userId,
      purpose: scope.purpose,
      codeHash: hashCode(scope, code.trim()),
      spentAt: spent.spentAt,
    },
    data: { spentAt: null },
  });
}
