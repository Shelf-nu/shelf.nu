-- The two switches for mentions in comments: the `mentions` push category
-- and the per-person switch for mention emails.
--
-- Additive: two columns with a default, no change to existing rows. The
-- settings screens and the mention delivery read them; a push of any other
-- category reads only the master switch and its own column. Apply this
-- migration BEFORE the build that reads them serves traffic.

-- AlterTable
ALTER TABLE "NotificationPreference"
  ADD COLUMN "mentions" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "mentionEmails" BOOLEAN NOT NULL DEFAULT true;
