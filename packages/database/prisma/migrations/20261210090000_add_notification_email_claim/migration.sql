-- The lease a mention email job takes on the rows it is about to send, so two
-- jobs never send the same mention and a crashed job's rows are taken again
-- once the lease runs out.
--
-- Additive: one nullable column, read and written only by this release's
-- mention email job. Apply it BEFORE the build that reads it serves traffic.

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN "emailClaimedAt" TIMESTAMP(3);
