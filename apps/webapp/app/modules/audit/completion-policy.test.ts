/**
 * Who may complete an audit: every role against the number of assignees, and
 * the names the Complete Audit dialog may list as having no recorded scan.
 *
 * @see {@link file://./completion-policy.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { accessFor } from "@helpers/role-access";

import {
  assigneesWithoutRecordedScans,
  canCompleteAudit,
  SHARED_AUDIT_COMPLETION_MESSAGE,
  SHARED_AUDIT_PICKER_SENTENCE,
} from "./completion-policy";

/** `canCompleteAudit` for a member holding `role`, through the policy table. */
function mayComplete(role: OrganizationRoles, assigneeCount: number) {
  return canCompleteAudit({
    canManageOthers: accessFor([role]).policy.audits.manageOthers,
    assigneeCount,
  });
}

describe("canCompleteAudit", () => {
  it.each([
    OrganizationRoles.OWNER,
    OrganizationRoles.ADMIN,
    OrganizationRoles.MANAGER,
  ])("%s completes an audit with any number of assignees", (role) => {
    expect([0, 1, 2, 7].map((count) => mayComplete(role, count))).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });

  it.each([OrganizationRoles.SELF_SERVICE, OrganizationRoles.BASE])(
    "%s completes an audit only while it has fewer than two assignees",
    (role) => {
      expect([0, 1, 2, 7].map((count) => mayComplete(role, count))).toEqual([
        true,
        true,
        false,
        false,
      ]);
    }
  );

  it("names the roles that complete a shared audit", () => {
    expect(SHARED_AUDIT_COMPLETION_MESSAGE).toBe(
      "This audit has more than one assignee, so only owners, administrators and managers can complete it."
    );
    expect(SHARED_AUDIT_PICKER_SENTENCE).toBe(
      "With more than one assignee, only owners, administrators and managers can complete the audit."
    );
  });
});

describe("assigneesWithoutRecordedScans", () => {
  const user = (id: string, firstName: string | null) => ({
    userId: id,
    user: {
      firstName,
      lastName: firstName ? "Test" : null,
      displayName: null,
      email: `${id}@example.com`,
    },
  });
  const assignments = [user("u1", "Ann"), user("u2", "Bo"), user("u3", null)];

  it("lists the assignees no scan is recorded for, by email when unnamed", () => {
    expect(assigneesWithoutRecordedScans(assignments, ["u1", null])).toEqual([
      "Bo Test",
      "u3@example.com",
    ]);
  });

  it("lists nobody on an audit with a single assignee", () => {
    expect(assigneesWithoutRecordedScans([user("u1", "Ann")], [])).toEqual([]);
  });
});
