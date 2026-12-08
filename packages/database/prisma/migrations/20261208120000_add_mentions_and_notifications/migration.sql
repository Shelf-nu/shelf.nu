-- Mentions in comments and the notification inbox.
--
-- Additive: two new tables and one enum, no change to existing rows. This
-- migration must be applied BEFORE the build that reads "Mention" and
-- "Notification" serves traffic.

-- CreateEnum
CREATE TYPE "NotificationKind" AS ENUM ('MENTION');

-- CreateTable
CREATE TABLE "Mention" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "mentionedUserId" TEXT NOT NULL,
    "authorUserId" TEXT NOT NULL,
    "bookingNoteId" TEXT,
    "noteId" TEXT,
    "auditNoteId" TEXT,
    "locationNoteId" TEXT,
    "bookingId" TEXT,
    "assetId" TEXT,
    "auditSessionId" TEXT,
    "locationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Mention_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" TEXT NOT NULL,
    "kind" "NotificationKind" NOT NULL,
    "organizationId" TEXT NOT NULL,
    "recipientUserId" TEXT NOT NULL,
    "actorUserId" TEXT,
    "mentionId" TEXT,
    "dedupeKey" TEXT NOT NULL,
    "readAt" TIMESTAMP(3),
    "pushQueuedAt" TIMESTAMP(3),
    "emailSentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Mention_mentionedUserId_idx" ON "Mention"("mentionedUserId");

-- CreateIndex
CREATE INDEX "Mention_organizationId_idx" ON "Mention"("organizationId");

-- CreateIndex
CREATE INDEX "Mention_bookingId_idx" ON "Mention"("bookingId");

-- CreateIndex
CREATE INDEX "Mention_assetId_idx" ON "Mention"("assetId");

-- CreateIndex
CREATE INDEX "Mention_auditSessionId_idx" ON "Mention"("auditSessionId");

-- CreateIndex
CREATE INDEX "Mention_locationId_idx" ON "Mention"("locationId");

-- CreateIndex
CREATE UNIQUE INDEX "Notification_dedupeKey_key" ON "Notification"("dedupeKey");

-- CreateIndex
CREATE INDEX "Notification_mentionId_idx" ON "Notification"("mentionId");

-- CreateIndex
CREATE INDEX "Notification_recipientUserId_organizationId_createdAt_idx" ON "Notification"("recipientUserId", "organizationId", "createdAt");

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_mentionId_fkey" FOREIGN KEY ("mentionId") REFERENCES "Mention"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Only the link from "Notification" to "Mention" is a Prisma relation. The
-- other links are plain columns in schema.prisma, because more relations on
-- "User" and the note tables push the generated client types past
-- TypeScript's instantiation limit. Their foreign keys are created here, so a
-- mention still leaves with its comment and both tables with the account.
ALTER TABLE "Mention" ADD CONSTRAINT "Mention_mentionedUserId_fkey" FOREIGN KEY ("mentionedUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Mention" ADD CONSTRAINT "Mention_bookingNoteId_fkey" FOREIGN KEY ("bookingNoteId") REFERENCES "BookingNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Mention" ADD CONSTRAINT "Mention_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "Note"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Mention" ADD CONSTRAINT "Mention_auditNoteId_fkey" FOREIGN KEY ("auditNoteId") REFERENCES "AuditNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Mention" ADD CONSTRAINT "Mention_locationNoteId_fkey" FOREIGN KEY ("locationNoteId") REFERENCES "LocationNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_recipientUserId_fkey" FOREIGN KEY ("recipientUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A mention belongs to exactly one comment, and the comment lives in one of
-- four note tables. Prisma cannot express a CHECK constraint, so these live
-- only in this migration.
ALTER TABLE "Mention"
  ADD CONSTRAINT "Mention_exactly_one_note"
  CHECK (
    ("bookingNoteId" IS NOT NULL)::int
    + ("noteId" IS NOT NULL)::int
    + ("auditNoteId" IS NOT NULL)::int
    + ("locationNoteId" IS NOT NULL)::int = 1
  );

-- The record column is set together with its note link, and only then.
ALTER TABLE "Mention"
  ADD CONSTRAINT "Mention_record_matches_note"
  CHECK (
    ("bookingNoteId" IS NULL) = ("bookingId" IS NULL)
    AND ("noteId" IS NULL) = ("assetId" IS NULL)
    AND ("auditNoteId" IS NULL) = ("auditSessionId" IS NULL)
    AND ("locationNoteId" IS NULL) = ("locationId" IS NULL)
  );

-- One row per person and comment. A plain unique over a nullable link does not
-- dedupe (NULLs never collide) and Prisma cannot express a partial unique
-- index, so there is one per link, only in this migration. Each also serves as
-- the index for its foreign key.
CREATE UNIQUE INDEX "Mention_bookingNoteId_mentionedUserId_key" ON "Mention"("bookingNoteId", "mentionedUserId") WHERE "bookingNoteId" IS NOT NULL;
CREATE UNIQUE INDEX "Mention_noteId_mentionedUserId_key" ON "Mention"("noteId", "mentionedUserId") WHERE "noteId" IS NOT NULL;
CREATE UNIQUE INDEX "Mention_auditNoteId_mentionedUserId_key" ON "Mention"("auditNoteId", "mentionedUserId") WHERE "auditNoteId" IS NOT NULL;
CREATE UNIQUE INDEX "Mention_locationNoteId_mentionedUserId_key" ON "Mention"("locationNoteId", "mentionedUserId") WHERE "locationNoteId" IS NOT NULL;

-- A notification carries the link its kind needs. A later kind adds its own
-- nullable link and its own line here.
ALTER TABLE "Notification"
  ADD CONSTRAINT "Notification_kind_has_source"
  CHECK ("kind" <> 'MENTION' OR "mentionId" IS NOT NULL);

-- The unread count: unread rows per recipient and workspace.
CREATE INDEX "Notification_unread_idx" ON "Notification"("recipientUserId", "organizationId") WHERE "readAt" IS NULL;

-- Rows whose delivery job has not run, which the boot reconcile queues again.
-- On "id" because the reconcile pages through them in id order.
CREATE INDEX "Notification_never_queued_idx" ON "Notification"("id") WHERE "pushQueuedAt" IS NULL;

-- Enable RLS like every public table; the app connects as a role that bypasses it.
ALTER TABLE "Mention" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Notification" ENABLE ROW LEVEL SECURITY;
