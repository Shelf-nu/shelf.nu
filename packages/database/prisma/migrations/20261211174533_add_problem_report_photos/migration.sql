-- CreateTable
CREATE TABLE "ProblemReportPhoto" (
    "id" TEXT NOT NULL,
    "imagePath" TEXT NOT NULL,
    "thumbnailPath" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "problemReportId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,

    CONSTRAINT "ProblemReportPhoto_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProblemReportPhoto_problemReportId_idx" ON "ProblemReportPhoto"("problemReportId");

-- CreateIndex
CREATE INDEX "ProblemReportPhoto_organizationId_idx" ON "ProblemReportPhoto"("organizationId");

-- AddForeignKey
ALTER TABLE "ProblemReportPhoto" ADD CONSTRAINT "ProblemReportPhoto_problemReportId_fkey" FOREIGN KEY ("problemReportId") REFERENCES "ProblemReport"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProblemReportPhoto" ADD CONSTRAINT "ProblemReportPhoto_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Enable RLS like every public table; the app connects as a role that bypasses it.
ALTER TABLE "ProblemReportPhoto" ENABLE ROW LEVEL SECURITY;
