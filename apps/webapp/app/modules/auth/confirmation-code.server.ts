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
 * - Accepting a code deletes it in the same statement, so it works once.
 *
 * Wrong entries are limited by the caller through the shared wrong-code limit
 * (`~/modules/auth/mfa/attempts.server`).
 *
 * @see {@link file://./../../routes/_layout+/account-details.security.tsx}
 * @see {@link file://./../../routes/_layout+/account-details.general.tsx}
 */
import { createHmac, randomInt } from "node:crypto";
import type { AccountConfirmationPurpose } from "@prisma/client";
import { db } from "~/database/db.server";
import { SESSION_SECRET } from "~/utils/env";
import { ShelfError } from "~/utils/error";

/** How long an emailed code works, in minutes. */
export const CONFIRMATION_CODE_MINUTES = 10;

/** The shortest wait between two codes for the same purpose, in seconds. */
export const CONFIRMATION_CODE_RESEND_SECONDS = 60;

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
      /** A code was sent less than a minute ago; nothing changed. */
      issued: false;
      /** Seconds until another code may be issued. */
      waitSeconds: number;
    };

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
 * one was issued less than a minute ago.
 *
 * One atomic upsert decides it: a row whose `sentAt` is under a minute old is
 * left alone and the statement returns nothing. Timestamps are taken from the
 * database clock in UTC, like every Prisma `timestamp(3)` column.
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
        "sentAt" = EXCLUDED."sentAt"
      WHERE "AccountConfirmationCode"."sentAt"
        <= timezone('UTC', now()) - make_interval(secs => ${CONFIRMATION_CODE_RESEND_SECONDS}::int)
      RETURNING "sentAt"
    `;
    if (claimed.length > 0) {
      return { issued: true, code };
    }

    // Refused: say how long until the next one, by the same clock.
    const [row] = await db.$queryRaw<{ waitSeconds: number }[]>`
      SELECT CEIL(EXTRACT(EPOCH FROM (
        "sentAt" + make_interval(secs => ${CONFIRMATION_CODE_RESEND_SECONDS}::int)
          - timezone('UTC', now())
      )))::int AS "waitSeconds"
      FROM "AccountConfirmationCode"
      WHERE "userId" = ${scope.userId}
        AND "purpose" = ${scope.purpose}::"AccountConfirmationPurpose"
    `;
    return { issued: false, waitSeconds: Math.max(1, row?.waitSeconds ?? 1) };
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
 * another at once. Only the row holding this very code is removed: a newer
 * code issued in the meantime stays.
 *
 * @param scope - The user, purpose and binding of the code
 * @param code - The plain code that was not sent
 */
export async function withdrawConfirmationCode(
  scope: CodeScope,
  code: string
): Promise<void> {
  await db.accountConfirmationCode.deleteMany({
    where: {
      userId: scope.userId,
      purpose: scope.purpose,
      codeHash: hashCode(scope, code),
    },
  });
}

/** A code that {@link consumeConfirmationCode} spent, as it was stored. */
export type SpentConfirmationCode = {
  /** When the code stops working */
  expiresAt: Date;
  /** When the code was emailed */
  sentAt: Date;
};

/**
 * Accepts a code and uses it up in one statement: of two requests with the
 * same code, only one gets it. This is the decision: a caller acts only on a
 * code this returned, and puts it back with {@link restoreConfirmationCode}
 * when the change then fails.
 *
 * @param scope - The user, purpose and binding of the code
 * @param code - What the user typed
 * @returns The spent code, or `null` when it was not the live one
 */
export async function consumeConfirmationCode(
  scope: CodeScope,
  code: string
): Promise<SpentConfirmationCode | null> {
  const [spent] = await db.$queryRaw<SpentConfirmationCode[]>`
    DELETE FROM "AccountConfirmationCode"
    WHERE "userId" = ${scope.userId}
      AND "purpose" = ${scope.purpose}::"AccountConfirmationPurpose"
      AND "codeHash" = ${hashCode(scope, code.trim())}
      AND "expiresAt" > timezone('UTC', now())
    RETURNING "expiresAt", "sentAt"
  `;
  return spent ?? null;
}

/**
 * Puts back a code spent by a change that then failed, with its original
 * expiry and send time, so the user can try again without a new email. A
 * code issued in the meantime wins: nothing is written over it.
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
  await db.accountConfirmationCode.createMany({
    data: [
      {
        userId: scope.userId,
        purpose: scope.purpose,
        codeHash: hashCode(scope, code.trim()),
        expiresAt: spent.expiresAt,
        sentAt: spent.sentAt,
      },
    ],
    skipDuplicates: true,
  });
}
