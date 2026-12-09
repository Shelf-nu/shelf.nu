-- The hourly limit on mention pushes and emails: one row per author and
-- recipient, counting the mentions delivered in the current window. It does
-- not reference comments or notifications, so deleting a comment leaves the
-- count where it is.
--
-- Additive: a new table, read and written only by this release's delivery
-- path. Apply it BEFORE the build that writes it serves traffic.

-- CreateTable
CREATE TABLE "MentionRateLimit" (
    "actorUserId" TEXT NOT NULL,
    "recipientUserId" TEXT NOT NULL,
    "windowStart" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL,

    CONSTRAINT "MentionRateLimit_pkey" PRIMARY KEY ("actorUserId","recipientUserId")
);

-- Plain columns without a Prisma relation (see the schema): the foreign keys
-- are created here, and a row leaves with either account.
ALTER TABLE "MentionRateLimit" ADD CONSTRAINT "MentionRateLimit_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MentionRateLimit" ADD CONSTRAINT "MentionRateLimit_recipientUserId_fkey" FOREIGN KEY ("recipientUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The table holds account data and is only read by the server.
ALTER TABLE "MentionRateLimit" ENABLE ROW LEVEL SECURITY;
