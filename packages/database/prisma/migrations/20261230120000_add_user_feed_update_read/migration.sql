-- Read state for in-app updates that come from the website feed
-- (config.updates.source = "feed"). "feedItemId" is the feed item's id, its
-- stable page URL on the website; feed items have no row of their own.

-- CreateTable
CREATE TABLE "UserFeedUpdateRead" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "feedItemId" TEXT NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserFeedUpdateRead_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "UserFeedUpdateRead_userId_feedItemId_key" ON "UserFeedUpdateRead"("userId", "feedItemId");

-- AddForeignKey
ALTER TABLE "UserFeedUpdateRead" ADD CONSTRAINT "UserFeedUpdateRead_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Enable RLS like every public table; the app connects as a role that bypasses it.
ALTER TABLE "UserFeedUpdateRead" ENABLE ROW LEVEL SECURITY;
