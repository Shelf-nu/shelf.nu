-- The two switches for mentions in comments: the `mentions` push category
-- and the per-person switch for mention emails.
--
-- Additive: two columns with a default, no change to existing rows. Every
-- read of "NotificationPreference" selects them, so this migration must be
-- applied BEFORE the build that reads them serves traffic.

-- AlterTable
ALTER TABLE "NotificationPreference"
  ADD COLUMN "mentions" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "mentionEmails" BOOLEAN NOT NULL DEFAULT true;
