-- Codes Shelf emails to a user's current address to confirm a sensitive
-- account change (a first authenticator, a new email address). Stored hashed.

-- CreateEnum
CREATE TYPE "AccountConfirmationPurpose" AS ENUM ('MFA_SETUP', 'EMAIL_CHANGE');

-- CreateTable
CREATE TABLE "AccountConfirmationCode" (
    "userId" TEXT NOT NULL,
    "purpose" "AccountConfirmationPurpose" NOT NULL,
    "codeHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "spentAt" TIMESTAMP(3),

    CONSTRAINT "AccountConfirmationCode_pkey" PRIMARY KEY ("userId","purpose")
);

-- AddForeignKey
ALTER TABLE "AccountConfirmationCode" ADD CONSTRAINT "AccountConfirmationCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Enable RLS like every public table; the app connects as a role that bypasses it.
ALTER TABLE "AccountConfirmationCode" ENABLE ROW LEVEL SECURITY;
