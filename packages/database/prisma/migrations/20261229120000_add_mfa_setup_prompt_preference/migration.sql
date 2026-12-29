-- The "turn on two-factor" prompt after sign-in: when it may show again
-- ("Not now"), how often it was put off, and whether the person asked never
-- to see it again. Adding nullable / defaulted columns does not rewrite the
-- table, so this is safe to run while the previous version serves.

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "mfaPromptDeclinedAt" TIMESTAMP(3),
ADD COLUMN     "mfaPromptSnoozeCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "mfaPromptSnoozedUntil" TIMESTAMP(3);
