/**
 * Workspace upgrade planner: which buyers may turn their Personal workspace
 * into their Team workspace, and why the others may not.
 *
 * @see {@link file://./workspace-upgrade.ts}
 */

import { OrganizationType, Currency } from "@prisma/client";
import { describe, expect, it } from "vitest";

import type {
  WorkspaceUpgradePlan,
  WorkspaceUpgradeSnapshot,
} from "./workspace-upgrade";
import { planWorkspaceUpgrade } from "./workspace-upgrade";

const personal = (id: string, assetCount: number) => ({
  id,
  type: OrganizationType.PERSONAL,
  currency: Currency.EUR,
  assetCount,
});
const team = (id: string, assetCount: number) => ({
  id,
  type: OrganizationType.TEAM,
  currency: Currency.USD,
  assetCount,
});

const cases: {
  name: string;
  snapshot: WorkspaceUpgradeSnapshot;
  plan: WorkspaceUpgradePlan;
}[] = [
  {
    name: "converts the one Personal workspace that holds assets",
    snapshot: {
      ownedWorkspaces: [personal("org-personal", 12)],
      canOwnAnotherWorkspace: true,
    },
    plan: {
      kind: "convert",
      personalWorkspaceId: "org-personal",
      assetCount: 12,
      currency: Currency.EUR,
    },
  },
  {
    name: "converts the Personal workspace beside a Team one when the plan has room",
    snapshot: {
      ownedWorkspaces: [team("org-team", 40), personal("org-personal", 3)],
      canOwnAnotherWorkspace: true,
    },
    plan: {
      kind: "convert",
      personalWorkspaceId: "org-personal",
      assetCount: 3,
      currency: Currency.EUR,
    },
  },
  {
    name: "refuses a user who owns no workspace at all",
    snapshot: { ownedWorkspaces: [], canOwnAnotherWorkspace: true },
    plan: { kind: "unavailable", reason: "no-personal-workspace" },
  },
  {
    name: "refuses a user who owns only Team workspaces",
    snapshot: {
      ownedWorkspaces: [team("org-team", 40)],
      canOwnAnotherWorkspace: true,
    },
    plan: { kind: "unavailable", reason: "no-personal-workspace" },
  },
  {
    name: "refuses to guess between two Personal workspaces",
    snapshot: {
      ownedWorkspaces: [personal("org-a", 5), personal("org-b", 7)],
      canOwnAnotherWorkspace: true,
    },
    plan: { kind: "unavailable", reason: "several-personal-workspaces" },
  },
  {
    name: "refuses a user who already owns a Team workspace at the plan's limit",
    snapshot: {
      ownedWorkspaces: [personal("org-personal", 12), team("org-team", 40)],
      canOwnAnotherWorkspace: false,
    },
    plan: { kind: "unavailable", reason: "workspace-limit-reached" },
  },
  {
    name: "does not offer an empty Personal workspace",
    snapshot: {
      ownedWorkspaces: [personal("org-personal", 0)],
      canOwnAnotherWorkspace: true,
    },
    plan: { kind: "unavailable", reason: "personal-workspace-is-empty" },
  },
];

describe("planWorkspaceUpgrade", () => {
  it.each(cases)("$name", ({ snapshot, plan }) => {
    expect(planWorkspaceUpgrade(snapshot)).toEqual(plan);
  });
});
