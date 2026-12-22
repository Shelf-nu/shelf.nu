/**
 * `@shelf/permissions`, how far a membership reaches.
 *
 * `resolveRoleAccess` folds a membership's policy with the workspace's
 * visibility toggles and permission switches into one `RoleAccess` object. Servers compute it once per
 * request; clients receive the same object from the layout loader, so the UI
 * and the server read one answer.
 */
import type { BookingStatusName, RolePolicy } from "./policies";
import { ROLE_POLICIES, ROLES_BY_RANK } from "./policies";
import { resolveRole } from "./resolve-role";
import type { OrganizationRole } from "./roles";
import { ROLE_LABELS, ROLE_PLURAL_LABELS } from "./roles";
import type { WorkspaceGrantSettings } from "./workspace-grants";
import { pickWorkspaceGrants } from "./workspace-grants";

/** The workspace toggles that widen restricted roles' own-scopes. */
export type WorkspaceAccessSettings = {
  selfServiceCanSeeBookings: boolean;
  baseUserCanSeeBookings: boolean;
  selfServiceCanSeeCustody: boolean;
  baseUserCanSeeCustody: boolean;
};

/** A membership's resolved reach. */
export type RoleAccess = {
  /** The effective (highest-rank) role. */
  role: OrganizationRole;
  /** That role's policy, for fields used as-is. */
  policy: RolePolicy;
  bookings: { seeAll: boolean; writeAll: boolean };
  custody: { seeAll: boolean; assign: RolePolicy["custody"]["assign"] };
  audits: { seeAll: boolean };
  /** OWNER is anywhere in the membership. */
  ownsWorkspace: boolean;
  /**
   * The workspace's permission switches. Pass them as `workspace` to
   * `roleHasPermission` so a matrix check sees what the owner switched on.
   */
  workspaceGrants: WorkspaceGrantSettings;
};

/** The workspace's explicit check-out / check-in switches. */
export type ExplicitScanSettings = {
  requireExplicitCheckoutForAdmin: boolean;
  requireExplicitCheckoutForSelfService: boolean;
  requireExplicitCheckinForAdmin: boolean;
  requireExplicitCheckinForSelfService: boolean;
};

const CLOSED: readonly BookingStatusName[] = [
  "COMPLETE",
  "ARCHIVED",
  "CANCELLED",
];

/**
 * Whether the workspace toggle a role's policy names is switched on.
 *
 * @param policy - The role's policy
 * @param workspace - The workspace toggles
 * @param kind - Which pair: bookings or custody
 */
function toggleOn(
  policy: RolePolicy,
  workspace: WorkspaceAccessSettings,
  kind: "Bookings" | "Custody"
): boolean {
  if (policy.workspaceOverride === "selfService") {
    return workspace[`selfServiceCanSee${kind}`];
  }
  if (policy.workspaceOverride === "baseUser") {
    return workspace[`baseUserCanSee${kind}`];
  }
  return false;
}

/**
 * Whether OWNER is anywhere in a membership, the one sanctioned owner check.
 *
 * @param roles - Every role on the membership
 */
export function isWorkspaceOwner(
  roles: readonly string[] | undefined
): boolean {
  return (roles ?? []).includes("OWNER");
}

/**
 * Resolves a membership's reach.
 *
 * @param args.roles - Every role on the membership (unknown/empty -> BASE)
 * @param args.workspace - The workspace's visibility toggles and permission
 *   switches; a wider organization row is fine, only these fields are read
 * @returns The resolved access
 */
export function resolveRoleAccess({
  roles,
  workspace,
}: {
  roles: readonly string[] | undefined;
  workspace: WorkspaceAccessSettings & WorkspaceGrantSettings;
}): RoleAccess {
  const role = resolveRole(roles);
  const policy = ROLE_POLICIES[role];
  return {
    role,
    policy,
    bookings: {
      seeAll:
        policy.bookings.see === "all" ||
        toggleOn(policy, workspace, "Bookings"),
      writeAll: policy.bookings.write === "all",
    },
    custody: {
      seeAll:
        policy.custody.see === "all" || toggleOn(policy, workspace, "Custody"),
      assign: policy.custody.assign,
    },
    audits: { seeAll: policy.audits.scope === "all" },
    ownsWorkspace: isWorkspaceOwner(roles),
    workspaceGrants: pickWorkspaceGrants(workspace),
  };
}

/**
 * Roles whose policy satisfies a predicate, most privileged first. Use it to
 * build Prisma role filters (`roles: { hasSome: rolesWhere(...) }`) instead of
 * listing roles by hand.
 *
 * @param predicate - A question about a policy
 */
export function rolesWhere(
  predicate: (policy: RolePolicy) => boolean
): OrganizationRole[] {
  return ROLES_BY_RANK.filter((r) => predicate(ROLE_POLICIES[r]));
}

/**
 * Whether a member belongs to a role group, as a role mention reaches it: their
 * effective role (the highest-ranked one they hold) is that role. A member who
 * holds two roles is in the group of the higher one only.
 *
 * @param args.roles - The member's roles, as stored on their membership
 * @param args.role - The role group
 * @returns `true` when the member is in the group
 */
export function isInRoleGroup({
  roles,
  role,
}: {
  roles: readonly string[] | undefined;
  role: OrganizationRole;
}): boolean {
  return resolveRole(roles) === role;
}

/**
 * The roles the mention picker offers as role groups, in rank order (highest
 * first): every role whose policy has `notifications.offeredAsRoleGroup`.
 *
 * @returns The roles
 */
export function mentionableRoleGroups(): OrganizationRole[] {
  return rolesWhere((policy) => policy.notifications.offeredAsRoleGroup);
}

/**
 * Names, in lower-case plural and most privileged first, the roles whose
 * policy satisfies `predicate`: the group a sentence about who is notified or
 * who can be picked names. Both apps build that wording here, so it follows
 * the policy table when a role is added.
 *
 * @param predicate - Picks the roles from their policy, e.g.
 *   `(p) => p.notifications.problemReports`
 * @returns e.g. "owners, administrators and managers"; an empty string when no
 *   role matches
 */
export function describeRoleAudience(
  predicate: (policy: RolePolicy) => boolean
): string {
  const names = rolesWhere(predicate).map((role) =>
    ROLE_PLURAL_LABELS[role].toLowerCase()
  );
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Whether items may be ADDED to a booking in this status.
 *
 * @param args.access - The caller's access
 * @param args.bookingStatus - The booking's status
 */
export function canManageBookingItems({
  access,
  bookingStatus,
}: {
  access: RoleAccess;
  bookingStatus: BookingStatusName;
}): boolean {
  if (CLOSED.includes(bookingStatus)) return false;
  return (
    access.policy.bookings.manageItemsAfterDraft || bookingStatus === "DRAFT"
  );
}

/**
 * Whether items may be REMOVED from a booking in this status.
 *
 * @param args.access - The caller's access
 * @param args.bookingStatus - The booking's status
 */
export function canRemoveBookingItems({
  access,
  bookingStatus,
}: {
  access: RoleAccess;
  bookingStatus: BookingStatusName;
}): boolean {
  return access.policy.bookings.removableItemStatuses.includes(bookingStatus);
}

/**
 * The booking write rule: whether the caller may change this booking (edit
 * it, add or remove items, reserve, check out, cancel, ...).
 *
 * Someone else's DRAFT is refused for every role, as the lists hide it. Past
 * that, roles with `bookings.writeAll` write every booking. Everyone else
 * writes a booking they hold through the user custody link, or one they
 * created and can still see: the workspace lets their role see every booking
 * (`bookings.seeAll`), or they hold it through the team-member link. Writing
 * never reaches a booking the read rule hides, and neither the see-toggle nor
 * the team-member link alone grants writing someone else's booking.
 *
 * One function for every surface: the webapp's guards and the booking lock
 * re-check, the mobile endpoints, and the companion's affordances. A surface
 * that answers differently either offers an action that 403s or hides one the
 * server accepts.
 *
 * @param args.access - The caller's access
 * @param args.userId - The caller; missing while a client is still loading
 * @param args.booking - The booking's status, creator and both custody links
 *   (`custodianTeamMember` is `null` when no team member holds it)
 * @returns `true` when the caller may write this booking
 */
export function canWriteBooking({
  access,
  userId,
  booking,
}: {
  access: Pick<RoleAccess, "bookings">;
  userId: string | undefined;
  booking: {
    status: string;
    creatorId: string | null | undefined;
    custodianUserId: string | null | undefined;
    custodianTeamMember: { userId: string | null } | null;
  };
}): boolean {
  // An unknown caller is nobody's creator, so an absent id never matches one.
  if (booking.status === "DRAFT" && (!userId || booking.creatorId !== userId)) {
    return false;
  }
  if (access.bookings.writeAll) return true;
  if (!userId) return false;
  if (booking.custodianUserId === userId) return true;
  if (booking.creatorId !== userId) return false;
  // The creator, only while the read rule still shows them the booking.
  return (
    access.bookings.seeAll || booking.custodianTeamMember?.userId === userId
  );
}

/**
 * The partial-scan pages' rule (web check-out/check-in pages, mobile partial
 * check-in): the manage-items rule, or, for roles with `partialScanAsCustodian`,
 * a live booking the caller is the custodian of. Only the partial check-out
 * and check-in pages (web loader and action) and the mobile partial check-in
 * endpoint call this; the quick, overview and fulfil paths keep their own
 * guard instead.
 *
 * @param args.direction - checkout accepts RESERVED/ONGOING/OVERDUE, checkin ONGOING/OVERDUE
 */
export function canPartialCheckInOut({
  access,
  booking,
  userId,
  direction,
}: {
  access: RoleAccess;
  booking: { status: BookingStatusName; custodianUserId: string | null };
  userId: string;
  direction: "checkout" | "checkin";
}): boolean {
  const live: readonly BookingStatusName[] =
    direction === "checkout"
      ? ["RESERVED", "ONGOING", "OVERDUE"]
      : ["ONGOING", "OVERDUE"];
  if (
    access.policy.bookings.partialScanAsCustodian &&
    live.includes(booking.status) &&
    booking.custodianUserId === userId
  ) {
    return true;
  }
  return canManageBookingItems({ access, bookingStatus: booking.status });
}

/**
 * Whether the workspace requires the explicit (scan or select) flow for this caller.
 *
 * @param args.direction - which pair of switches to read
 */
export function isExplicitScanRequired({
  access,
  settings,
  direction,
}: {
  access: RoleAccess;
  settings: ExplicitScanSettings;
  direction: "checkout" | "checkin";
}): boolean {
  const which = access.policy.bookings.explicitScanSetting;
  if (which === "none") return false;
  const dir = direction === "checkout" ? "Checkout" : "Checkin";
  const who = which === "admin" ? "Admin" : "SelfService";
  return settings[`requireExplicit${dir}For${who}`];
}

/**
 * Whether changing a member's role moves their ownership columns
 * (assets, categories, tags, ...) to someone else.
 */
export function transfersOwnershipOnRoleChange({
  from,
  to,
}: {
  from: OrganizationRole;
  to: OrganizationRole;
}): boolean {
  return (
    ROLE_POLICIES[to].membership.ownershipTier <
    ROLE_POLICIES[from].membership.ownershipTier
  );
}

/**
 * Whether changing a member's role moves the bookings they created for other
 * registered custodians to someone else.
 */
export function transfersBookingsOnRoleChange({
  from,
  to,
}: {
  from: OrganizationRole;
  to: OrganizationRole;
}): boolean {
  return (
    ROLE_POLICIES[from].bookings.write === "all" &&
    ROLE_POLICIES[to].bookings.write === "own"
  );
}

/**
 * The role a human label names, for forms and CSV imports that submit labels.
 *
 * Case and surrounding spaces are ignored, because a label typed into a CSV
 * cell is rarely an exact copy of the one the app shows.
 *
 * @param label - e.g. "Self service", " self service ", "ADMINISTRATOR"
 * @returns The role, or `undefined` for an unknown label
 */
export function labelToRole(label: string): OrganizationRole | undefined {
  const wanted = label.trim().toLowerCase();
  return (Object.keys(ROLE_LABELS) as OrganizationRole[]).find(
    (r) => ROLE_LABELS[r].toLowerCase() === wanted
  );
}
