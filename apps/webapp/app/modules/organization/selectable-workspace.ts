/**
 * Selectable workspace rule
 *
 * Which of a member's workspaces they may have selected. Membership alone is
 * not enough: a person who signs in through SSO never works in their personal
 * workspace, even though they keep their membership of it.
 *
 * Every place that selects or resolves a workspace asks this one rule, so a
 * workspace a person can switch to is always one the workspace context keeps.
 *
 * @see {@link file://./context.server.ts} resolves the selected workspace
 * @see {@link file://./../../routes/api+/user.change-current-organization.ts} the workspace picker
 * @see {@link file://./../../../server/workspace-switch.ts} the switch from a link
 */
import type { OrganizationType } from "@prisma/client";

/**
 * Whether a member may have this workspace selected.
 *
 * @param args.isSsoUser - Whether the member signs in through SSO
 * @param args.organizationType - The workspace's type
 * @returns `false` for an SSO user's personal workspace, `true` otherwise
 */
export function isSelectableWorkspace({
  isSsoUser,
  organizationType,
}: {
  isSsoUser: boolean;
  organizationType: OrganizationType;
}): boolean {
  return !(isSsoUser && organizationType === "PERSONAL");
}
