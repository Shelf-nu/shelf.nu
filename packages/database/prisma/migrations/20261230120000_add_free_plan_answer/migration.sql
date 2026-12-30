-- One row per person who was shown the question "What made you start on the
-- free plan?". Additive: nothing else changes.

-- CreateTable
CREATE TABLE "FreePlanAnswer" (
    "userId" TEXT NOT NULL,
    "shownAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "afterFirstAsset" BOOLEAN NOT NULL,
    "reason" TEXT,
    "detail" TEXT,
    "answeredAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "FreePlanAnswer_pkey" PRIMARY KEY ("userId")
);

-- AddForeignKey
ALTER TABLE "FreePlanAnswer" ADD CONSTRAINT "FreePlanAnswer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Enable RLS like every public table; the app connects as a role that bypasses it.
ALTER TABLE "FreePlanAnswer" ENABLE ROW LEVEL SECURITY;
