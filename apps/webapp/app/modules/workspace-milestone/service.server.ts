/**
 * Workspace milestones
 *
 * Reports the first asset, first invite and first booking of a workspace to
 * product analytics, once per workspace. The `WorkspaceMilestone` primary key
 * decides who is first: the caller whose insert creates the row sends the
 * event, and every later or concurrent caller sends nothing. Deleting the
 * asset, invite or booking does not reset the milestone.
 *
 * @see {@link file://./../../integrations/posthog/client.server.ts}
 */
import type { Organization, User } from "@prisma/client";
import { WorkspaceMilestoneType } from "@prisma/client";
import { db } from "~/database/db.server";
import type { ServerAnalyticsEvent } from "~/integrations/posthog/client.server";
import { captureServerEvent } from "~/integrations/posthog/client.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";

/** The analytics events that mark a workspace's first of something. */
type MilestoneEvent = Extract<
  ServerAnalyticsEvent,
  {
    event:
      | "first_asset_created"
      | "first_invite_created"
      | "first_booking_created";
  }
>;

/** The stored milestone each event claims. */
const MILESTONE_OF_EVENT: Record<
  MilestoneEvent["event"],
  WorkspaceMilestoneType
> = {
  first_asset_created: WorkspaceMilestoneType.FIRST_ASSET,
  first_invite_created: WorkspaceMilestoneType.FIRST_INVITE,
  first_booking_created: WorkspaceMilestoneType.FIRST_BOOKING,
};

/**
 * Sends a "first" event when the workspace reaches that milestone for the
 * first time, and does nothing otherwise.
 *
 * Best-effort: it never throws, so callers start it with `void` after their
 * own write has committed. Call it outside the transaction, so a rolled back
 * write is never reported.
 *
 * @param args.userId - The member who created the asset, invite or booking
 * @param args.event - The event to send
 * @param args.properties - The event's properties, with the `organizationId`
 *   the milestone belongs to
 */
export async function captureWorkspaceMilestone({
  userId,
  ...milestoneEvent
}: MilestoneEvent & { userId: User["id"] }): Promise<void> {
  const organizationId: Organization["id"] =
    milestoneEvent.properties.organizationId;
  try {
    const claimed = await db.workspaceMilestone.createMany({
      data: [
        {
          organizationId,
          milestone: MILESTONE_OF_EVENT[milestoneEvent.event],
        },
      ],
      skipDuplicates: true,
    });
    if (claimed.count === 0) return;

    captureServerEvent({ distinctId: userId, ...milestoneEvent });
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to record a workspace milestone",
        additionalData: { organizationId, event: milestoneEvent.event },
        label: "Analytics",
        shouldBeCaptured: false,
      })
    );
  }
}
