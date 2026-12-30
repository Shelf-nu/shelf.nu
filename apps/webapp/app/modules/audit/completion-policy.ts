/**
 * Who may complete an audit.
 *
 * Completing ends the audit for everyone on it and cannot be undone. An audit
 * with two or more assignees is therefore completed only by a role that
 * manages other people's audits. With one assignee or none there is nobody
 * else to end it for, so being allowed to act on the audit
 * (`requireAuditAssignee`) is enough.
 *
 * Client-safe, so the server refusal and the pages read the same rule and the
 * same sentence.
 *
 * @see {@link file://./service.server.ts} assertMayCompleteAudit, the server refusal
 */
import { describeRoleAudience } from "~/utils/permissions/role-audience";
import type { UserNameFields } from "~/utils/user";
import { resolveUserDisplayName } from "~/utils/user";

/** Who completes a shared audit, "owners, administrators and managers". */
const SHARED_AUDIT_COMPLETERS = describeRoleAudience(
  (policy) => policy.audits.manageOthers
);

/** Says who completes a shared audit: the server's refusal and the pages. */
export const SHARED_AUDIT_COMPLETION_MESSAGE = `This audit has more than one assignee, so only ${SHARED_AUDIT_COMPLETERS} can complete it.`;

/** Says, where assignees are picked, what choosing a second one changes. */
export const SHARED_AUDIT_PICKER_SENTENCE = `With more than one assignee, only ${SHARED_AUDIT_COMPLETERS} can complete the audit.`;

/** Whether an audit is shared: completing it ends it for someone else too. */
export function isSharedAudit(assigneeCount: number): boolean {
  return assigneeCount > 1;
}

/**
 * Whether someone who may act on an audit may also complete it.
 *
 * @param args.assigneeCount - How many people the audit is assigned to
 * @param args.canManageOthers - The caller's `access.policy.audits.manageOthers`
 */
export function canCompleteAudit({
  assigneeCount,
  canManageOthers,
}: {
  assigneeCount: number;
  canManageOthers: boolean;
}): boolean {
  return canManageOthers || !isSharedAudit(assigneeCount);
}

/**
 * Names the assignees of a shared audit no scan is recorded for. That does not
 * prove they scanned nothing: an audit records only the first scan of each
 * asset, so wherever these names are shown the text has to say so.
 *
 * @param assignments - The audit's assignments with their users
 * @param scannedByIds - Users the audit's scans are recorded for
 * @returns The names, in assignment order; empty with fewer than two assignees
 */
export function assigneesWithoutRecordedScans(
  assignments: {
    userId: string;
    user: UserNameFields & { email: string };
  }[],
  scannedByIds: (string | null)[]
): string[] {
  if (!isSharedAudit(assignments.length)) return [];
  return assignments
    .filter(({ userId }) => !scannedByIds.includes(userId))
    .map(({ user }) => resolveUserDisplayName(user) || user.email);
}
