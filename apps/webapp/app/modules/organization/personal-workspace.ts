/**
 * Personal Workspace Shape
 *
 * The one definition of what a fresh, empty Personal workspace holds. Signup
 * creates one for every new user, and converting a Personal workspace into a
 * Team workspace creates a replacement, so the "one Personal workspace per
 * user" shape holds. Both go through this builder, so the two can never give a
 * user different Personal workspaces.
 *
 * A Personal workspace gets no working hours, booking settings or PDF
 * templates: those rows are created the first time they are read.
 *
 * @see {@link file://./../user/service.server.ts} `createUser`
 * @see {@link file://./workspace-upgrade.server.ts} `upgradePersonalWorkspaceToTeam`
 */

import { AssetIndexMode } from "@prisma/client";
import type { Prisma, User } from "@prisma/client";
import { defaultColumnsForWorkspace } from "../asset-index-settings/helpers";
import { defaultUserCategories } from "../category/default-categories";

/**
 * Builds the create input of a fresh Personal workspace, without its owner
 * relation. `type` is left to the schema default, PERSONAL.
 *
 * The caller connects the owner (directly, or by nesting this under the
 * user's `organizations`) and gives the owner their OWNER membership.
 *
 * @param args.userId - The user who owns the workspace
 * @param args.ownerMemberName - Name of the owner's team member row, which
 *   lists the owner among the workspace's members
 * @returns The workspace's create input: name, default categories, the
 *   owner's team member and their asset index settings
 */
export function personalWorkspaceCreateData({
  userId,
  ownerMemberName,
}: {
  userId: User["id"];
  ownerMemberName: string;
}) {
  return {
    name: "Personal",
    hasSequentialIdsMigrated: true, // New personal organizations don't need migration
    categories: {
      create: defaultUserCategories.map((c) => ({
        ...c,
        userId,
      })),
    },
    members: {
      create: {
        name: ownerMemberName,
        user: { connect: { id: userId } },
      },
    },
    assetIndexSettings: {
      create: {
        mode: AssetIndexMode.ADVANCED,
        // A new workspace has no assets yet, so no quantity-tracked ones.
        columns: defaultColumnsForWorkspace({
          hasQuantityAssets: false,
        }),
        user: {
          connect: {
            id: userId,
          },
        },
      },
    },
  } satisfies Prisma.OrganizationCreateWithoutOwnerInput;
}
