/**
 * Mention eligibility
 *
 * The rules deciding who can be mentioned in a comment and which of those
 * people a given author is offered, as pure functions over data the caller
 * loaded. The picker, the check on submitted ids and the re-check before a
 * notification is delivered all call these, so they cannot disagree.
 *
 * Five questions, kept apart:
 * - {@link canReadBookingActivity}: may this member read a booking's activity
 *   log? The gate the log's own loader applies, and the one every place that
 *   shows a booking comment or a notice about one must use.
 * - {@link canBeMentioned}: may this member be told about a comment on this
 *   record? They must be able to read its activity, must not be the author,
 *   and must pass the record's own mention rule. A mention never grants
 *   access.
 * - {@link canMention}: may this author write a comment on the record at all?
 *   An author who may not is offered nobody.
 * - {@link mentionPickerScope}: may this author see the member list? The
 *   picker shows names, so it follows the workspace switch that opens the
 *   member list to restricted roles (`access.custody.seeAll`).
 * - {@link canMentionRoles}: may this author mention a role group? Only the
 *   roles whose policy has `notifications.mentionRoleGroups`, and
 *   {@link listRoleGroupUserIds} says who a role mention then reaches.
 *
 * Every role question is asked of `@shelf/permissions` (the matrix and the
 * role policies). Nothing here names a role.
 *
 * Each kind of record has one entry in {@link MENTION_RULES}, with its read
 * gate, its mention rule and its comment gate. Booking comments are the only
 * kind with an entry; a new kind adds a variant to {@link MentionRecord} and
 * the compiler then asks for its rules.
 *
 * @see {@link file://./service.server.ts} loads the data and applies these
 * @see {@link file://./../../utils/booking-authorization.server.ts} `canSeeBooking`
 */
import { isOthersDraft } from "~/modules/booking/draft-visibility";
import { canSeeBooking } from "~/utils/booking-authorization.server";
import type { BookingCustodyLinks } from "~/utils/booking-authorization.server";
import {
  PermissionAction,
  PermissionEntity,
  roleHasPermission,
} from "~/utils/permissions/permission.data";
import {
  isInRoleGroup,
  mentionableRoleGroups,
  resolveRoleAccess,
} from "~/utils/permissions/role-access";
import type {
  BookingStatusName,
  OrganizationRole,
  RoleAccess,
  WorkspaceAccessSettings,
  WorkspaceGrantSettings,
} from "~/utils/permissions/role-access";

/** The workspace switches the rules read. A whole organization row is fine. */
export type MentionWorkspace = WorkspaceAccessSettings & WorkspaceGrantSettings;

/**
 * A current member of the workspace with an account: one `UserOrganization`
 * row. Team members without an account and pending invitees have no such row,
 * so they can never be passed in, and never be mentioned.
 */
export type MentionMember = {
  userId: string;
  /** Every role on the membership. */
  roles: readonly string[];
};

/** A booking, as far as the mention rules read it. */
export type BookingMentionRecord = {
  kind: "booking";
  status: BookingStatusName;
  creatorId: string;
} & BookingCustodyLinks;

/** The record a comment is on. One variant per kind of record. */
export type MentionRecord = BookingMentionRecord;

/** What a rule is asked about: one member and one record. */
type MentionRuleArgs<Record extends MentionRecord> = {
  member: MentionMember;
  access: RoleAccess;
  record: Record;
  workspace: MentionWorkspace;
};

/** One kind of record's answers. */
type MentionRule<Record extends MentionRecord> = {
  /** May this member read the record's activity log? */
  mayRead: (args: MentionRuleArgs<Record>) => boolean;
  /**
   * What mentioning adds on top of {@link MentionRule.mayRead}: a member who
   * may read the activity is still not offered when this says no.
   */
  mayBeMentioned: (args: MentionRuleArgs<Record>) => boolean;
  /** May this member write a comment on the record, and so mention at all? */
  mayComment: (args: MentionRuleArgs<Record>) => boolean;
};

/**
 * Reading a booking's activity log: the gate the log's own loader applies,
 * `bookingNote: read` and `canSeeBooking`.
 */
const bookingMayRead: MentionRule<BookingMentionRecord>["mayRead"] = ({
  member,
  access,
  record,
  workspace,
}) =>
  roleHasPermission({
    roles: member.roles,
    entity: PermissionEntity.bookingNote,
    action: PermissionAction.read,
    workspace,
  }) && canSeeBooking({ access, booking: record, userId: member.userId });

/**
 * Being mentioned on a booking, on top of reading its activity: a draft is
 * mentionable only by its creator, the same single-row rule `canSeeBooking`
 * applies through {@link isOthersDraft}. A mention never reaches further than
 * read access, so no separate draft rule can drift from it.
 */
const bookingMayBeMentioned: MentionRule<BookingMentionRecord>["mayBeMentioned"] =
  ({ member, record }) =>
    !isOthersDraft({ booking: record, userId: member.userId });

/**
 * Writing a booking comment: the gate the comment action itself applies,
 * `bookingNote: create` and `canSeeBooking`.
 */
const bookingMayComment: MentionRule<BookingMentionRecord>["mayComment"] = ({
  member,
  access,
  record,
  workspace,
}) =>
  roleHasPermission({
    roles: member.roles,
    entity: PermissionEntity.bookingNote,
    action: PermissionAction.create,
    workspace,
  }) && canSeeBooking({ access, booking: record, userId: member.userId });

/** The rules for each kind of record. */
const MENTION_RULES: {
  [Kind in MentionRecord["kind"]]: MentionRule<
    Extract<MentionRecord, { kind: Kind }>
  >;
} = {
  booking: {
    mayRead: bookingMayRead,
    mayBeMentioned: bookingMayBeMentioned,
    mayComment: bookingMayComment,
  },
};

/** A kind of record that has a mention rule. */
export type MentionRecordKind = MentionRecord["kind"];

/**
 * Whether a kind of record has a mention rule. Mentions may only be written
 * for a kind that does: a row for any other kind could never pass the check
 * made before delivery.
 *
 * @param kind - A record kind, such as `booking` or `asset`
 * @returns `true` when {@link MENTION_RULES} has a rule for it
 */
export function hasMentionRule(kind: string): kind is MentionRecordKind {
  return Object.hasOwn(MENTION_RULES, kind);
}

/**
 * Whether a member may read a booking's activity log: `bookingNote: read` and
 * `canSeeBooking`, the gate the log's own loader applies. Anything that shows
 * a booking comment or a notice about one asks this rather than repeating the
 * two checks, so every surface agrees on who may read it.
 *
 * @param args.member - A current member with an account
 * @param args.record - The booking
 * @param args.workspace - The workspace's switches
 * @returns Whether the member may read the booking's activity
 */
export function canReadBookingActivity({
  member,
  record,
  workspace,
}: {
  member: MentionMember;
  record: BookingMentionRecord;
  workspace: MentionWorkspace;
}): boolean {
  const access = resolveRoleAccess({ roles: member.roles, workspace });
  return MENTION_RULES.booking.mayRead({ member, access, record, workspace });
}

/**
 * Whether a member can be mentioned in a comment on a record: they may read
 * its activity (for a booking, {@link canReadBookingActivity}), they are not
 * the comment's author, and the record's own mention rule allows it (for a
 * booking, the draft rule).
 *
 * @param args.member - A current member with an account
 * @param args.authorUserId - Who writes, or wrote, the comment
 * @param args.record - The record the comment is on
 * @param args.workspace - The workspace's switches
 * @returns Whether the member may be told about the comment
 */
export function canBeMentioned({
  member,
  authorUserId,
  record,
  workspace,
}: {
  member: MentionMember;
  authorUserId: string;
  record: MentionRecord;
  workspace: MentionWorkspace;
}): boolean {
  if (member.userId === authorUserId) return false;

  const access = resolveRoleAccess({ roles: member.roles, workspace });
  const rules = MENTION_RULES[record.kind];
  const args = { member, access, record, workspace };
  return rules.mayRead(args) && rules.mayBeMentioned(args);
}

/**
 * Whether a member may mention anyone on a record at all: they must be able to
 * write a comment there, by the gate the comment action applies. Asked here so
 * no caller has to remember it before offering or accepting mentions.
 *
 * @param args.author - The member who writes the comment
 * @param args.record - The record the comment is on
 * @param args.workspace - The workspace's switches
 * @returns Whether the member may write a comment on the record
 */
export function canMention({
  author,
  record,
  workspace,
}: {
  author: MentionMember;
  record: MentionRecord;
  workspace: MentionWorkspace;
}): boolean {
  const access = resolveRoleAccess({ roles: author.roles, workspace });
  return MENTION_RULES[record.kind].mayComment({
    member: author,
    access,
    record,
    workspace,
  });
}

/**
 * How much of the member list an author's picker may show.
 * - `everyone`: every member who can be mentioned.
 * - `commentAuthors`: only people who already commented on the record, so the
 *   author can answer whoever wrote to them without seeing the member list.
 */
export type MentionPickerScope = "everyone" | "commentAuthors";

/**
 * Which names an author's picker may show.
 *
 * @param authorAccess - The author's access in the workspace
 * @returns `everyone` when the author may see the member list, else
 *   `commentAuthors`
 */
export function mentionPickerScope(
  authorAccess: RoleAccess
): MentionPickerScope {
  return authorAccess.custody.seeAll ? "everyone" : "commentAuthors";
}

/**
 * The people an author's picker offers on a record: the members who can be
 * mentioned there, narrowed to the record's comment authors when the author
 * may not see the member list.
 *
 * @param args.author - The author's membership
 * @param args.members - The workspace's current members with an account
 * @param args.record - The record the comment is on
 * @param args.workspace - The workspace's switches
 * @param args.commentAuthorIds - Users who wrote a comment on the record
 * @returns The user ids the picker offers, in the order of `members`. Empty
 *   when the author may not write a comment on the record
 */
export function listMentionableUserIds({
  author,
  members,
  record,
  workspace,
  commentAuthorIds,
}: {
  author: MentionMember;
  members: readonly MentionMember[];
  record: MentionRecord;
  workspace: MentionWorkspace;
  commentAuthorIds: Iterable<string>;
}): string[] {
  if (!canMention({ author, record, workspace })) return [];

  const scope = mentionPickerScope(
    resolveRoleAccess({ roles: author.roles, workspace })
  );
  const commentAuthors = new Set(commentAuthorIds);

  return members
    .filter(
      (member) =>
        canBeMentioned({
          member,
          authorUserId: author.userId,
          record,
          workspace,
        }) &&
        (scope === "everyone" || commentAuthors.has(member.userId))
    )
    .map((member) => member.userId);
}

/**
 * Whether an author may mention role groups on a record: they may comment
 * there ({@link canMention}) and their role's policy allows role mentions
 * (`notifications.mentionRoleGroups`: owners, administrators and managers).
 *
 * @param args.author - The author's membership
 * @param args.record - The record the comment is on
 * @param args.workspace - The workspace's switches
 * @returns Whether the author may mention a role here
 */
export function canMentionRoles({
  author,
  record,
  workspace,
}: {
  author: MentionMember;
  record: MentionRecord;
  workspace: MentionWorkspace;
}): boolean {
  if (!canMention({ author, record, workspace })) return false;
  return resolveRoleAccess({ roles: author.roles, workspace }).policy
    .notifications.mentionRoleGroups;
}

/**
 * The people a role mention reaches on a record: every member whose
 * effective role is that role ({@link isInRoleGroup}) and who can be mentioned
 * there by the normal rule ({@link canBeMentioned}: may read the record's
 * activity, the draft rule, not the author).
 *
 * @param args.role - The role mentioned
 * @param args.authorUserId - Who wrote the comment
 * @param args.members - Current members with an account; only those holding
 *   the role are kept, so the caller may pass a pre-filtered list
 * @param args.record - The record the comment is on
 * @param args.workspace - The workspace's switches
 * @returns The user ids the role reaches, possibly none, in the order of
 *   `members`
 */
export function listRoleGroupUserIds({
  role,
  authorUserId,
  members,
  record,
  workspace,
}: {
  role: OrganizationRole;
  authorUserId: string;
  members: readonly MentionMember[];
  record: MentionRecord;
  workspace: MentionWorkspace;
}): string[] {
  return members
    .filter(
      (member) =>
        isInRoleGroup({ roles: member.roles, role }) &&
        canBeMentioned({ member, authorUserId, record, workspace })
    )
    .map((member) => member.userId);
}

/**
 * The roles an author's picker offers on a record: none when the author may
 * not mention roles ({@link canMentionRoles}); else each role group
 * `@shelf/permissions` offers (`mentionableRoleGroups`, never the owner) that
 * reaches at least one person here, in rank order. A chip that would notify
 * nobody is never on offer.
 *
 * @param args.author - The author's membership
 * @param args.members - The workspace's current members with an account
 * @param args.record - The record the comment is on
 * @param args.workspace - The workspace's switches
 * @returns The roles offered
 */
export function listOfferedRoleGroups({
  author,
  members,
  record,
  workspace,
}: {
  author: MentionMember;
  members: readonly MentionMember[];
  record: MentionRecord;
  workspace: MentionWorkspace;
}): OrganizationRole[] {
  if (!canMentionRoles({ author, record, workspace })) return [];
  return mentionableRoleGroups().filter(
    (role) =>
      listRoleGroupUserIds({
        role,
        authorUserId: author.userId,
        members,
        record,
        workspace,
      }).length > 0
  );
}

/**
 * Keeps the submitted ids the author's picker would have offered. An id typed
 * by hand passes only if it is in that set; anything else is dropped and
 * mentions nobody.
 *
 * @param args.submittedUserIds - The ids a request named, untrusted
 * @param args.pickerUserIds - What {@link listMentionableUserIds} returned
 *   for this author and record
 * @returns The distinct submitted ids that are in the picker set, in
 *   submitted order
 */
export function filterSubmittedMentions({
  submittedUserIds,
  pickerUserIds,
}: {
  submittedUserIds: readonly unknown[];
  pickerUserIds: Iterable<string>;
}): string[] {
  const offered = new Set(pickerUserIds);
  const kept = new Set<string>();
  for (const id of submittedUserIds) {
    if (typeof id === "string" && offered.has(id)) kept.add(id);
  }
  return [...kept];
}
