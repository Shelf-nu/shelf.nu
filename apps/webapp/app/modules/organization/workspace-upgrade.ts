/**
 * Workspace Upgrade Planner
 *
 * Decides whether a user who is creating their Team workspace can turn their
 * Personal workspace into it instead of starting empty. Converting keeps every
 * row where it is (assets, QR codes, images, locations, custom fields,
 * history), so printed labels keep resolving, and gives the user a fresh empty
 * Personal workspace.
 *
 * Pure: the caller reads the snapshot from the database. The new-workspace
 * route reads the plan to decide whether to offer the choice, and the
 * conversion re-reads it before writing anything.
 *
 * @see {@link file://./workspace-upgrade.server.ts} reads the snapshot and converts
 * @see {@link file://./../../routes/_layout+/account-details.workspace.new.tsx}
 */

import { OrganizationType } from "@prisma/client";
import type { Currency } from "@prisma/client";

/** What the planner needs to know about the buyer. */
export type WorkspaceUpgradeSnapshot = {
  /**
   * Every workspace the user owns (`Organization.userId` is the user), of any
   * type. `assetCount` counts archived assets too: the conversion keeps them.
   */
  ownedWorkspaces: {
    id: string;
    type: OrganizationType;
    currency: Currency;
    assetCount: number;
  }[];
  /**
   * Whether the user's plan lets them own one more workspace, as
   * `canCreateMoreOrganizations` answers for the workspaces they own now. The
   * conversion adds one owned workspace (the fresh Personal one), exactly like
   * creating a Team workspace does, so the same rule decides both.
   */
  canOwnAnotherWorkspace: boolean;
};

/** Why a Personal workspace cannot become the Team workspace. */
export type WorkspaceUpgradeUnavailableReason =
  /** The user owns no Personal workspace (SCIM users, signup-disabled instances). */
  | "no-personal-workspace"
  /** The user owns more than one, so which one to convert would be a guess. */
  | "several-personal-workspaces"
  /** The plan does not allow the fresh Personal workspace the conversion adds. */
  | "workspace-limit-reached"
  /** No assets, so nothing is worth keeping: an empty Team workspace is the same. */
  | "personal-workspace-is-empty";

/** The planner's answer. */
export type WorkspaceUpgradePlan =
  | {
      kind: "convert";
      /** The Personal workspace that becomes the Team workspace. */
      personalWorkspaceId: string;
      /** Its assets, archived included, for the offer's copy. */
      assetCount: number;
      /**
       * Its currency, which the form starts from: asset values are stored as
       * plain numbers, so a different currency would relabel them.
       */
      currency: Currency;
    }
  | { kind: "unavailable"; reason: WorkspaceUpgradeUnavailableReason };

/** What the new-workspace page offers when the plan is `convert`. */
export type WorkspaceUpgradeOffer = {
  /** Assets in the Personal workspace, archived included. */
  assetCount: number;
  /** The Personal workspace's currency, preselected in the form. */
  currency: Currency;
  /**
   * Whether a Team workspace is locked when its plan ends. False when premium
   * features are off (self-hosted), where no workspace is ever locked for that.
   */
  locksWhenPlanEnds: boolean;
};

/**
 * Decides whether the user's Personal workspace can become their Team
 * workspace.
 *
 * Exactly one owned Personal workspace qualifies, and only when it holds at
 * least one asset and the plan allows the fresh Personal workspace the
 * conversion adds.
 *
 * @param snapshot - The user's owned workspaces and their workspace limit
 * @returns `convert` with the workspace to convert, or `unavailable` with why
 */
export function planWorkspaceUpgrade({
  ownedWorkspaces,
  canOwnAnotherWorkspace,
}: WorkspaceUpgradeSnapshot): WorkspaceUpgradePlan {
  const personalWorkspaces = ownedWorkspaces.filter(
    (workspace) => workspace.type === OrganizationType.PERSONAL
  );

  if (personalWorkspaces.length === 0) {
    return { kind: "unavailable", reason: "no-personal-workspace" };
  }
  if (personalWorkspaces.length > 1) {
    return { kind: "unavailable", reason: "several-personal-workspaces" };
  }
  if (!canOwnAnotherWorkspace) {
    return { kind: "unavailable", reason: "workspace-limit-reached" };
  }

  const [personal] = personalWorkspaces;
  if (personal.assetCount === 0) {
    return { kind: "unavailable", reason: "personal-workspace-is-empty" };
  }

  return {
    kind: "convert",
    personalWorkspaceId: personal.id,
    assetCount: personal.assetCount,
    currency: personal.currency,
  };
}
