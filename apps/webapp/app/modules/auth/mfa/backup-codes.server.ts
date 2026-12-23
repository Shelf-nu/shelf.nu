/**
 * Backup codes for the second sign-in step.
 *
 * A user who loses their authenticator app signs in with one of ten
 * single-use backup codes. Codes are shown once as `XXXXX-XXXXX`, stored only
 * as an HMAC-SHA256 of the normalised code keyed with `SESSION_SECRET`, and
 * deleted when used.
 *
 * This module only creates, counts, consumes and clears codes. Removing the
 * user's authenticators after a code is used, sending notices, counting wrong
 * entries and ending sessions are the caller's job.
 *
 * The hash is keyed with `SESSION_SECRET`, so rotating that secret
 * invalidates every stored backup code; users must generate a new set.
 *
 * @see {@link file://./attempts.server.ts} for the wrong-code limit
 */
import { createHmac, randomInt } from "node:crypto";
import { db } from "~/database/db.server";
import { SESSION_SECRET } from "~/utils/env";
import { ShelfError } from "~/utils/error";

/** Number of codes in one set. */
export const BACKUP_CODE_COUNT = 10;

/** Characters per code, hyphen excluded. */
const CODE_LENGTH = 10;

/** Alphabet without `0 O 1 I L`, which are easy to misread. */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const ALLOWED = new Set(ALPHABET);

/** One random code as 10 characters, drawn with a CSPRNG. */
function randomCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += ALPHABET[randomInt(ALPHABET.length)];
  }
  return code;
}

/** Shows a 10 character code as `XXXXX-XXXXX`. */
function formatCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/**
 * Normalises user input: uppercase, spaces and hyphens removed.
 *
 * @param input - What the user typed
 * @returns The normalised code, or `null` when it is not 10 allowed characters
 */
function normalise(input: string): string | null {
  const code = input.toUpperCase().replace(/[\s-]/g, "");
  if (code.length !== CODE_LENGTH) return null;
  for (const char of code) if (!ALLOWED.has(char)) return null;
  return code;
}

/** Keyed hash of a normalised code, hex encoded. */
function hashCode(code: string): string {
  return createHmac("sha256", SESSION_SECRET).update(code).digest("hex");
}

/**
 * Creates a fresh set of backup codes, replacing any existing set.
 * The old set is deleted and the new one stored in a single `Serializable`
 * transaction, so a user never has two sets or none: two concurrent
 * generations cannot both succeed, and the loser fails with a `ShelfError`.
 *
 * @param userId - The user the codes belong to
 * @returns The plain codes (`XXXXX-XXXXX`); this is the only time they exist
 * @throws {ShelfError} If the write fails, including a serialization conflict
 * with a concurrent generation
 */
export async function generateBackupCodes(userId: string): Promise<string[]> {
  const codes = new Set<string>();
  while (codes.size < BACKUP_CODE_COUNT) codes.add(randomCode());
  const plain = [...codes];

  try {
    await db.$transaction(
      async (tx) => {
        await tx.mfaBackupCode.deleteMany({ where: { userId } });
        await tx.mfaBackupCode.createMany({
          data: plain.map((code) => ({ userId, codeHash: hashCode(code) })),
        });
      },
      { isolationLevel: "Serializable" }
    );
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Could not create backup codes. Please try again.",
      additionalData: { userId },
      label: "Auth",
    });
  }

  return plain.map(formatCode);
}

/**
 * Uses a backup code. Single use, also under concurrent requests: the row is
 * removed with one `deleteMany` and only the request that actually deleted it
 * (`count === 1`) succeeds.
 *
 * The code is found by an equality lookup on its hash. That is safe here: the
 * hash is a keyed HMAC of a high-entropy random code, so comparing it in the
 * database leaks nothing an attacker can use, and the wrong-code limit bounds
 * guessing.
 *
 * @param userId - The user entering the code
 * @param input - The code as typed (case, spaces and hyphens are ignored)
 * @returns `true` when a code of this user was consumed
 */
export async function consumeBackupCode(
  userId: string,
  input: string
): Promise<boolean> {
  const code = normalise(input);
  if (!code) return false;

  const { count } = await db.mfaBackupCode.deleteMany({
    where: { userId, codeHash: hashCode(code) },
  });
  return count === 1;
}

/**
 * Counts the unused backup codes of a user.
 *
 * @param userId - The user to count for
 * @returns The number of codes left
 */
export async function countBackupCodes(userId: string): Promise<number> {
  return db.mfaBackupCode.count({ where: { userId } });
}

/** Backup codes taken out of use by {@link withdrawBackupCodes}, as stored. */
export type WithdrawnBackupCodes = Array<{
  id: string;
  codeHash: string;
  createdAt: Date;
}>;

/**
 * Deletes every backup code of a user and returns what was deleted, so the
 * caller can put the codes back with {@link restoreBackupCodes} when the step
 * that made them obsolete fails. Only hashes are held; the codes themselves
 * cannot be read from the result.
 *
 * @param userId - The user whose codes are taken out of use
 * @returns The deleted rows
 */
export async function withdrawBackupCodes(
  userId: string
): Promise<WithdrawnBackupCodes> {
  return db.$transaction(async (tx) => {
    const rows = await tx.mfaBackupCode.findMany({
      where: { userId },
      select: { id: true, codeHash: true, createdAt: true },
    });
    await tx.mfaBackupCode.deleteMany({ where: { userId } });
    return rows;
  });
}

/**
 * Puts back codes that {@link withdrawBackupCodes} took out of use.
 *
 * @param userId - The user the codes belong to
 * @param withdrawn - The rows `withdrawBackupCodes` returned
 */
export async function restoreBackupCodes(
  userId: string,
  withdrawn: WithdrawnBackupCodes
): Promise<void> {
  if (withdrawn.length === 0) return;
  await db.mfaBackupCode.createMany({
    data: withdrawn.map((row) => ({ ...row, userId })),
    skipDuplicates: true,
  });
}

/**
 * Deletes every backup code of a user.
 *
 * @param userId - The user whose codes are removed
 */
export async function clearBackupCodes(userId: string): Promise<void> {
  await db.mfaBackupCode.deleteMany({ where: { userId } });
}
