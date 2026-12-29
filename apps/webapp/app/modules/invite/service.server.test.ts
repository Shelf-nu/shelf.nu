/**
 * Invite Service tests
 *
 * - Role validation at acceptance: creation-time guards cannot protect an
 *   invite that already exists, so an invite granting a non-invitable role is
 *   refused when it is accepted.
 * - SCIM-managed domains refuse invites.
 * - Only the workspace owner can grant an owner-only role (Administrator),
 *   checked before any read or write.
 * - Email letter case: invitee emails are stored lowercased, and every match
 *   against a stored email (invites, users, the signed-in user) ignores case,
 *   because stored rows can still hold capitals.
 * - A new invite supersedes every earlier pending invite to the same person,
 *   and reuses an earlier invite's team member only while it is unclaimed.
 * - Acceptance links the team member only while it is unclaimed or already
 *   the invitee's, and never accepts an invite that is no longer pending.
 *
 * @see {@link file://./service.server.ts}
 * @see {@link file://./helpers.ts}
 * @see {@link file://./roles.ts}
 */

import type { Invite } from "@prisma/client";
import { InviteStatuses, OrganizationRoles } from "@prisma/client";
import type { AppLoadContext } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { Logger } from "~/utils/logger";
import { caseInsensitiveEmailFilter, normalizeInviteEmail } from "./helpers";
import { MAX_IMPORT_USERS_ROWS } from "./import-users-preflight.server";
import {
  SSO_DOMAIN_CHECK_CONCURRENCY,
  bulkInviteUsers,
  checkUserAndInviteMatch,
  createInvite,
  updateInviteStatus,
} from "./service.server";
import { createTeamMember } from "../team-member/service.server";
import { createUserOrAttachOrg } from "../user/service.server";

// @vitest-environment node

const dbMock = vi.hoisted(() => ({
  invite: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    createManyAndReturn: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  user: { findFirst: vi.fn(), findMany: vi.fn() },
  teamMember: {
    update: vi.fn(),
    updateMany: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    createMany: vi.fn(),
  },
  booking: { updateMany: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
}));

// why: isolating the invite logic from the database
vi.mock("~/database/db.server", () => ({ db: dbMock }));

const { captureWorkspaceMilestone } = vi.hoisted(() => ({
  captureWorkspaceMilestone: vi.fn(),
}));
// why: the milestone claim has its own tests; these check who reports what
vi.mock("~/modules/workspace-milestone/service.server", () => ({
  captureWorkspaceMilestone,
}));

// why: acceptance creates the user and the org association — the write this
// test is asserting must NOT happen
vi.mock("../user/service.server", () => ({
  createUserOrAttachOrg: vi.fn(),
}));

// why: creating a team member is a database write; the tests assert whether
// it happens, not how
vi.mock("../team-member/service.server", () => ({
  createTeamMember: vi.fn(),
}));

// why: invites and acceptance send emails
vi.mock("~/emails/mail.server", () => ({ sendEmail: vi.fn() }));

// why: rendering the HTML email is unrelated to who the invite is for
vi.mock("~/emails/invite-template", () => ({
  invitationTemplateString: vi.fn().mockResolvedValue("<html></html>"),
}));

const ssoMock = vi.hoisted(() => ({
  checkDomainSSOStatus: vi.fn(),
  doesSSOUserExist: vi.fn(),
}));
// why: the SSO lookups are two database round trips against the auth schema.
// Stubbing them lets each case state a domain-ownership situation directly,
// which is the input the invite guard branches on.
vi.mock("~/utils/sso.server", () => ssoMock);

// why: a failed claim release is reported through Logger, which talks to
// Sentry; the tests assert the report without sending it.
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), log: vi.fn() },
}));

/**
 * Builds a PENDING invite row as `db.invite.findFirst` would return it.
 *
 * @param roles - The roles the invite grants
 * @param inviteeEmail - The stored invitee address
 * @param teamMemberUserId - The user already linked to the invite's team
 *   member, or null while it is unclaimed
 */
function pendingInvite(
  roles: OrganizationRoles[],
  inviteeEmail = "invitee@example.com",
  teamMemberUserId: string | null = null
) {
  return {
    id: "invite-1",
    inviteeEmail,
    organizationId: "org-1",
    teamMemberId: "tm-1",
    roles,
    status: InviteStatuses.PENDING,
    expiresAt: new Date(Date.now() + 86_400_000),
    createdAt: new Date("2026-01-01T00:00:00Z"),
    inviteeTeamMember: {
      id: "tm-1",
      name: "Invitee Person",
      organizationId: "org-1",
      userId: teamMemberUserId,
    },
  };
}

/** Accepts invite-1 with a password, as the accept-invite action does. */
const acceptInvite = () =>
  updateInviteStatus({
    id: "invite-1",
    status: InviteStatuses.ACCEPTED,
    password: "hunter2hunter2",
  });

/** Default mocks for an acceptance that links an unclaimed team member. */
function mockAcceptanceWrites() {
  dbMock.invite.update.mockResolvedValue({ id: "invite-1" });
  // The PENDING claim matches the one invite; the trailing invalidation of
  // other pending invites reports the same count, which nothing reads.
  dbMock.invite.updateMany.mockResolvedValue({ count: 1 });
  dbMock.teamMember.updateMany.mockResolvedValue({ count: 1 });
  dbMock.booking.updateMany.mockResolvedValue({ count: 0 });
  dbMock.$transaction.mockImplementation((callback) => callback(dbMock));
  vi.mocked(createUserOrAttachOrg).mockResolvedValue({
    id: "user-1",
  } as Awaited<ReturnType<typeof createUserOrAttachOrg>>);
}

describe("updateInviteStatus — stored role validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAcceptanceWrites();
  });

  it("refuses an invite that grants OWNER", async () => {
    // A row that could only have been written before the creation-time guards
    dbMock.invite.findFirst.mockResolvedValue(
      pendingInvite([OrganizationRoles.OWNER])
    );

    await expect(
      updateInviteStatus({
        id: "invite-1",
        status: InviteStatuses.ACCEPTED,
        password: "hunter2hunter2",
      })
    ).rejects.toThrow(/no longer be assigned/i);

    // The org association is the escalation — it must never be written
    expect(createUserOrAttachOrg).not.toHaveBeenCalled();
  });

  it("refuses an invite mixing OWNER with an allowed role", async () => {
    dbMock.invite.findFirst.mockResolvedValue(
      pendingInvite([OrganizationRoles.ADMIN, OrganizationRoles.OWNER])
    );

    await expect(
      updateInviteStatus({
        id: "invite-1",
        status: InviteStatuses.ACCEPTED,
        password: "hunter2hunter2",
      })
    ).rejects.toThrow(/no longer be assigned/i);

    expect(createUserOrAttachOrg).not.toHaveBeenCalled();
  });

  it("still accepts an invite for an invitable role", async () => {
    dbMock.invite.findFirst.mockResolvedValue(
      pendingInvite([OrganizationRoles.ADMIN])
    );

    await updateInviteStatus({
      id: "invite-1",
      status: InviteStatuses.ACCEPTED,
      password: "hunter2hunter2",
    });

    expect(createUserOrAttachOrg).toHaveBeenCalledWith(
      expect.objectContaining({ roles: [OrganizationRoles.ADMIN] })
    );
  });

  it("accepts an invite stored with capitals for the lowercase account", async () => {
    dbMock.invite.findFirst.mockResolvedValue(
      pendingInvite([OrganizationRoles.BASE], "First.Last@School.org")
    );

    await updateInviteStatus({
      id: "invite-1",
      status: InviteStatuses.ACCEPTED,
      password: "hunter2hunter2",
    });

    expect(createUserOrAttachOrg).toHaveBeenCalledWith(
      expect.objectContaining({ email: "first.last@school.org" })
    );
    // Other pending invites for the same person close, whatever their case
    expect(dbMock.invite.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          inviteeEmail: { in: ["first.last@school.org"], mode: "insensitive" },
        }),
      })
    );
  });
});

describe("updateInviteStatus: claiming the invite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAcceptanceWrites();
  });

  it("claims the invite with a conditional PENDING write before granting access", async () => {
    dbMock.invite.findFirst.mockResolvedValue(
      pendingInvite([OrganizationRoles.BASE])
    );

    await acceptInvite();

    expect(dbMock.invite.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: "invite-1",
        organizationId: "org-1",
        status: InviteStatuses.PENDING,
      },
      data: { status: InviteStatuses.ACCEPTED },
    });
    expect(dbMock.invite.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(createUserOrAttachOrg).mock.invocationCallOrder[0]
    );
  });

  it("refuses with 400 and grants nothing when a newer invite replaced it first", async () => {
    dbMock.invite.findFirst.mockResolvedValue(
      pendingInvite([OrganizationRoles.ADMIN])
    );
    // The invite was invalidated between the read and the claim.
    dbMock.invite.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(acceptInvite()).rejects.toMatchObject({
      status: 400,
      title: "Invite is no longer valid",
    });

    expect(createUserOrAttachOrg).not.toHaveBeenCalled();
    expect(dbMock.teamMember.updateMany).not.toHaveBeenCalled();
    expect(dbMock.invite.update).not.toHaveBeenCalled();
  });

  it("releases the claim when granting access fails", async () => {
    dbMock.invite.findFirst
      .mockResolvedValueOnce(pendingInvite([OrganizationRoles.BASE]))
      // The release finds no newer invite to the same person.
      .mockResolvedValueOnce(null);
    dbMock.teamMember.updateMany.mockResolvedValue({ count: 0 });

    await expect(acceptInvite()).rejects.toMatchObject({ status: 400 });

    expect(dbMock.invite.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: "invite-1",
        organizationId: "org-1",
        status: InviteStatuses.ACCEPTED,
      },
      data: { status: InviteStatuses.PENDING },
    });
    expect(dbMock.invite.update).not.toHaveBeenCalled();
  });

  it("releases the claim when recording the invitee fails", async () => {
    dbMock.invite.findFirst
      .mockResolvedValueOnce(pendingInvite([OrganizationRoles.BASE]))
      // The release finds no newer invite to the same person.
      .mockResolvedValueOnce(null);
    // The last write of the acceptance transaction fails.
    dbMock.invite.update.mockRejectedValueOnce(new Error("write failed"));

    await expect(acceptInvite()).rejects.toBeDefined();

    expect(dbMock.invite.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: "invite-1",
        organizationId: "org-1",
        status: InviteStatuses.ACCEPTED,
      },
      data: { status: InviteStatuses.PENDING },
    });
  });

  it("logs a failed release instead of hiding it", async () => {
    dbMock.invite.findFirst.mockResolvedValue(
      pendingInvite([OrganizationRoles.BASE])
    );
    dbMock.teamMember.updateMany.mockResolvedValue({ count: 0 });
    // The claim succeeds, then the release write fails.
    dbMock.invite.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error("pool timeout"));

    await expect(acceptInvite()).rejects.toMatchObject({ status: 400 });

    expect(Logger.error).toHaveBeenCalledTimes(1);
  });

  it("rejects and closes the other pending invites in one transaction", async () => {
    dbMock.invite.findFirst.mockResolvedValue(
      pendingInvite([OrganizationRoles.BASE])
    );

    await updateInviteStatus({
      id: "invite-1",
      status: InviteStatuses.REJECTED,
      password: "",
    });

    expect(dbMock.$transaction).toHaveBeenCalledTimes(1);
    expect(dbMock.invite.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: "invite-1",
        organizationId: "org-1",
        status: InviteStatuses.PENDING,
      },
      data: { status: InviteStatuses.REJECTED },
    });
    expect(dbMock.invite.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: { status: InviteStatuses.INVALIDATED },
      })
    );
    expect(createUserOrAttachOrg).not.toHaveBeenCalled();
  });

  it("locks the person's invites before deciding how to release the claim", async () => {
    dbMock.invite.findFirst
      .mockResolvedValueOnce(pendingInvite([OrganizationRoles.BASE]))
      .mockResolvedValueOnce(null);
    dbMock.teamMember.updateMany.mockResolvedValue({ count: 0 });

    await expect(acceptInvite()).rejects.toMatchObject({ status: 400 });

    const [strings] = dbMock.$queryRaw.mock.calls[0];
    expect(String(strings)).toMatch(/pg_advisory_xact_lock/);
    // The lock comes before the newer-invite lookup (the second findFirst).
    expect(dbMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      dbMock.invite.findFirst.mock.invocationCallOrder[1]
    );
  });

  it("closes a claimed invite instead of reopening it when a newer invite replaced it", async () => {
    dbMock.invite.findFirst
      .mockResolvedValueOnce(pendingInvite([OrganizationRoles.ADMIN]))
      // The release finds a newer invite to the same person.
      .mockResolvedValueOnce({ id: "invite-2" });
    dbMock.teamMember.updateMany.mockResolvedValue({ count: 0 });

    await expect(acceptInvite()).rejects.toMatchObject({ status: 400 });

    expect(dbMock.invite.findFirst).toHaveBeenLastCalledWith({
      where: {
        organizationId: "org-1",
        inviteeEmail: expect.anything(),
        id: { not: "invite-1" },
        createdAt: { gt: new Date("2026-01-01T00:00:00Z") },
      },
      select: { id: true },
    });
    expect(dbMock.invite.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: "invite-1",
        organizationId: "org-1",
        status: InviteStatuses.ACCEPTED,
      },
      data: { status: InviteStatuses.INVALIDATED },
    });
  });
});

describe("updateInviteStatus: linking the team member", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAcceptanceWrites();
  });

  it("links an unclaimed team member and its bookings to the new user", async () => {
    dbMock.invite.findFirst.mockResolvedValue(
      pendingInvite([OrganizationRoles.BASE])
    );

    await acceptInvite();

    expect(dbMock.teamMember.updateMany).toHaveBeenCalledWith({
      where: {
        id: "tm-1",
        organizationId: "org-1",
        OR: [{ userId: null }, { userId: "user-1" }],
      },
      data: { deletedAt: null, userId: "user-1" },
    });
    expect(dbMock.booking.updateMany).toHaveBeenCalledWith({
      where: { custodianTeamMemberId: "tm-1", organizationId: "org-1" },
      data: { custodianUserId: "user-1" },
    });
    expect(dbMock.invite.update).toHaveBeenCalledTimes(1);
  });

  it("accepts when the team member is already linked to the invitee's own account", async () => {
    dbMock.invite.findFirst.mockResolvedValue(
      pendingInvite([OrganizationRoles.BASE], "invitee@example.com", "user-1")
    );
    dbMock.user.findFirst.mockResolvedValue({ id: "user-1" });

    await acceptInvite();

    expect(dbMock.user.findFirst).toHaveBeenCalledWith({
      where: {
        id: "user-1",
        email: { in: ["invitee@example.com"], mode: "insensitive" },
      },
      select: { id: true },
    });
    expect(createUserOrAttachOrg).toHaveBeenCalledTimes(1);
    expect(dbMock.invite.update).toHaveBeenCalledTimes(1);
  });

  it("refuses with 400 before granting access when another user has claimed the team member", async () => {
    dbMock.invite.findFirst.mockResolvedValue(
      pendingInvite([OrganizationRoles.BASE], "invitee@example.com", "user-x")
    );
    // The linked user is not the invitee.
    dbMock.user.findFirst.mockResolvedValue(null);

    await expect(acceptInvite()).rejects.toMatchObject({
      status: 400,
      shouldBeCaptured: false,
      title: "Invite is no longer valid",
    });

    expect(createUserOrAttachOrg).not.toHaveBeenCalled();
    expect(dbMock.teamMember.updateMany).not.toHaveBeenCalled();
    expect(dbMock.invite.update).not.toHaveBeenCalled();
  });

  it("refuses with 400 when another acceptance claims the team member first", async () => {
    dbMock.invite.findFirst.mockResolvedValue(
      pendingInvite([OrganizationRoles.BASE])
    );
    // The conditional link matches nothing: the member was claimed meanwhile.
    dbMock.teamMember.updateMany.mockResolvedValue({ count: 0 });

    await expect(acceptInvite()).rejects.toMatchObject({
      status: 400,
      title: "Invite is no longer valid",
    });

    expect(dbMock.booking.updateMany).not.toHaveBeenCalled();
    expect(dbMock.invite.update).not.toHaveBeenCalled();
  });

  it.each([
    [InviteStatuses.ACCEPTED, "Invite already accepted"],
    [InviteStatuses.INVALIDATED, "Invite is invalidated"],
  ])("never accepts an invite that is %s", async (status, title) => {
    dbMock.invite.findFirst.mockResolvedValue({
      ...pendingInvite([OrganizationRoles.BASE]),
      status,
    });

    await expect(acceptInvite()).rejects.toMatchObject({ title });

    expect(createUserOrAttachOrg).not.toHaveBeenCalled();
    expect(dbMock.teamMember.updateMany).not.toHaveBeenCalled();
    expect(dbMock.invite.update).not.toHaveBeenCalled();
  });
});

describe("invite email helpers", () => {
  it("trims and lowercases an invitee email", () => {
    expect(normalizeInviteEmail("  First.Last@School.ORG ")).toBe(
      "first.last@school.org"
    );
  });

  it("matches with `in`, which Prisma compiles to an exact LOWER() comparison", () => {
    // `equals` + insensitive compiles to an unescaped ILIKE, where `_` in an
    // address would match any character.
    expect(caseInsensitiveEmailFilter(["First_Last@School.org"])).toEqual({
      in: ["first_last@school.org"],
      mode: "insensitive",
    });
    expect(caseInsensitiveEmailFilter("A@B.org")).toEqual({
      in: ["a@b.org"],
      mode: "insensitive",
    });
  });
});

describe(checkUserAndInviteMatch.name, () => {
  const context = {
    getSession: () => ({ userId: "user-1" }),
  } as unknown as AppLoadContext;
  const invite = { inviteeEmail: "First.Last@School.org" } as Invite;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lets the invited person in when only the letter case differs", async () => {
    dbMock.user.findFirst.mockResolvedValue({ email: "first.last@school.org" });

    await expect(
      checkUserAndInviteMatch({ context, invite })
    ).resolves.toBeUndefined();
  });

  it("still refuses a different signed-in person", async () => {
    dbMock.user.findFirst.mockResolvedValue({
      email: "someone.else@school.org",
    });

    await expect(
      checkUserAndInviteMatch({ context, invite })
    ).rejects.toMatchObject({ title: "Wrong user" });
  });

  it("refuses when the signed-in user cannot be found", async () => {
    dbMock.user.findFirst.mockResolvedValue(null);

    await expect(
      checkUserAndInviteMatch({ context, invite })
    ).rejects.toMatchObject({ title: "Wrong user" });
  });
});

/** Mocks the transaction createInvite writes the new invite in. */
function mockInviteTransaction() {
  dbMock.$transaction.mockImplementation((callback) => callback(dbMock));
  dbMock.invite.updateMany.mockResolvedValue({ count: 0 });
}

/** The where clause that closes every pending invite to person@school.org */
const supersedeWhere = {
  organizationId: "org-1",
  inviteeEmail: { in: ["person@school.org"], mode: "insensitive" },
  status: InviteStatuses.PENDING,
};

describe("createInvite: earlier invites of the same person", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ssoMock.checkDomainSSOStatus.mockResolvedValue({
      isConfiguredForSSO: false,
      linkedOrganizations: [],
    });
    dbMock.user.findFirst.mockResolvedValue(null);
    mockInviteTransaction();
    // The earlier invite's team member is still unclaimed unless a case says otherwise.
    dbMock.teamMember.findFirst.mockResolvedValue({ id: "tm-earlier" });
    vi.mocked(createTeamMember).mockResolvedValue({
      id: "tm-new",
    } as Awaited<ReturnType<typeof createTeamMember>>);
    dbMock.invite.create.mockImplementation(({ data }) =>
      Promise.resolve({
        id: "invite-new",
        inviteeEmail: data.inviteeEmail,
        organization: { name: "Workspace", customEmailFooter: null },
        inviter: { firstName: "Owner", lastName: "Person", displayName: null },
      })
    );
  });

  it("reuses the team member of an earlier invite stored with capitals", async () => {
    dbMock.invite.findFirst.mockResolvedValue({ teamMemberId: "tm-earlier" });

    await createInvite({
      organizationId: "org-1",
      inviteeEmail: "first.last@school.org",
      inviterId: "user-1",
      roles: [OrganizationRoles.BASE],
      teamMemberName: "first.last",
      userId: "user-1",
      actorOwnsWorkspace: true,
    });

    expect(dbMock.invite.findFirst).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        inviteeEmail: { in: ["first.last@school.org"], mode: "insensitive" },
      },
      orderBy: { createdAt: "asc" },
    });
    expect(createTeamMember).not.toHaveBeenCalled();
    expect(dbMock.invite.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          inviteeTeamMember: { connect: { id: "tm-earlier" } },
        }),
      })
    );
  });

  it("checks the reused team member is an unclaimed member of this workspace, deleted or not", async () => {
    dbMock.invite.findFirst.mockResolvedValue({ teamMemberId: "tm-earlier" });

    await createInvite({
      organizationId: "org-1",
      inviteeEmail: "first.last@school.org",
      inviterId: "user-1",
      roles: [OrganizationRoles.BASE],
      teamMemberName: "first.last",
      userId: "user-1",
      actorOwnsWorkspace: true,
    });

    // No deletedAt filter: acceptance restores a deleted team member.
    expect(dbMock.teamMember.findFirst).toHaveBeenCalledWith({
      where: { id: "tm-earlier", organizationId: "org-1", userId: null },
      select: { id: true },
    });
  });

  it("creates a fresh team member when the earlier one has been claimed or is gone", async () => {
    dbMock.invite.findFirst.mockResolvedValue({ teamMemberId: "tm-claimed" });
    // No row matches: the member belongs to a user now, or to another workspace.
    dbMock.teamMember.findFirst.mockResolvedValue(null);

    const invite = await createInvite({
      organizationId: "org-1",
      inviteeEmail: "first.last@school.org",
      inviterId: "user-1",
      roles: [OrganizationRoles.BASE],
      teamMemberName: "First Last",
      userId: "user-1",
      actorOwnsWorkspace: true,
    });

    expect(invite).not.toBeNull();
    expect(createTeamMember).toHaveBeenCalledWith({
      name: "First Last",
      organizationId: "org-1",
    });
    expect(dbMock.invite.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          inviteeTeamMember: { connect: { id: "tm-new" } },
        }),
      })
    );
  });

  it("invalidates every earlier pending invite to the person before creating the new one", async () => {
    dbMock.invite.findFirst.mockResolvedValue(null);

    await createInvite({
      organizationId: "org-1",
      inviteeEmail: "Person@School.org",
      inviterId: "user-1",
      roles: [OrganizationRoles.BASE],
      teamMemberName: "Person",
      userId: "user-1",
      actorOwnsWorkspace: true,
    });

    expect(dbMock.invite.updateMany).toHaveBeenCalledWith({
      where: supersedeWhere,
      data: { status: InviteStatuses.INVALIDATED },
    });
    expect(dbMock.invite.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      dbMock.invite.create.mock.invocationCallOrder[0]
    );
  });

  it("stores the email lowercased", async () => {
    dbMock.invite.findFirst.mockResolvedValue(null);

    await createInvite({
      organizationId: "org-1",
      inviteeEmail: " First.Last@School.org ",
      inviterId: "user-1",
      roles: [OrganizationRoles.BASE],
      teamMemberName: "First.Last",
      userId: "user-1",
      actorOwnsWorkspace: true,
    });

    expect(createTeamMember).toHaveBeenCalledTimes(1);
    expect(dbMock.invite.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          inviteeEmail: "first.last@school.org",
        }),
      })
    );
  });
});

describe("createInvite: linking an existing team member", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ssoMock.checkDomainSSOStatus.mockResolvedValue({
      isConfiguredForSSO: false,
      linkedOrganizations: [],
    });
    dbMock.user.findFirst.mockResolvedValue(null);
    dbMock.invite.findFirst.mockResolvedValue(null);
    mockInviteTransaction();
    dbMock.invite.create.mockImplementation(({ data }) =>
      Promise.resolve({
        id: "invite-new",
        inviteeEmail: data.inviteeEmail,
        organization: { name: "Workspace", customEmailFooter: null },
        inviter: { firstName: "Owner", lastName: "Person", displayName: null },
      })
    );
  });

  /** A createInvite payload that links the given team member. */
  const linkPayload = (teamMemberId: string) => ({
    organizationId: "org-1",
    inviteeEmail: "person@school.org",
    inviterId: "user-1",
    roles: [OrganizationRoles.BASE],
    teamMemberName: "Person",
    teamMemberId,
    userId: "user-1",
    actorOwnsWorkspace: true,
  });

  it("looks the team member up as a live, unclaimed member of the workspace", async () => {
    dbMock.teamMember.findFirst.mockResolvedValue({ id: "tm-own" });

    await createInvite(linkPayload("tm-own"));

    expect(dbMock.teamMember.findFirst).toHaveBeenCalledWith({
      where: {
        id: "tm-own",
        organizationId: "org-1",
        deletedAt: null,
        userId: null,
      },
      select: { id: true },
    });
    expect(dbMock.invite.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          inviteeTeamMember: { connect: { id: "tm-own" } },
        }),
      })
    );
  });

  it("refuses with 400 and writes no invite when the team member is not a live, unclaimed member of the workspace", async () => {
    // No row matches the workspace-scoped lookup: another workspace's member,
    // a deleted one, or one already linked to a user.
    dbMock.teamMember.findFirst.mockResolvedValue(null);

    await expect(
      createInvite(linkPayload("tm-other-org"))
    ).rejects.toMatchObject({ status: 400, shouldBeCaptured: false });

    expect(dbMock.invite.create).not.toHaveBeenCalled();
  });

  it("locks the workspace and address before superseding earlier invites", async () => {
    dbMock.teamMember.findFirst.mockResolvedValue({ id: "tm-own" });
    dbMock.invite.findFirst.mockResolvedValue(null);

    await createInvite(linkPayload("tm-own"));

    expect(dbMock.$queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = dbMock.$queryRaw.mock.calls[0];
    expect(String(strings)).toMatch(/pg_advisory_xact_lock/);
    expect(values).toEqual(["org-1", expect.any(String)]);
    // The lock is taken before the earlier invites are closed.
    expect(dbMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      dbMock.invite.updateMany.mock.invocationCallOrder[0]
    );
  });

  it("supersedes an earlier pending invite for the same team member", async () => {
    dbMock.teamMember.findFirst.mockResolvedValue({ id: "tm-own" });
    dbMock.invite.findFirst.mockResolvedValue({ teamMemberId: "tm-own" });

    await createInvite(linkPayload("tm-own"));

    expect(dbMock.invite.updateMany).toHaveBeenCalledWith({
      where: supersedeWhere,
      data: { status: InviteStatuses.INVALIDATED },
    });
    expect(dbMock.invite.create).toHaveBeenCalledTimes(1);
  });

  it("supersedes a live invite linked to a different team member", async () => {
    dbMock.teamMember.findFirst.mockResolvedValue({ id: "tm-own" });
    dbMock.invite.findFirst.mockResolvedValue({ teamMemberId: "tm-other" });

    await createInvite(linkPayload("tm-own"));

    expect(dbMock.invite.updateMany).toHaveBeenCalledWith({
      where: supersedeWhere,
      data: { status: InviteStatuses.INVALIDATED },
    });
    expect(dbMock.invite.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          inviteeTeamMember: { connect: { id: "tm-own" } },
        }),
      })
    );
  });
});

describe("bulkInviteUsers", () => {
  type BulkUsers = Parameters<typeof bulkInviteUsers>[0]["users"];

  /** Builds CSV rows the way the import route hands them over */
  const rows = (...emails: string[]) =>
    emails.map((email) => ({ email, role: "BASE" })) as BulkUsers;

  /** The rows the bulk insert wrote, as `{ inviteeEmail, teamMemberId }` */
  const createdInvites = () =>
    (dbMock.invite.createManyAndReturn.mock.calls[0]?.[0]?.data ?? []).map(
      (invite: { inviteeEmail: string; teamMemberId: string }) => ({
        inviteeEmail: invite.inviteeEmail,
        teamMemberId: invite.teamMemberId,
      })
    );

  /** The team members the bulk insert created, as `{ id, name }` */
  const createdTeamMembers = () =>
    (dbMock.teamMember.createMany.mock.calls[0]?.[0]?.data ?? []).map(
      (member: { id: string; name: string }) => ({
        id: member.id,
        name: member.name,
      })
    );

  /** Runs the import for `org-1` as `user-1`. */
  const importRows = (users: BulkUsers) =>
    bulkInviteUsers({
      users,
      userId: "user-1",
      organizationId: "org-1",
      actorOwnsWorkspace: true,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    ssoMock.checkDomainSSOStatus.mockResolvedValue({
      isConfiguredForSSO: false,
      linkedOrganizations: [],
    });
    dbMock.teamMember.findMany.mockResolvedValue([]);
    dbMock.user.findMany.mockResolvedValue([]);
    dbMock.invite.findMany.mockResolvedValue([]);
    dbMock.$transaction.mockImplementation((callback) => callback(dbMock));
    dbMock.teamMember.createMany.mockResolvedValue({ count: 0 });
    // No invites returned means no emails are scheduled after the test ends.
    dbMock.invite.createManyAndReturn.mockResolvedValue([]);
  });

  describe("validates the whole file before writing", () => {
    it("refuses a file with an address that is not an email, and writes nothing", async () => {
      const refused = importRows(
        rows("new.person@school.org", "Evan Williams")
      );

      await expect(refused).rejects.toMatchObject({
        status: 400,
        shouldBeCaptured: false,
        additionalData: expect.objectContaining({
          totalErrors: 1,
          rowErrors: [
            {
              row: 3,
              title: "Invalid email",
              message: '"Evan Williams" is not a valid email address.',
            },
          ],
        }),
      });
      expect(dbMock.$transaction).not.toHaveBeenCalled();
    });

    it("refuses a row granting OWNER, and invites no one from the file", async () => {
      // The role column flows into `Invite.roles`, and permissions resolve
      // from the roles an accepted invite grants, so an unvalidated OWNER is a
      // full privilege escalation (detail.dev D032).
      const refused = importRows([
        { email: "fine@example.com", role: "ADMIN" },
        { email: "attacker@example.com", role: "OWNER" },
      ] as BulkUsers);

      await expect(refused).rejects.toMatchObject({
        status: 400,
        additionalData: expect.objectContaining({
          rowErrors: [
            expect.objectContaining({ row: 3, title: "Invalid role" }),
          ],
        }),
      });
      expect(dbMock.invite.createManyAndReturn).not.toHaveBeenCalled();
    });

    it("refuses a team member id that is not in this workspace", async () => {
      // The workspace-scoped lookup finds nothing for an id from another
      // workspace, which is what makes it unknown here.
      const refused = importRows([
        { email: "a@school.org", role: "BASE", teamMemberId: "tm-other-org" },
      ] as BulkUsers);

      await expect(refused).rejects.toMatchObject({
        status: 400,
        additionalData: expect.objectContaining({
          rowErrors: [
            expect.objectContaining({ title: "Unknown team member" }),
          ],
        }),
      });
      expect(dbMock.teamMember.findMany).toHaveBeenCalledWith({
        where: { id: { in: ["tm-other-org"] }, organizationId: "org-1" },
        select: { id: true, userId: true },
      });
      expect(dbMock.$transaction).not.toHaveBeenCalled();
    });

    it("refuses an address listed twice with different capitals", async () => {
      await expect(
        importRows(rows("First.Last@School.org", "first.last@school.org"))
      ).rejects.toMatchObject({
        status: 400,
        additionalData: expect.objectContaining({
          rowErrors: [
            expect.objectContaining({ row: 3, title: "Duplicate email" }),
          ],
        }),
      });
      expect(dbMock.$transaction).not.toHaveBeenCalled();
    });

    it("refuses a file over the row cap before reading anything", async () => {
      const users = Array.from(
        { length: MAX_IMPORT_USERS_ROWS + 1 },
        (_, i) => ({ email: `user${i}@domain${i}.com`, role: "BASE" })
      ) as BulkUsers;

      await expect(importRows(users)).rejects.toMatchObject({
        status: 400,
        additionalData: expect.objectContaining({
          rowErrors: [
            expect.objectContaining({ row: 0, title: "File too large" }),
          ],
        }),
      });
      expect(dbMock.teamMember.findMany).not.toHaveBeenCalled();
      expect(ssoMock.checkDomainSSOStatus).not.toHaveBeenCalled();
    });

    it("runs the per-domain SSO checks a few at a time", async () => {
      let running = 0;
      let peak = 0;
      // why: each check holds a database connection; the stub records how
      // many are in flight at once.
      ssoMock.checkDomainSSOStatus.mockImplementation(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 1));
        running -= 1;
        return { isConfiguredForSSO: false, linkedOrganizations: [] };
      });

      await importRows(
        rows(...Array.from({ length: 12 }, (_, i) => `a@domain${i}.com`))
      );

      expect(ssoMock.checkDomainSSOStatus).toHaveBeenCalledTimes(12);
      expect(peak).toBeLessThanOrEqual(SSO_DOMAIN_CHECK_CONCURRENCY);
    });

    it("checks SSO once per domain, not once per row", async () => {
      await importRows(rows("a@school.org", "b@school.org", "c@other.org"));

      expect(ssoMock.checkDomainSSOStatus).toHaveBeenCalledTimes(2);
      expect(ssoMock.doesSSOUserExist).not.toHaveBeenCalled();
    });

    it("refuses Pure SSO addresses with no SSO account, from one lookup", async () => {
      ssoMock.checkDomainSSOStatus.mockResolvedValue({
        isConfiguredForSSO: true,
        linkedOrganizations: [],
        ssoProviderId: "provider-1",
      });
      // Only b@acme.com has signed in through SSO before.
      dbMock.user.findMany.mockImplementation(
        (args: { where: { sso?: boolean } }) =>
          Promise.resolve(args.where.sso ? [{ email: "B@acme.com" }] : [])
      );

      await expect(
        importRows(rows("a@acme.com", "b@acme.com"))
      ).rejects.toMatchObject({
        additionalData: expect.objectContaining({
          rowErrors: [expect.objectContaining({ row: 2, title: "SSO" })],
        }),
      });
    });
  });

  describe("creates a team member per new invitee", () => {
    it("creates team members only for rows that do not name one", async () => {
      dbMock.teamMember.findMany.mockResolvedValue([
        { id: "tm-existing", userId: null },
      ]);

      await importRows([
        {
          email: "linked@school.org",
          role: "BASE",
          teamMemberId: "tm-existing",
        },
        { email: "new.person@school.org", role: "BASE" },
      ] as BulkUsers);

      const members = createdTeamMembers();
      expect(members).toEqual([{ id: expect.any(String), name: "new.person" }]);
      expect(createdInvites()).toEqual([
        { inviteeEmail: "linked@school.org", teamMemberId: "tm-existing" },
        { inviteeEmail: "new.person@school.org", teamMemberId: members[0].id },
      ]);
    });

    it("gives two invitees with the same name their own team members", async () => {
      // Both addresses start with "john", so the name cannot tell them apart.
      await importRows(rows("john@a.com", "john@b.com"));

      const members = createdTeamMembers();
      expect(members).toHaveLength(2);
      expect(members[0].id).not.toBe(members[1].id);
      expect(createdInvites()).toEqual([
        { inviteeEmail: "john@a.com", teamMemberId: members[0].id },
        { inviteeEmail: "john@b.com", teamMemberId: members[1].id },
      ]);
    });
  });

  it("keeps the name as typed for the new team member", async () => {
    await importRows(rows("First.Last@School.org"));

    expect(createdInvites()).toEqual([
      {
        inviteeEmail: "first.last@school.org",
        teamMemberId: createdTeamMembers()[0].id,
      },
    ]);
    // The team member keeps the address as typed; it seeds the first name.
    expect(createdTeamMembers()).toEqual([
      { id: expect.any(String), name: "First.Last" },
    ]);
  });

  it("skips a row for a member whose stored email has other capitals", async () => {
    dbMock.user.findMany.mockResolvedValue([{ email: "Member@School.org" }]);

    const result = await importRows(
      rows("member@school.org", "New.Person@School.org")
    );

    expect(dbMock.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          email: {
            in: ["member@school.org", "new.person@school.org"],
            mode: "insensitive",
          },
        }),
      })
    );
    expect(result.skippedUsers.map((user) => user.email)).toEqual([
      "member@school.org",
    ]);
    expect(createdInvites()).toEqual([
      {
        inviteeEmail: "new.person@school.org",
        teamMemberId: createdTeamMembers()[0].id,
      },
    ]);
  });

  it("still invites a new person when another has two pending invites", async () => {
    // One person, two pending rows that differ only by case
    dbMock.invite.findMany.mockResolvedValue([
      { inviteeEmail: "Pending@School.org" },
      { inviteeEmail: "pending@school.org" },
    ]);

    const result = await importRows(
      rows("pending@school.org", "new.person@school.org")
    );

    expect(result.skippedUsers.map((user) => user.email)).toEqual([
      "pending@school.org",
    ]);
    expect(createdInvites()).toEqual([
      {
        inviteeEmail: "new.person@school.org",
        teamMemberId: createdTeamMembers()[0].id,
      },
    ]);
  });
});

describe("createInvite — SCIM-managed domains", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** The minimum payload `createInvite` needs to reach its SSO guard. */
  function invitePayload(organizationId: string) {
    return {
      organizationId,
      inviteeEmail: "jane@acme.com",
      inviterId: "user-1",
      roles: [OrganizationRoles.BASE],
      teamMemberName: "Jane",
      userId: "user-1",
      actorOwnsWorkspace: true,
    };
  }

  it("refuses an invite into an organization that co-owns the domain", async () => {
    // Two organizations claim acme.com and the invite targets the second.
    // Reading a single owner answers for org-acme-eu, leaves org-acme-us
    // looking like Pure SSO, and the invite goes through — the governance
    // bypass this guard exists to close.
    ssoMock.checkDomainSSOStatus.mockResolvedValue({
      isConfiguredForSSO: true,
      linkedOrganizations: [{ id: "org-acme-eu" }, { id: "org-acme-us" }],
      ssoProviderId: "provider-1",
    });

    await expect(createInvite(invitePayload("org-acme-us"))).rejects.toThrow(
      "This email domain uses SCIM SSO for this workspace"
    );

    // Refused on ownership alone — whether the invitee happens to have an SSO
    // account is the Pure SSO question, and must not be reached.
    expect(ssoMock.doesSSOUserExist).not.toHaveBeenCalled();
    expect(dbMock.invite.updateMany).not.toHaveBeenCalled();
  });

  it("still applies the Pure SSO rule when no organization owns the domain", async () => {
    // Federated but unclaimed: the invitee must already have signed in.
    ssoMock.checkDomainSSOStatus.mockResolvedValue({
      isConfiguredForSSO: true,
      linkedOrganizations: [],
      ssoProviderId: "provider-1",
    });
    ssoMock.doesSSOUserExist.mockResolvedValue(false);

    await expect(createInvite(invitePayload("org-other"))).rejects.toThrow(
      "The user needs to sign up via SSO"
    );
  });
});

describe("createInvite / bulkInviteUsers: an Administrator inviting an Administrator", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ssoMock.checkDomainSSOStatus.mockResolvedValue({
      isConfiguredForSSO: false,
      linkedOrganizations: [],
    });
    dbMock.teamMember.findMany.mockResolvedValue([]);
    dbMock.user.findMany.mockResolvedValue([]);
    dbMock.invite.findMany.mockResolvedValue([]);
    dbMock.$transaction.mockImplementation((callback) => callback(dbMock));
    dbMock.teamMember.createMany.mockResolvedValue({ count: 0 });
    // No invites returned means no emails are scheduled after the test ends.
    dbMock.invite.createManyAndReturn.mockResolvedValue([]);
  });

  /** The roles the bulk insert wrote, keyed by invitee email */
  const writtenRoles = () =>
    Object.fromEntries(
      (dbMock.invite.createManyAndReturn.mock.calls[0]?.[0]?.data ?? []).map(
        (invite: { inviteeEmail: string; roles: string[] }) => [
          invite.inviteeEmail,
          invite.roles,
        ]
      )
    );

  it("createInvite lets an ADMIN grant ADMIN", async () => {
    dbMock.user.findFirst.mockResolvedValue(null);
    dbMock.invite.findFirst.mockResolvedValue(null);
    vi.mocked(createTeamMember).mockResolvedValue({
      id: "tm-new",
    } as Awaited<ReturnType<typeof createTeamMember>>);
    dbMock.invite.create.mockResolvedValue({
      id: "invite-new",
      inviteeEmail: "new@school.org",
      organization: { name: "Workspace", customEmailFooter: null },
      inviter: { firstName: "Admin", lastName: "Person", displayName: null },
    });

    await createInvite({
      organizationId: "org-1",
      inviteeEmail: "new@school.org",
      inviterId: "admin-1",
      roles: [OrganizationRoles.ADMIN],
      teamMemberName: "new",
      userId: "admin-1",
      actorOwnsWorkspace: false,
    });

    expect(dbMock.invite.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ roles: [OrganizationRoles.ADMIN] }),
      })
    );
    // Analytics gets the workspace and a count, never the invitee's address.
    expect(captureWorkspaceMilestone).toHaveBeenCalledExactlyOnceWith({
      userId: "admin-1",
      event: "first_invite_created",
      properties: { organizationId: "org-1", invites: 1 },
    });
  });

  it("bulkInviteUsers lets an ADMIN import ADMIN rows, including the role's label", async () => {
    dbMock.invite.createManyAndReturn.mockImplementation(({ data }) =>
      Promise.resolve(
        data.map((invite: { inviteeEmail: string }, index: number) => ({
          id: `invite-${index}`,
          inviteeEmail: invite.inviteeEmail,
          organization: { name: "Workspace", customEmailFooter: null },
          inviter: {
            firstName: "Admin",
            lastName: "Person",
            displayName: null,
          },
        }))
      )
    );
    await bulkInviteUsers({
      users: [
        { email: "a@school.org", role: "BASE" },
        { email: "b@school.org", role: "ADMIN" },
        { email: "c@school.org", role: " administrator " },
      ] as Parameters<typeof bulkInviteUsers>[0]["users"],
      userId: "admin-1",
      organizationId: "org-1",
      actorOwnsWorkspace: false,
    });

    expect(writtenRoles()).toEqual({
      "a@school.org": [OrganizationRoles.BASE],
      "b@school.org": [OrganizationRoles.ADMIN],
      "c@school.org": [OrganizationRoles.ADMIN],
    });
    expect(captureWorkspaceMilestone).toHaveBeenCalledExactlyOnceWith({
      userId: "admin-1",
      event: "first_invite_created",
      properties: { organizationId: "org-1", invites: 3 },
    });
  });
});
