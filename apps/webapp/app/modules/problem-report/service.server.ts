/**
 * Problem Report Service
 *
 * "Report an issue" on an asset: a member says what is wrong, the report is
 * saved as a `ProblemReport` row, the asset's history gets a system note (type
 * UPDATE) and an activity event, and the people who run the workspace get an
 * email. The activity events are also what the hourly limit counts. The web
 * action and the mobile route both call {@link reportAssetProblem}, or its two
 * halves {@link admitProblemReport} and {@link saveProblemReport} around the
 * photo upload, so they accept and refuse the same requests.
 *
 * A report may carry photos (`ProblemReportPhoto`). Their files are stored
 * before the report is saved, so admission runs first: nothing is stored for
 * a member who may not report.
 *
 * The row is the record of the report; the note is its line in the asset's
 * history. Deleting that line deletes the row with it (the database cascades),
 * so the report text is never kept without its history line. Nothing here
 * reads reports back: a member who may send a report
 * may not be allowed to read the asset's activity, so a reader of this table
 * needs its own permission check.
 *
 * Who receives the email is the `problemReports` audience of the role policy
 * table, read through `getOrganizationNotificationAudience`. The reporter is
 * never emailed about their own report.
 *
 * @see {@link file://./schema.ts} - the text rule
 * @see {@link file://./photos.server.ts} - receiving and storing the photos
 * @see {@link file://../../emails/problem-report.tsx} - the email
 * @see {@link file://../../routes/_layout+/assets.$assetId.report-problem.tsx}
 * @see {@link file://../../routes/api+/mobile+/asset.report-problem.ts}
 */
import type { Prisma, UserOrganization } from "@prisma/client";
import {
  PROBLEM_REPORT_MAX_PHOTOS,
  PROBLEM_REPORT_MESSAGES,
} from "@shelf/labels";
import { db } from "~/database/db.server";
import { sendEmail } from "~/emails/mail.server";
import {
  problemReportEmailHtml,
  problemReportEmailText,
  problemReportSubject,
} from "~/emails/problem-report";
import { recordEvent } from "~/modules/activity-event/service.server";
import { getAsset } from "~/modules/asset/service.server";
import { createNote } from "~/modules/note/service.server";
import { getOrganizationNotificationAudience } from "~/modules/organization/service.server";
import { USER_NAME_SELECT } from "~/modules/user/fields";
import { isLikeShelfError, ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { wrapNameForNote, wrapUserLinkForNote } from "~/utils/markdoc-wrappers";
import { assertAssetsAreNotArchived } from "~/utils/org-validation.server";
import { resolveUserDisplayName, resolveUserGreetingName } from "~/utils/user";
import type { StoredProblemReportPhoto } from "./photos.server";

const label = "Assets";

/** The most reports one member may send in {@link PROBLEM_REPORT_WINDOW_MS}. */
export const PROBLEM_REPORT_LIMIT = 10;
/** The window the report limit counts over: one hour. */
export const PROBLEM_REPORT_WINDOW_MS = 60 * 60 * 1000;

/** The refusal for a report in a Personal workspace, on web and phone alike. */
export const PERSONAL_WORKSPACE_REFUSAL =
  "Report an issue is for team workspaces. A Personal workspace has no one else to report to.";

/** Text between the reporter link and the report in the history line. */
export const PROBLEM_REPORT_PHRASE = " reported an issue: ";

/**
 * The wording of report history lines that have no `ProblemReport` row.
 * Anything that recognises such a line by its text matches this phrase, never
 * {@link PROBLEM_REPORT_PHRASE}: a line in that wording is always written with
 * its row and activity event in one transaction, and is found through them.
 */
export const LEGACY_PROBLEM_REPORT_PHRASE = " reported a problem: ";

/**
 * The history line for a report: the reporter as a link, then their text.
 *
 * The text goes inside a `name` tag, like every other value a person types
 * into a system note, so it always renders as literal text: Markdown in it
 * (a link, an image, emphasis) is never rendered. Runs of whitespace, line
 * breaks included, become one space so the line reads as one sentence in the
 * Activity tab, the CSV and the Companion. The email keeps the line breaks.
 *
 * @param reporter - The member who reported the problem
 * @param content - The report text, already validated by the schema
 * @returns The note content
 */
export function buildProblemReportNote(
  reporter: Parameters<typeof wrapUserLinkForNote>[0],
  content: string
) {
  return `${wrapUserLinkForNote(
    reporter
  )}${PROBLEM_REPORT_PHRASE}${wrapNameForNote(content.replace(/\s+/g, " "))}`;
}

/** What is read of the reporter: who to name, and where replies go. */
const REPORTER_SELECT = {
  id: true,
  email: true,
  ...USER_NAME_SELECT,
} as const satisfies Prisma.UserSelect;

/** Who is reporting on what, once the request has been admitted. */
export type ProblemReportAdmission = {
  asset: Awaited<ReturnType<typeof getAssetToReport>>;
  reporter: Prisma.UserGetPayload<{ select: typeof REPORTER_SELECT }>;
  organization: { name: string; customEmailFooter: string | null };
  organizationId: string;
  userId: string;
};

/**
 * Decides whether a member may send a report on an asset, before anything is
 * written or stored.
 *
 * Refuses exactly when the asset page would refuse to open the asset (the
 * same `getAsset` lookup), and refuses an archived asset with the reason every
 * other action on an archived asset gives, a Personal workspace, and a member
 * who is already at the hourly limit. The archived and limit checks run again
 * inside the transaction that writes the report; running them here as well
 * keeps a refused member's photos from ever being stored.
 *
 * @param args.assetId - The asset the report is about, from the request
 * @param args.organizationId - The reporter's current workspace
 * @param args.userId - The reporter
 * @param args.userOrganizations - The reporter's workspaces (web only), so an
 *   asset in another of their workspaces answers like the asset page does
 * @param args.request - The request (web only), for that same answer
 * @returns The admission to hand to {@link saveProblemReport}
 * @throws {ShelfError} 404 when the reporter cannot open the asset; 400 when
 *   it is archived or the workspace is a Personal one; 429 when the reporter
 *   is at the hourly limit
 */
export async function admitProblemReport({
  assetId,
  organizationId,
  userId,
  userOrganizations,
  request,
}: {
  assetId: string;
  organizationId: string;
  userId: string;
  userOrganizations?: Pick<UserOrganization, "organizationId">[];
  request?: Request;
}): Promise<ProblemReportAdmission> {
  const asset = await getAssetToReport({
    assetId,
    organizationId,
    userOrganizations,
    request,
  });

  const [reporter, organization] = await Promise.all([
    db.user.findUniqueOrThrow({
      where: { id: userId },
      select: REPORTER_SELECT,
    }),
    db.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { name: true, customEmailFooter: true, type: true },
    }),
  ]);

  // A Personal workspace has one person: a report would go to its own author.
  if (organization.type === "PERSONAL") {
    throw new ShelfError({
      cause: null,
      title: "Not available in a Personal workspace",
      message: PERSONAL_WORKSPACE_REFUSAL,
      additionalData: { organizationId },
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }

  await assertAssetsAreNotArchived({
    assetIds: [asset.id],
    organizationId,
    actorUserId: userId,
  });
  await assertUnderProblemReportLimit({ userId, organizationId }, db);

  return { asset, reporter, organization, organizationId, userId };
}

/**
 * Saves an admitted report and emails the workspace's problem-report
 * audience.
 *
 * The report row, its photo rows, its history note and its activity event are
 * written together or not at all, before any email is sent. The emails are
 * sent after this returns, so the member never waits for them; a failed
 * audience lookup or email is logged and never undoes the report or fails the
 * request. The email says how many photos the report has and never links to
 * a file.
 *
 * @param args.admission - From {@link admitProblemReport}, for this request
 * @param args.content - The report text, already validated by
 *   `problemReportContentSchema`
 * @param args.photos - The stored photos, in the order they were attached.
 *   The caller removes their files when this throws
 * @returns The saved report and its history note; `emailed`, whether anyone
 *   is being emailed (the emails are sent after this returns); and
 *   `emailsDone`, which settles once every email has been handed to the mailer
 *   or its failure logged. It never rejects. The routes ignore it; tests
 *   await it.
 * @throws {ShelfError} 400 when the asset was archived meanwhile or there are
 *   more than `PROBLEM_REPORT_MAX_PHOTOS` photos; 429 when the reporter is
 *   over the hourly limit or another report from them is still being saved;
 *   or the database error when the report cannot be written
 */
export async function saveProblemReport({
  admission,
  content,
  photos = [],
}: {
  admission: ProblemReportAdmission;
  content: string;
  photos?: StoredProblemReportPhoto[];
}) {
  const { asset, reporter, organization, organizationId, userId } = admission;

  if (photos.length > PROBLEM_REPORT_MAX_PHOTOS) {
    throw new ShelfError({
      cause: null,
      title: "Too many photos",
      message: PROBLEM_REPORT_MESSAGES.TOO_MANY_PHOTOS,
      additionalData: { organizationId, photoCount: photos.length },
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }

  // Admission and the write are one step under the member's report lock. A
  // second report from them while it is held is refused at once rather than
  // waiting, so one member never holds more than one pooled connection here.
  const { report, note } = await db.$transaction(async (tx) => {
    await lockMemberProblemReports(tx, { userId, organizationId });
    await assertUnderProblemReportLimit({ userId, organizationId }, tx);
    // Read in the transaction that writes, so an asset archived while this
    // report waited is refused with the usual archived reason.
    await assertAssetsAreNotArchived(
      { assetIds: [asset.id], organizationId, actorUserId: userId },
      tx
    );
    const note = await createNote(
      {
        content: buildProblemReportNote(reporter, content),
        type: "UPDATE",
        userId,
        assetId: asset.id,
        organizationId,
      },
      tx
    );
    // The text as typed: the note folds line breaks into one line, the
    // record keeps them.
    const report = await tx.problemReport.create({
      data: {
        content,
        assetId: asset.id,
        organizationId,
        reporterId: userId,
        noteId: note.id,
        photos: {
          create: photos.map((photo, position) => ({
            imagePath: photo.imagePath,
            thumbnailPath: photo.thumbnailPath,
            position,
            organizationId,
          })),
        },
      },
    });
    // The event names the report and never carries its text: events feed
    // reports that have their own readers. The snapshot lists the name fields
    // one by one so the reporter's email stays out of it.
    await recordEvent(
      {
        organizationId,
        actorUserId: userId,
        actorSnapshot: {
          firstName: reporter.firstName,
          lastName: reporter.lastName,
          displayName: reporter.displayName,
        },
        action: "ASSET_PROBLEM_REPORTED",
        entityType: "ASSET",
        entityId: asset.id,
        assetId: asset.id,
        meta: { problemReportId: report.id },
      },
      tx
    );
    return { report, note };
  });

  // From here on the report is saved: a failure only costs the email, never
  // the request, or a retry would write the report twice.
  let recipients: Awaited<
    ReturnType<typeof getOrganizationNotificationAudience>
  > = [];
  try {
    const audience = await getOrganizationNotificationAudience({
      organizationId,
      audience: "problemReports",
    });
    recipients = audience.filter((member) => member.id !== userId);
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Could not load who receives a problem report",
        additionalData: { assetId: asset.id, organizationId },
        label,
      })
    );
  }

  // The member is answered without waiting for the emails: rendering them
  // takes longer the more people run the workspace, and the wait would let
  // a member who cannot see the team list estimate its size.
  // The handle never rejects: every failure is caught and logged inside it,
  // so a caller that ignores it cannot cause an unhandled rejection.
  const emailsDone = sendProblemReportEmails({
    recipients,
    reporter,
    organization,
    organizationId,
    asset,
    content,
    photoCount: photos.length,
  });

  return { report, note, emailed: recipients.length > 0, emailsDone };
}

/**
 * Admits and saves a report in one call, for a request whose whole body is
 * already read: {@link admitProblemReport}, then {@link saveProblemReport}.
 *
 * @param args - The admission arguments, the validated `content` and any
 *   stored `photos`
 * @returns What {@link saveProblemReport} returns
 * @throws {ShelfError} Every refusal of the two halves
 */
export async function reportAssetProblem({
  content,
  photos,
  ...who
}: Parameters<typeof admitProblemReport>[0] & {
  content: string;
  photos?: StoredProblemReportPhoto[];
}) {
  const admission = await admitProblemReport(who);
  return saveProblemReport({ admission, content, photos });
}

/**
 * Renders and hands one problem report email per recipient to the mailer, one
 * recipient at a time. It runs once the report is saved and its promise never
 * rejects: every failure is logged, and one bad address or render does not
 * stop the others.
 */
async function sendProblemReportEmails({
  recipients,
  reporter,
  organization,
  organizationId,
  asset,
  content,
  photoCount,
}: {
  recipients: Awaited<ReturnType<typeof getOrganizationNotificationAudience>>;
  reporter: { email: string } & Parameters<typeof resolveUserDisplayName>[0];
  organization: { name: string; customEmailFooter: string | null };
  organizationId: string;
  asset: { id: string; title: string };
  content: string;
  photoCount: number;
}): Promise<void> {
  try {
    const reporterName = resolveUserDisplayName(reporter) || reporter.email;

    // One recipient at a time, like the low-stock emails: the renders run on
    // the web process after the member has their answer.
    for (const recipient of recipients) {
      try {
        const props = {
          greetingName: resolveUserGreetingName(recipient) || null,
          recipientEmail: recipient.email,
          workspaceName: organization.name,
          assetId: asset.id,
          assetTitle: asset.title,
          reporterName,
          content,
          photoCount,
          customEmailFooter: organization.customEmailFooter,
        };
        sendEmail({
          to: recipient.email,
          replyTo: reporter.email,
          subject: problemReportSubject(asset.title),
          text: problemReportEmailText(props),
          html: await problemReportEmailHtml(props),
        });
      } catch (cause) {
        Logger.error(
          new ShelfError({
            cause,
            message: "Could not send a problem report email",
            additionalData: {
              assetId: asset.id,
              organizationId,
              recipientId: recipient.id,
            },
            label,
          })
        );
      }
    }
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Could not send the problem report emails",
        additionalData: { assetId: asset.id, organizationId },
        label,
      })
    );
  }
}

/**
 * The asset page's own lookup, with a message that says what happened when
 * the asset belongs to another of the reporter's workspaces. The page answers
 * that case with a workspace switch prompt, which the report dialog cannot
 * show, so the generic "does not exist" text would mislead.
 *
 * @throws {ShelfError} 404 when the reporter cannot open the asset
 */
async function getAssetToReport({
  assetId,
  organizationId,
  userOrganizations,
  request,
}: {
  assetId: string;
  organizationId: string;
  userOrganizations?: Pick<UserOrganization, "organizationId">[];
  request?: Request;
}) {
  try {
    return await getAsset({
      id: assetId,
      organizationId,
      userOrganizations,
      request,
    });
  } catch (cause) {
    // `getAsset` names the other workspace in `additionalData.organization`
    // only for an asset the reporter can open after switching.
    if (isLikeShelfError(cause) && cause.additionalData?.organization) {
      throw new ShelfError({
        cause,
        title: "Asset not found",
        message:
          "This asset belongs to another workspace. Switch to that workspace to report an issue with it.",
        additionalData: { assetId, organizationId },
        label,
        status: 404,
        shouldBeCaptured: false,
      });
    }
    throw cause;
  }
}

/**
 * Takes a transaction-scoped lock on one member's problem reports in one
 * workspace, so their reports are admitted one at a time across servers. It
 * is released at commit or rollback. It never waits: while another report
 * from the same member holds it, this one is refused.
 *
 * @param tx - The active transaction
 * @param args.userId - The reporter
 * @param args.organizationId - The workspace the report is for
 * @throws {ShelfError} 429 when another report from the member holds the lock
 */
async function lockMemberProblemReports(
  tx: Pick<typeof db, "$queryRaw">,
  { userId, organizationId }: { userId: string; organizationId: string }
) {
  const [row] = await tx.$queryRaw<
    { locked: boolean }[]
  >`SELECT pg_try_advisory_xact_lock(hashtext('problem-report:' || ${organizationId} || ':' || ${userId})) AS locked`;

  if (!row?.locked) {
    throw new ShelfError({
      cause: null,
      title: "Too many issues",
      message:
        "Another issue from you is still being sent. Try again in a moment.",
      additionalData: { userId, organizationId },
      label,
      status: 429,
      shouldBeCaptured: false,
    });
  }
}

/**
 * Refuses a report when the member has already sent
 * {@link PROBLEM_REPORT_LIMIT} in this workspace within the last
 * {@link PROBLEM_REPORT_WINDOW_MS}.
 *
 * Counted from the `ASSET_PROBLEM_REPORTED` activity events they are the
 * actor of, never from the report rows or their history notes: an event is
 * written with every report, holds no report text, and stays when the note,
 * the report or the asset is deleted, so the count does not depend on
 * anything a member can remove. Report notes that have no `ProblemReport`
 * row are added, because such a note has no event of its own. That half
 * reads every note the member wrote, so it is the costly part of the count:
 * it can go once no database can hold a report note without a row.
 *
 * The count holds across servers and covers the web form and the mobile
 * route alike. Run it inside the transaction that writes the report, after
 * {@link lockMemberProblemReports}, or two reports can both pass. Admission
 * also runs it outside one, as an early refusal only.
 *
 * @throws {ShelfError} 429 when the member is over the limit
 */
async function assertUnderProblemReportLimit(
  { userId, organizationId }: { userId: string; organizationId: string },
  tx: Pick<typeof db, "$queryRaw">
) {
  const since = new Date(Date.now() - PROBLEM_REPORT_WINDOW_MS);
  // One statement, so both counts read the same snapshot: a note that gets
  // its row and event between two separate reads would be counted twice or
  // not at all. A note that has its row has its event and is counted there.
  // `Note."createdAt"` is a timestamp without time zone holding UTC, so it is
  // read as UTC before it is compared with the instant.
  const [row] = await tx.$queryRaw<{ sent: number }[]>`
    SELECT (
      (
        SELECT COUNT(*)
        FROM "ActivityEvent" e
        WHERE e."organizationId" = ${organizationId}
          AND e."action" = 'ASSET_PROBLEM_REPORTED'
          AND e."actorUserId" = ${userId}
          AND e."occurredAt" >= ${since}
      ) + (
        SELECT COUNT(*)
        FROM "Note" n
        JOIN "Asset" a ON a."id" = n."assetId"
        WHERE n."userId" = ${userId}
          AND n."type" = 'UPDATE'
          AND (n."createdAt" AT TIME ZONE 'UTC') >= ${since}
          AND position(${LEGACY_PROBLEM_REPORT_PHRASE} in n."content") > 0
          AND a."organizationId" = ${organizationId}
          AND NOT EXISTS (
            SELECT 1 FROM "ProblemReport" pr WHERE pr."noteId" = n."id"
          )
      )
    )::int AS sent
  `;
  const sent = row?.sent ?? 0;

  if (sent >= PROBLEM_REPORT_LIMIT) {
    throw new ShelfError({
      cause: null,
      title: "Too many issues",
      message: `You have reported ${PROBLEM_REPORT_LIMIT} issues in the last hour. Try again later.`,
      additionalData: { userId, organizationId },
      label,
      status: 429,
      shouldBeCaptured: false,
    });
  }
}
