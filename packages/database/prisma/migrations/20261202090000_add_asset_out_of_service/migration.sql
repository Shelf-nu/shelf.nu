-- Asset out of service: broken, in repair or waiting for inspection. A state
-- beside Asset.status, like archivedAt. Null outOfServiceAt = in service.
-- Additive + nullable, so every existing row is in service with no backfill,
-- and the columns are non-blocking to add on PostgreSQL. The previous app
-- version never reads or writes them, so it is safe while it still serves.

-- AlterTable
ALTER TABLE "Asset" ADD COLUMN     "outOfServiceAt" TIMESTAMPTZ(3),
ADD COLUMN     "outOfServiceReason" TEXT,
ADD COLUMN     "outOfServiceUntil" DATE,
ADD COLUMN     "outOfServiceById" TEXT;

-- CreateIndex
-- Keeps the "Out of service" filter and counts (outOfServiceAt IS NOT NULL) on an index scan.
CREATE INDEX "Asset_organizationId_outOfServiceAt_idx" ON "Asset"("organizationId", "outOfServiceAt");

-- CreateIndex
CREATE INDEX "Asset_outOfServiceById_idx" ON "Asset"("outOfServiceById");

-- AddForeignKey
ALTER TABLE "Asset" ADD CONSTRAINT "Asset_outOfServiceById_fkey" FOREIGN KEY ("outOfServiceById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
