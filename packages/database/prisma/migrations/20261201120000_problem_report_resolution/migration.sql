-- A problem report is open until someone who runs the workspace marks it
-- resolved. Both columns are nullable and every existing report starts open,
-- so nothing is rewritten and a server that does not know the columns keeps
-- reading and writing reports as before.

-- AlterTable
ALTER TABLE "ProblemReport" ADD COLUMN "resolvedAt" TIMESTAMP(3),
ADD COLUMN "resolvedById" TEXT;

-- CreateIndex
CREATE INDEX "ProblemReport_resolvedById_idx" ON "ProblemReport"("resolvedById");

-- CreateIndex
CREATE INDEX "ProblemReport_organizationId_resolvedAt_createdAt_id_idx" ON "ProblemReport"("organizationId", "resolvedAt", "createdAt" DESC, "id" DESC);

-- AddForeignKey
ALTER TABLE "ProblemReport" ADD CONSTRAINT "ProblemReport_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Records resolving and reopening a report in the activity log. Nothing in
-- this migration uses the new values.
ALTER TYPE "ActivityAction" ADD VALUE IF NOT EXISTS 'ASSET_PROBLEM_RESOLVED';
ALTER TYPE "ActivityAction" ADD VALUE IF NOT EXISTS 'ASSET_PROBLEM_REOPENED';
