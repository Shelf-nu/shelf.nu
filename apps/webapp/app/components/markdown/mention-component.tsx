/**
 * A saved mention in a rendered comment: the "@Name" chip.
 *
 * The chip links to the person's team member page under the rule every
 * person link to that page follows (`TeamMemberBadge`, the custody card, the
 * dashboard custodians): only for a reader with `teamMemberProfile: read`,
 * and only for a current member. Anyone else, and a former member, sees the
 * same chip as plain text. The link looks like the author names in system
 * notes: the same page (`wrapUserLinkForNote`), opened in a new tab with the
 * new-tab icon, and the chip keeps its own colours.
 *
 * Rendered by the `mention` Markdoc tag (`markdoc.config.ts`) for a current
 * member only; the tag renders any other chip as plain text itself.
 *
 * @see {@link file://../../utils/markdoc.config.ts} the `mention` tag
 * @see {@link file://../user/team-member-badge.tsx} the same permission rule
 */
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { MENTION_CHIP_CLASS } from "~/utils/markdoc.config";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { Button } from "../shared/button";

/** Props the `mention` tag renders with. */
export type MentionComponentProps = {
  /** The mentioned user's id. */
  id: string;
  /** The name to show, without the "@". */
  name: string;
};

/**
 * The team member page a person links to, as the author names in system
 * notes link it.
 *
 * @param userId - The person's user id
 * @returns The in-app path
 */
export function teamMemberPagePath(userId: string): string {
  return `/settings/team/users/${userId}`;
}

/**
 * Renders a current member's saved mention chip, linked when the reader may
 * open the person's team member page.
 *
 * @param props - See {@link MentionComponentProps}
 */
export function MentionComponent({ id, name }: MentionComponentProps) {
  const roles = useOrganizationRoles();
  const canViewTeamMemberProfile = userHasPermission({
    roles,
    entity: PermissionEntity.teamMemberProfile,
    action: PermissionAction.read,
  });

  if (!canViewTeamMemberProfile) {
    return <span className={MENTION_CHIP_CLASS}>@{name}</span>;
  }

  // The chip is the link's text, unchanged; the button adds the new-tab icon.
  return (
    <Button variant="inherit" to={teamMemberPagePath(id)} target="_blank">
      <span className={MENTION_CHIP_CLASS}>@{name}</span>
    </Button>
  );
}
