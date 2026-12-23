-- A problem report always has its asset history line: the app writes both in
-- one transaction, and the backfill copies each report from its note. The
-- column is required so the database refuses a report without one, which
-- could never be deleted through its note.

-- AlterTable
ALTER TABLE "ProblemReport" ALTER COLUMN "noteId" SET NOT NULL;
