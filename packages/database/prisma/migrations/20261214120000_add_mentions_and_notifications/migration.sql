-- Mentions in comments, role group mentions and the notification inbox.
--
-- Additive: three new tables, one enum and two preference columns with a
-- default, no change to existing rows. Apply this migration BEFORE the build
-- that reads "Mention", "RoleMention" and "Notification" serves traffic.
--
-- Locks: the ADD COLUMN on "NotificationPreference" takes an ACCESS EXCLUSIVE
-- lock on it, which blocks every read and write of the table while it waits
-- and runs (the defaults are constants, so the table is not rewritten). Each
-- foreign key takes a SHARE ROW EXCLUSIVE lock on the table it references
-- ("User", "BookingNote", "Note", "AuditNote", "LocationNote"), which blocks
-- writes to that table. In one transaction every lock is held until the
-- commit, and with the timeout below each wait for a lock can add up to five
-- seconds to that, so check for long-running writes before the run. Run it by
-- hand, off-peak, as one transaction, so a timeout leaves nothing half
-- applied: `psql --single-transaction -v ON_ERROR_STOP=1` with `SET
-- lock_timeout = '5s';` at the top of the session. When it times out, the
-- transaction rolls back; run the whole file again. A psql run writes no
-- "_prisma_migrations" row, so the next `prisma migrate deploy` would try to
-- apply this file again and fail: once it has committed, run
-- `prisma migrate resolve --applied 20261214120000_add_mentions_and_notifications`.
--
-- Self-hosted instances need none of this: their container applies the
-- migration with `prisma migrate deploy` at start-up, with the app stopped.

-- CreateEnum
CREATE TYPE "NotificationKind" AS ENUM ('MENTION');

-- AlterTable: the `mentions` push category and the mention email switch.
ALTER TABLE "NotificationPreference"
  ADD COLUMN "mentions" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "mentionEmails" BOOLEAN NOT NULL DEFAULT true;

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
    "viaRole" "OrganizationRoles",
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
    "emailQueuedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RoleMention" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "authorUserId" TEXT NOT NULL,
    "role" "OrganizationRoles" NOT NULL,
    "bookingNoteId" TEXT,
    "noteId" TEXT,
    "auditNoteId" TEXT,
    "locationNoteId" TEXT,
    "bookingId" TEXT,
    "assetId" TEXT,
    "auditSessionId" TEXT,
    "locationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RoleMention_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Mention_mentionedUserId_idx" ON "Mention"("mentionedUserId");
CREATE INDEX "Mention_organizationId_idx" ON "Mention"("organizationId");
CREATE INDEX "Mention_bookingId_idx" ON "Mention"("bookingId");
CREATE INDEX "Mention_assetId_idx" ON "Mention"("assetId");
CREATE INDEX "Mention_auditSessionId_idx" ON "Mention"("auditSessionId");
CREATE INDEX "Mention_locationId_idx" ON "Mention"("locationId");
CREATE UNIQUE INDEX "Notification_dedupeKey_key" ON "Notification"("dedupeKey");
CREATE INDEX "Notification_mentionId_idx" ON "Notification"("mentionId");
CREATE INDEX "Notification_recipientUserId_organizationId_createdAt_idx" ON "Notification"("recipientUserId", "organizationId", "createdAt");
CREATE INDEX "RoleMention_bookingId_idx" ON "RoleMention"("bookingId");
CREATE INDEX "RoleMention_authorUserId_idx" ON "RoleMention"("authorUserId");

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_mentionId_fkey" FOREIGN KEY ("mentionId") REFERENCES "Mention"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Only the link from "Notification" to "Mention" is a Prisma relation. The
-- other links are plain columns in schema.prisma, because more relations on
-- "User" and the note tables push the generated client types past
-- TypeScript's instantiation limit. Their foreign keys are created here, so a
-- mention leaves with its comment and every row with its account.
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_recipientUserId_fkey" FOREIGN KEY ("recipientUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Mention" ADD CONSTRAINT "Mention_mentionedUserId_fkey" FOREIGN KEY ("mentionedUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Mention" ADD CONSTRAINT "Mention_bookingNoteId_fkey" FOREIGN KEY ("bookingNoteId") REFERENCES "BookingNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Mention" ADD CONSTRAINT "Mention_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "Note"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Mention" ADD CONSTRAINT "Mention_auditNoteId_fkey" FOREIGN KEY ("auditNoteId") REFERENCES "AuditNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Mention" ADD CONSTRAINT "Mention_locationNoteId_fkey" FOREIGN KEY ("locationNoteId") REFERENCES "LocationNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RoleMention" ADD CONSTRAINT "RoleMention_authorUserId_fkey" FOREIGN KEY ("authorUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RoleMention" ADD CONSTRAINT "RoleMention_bookingNoteId_fkey" FOREIGN KEY ("bookingNoteId") REFERENCES "BookingNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RoleMention" ADD CONSTRAINT "RoleMention_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "Note"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RoleMention" ADD CONSTRAINT "RoleMention_auditNoteId_fkey" FOREIGN KEY ("auditNoteId") REFERENCES "AuditNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RoleMention" ADD CONSTRAINT "RoleMention_locationNoteId_fkey" FOREIGN KEY ("locationNoteId") REFERENCES "LocationNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A mention belongs to exactly one comment, and the comment lives in one of
-- four note tables. Prisma cannot express a CHECK constraint, so these live
-- only in this migration. "RoleMention" has the same shape.
ALTER TABLE "Mention"
  ADD CONSTRAINT "Mention_exactly_one_note"
  CHECK (
    ("bookingNoteId" IS NOT NULL)::int
    + ("noteId" IS NOT NULL)::int
    + ("auditNoteId" IS NOT NULL)::int
    + ("locationNoteId" IS NOT NULL)::int = 1
  );
ALTER TABLE "RoleMention"
  ADD CONSTRAINT "RoleMention_exactly_one_note"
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
ALTER TABLE "RoleMention"
  ADD CONSTRAINT "RoleMention_record_matches_note"
  CHECK (
    ("bookingNoteId" IS NULL) = ("bookingId" IS NULL)
    AND ("noteId" IS NULL) = ("assetId" IS NULL)
    AND ("auditNoteId" IS NULL) = ("auditSessionId" IS NULL)
    AND ("locationNoteId" IS NULL) = ("locationId" IS NULL)
  );

-- A notification carries the link its kind needs.
ALTER TABLE "Notification"
  ADD CONSTRAINT "Notification_kind_has_source"
  CHECK ("kind" <> 'MENTION' OR "mentionId" IS NOT NULL);

-- One row per person and comment, and one per role and comment. A plain
-- unique over a nullable link does not dedupe (NULLs never collide) and Prisma
-- cannot express a partial unique index, so there is one per link, only in
-- this migration. The fan-out job relies on the "Mention" ones to skip a
-- person already mentioned in the comment. Each also serves as the index for
-- its foreign key.
CREATE UNIQUE INDEX "Mention_bookingNoteId_mentionedUserId_key" ON "Mention"("bookingNoteId", "mentionedUserId") WHERE "bookingNoteId" IS NOT NULL;
CREATE UNIQUE INDEX "Mention_noteId_mentionedUserId_key" ON "Mention"("noteId", "mentionedUserId") WHERE "noteId" IS NOT NULL;
CREATE UNIQUE INDEX "Mention_auditNoteId_mentionedUserId_key" ON "Mention"("auditNoteId", "mentionedUserId") WHERE "auditNoteId" IS NOT NULL;
CREATE UNIQUE INDEX "Mention_locationNoteId_mentionedUserId_key" ON "Mention"("locationNoteId", "mentionedUserId") WHERE "locationNoteId" IS NOT NULL;
CREATE UNIQUE INDEX "RoleMention_bookingNoteId_role_key" ON "RoleMention"("bookingNoteId", "role") WHERE "bookingNoteId" IS NOT NULL;
CREATE UNIQUE INDEX "RoleMention_noteId_role_key" ON "RoleMention"("noteId", "role") WHERE "noteId" IS NOT NULL;
CREATE UNIQUE INDEX "RoleMention_auditNoteId_role_key" ON "RoleMention"("auditNoteId", "role") WHERE "auditNoteId" IS NOT NULL;
CREATE UNIQUE INDEX "RoleMention_locationNoteId_role_key" ON "RoleMention"("locationNoteId", "role") WHERE "locationNoteId" IS NOT NULL;

-- The unread count: unread rows per recipient and workspace.
CREATE INDEX "Notification_unread_idx" ON "Notification"("recipientUserId", "organizationId") WHERE "readAt" IS NULL;

-- Enable RLS like every public table; the app connects as a role that bypasses it.
ALTER TABLE "Mention" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Notification" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RoleMention" ENABLE ROW LEVEL SECURITY;
