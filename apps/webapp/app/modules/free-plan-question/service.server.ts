/**
 * Free plan question service
 *
 * Decides who is asked "What made you start on the free plan?" and stores what
 * they do with it. Asked are people who signed up themselves, said two or more
 * will use Shelf, are on the free plan and never used a trial, during their
 * first day. Off unless `FREE_PLAN_QUESTION_ENABLED` is set.
 *
 * Only half of the accounts are asked, so the other half shows how many teams
 * start a trial without having seen the question. The half depends on the user
 * id alone; SQL can work out the same split:
 *
 *   left(encode(sha256(convert_to("User".id, 'UTF8')), 'hex'), 1) < '8'
 *
 * @see {@link file://./schema.ts} the answers
 * @see {@link file://./../../routes/_layout+/_layout.tsx} asks who is eligible
 * @see {@link file://./../../routes/api+/user.free-plan-question.ts} stores reports
 */
import { createHash } from "node:crypto";
import type { Organization, User } from "@prisma/client";
import { config } from "~/config/shelf.config";
import { db } from "~/database/db.server";
import { signalsTeamIntent } from "~/modules/onboarding/constants";
import { FREE_PLAN_QUESTION_ENABLED } from "~/utils/env";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { isPersonalOrg } from "~/utils/organization";
import { OTHER_REASON, type FreePlanQuestionReport } from "./schema";

/** How long after sign-up the question may appear: the first visit. */
export const ASK_WITHIN_MS = 24 * 60 * 60 * 1000;

/** How long someone without an asset looks around before the question. */
export const ASK_WITHOUT_ASSET_AFTER_MS = 3 * 60 * 1000;

/** What the card needs to know to pick its moment. */
export type FreePlanQuestionPayload = {
  /** Whether the workspace holds an asset. */
  hasAsset: boolean;
  /** Milliseconds from now until the question may appear without an asset. */
  askInMs: number;
  /** Milliseconds from now until it is too late to start asking. */
  expiresInMs: number;
};

/**
 * Whether this account is in the half that is asked.
 *
 * @param userId - The signed-in user's id
 * @returns The same answer every time for the same id
 */
export function isInAskedHalf(userId: string): boolean {
  return createHash("sha256").update(userId, "utf8").digest("hex")[0] < "8";
}

/**
 * Decides whether to ask this person, in this workspace, now.
 *
 * Runs in the app layout loader, so everything already loaded is checked before
 * any query, and a failure is logged and reads as "don't ask".
 *
 * @param args.user - The signed-in user as the layout loads it
 * @param args.organization - The workspace they have open
 * @returns The payload for the card, or null when they are not asked
 */
export async function getFreePlanQuestion({
  user,
  organization,
}: {
  user: Pick<User, "id" | "tierId" | "sso" | "createdAt">;
  organization: Pick<Organization, "id" | "type">;
}): Promise<FreePlanQuestionPayload | null> {
  const now = Date.now();
  const expiresInMs = new Date(user.createdAt).getTime() + ASK_WITHIN_MS - now;
  if (
    !FREE_PLAN_QUESTION_ENABLED ||
    !config.enablePremiumFeatures ||
    user.tierId !== "free" ||
    user.sso ||
    !isPersonalOrg(organization) ||
    expiresInMs < 0 ||
    !isInAskedHalf(user.id)
  ) {
    return null;
  }

  try {
    const details = await db.user.findUnique({
      where: { id: user.id },
      select: {
        createdWithInvite: true,
        usedFreeTrial: true,
        businessIntel: { select: { teamSize: true, createdAt: true } },
        freePlanQuestion: { select: { answeredAt: true, closedAt: true } },
      },
    });

    if (
      !details?.businessIntel ||
      details.createdWithInvite ||
      details.usedFreeTrial ||
      details.freePlanQuestion?.answeredAt ||
      details.freePlanQuestion?.closedAt ||
      !signalsTeamIntent(details.businessIntel.teamSize)
    ) {
      return null;
    }

    const asset = await db.asset.findFirst({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: an archived asset was still added, which is what this asks
      where: { organizationId: organization.id },
      select: { id: true },
    });

    // The onboarding answers are saved the moment the person enters the app.
    const enteredAt = details.businessIntel.createdAt.getTime();
    return {
      hasAsset: !!asset,
      askInMs: Math.max(0, enteredAt + ASK_WITHOUT_ASSET_AFTER_MS - now),
      expiresInMs,
    };
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Could not decide whether to show the free plan question.",
        additionalData: { userId: user.id, organizationId: organization.id },
        label: "User",
      })
    );
    return null;
  }
}

/**
 * Stores what someone did with the question. The first answer or close wins:
 * later reports, from a second tab for example, change nothing.
 *
 * @param args.userId - The signed-in user, always the owner of the row
 * @param args.report - The validated report from the card
 * @throws {ShelfError} If the database operation fails
 */
export async function recordFreePlanQuestion({
  userId,
  report,
}: {
  userId: string;
  report: FreePlanQuestionReport;
}): Promise<void> {
  // A tab opened before the question was switched off can still report.
  if (!FREE_PLAN_QUESTION_ENABLED) return;

  const { intent, afterFirstAsset, reason, detail } = report;
  try {
    await db.freePlanQuestion.createMany({
      data: [{ userId, afterFirstAsset }],
      skipDuplicates: true,
    });
    if (intent === "shown") return;

    await db.$transaction(async (tx) => {
      // Holds off an account deletion until this commits, so a late answer
      // can't leave typed text behind on a deleted account.
      const [active] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "User"
        WHERE id = ${userId} AND "deletedAt" IS NULL
        FOR SHARE`;
      if (!active) return;

      await tx.freePlanQuestion.updateMany({
        where: { userId, answeredAt: null, closedAt: null },
        data:
          intent === "answer"
            ? {
                reason,
                detail: reason === OTHER_REASON ? detail : null,
                answeredAt: new Date(),
              }
            : { closedAt: new Date() },
      });
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "We couldn't save your answer. Please try again.",
      additionalData: { userId, intent },
      label: "User",
    });
  }
}
