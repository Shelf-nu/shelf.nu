-- A person's answers to the reminders, shown after sign-in, to set up an
-- account security feature (two-factor today). Kept off "User" because whole
-- User rows reach other workspace members' browsers. Creates a new table only,
-- so it is safe to run while the previous version serves.

-- CreateEnum
CREATE TYPE "AccountSetupReminderKind" AS ENUM ('TWO_FACTOR');

-- CreateTable
CREATE TABLE "AccountSetupReminder" (
    "userId" TEXT NOT NULL,
    "kind" "AccountSetupReminderKind" NOT NULL,
    "snoozedUntil" TIMESTAMP(3),
    "snoozeCount" INTEGER NOT NULL DEFAULT 0,
    "declinedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountSetupReminder_pkey" PRIMARY KEY ("userId","kind")
);

-- AddForeignKey
ALTER TABLE "AccountSetupReminder" ADD CONSTRAINT "AccountSetupReminder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Enable RLS like every public table; the app connects as a role that bypasses it.
ALTER TABLE "AccountSetupReminder" ENABLE ROW LEVEL SECURITY;
