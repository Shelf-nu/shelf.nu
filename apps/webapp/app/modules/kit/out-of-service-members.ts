/**
 * Kit Members Out of Service
 *
 * A kit has no out-of-service state of its own: it shows a red "Has
 * out-of-service asset" chip when one of its members is out of service, and
 * names the members. This module is the one select every kit surface adds to
 * its member query for that, and the one reading that turns members into the
 * list `KitStatusBadge` takes. Client-safe.
 *
 * Archived members are left out: they are already left out of the kit's
 * custody and bookings, so an archived broken member must not mark the kit.
 *
 * @see {@link file://../../components/kits/kit-status-badge.tsx}
 */
import type { Prisma } from "@prisma/client";

/** What `KitStatusBadge` names: one out-of-service member. */
export type KitOutOfServiceMember = { id: string; title: string };

/** The member columns {@link outOfServiceKitMembers} reads. */
export const KIT_MEMBER_OUT_OF_SERVICE_SELECT = {
  id: true,
  title: true,
  archivedAt: true,
  outOfServiceAt: true,
} satisfies Prisma.AssetSelect;

/** A member asset as {@link KIT_MEMBER_OUT_OF_SERVICE_SELECT} returns it. */
export type KitMemberOutOfServiceRow = {
  id: string;
  title: string;
  archivedAt: Date | string | null;
  outOfServiceAt: Date | string | null;
};

/**
 * The kit's members that are out of service and not archived, in the order
 * given.
 *
 * Typed with every column required, so a member query that does not select
 * them fails to build at the call site.
 *
 * @param members - The kit's member assets
 * @returns `{ id, title }` of each out-of-service member, empty when none
 */
export function outOfServiceKitMembers(
  members: readonly KitMemberOutOfServiceRow[]
): KitOutOfServiceMember[] {
  return members
    .filter((member) => !member.archivedAt && Boolean(member.outOfServiceAt))
    .map(({ id, title }) => ({ id, title }));
}
