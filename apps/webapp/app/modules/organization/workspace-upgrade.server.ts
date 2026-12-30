/**
 * Workspace Upgrade
 *
 * Turns a user's Personal workspace into their Team workspace. The workspace
 * keeps its id and every row it holds, so assets, QR codes, images, locations,
 * custom fields and history stay exactly where they are and printed labels
 * keep resolving: `Qr.organizationId` is the key a scan is authorized against,
 * and it does not change. Only the workspace's type, name, currency and
 * (optionally) logo change. The user gets a fresh, empty Personal workspace in
 * the same transaction.
 *
 * The rows a Team workspace gets at creation and a Personal one lacks (working
 * hours, booking settings, PDF templates) are not written here: each is
 * created the first time it is read.
 *
 * @see {@link file://./workspace-upgrade.ts} the planner that decides
 * @see {@link file://./personal-workspace.ts} the fresh Personal workspace's shape
 * @see {@link file://./../../routes/_layout+/account-details.workspace.new.tsx}
 */

import { OrganizationRoles, OrganizationType } from "@prisma/client";
import type { Organization, User } from "@prisma/client";

import { db } from "~/database/db.server";
import type { ErrorLabel, FailureReason } from "~/utils/error";
import { rethrowIfClientError, ShelfError } from "~/utils/error";
import { canCreateMoreOrganizations } from "~/utils/subscription.server";
import { personalWorkspaceCreateData } from "./personal-workspace";
import { ownerTeamMemberName, readValidatedLogo } from "./service.server";
import type {
  WorkspaceUpgradePlan,
  WorkspaceUpgradeSnapshot,
  WorkspaceUpgradeUnavailableReason,
} from "./workspace-upgrade";
import { planWorkspaceUpgrade } from "./workspace-upgrade";
import { getUserTierLimit } from "../tier/service.server";
import { USER_NAME_SELECT } from "../user/fields";

const label: ErrorLabel = "Organization";

/** How each planner refusal reaches the user. */
const REFUSALS: Record<
  WorkspaceUpgradeUnavailableReason,
  Pick<FailureReason, "status" | "title" | "message">
> = {
  "no-personal-workspace": {
    status: 400,
    title: "Nothing to convert",
    message:
      "You do not own a Personal workspace to turn into your Team workspace. Start with an empty Team workspace instead.",
  },
  "several-personal-workspaces": {
    status: 400,
    title: "Nothing to convert",
    message:
      "You own more than one Personal workspace, so Shelf cannot tell which one to turn into your Team workspace. Start with an empty Team workspace, or contact support.",
  },
  "workspace-limit-reached": {
    status: 403,
    title: "Not allowed",
    message: "You cannot create more workspaces with your current plan.",
  },
  "personal-workspace-is-empty": {
    status: 400,
    title: "Nothing to convert",
    message:
      "Your Personal workspace has no assets to keep. If you just converted it, your Team workspace is already in your workspace list. Otherwise start with an empty Team workspace.",
  },
};

/**
 * Reads what the planner needs about the user from the database.
 *
 * @param userId - The buyer
 * @returns Their owned workspaces with asset counts, and whether their plan
 *   lets them own one more workspace
 */
async function readWorkspaceUpgradeSnapshot(
  userId: User["id"]
): Promise<WorkspaceUpgradeSnapshot> {
  const [owned, tierLimit] = await Promise.all([
    db.organization.findMany({
      where: { userId },
      select: {
        id: true,
        type: true,
        currency: true,
        // Archived assets count: the conversion keeps them with the rest.
        _count: { select: { assets: true } },
      },
    }),
    getUserTierLimit(userId),
  ]);

  return {
    ownedWorkspaces: owned.map((workspace) => ({
      id: workspace.id,
      type: workspace.type,
      currency: workspace.currency,
      assetCount: workspace._count.assets,
    })),
    canOwnAnotherWorkspace: canCreateMoreOrganizations({
      tierLimit,
      totalOrganizations: owned.length,
    }),
  };
}

/**
 * Plans the upgrade for a user from what the database holds now.
 *
 * @param userId - The buyer
 * @returns The plan: which Personal workspace to convert, or why none can be
 */
export async function getWorkspaceUpgradePlan(
  userId: User["id"]
): Promise<WorkspaceUpgradePlan> {
  return planWorkspaceUpgrade(await readWorkspaceUpgradeSnapshot(userId));
}

/**
 * Turns the user's Personal workspace into their Team workspace and gives them
 * a fresh empty Personal workspace, in one transaction.
 *
 * Whether the conversion is allowed is decided again from the database, never
 * from what the page offered. The type flip is a compare-and-set on the
 * workspace still being the user's Personal workspace, so a repeated or
 * concurrent submit converts it once: the other one is refused and writes
 * nothing, and a later one finds only the fresh empty Personal workspace,
 * which the planner does not offer.
 *
 * @param args.userId - The buyer, who owns the Personal workspace
 * @param args.name - The Team workspace's name
 * @param args.currency - The Team workspace's currency
 * @param args.image - Optional logo; validated before anything is written, and
 *   it replaces the workspace's current logo. Without one, the current logo
 *   stays.
 * @returns The converted workspace, with the same id it had as the Personal
 *   workspace
 * @throws {ShelfError} 400 or 403 when the plan is unavailable or the logo is
 *   not a supported image, 409 when the workspace stopped being the user's
 *   Personal workspace before the flip, 500 when a write fails
 */
export async function upgradePersonalWorkspaceToTeam({
  userId,
  name,
  currency,
  image,
}: {
  userId: User["id"];
  name: Organization["name"];
  currency: Organization["currency"];
  image: File | null;
}): Promise<Organization> {
  try {
    const plan = await getWorkspaceUpgradePlan(userId);

    if (plan.kind === "unavailable") {
      throw new ShelfError({
        cause: null,
        ...REFUSALS[plan.reason],
        additionalData: { userId, reason: plan.reason },
        label,
        shouldBeCaptured: false,
      });
    }

    const workspaceId = plan.personalWorkspaceId;

    const [owner, logo] = await Promise.all([
      db.user.findUniqueOrThrow({
        where: { id: userId },
        select: USER_NAME_SELECT,
      }),
      image?.size ? readValidatedLogo(image, userId) : null,
    ]);

    return await db.$transaction(async (tx) => {
      const flipped = await tx.organization.updateMany({
        where: {
          id: workspaceId,
          userId,
          type: OrganizationType.PERSONAL,
        },
        data: { type: OrganizationType.TEAM, name, currency },
      });

      if (flipped.count !== 1) {
        throw new ShelfError({
          cause: null,
          title: "Not converted",
          message:
            "Your Personal workspace changed while it was being converted, for example because it was already converted. Check your workspaces before trying again.",
          additionalData: { userId, workspaceId },
          label,
          status: 409,
          shouldBeCaptured: false,
        });
      }

      if (logo) {
        const imageData = {
          blob: logo.blob,
          contentType: logo.contentType,
          ownerOrg: { connect: { id: workspaceId } },
          user: { connect: { id: userId } },
        };
        await tx.organization.update({
          where: { id: workspaceId },
          data: { image: { upsert: { create: imageData, update: imageData } } },
          select: { id: true },
        });
      }

      await tx.organization.create({
        data: {
          ...personalWorkspaceCreateData({
            userId,
            ownerMemberName: ownerTeamMemberName(owner),
          }),
          owner: { connect: { id: userId } },
          userOrganizations: {
            create: { userId, roles: [OrganizationRoles.OWNER] },
          },
        },
        select: { id: true },
      });

      return tx.organization.findUniqueOrThrow({
        where: { id: workspaceId },
      });
    });
  } catch (cause) {
    rethrowIfClientError(cause);

    throw new ShelfError({
      cause,
      message:
        "Something went wrong while turning your Personal workspace into your Team workspace. Please try again or contact support.",
      additionalData: { userId },
      label,
    });
  }
}
