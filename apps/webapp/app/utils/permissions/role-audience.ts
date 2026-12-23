/**
 * Role Audience Wording
 *
 * The plain-English groups that UI copy names ("owners, administrators and
 * managers"), built from the policy table by `describeRoleAudience` in
 * `@shelf/permissions`, so a sentence about who is notified or who can be
 * picked follows the table instead of a hand-written list that drifts when a
 * role is added. The companion app builds the same phrases with the same
 * function.
 *
 * @see {@link file://./role-access.ts}
 * @see {@link file://../../../../../packages/permissions/src/access.ts}
 */
import { describeRoleAudience } from "./role-access";

export { describeRoleAudience };

/** Who hears a new reservation, e.g. "owners, administrators and managers". */
export const RESERVATION_AUDIENCE = describeRoleAudience(
  (policy) => policy.notifications.orgBookingBroadcasts
);

/** Who is emailed when a member reports a problem with an asset. */
export const PROBLEM_REPORT_AUDIENCE = describeRoleAudience(
  (policy) => policy.notifications.problemReports
);

/** Who a booking notification picker offers. */
export const PICKABLE_RECIPIENT_AUDIENCE = describeRoleAudience(
  (policy) => policy.notifications.selectableAsRecipient
);

/** Who may run any audit, assigned to them or not. */
const AUDIT_ANY_PERFORMER_AUDIENCE = describeRoleAudience(
  (policy) => policy.audits.scope === "all"
);

/**
 * The sentence the audit dialogs show above the assignee picker, e.g. "Owners,
 * administrators and managers can perform any audit."
 */
export const AUDIT_ANY_PERFORMER_SENTENCE = `${AUDIT_ANY_PERFORMER_AUDIENCE.charAt(
  0
).toUpperCase()}${AUDIT_ANY_PERFORMER_AUDIENCE.slice(
  1
)} can perform any audit.`;
