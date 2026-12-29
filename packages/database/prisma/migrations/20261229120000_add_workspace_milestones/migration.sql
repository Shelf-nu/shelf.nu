-- Workspace milestones: the first time a workspace adds an asset, invites
-- someone or creates a booking. One row per workspace and milestone, so
-- product analytics counts each "first" exactly once.

CREATE TYPE "WorkspaceMilestoneType" AS ENUM ('FIRST_ASSET', 'FIRST_INVITE', 'FIRST_BOOKING');

CREATE TABLE "WorkspaceMilestone" (
    "organizationId" TEXT NOT NULL,
    "milestone" "WorkspaceMilestoneType" NOT NULL,
    "reachedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkspaceMilestone_pkey" PRIMARY KEY ("organizationId", "milestone")
);

ALTER TABLE "WorkspaceMilestone" ADD CONSTRAINT "WorkspaceMilestone_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Enable RLS like every public table; the app connects as a role that bypasses it.
ALTER TABLE "WorkspaceMilestone" ENABLE ROW LEVEL SECURITY;

-- Workspaces that already hold assets, invites or bookings have reached the
-- milestone, so their next one is not reported as the first. The activity log
-- covers assets and bookings that were deleted since.
INSERT INTO "WorkspaceMilestone" ("organizationId", "milestone", "reachedAt")
SELECT past."organizationId", past."milestone", MIN(past."at")
FROM (
    SELECT "organizationId", 'FIRST_ASSET'::"WorkspaceMilestoneType" AS "milestone", MIN("createdAt") AS "at"
    FROM "Asset" GROUP BY "organizationId"
    UNION ALL
    SELECT "organizationId", 'FIRST_INVITE'::"WorkspaceMilestoneType", MIN("createdAt")
    FROM "Invite" GROUP BY "organizationId"
    UNION ALL
    SELECT "organizationId", 'FIRST_BOOKING'::"WorkspaceMilestoneType", MIN("createdAt")
    FROM "Booking" GROUP BY "organizationId"
    UNION ALL
    SELECT "organizationId", 'FIRST_ASSET'::"WorkspaceMilestoneType", MIN("occurredAt")
    FROM "ActivityEvent" WHERE "action" = 'ASSET_CREATED' GROUP BY "organizationId"
    UNION ALL
    SELECT "organizationId", 'FIRST_BOOKING'::"WorkspaceMilestoneType", MIN("occurredAt")
    FROM "ActivityEvent" WHERE "action" = 'BOOKING_CREATED' GROUP BY "organizationId"
) AS past
GROUP BY past."organizationId", past."milestone"
ON CONFLICT DO NOTHING;
