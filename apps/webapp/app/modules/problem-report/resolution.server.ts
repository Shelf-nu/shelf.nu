/**
 * Problem Report Resolution
 *
 * Marking a problem report resolved, and putting a resolved one back to open.
 * A report is open while `resolvedAt` is null. Each change writes one line in
 * the asset's history and one activity event, in the same transaction as the
 * row update.
 *
 * The caller must hold `problemReport: update` first; this module checks the
 * workspace, not the role.
 *
 * @see {@link file://./list.server.ts} - the reads
 * @see {@link file://./service.server.ts} - sending a report
 * @see {@link file://../../routes/_layout+/problem-reports._index.tsx}
 */
import { db } from "~/database/db.server";
import { recordEvent } from "~/modules/activity-event/service.server";
import { createNote } from "~/modules/note/service.server";
import { USER_NAME_SELECT } from "~/modules/user/fields";
import { isLikeShelfError, ShelfError } from "~/utils/error";
import { wrapUserLinkForNote } from "~/utils/markdoc-wrappers";

const label = "Assets";

/** The two changes a report's status can go through. */
export type ProblemReportStatusChange = "resolve" | "reopen";

/**
 * The history line for a status change: who did it, and whose report it was.
 * The report text is not repeated; the report's own line holds it.
 *
 * @param args.actor - The member who resolved or reopened the report
 * @param args.reporter - The member who sent the report, or null when their
 *   user row is gone
 * @param args.change - Which change the line records
 * @returns The note content
 */
export function buildProblemReportStatusNote({
  actor,
  reporter,
  change,
}: {
  actor: Parameters<typeof wrapUserLinkForNote>[0];
  reporter: Parameters<typeof wrapUserLinkForNote>[0] | null;
  change: ProblemReportStatusChange;
}) {
  const verb = change === "resolve" ? "resolved" : "reopened";
  const whose = reporter
    ? `the problem reported by ${wrapUserLinkForNote(reporter)}`
    : "a reported problem";
  return `${wrapUserLinkForNote(actor)} ${verb} ${whose}.`;
}

/**
 * Marks a problem report resolved, or reopens a resolved one.
 *
 * The row update only matches a report that is still in the other state, and
 * the note and the event are written only when it matched. Two people making
 * the same change at once therefore produce one change, one history line and
 * one event: the second request waits for the first, finds the report already
 * changed, and returns `changed: false` without writing anything.
 *
 * Works on an archived asset too: a report can outlive the asset's working
 * life, and the list would otherwise keep it open for ever.
 *
 * @param args.reportId - The report, from the request
 * @param args.organizationId - The actor's current workspace
 * @param args.userId - The member making the change
 * @param args.change - `resolve` or `reopen`
 * @returns `changed`: whether this call changed the report
 * @throws {ShelfError} 404 when the workspace has no such report, or the
 *   database error when the change cannot be written
 */
export async function changeProblemReportStatus({
  reportId,
  organizationId,
  userId,
  change,
}: {
  reportId: string;
  organizationId: string;
  userId: string;
  change: ProblemReportStatusChange;
}): Promise<{ changed: boolean }> {
  try {
    const actor = await db.user.findUniqueOrThrow({
      where: { id: userId },
      select: { id: true, ...USER_NAME_SELECT },
    });

    return await db.$transaction(async (tx) => {
      // The workspace is part of the match, so a report id from another
      // workspace changes nothing. The state is part of it too: this is the
      // statement a second, simultaneous request waits on and then misses.
      const { count } = await tx.problemReport.updateMany({
        where: {
          id: reportId,
          organizationId,
          resolvedAt: change === "resolve" ? null : { not: null },
        },
        data:
          change === "resolve"
            ? { resolvedAt: new Date(), resolvedById: userId }
            : { resolvedAt: null, resolvedById: null },
      });

      const report = await tx.problemReport.findFirst({
        where: { id: reportId, organizationId },
        select: {
          id: true,
          assetId: true,
          reporter: { select: { id: true, ...USER_NAME_SELECT } },
        },
      });

      if (!report) {
        throw new ShelfError({
          cause: null,
          title: "Report not found",
          message:
            "This problem report no longer exists. It is removed when its line in the asset's history is deleted.",
          additionalData: { reportId, organizationId },
          label,
          status: 404,
          shouldBeCaptured: false,
        });
      }

      // Already in the requested state: someone else got there first.
      if (count === 0) return { changed: false };

      await createNote(
        {
          content: buildProblemReportStatusNote({
            actor,
            reporter: report.reporter,
            change,
          }),
          type: "UPDATE",
          userId,
          assetId: report.assetId,
          organizationId,
        },
        tx
      );
      // The event names the report and never carries its text. The snapshot
      // lists the name fields one by one, like the event written with the
      // report.
      await recordEvent(
        {
          organizationId,
          actorUserId: userId,
          actorSnapshot: {
            firstName: actor.firstName,
            lastName: actor.lastName,
            displayName: actor.displayName,
          },
          action:
            change === "resolve"
              ? "ASSET_PROBLEM_RESOLVED"
              : "ASSET_PROBLEM_REOPENED",
          entityType: "ASSET",
          entityId: report.assetId,
          assetId: report.assetId,
          meta: { problemReportId: report.id },
        },
        tx
      );

      return { changed: true };
    });
  } catch (cause) {
    if (isLikeShelfError(cause)) throw cause;
    throw new ShelfError({
      cause,
      message: "Something went wrong while updating the problem report.",
      additionalData: { reportId, organizationId, userId, change },
      label,
    });
  }
}
