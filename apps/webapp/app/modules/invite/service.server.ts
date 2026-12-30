/**
 * Invite Service
 *
 * Creates workspace invites (single and CSV import), accepts or rejects them,
 * checks that the signed-in user is the invitee, and lists pending invites
 * for the team settings page.
 *
 * Invitee emails are stored lowercased, and every match against a stored
 * email ignores letter case, because stored rows can still hold capitals.
 *
 * Only the newest invite to a person in a workspace is live: creating one
 * invalidates the earlier pending ones. Acceptance links the invite's team
 * member only while no other user has claimed it.
 *
 * @see {@link file://./helpers.ts}
 * @see {@link file://./../../routes/_auth+/accept-invite.$inviteId.tsx}
 * @see {@link file://./../../routes/api+/settings.import-users.ts}
 */
import type {
  Invite,
  Organization,
  Prisma,
  TeamMember,
  User,
} from "@prisma/client";
import { InviteStatuses } from "@prisma/client";
import jwt from "jsonwebtoken";
import type { AppLoadContext, LoaderFunctionArgs } from "react-router";
import { db } from "~/database/db.server";
import { invitationTemplateString } from "~/emails/invite-template";
import { sendEmail } from "~/emails/mail.server";
import { captureWorkspaceMilestone } from "~/modules/workspace-milestone/service.server";
import { INVITE_EXPIRY_TTL_DAYS } from "~/utils/constants";
import { updateCookieWithPerPage } from "~/utils/cookies.server";
import type { DetectedFormatPrefs } from "~/utils/date-format";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { INVITE_TOKEN_SECRET } from "~/utils/env";
import type { ErrorLabel } from "~/utils/error";
import { ShelfError, isLikeShelfError } from "~/utils/error";
import { getCurrentSearchParams } from "~/utils/http.server";
import { id } from "~/utils/id/id.server";
import type { ImportPreflightResult } from "~/utils/import-row-errors";
import { getParamsValues } from "~/utils/list";
import { Logger } from "~/utils/logger";
import { validEmail } from "~/utils/misc";
import { ROLE_LABELS, resolveRole } from "~/utils/permissions/role-access";
import { assertCanAssignRoles } from "~/utils/permissions/role-assignment.server";
import { checkDomainSSOStatus, doesSSOUserExist } from "~/utils/sso.server";
import {
  caseInsensitiveEmailFilter,
  generateRandomCode,
  inviteEmailText,
  normalizeInviteEmail,
  splitName,
} from "./helpers";
import {
  type ImportUserCsvRow,
  MAX_IMPORT_USERS_ROWS,
  validateImportUserRows,
} from "./import-users-preflight.server";
import { processInvitationMessage } from "./message-validator.server";
import type { InvitableRole } from "./roles";
import { isInvitableRole, parseInvitableRole } from "./roles";
import { createTeamMember } from "../team-member/service.server";
import { createUserOrAttachOrg } from "../user/service.server";

const label: ErrorLabel = "Invite";

const INVITE_EMAIL_BATCH_SIZE = 20;
const INVITE_EMAIL_BATCH_DELAY_MS = 1_000;
const INVITE_EMAIL_SPACING_MS = Math.ceil(
  INVITE_EMAIL_BATCH_DELAY_MS / INVITE_EMAIL_BATCH_SIZE
);

/**
 * How many email domains a bulk import checks against SSO at once. Each check
 * holds a database connection, so an unbounded fan-out over a file with many
 * domains would starve the pool for every other request.
 */
export const SSO_DOMAIN_CHECK_CONCURRENCY = 5;

/** Why an address on a domain this workspace manages through SCIM is refused. */
const SCIM_MANAGED_DOMAIN_MESSAGE =
  "This email domain uses SCIM SSO for this workspace. Users are managed automatically through your identity provider.";

/** Why an address on a Pure SSO domain, with no SSO account yet, is refused. */
const PURE_SSO_DOMAIN_MESSAGE =
  "This email domain uses SSO authentication. The user needs to sign up via SSO to get access to the organization.";

/**
 * The bulk counterpart of {@link validateInvite}: which of `emails` SSO
 * refuses, and why, applying the same rules.
 *
 * Costs one SSO status check per distinct email DOMAIN, not per address (an
 * import is usually one or two domains), and one query for every address on a
 * Pure SSO domain together, rather than one per address.
 *
 * @param args.emails - Normalized, valid addresses to check
 * @param args.organizationId - The workspace the invites are for
 * @returns Normalized address to refusal message, for refused addresses only
 */
async function resolveSsoInviteRefusals({
  emails,
  organizationId,
}: {
  emails: string[];
  organizationId: string;
}): Promise<Map<string, string>> {
  const refusals = new Map<string, string>();

  const emailsByDomain = new Map<string, string[]>();
  for (const email of emails) {
    const domain = email.split("@")[1];
    if (!domain) continue;
    const domainEmails = emailsByDomain.get(domain) ?? [];
    domainEmails.push(email);
    emailsByDomain.set(domain, domainEmails);
  }

  const pureSsoEmails: string[] = [];
  const checkDomain = async (domainEmails: string[]) => {
    // Any address on the domain answers for all of them.
    const domainStatus = await checkDomainSSOStatus(domainEmails[0]);
    if (!domainStatus.isConfiguredForSSO) return;

    // Tested against every owner: a domain can be claimed by several
    // organizations, and matching only one exempts the rest from the rule.
    if (
      domainStatus.linkedOrganizations.some((org) => org.id === organizationId)
    ) {
      for (const email of domainEmails) {
        refusals.set(email, SCIM_MANAGED_DOMAIN_MESSAGE);
      }
      return;
    }

    pureSsoEmails.push(...domainEmails);
  };

  // A few domains at a time: each check holds a database connection, and a
  // file can name hundreds of domains.
  const domainGroups = [...emailsByDomain.values()];
  for (
    let start = 0;
    start < domainGroups.length;
    start += SSO_DOMAIN_CHECK_CONCURRENCY
  ) {
    await Promise.all(
      domainGroups
        .slice(start, start + SSO_DOMAIN_CHECK_CONCURRENCY)
        .map(checkDomain)
    );
  }

  if (pureSsoEmails.length > 0) {
    const ssoUsers = await db.user.findMany({
      where: { email: caseInsensitiveEmailFilter(pureSsoEmails), sso: true },
      select: { email: true },
    });
    const withSsoAccount = new Set(
      ssoUsers.map((user) => normalizeInviteEmail(user.email))
    );
    for (const email of pureSsoEmails) {
      if (!withSsoAccount.has(email)) {
        refusals.set(email, PURE_SSO_DOMAIN_MESSAGE);
      }
    }
  }

  return refusals;
}

/**
 * Validates invite based on SSO configuration, considering target organization
 * @param email - Email of the user being invited
 * @param organizationId - ID of the organization the user is being invited to
 * @throws ShelfError with appropriate message if invite is not allowed
 */
async function validateInvite(
  email: string,
  organizationId: string
): Promise<void> {
  const domainStatus = await checkDomainSSOStatus(email);

  // Case 1: Domain not configured for SSO - allow normal invite
  if (!domainStatus.isConfiguredForSSO) {
    return;
  }

  // Case 2: the target organization claims this domain, so its membership is
  // the IdP's to decide. Tested against every owner, not one of them — a
  // domain can be claimed by several organizations, and matching only one
  // exempts the rest from the rule.
  if (
    domainStatus.linkedOrganizations.some((org) => org.id === organizationId)
  ) {
    throw new ShelfError({
      cause: null,
      message: SCIM_MANAGED_DOMAIN_MESSAGE,
      label: "Invite",
      status: 400,
      shouldBeCaptured: false,
    });
  }

  // Case 3: Domain configured for SSO but not linked to THIS org (Pure SSO)
  if (domainStatus.isConfiguredForSSO) {
    const ssoUserExists = await doesSSOUserExist(email);
    if (!ssoUserExists) {
      throw new ShelfError({
        cause: null,
        message: PURE_SSO_DOMAIN_MESSAGE,
        label: "Invite",
        status: 400,
        shouldBeCaptured: false,
      });
    }
  }
}

//can be used in ui when user enters email so that we can tell invitee is already invited
export async function getExistingActiveInvite({
  organizationId,
  inviteeEmail,
}: Pick<Invite, "inviteeEmail" | "organizationId">) {
  try {
    return await db.invite.findFirst({
      where: {
        organizationId,
        inviteeEmail: caseInsensitiveEmailFilter(inviteeEmail),
        OR: [
          //invite is either not rejected or not expired
          {
            status: { notIn: ["REJECTED"] }, //should we allow reinvite if user rejects?
          },
          { expiresAt: { gt: new Date() } },
        ],
      },
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        "Something went wrong with fetching existing invite. Please try again or contact support.",
      additionalData: { organizationId, inviteeEmail },
      label,
    });
  }
}

export async function createInvite(
  payload: Pick<
    Invite,
    "inviterId" | "inviteeEmail" | "organizationId" | "roles"
  > & {
    teamMemberName: TeamMember["name"];
    teamMemberId?: Invite["teamMemberId"];
    userId: string;
    extraMessage?: string | null;
    /**
     * `access.ownsWorkspace` of the inviter; only the owner may grant an
     * owner-only role.
     */
    actorOwnsWorkspace: boolean;
  }
) {
  let {
    organizationId,
    inviteeEmail,
    inviterId,
    roles,
    teamMemberName,
    teamMemberId,
    userId,
    extraMessage,
    actorOwnsWorkspace,
  } = payload;

  inviteeEmail = normalizeInviteEmail(inviteeEmail);

  try {
    // Authorize the actor before any read or write.
    assertCanAssignRoles({ actorOwnsWorkspace, roles, organizationId });

    // Add SSO validation before proceeding with invite
    await validateInvite(inviteeEmail, organizationId);

    // Validate and sanitize invitation message
    const messageResult = processInvitationMessage(extraMessage);
    if (!messageResult.success) {
      throw new ShelfError({
        cause: null,
        message: messageResult.error || "The invitation message is invalid",
        additionalData: { userId, organizationId },
        label: "Invite",
        shouldBeCaptured: false,
      });
    }
    const sanitizedMessage = messageResult.message;

    const existingUser = await db.user.findFirst({
      where: {
        email: caseInsensitiveEmailFilter(inviteeEmail),
        userOrganizations: {
          some: { organizationId },
        },
      },
      select: { id: true },
    });

    if (existingUser) {
      //if email is already part of organization, we dont allow new invite
      sendNotification({
        title: `Cannot invite user ${inviteeEmail}`,
        message:
          "There is a user with same email already part of the organization",
        icon: { name: "x", variant: "error" },
        senderId: userId,
      });

      return null;
    }

    if (!teamMemberId) {
      /**
       * The oldest earlier invite decides the team member, so a person who was
       * invited more than once keeps the record that holds their history.
       */
      const previousInvite = await db.invite.findFirst({
        where: {
          organizationId,
          inviteeEmail: caseInsensitiveEmailFilter(inviteeEmail),
        },
        orderBy: { createdAt: "asc" },
      });

      /**
       * The earlier invite's team member is reused only while it is still an
       * unclaimed member of this workspace. A deleted member qualifies, because
       * acceptance restores it. A member that a user has claimed since then
       * belongs to that user, so the invite gets a fresh team member instead.
       */
      const reusableTeamMember = previousInvite?.teamMemberId
        ? await db.teamMember.findFirst({
            where: {
              id: previousInvite.teamMemberId,
              organizationId,
              userId: null,
            },
            select: { id: true },
          })
        : null;

      if (reusableTeamMember) {
        teamMemberId = reusableTeamMember.id;
      } else {
        const member = await createTeamMember({
          name: teamMemberName,
          organizationId,
        });

        teamMemberId = member.id;
      }
    } else {
      /**
       * The invite is linked to the given team member, so it must be a live,
       * unclaimed team member of this workspace: the same rule the CSV import
       * applies to its team member ids.
       */
      const teamMember = await db.teamMember.findFirst({
        where: {
          id: teamMemberId,
          organizationId,
          deletedAt: null,
          userId: null,
        },
        select: { id: true },
      });

      if (!teamMember) {
        throw new ShelfError({
          cause: null,
          title: "Team member not found",
          message:
            "The selected team member could not be found in your workspace or is already linked to a user.",
          additionalData: { organizationId, teamMemberId },
          label,
          status: 400,
          shouldBeCaptured: false,
        });
      }
    }

    const inviter = {
      connect: {
        id: inviterId,
      },
    };

    const organization = {
      connect: {
        id: organizationId,
      },
    };

    const inviteeTeamMember = {
      connect: {
        id: teamMemberId,
      },
    };

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + INVITE_EXPIRY_TTL_DAYS);

    const data = {
      inviteeTeamMember,
      organization,
      inviter,
      inviteeEmail,
      expiresAt,
      inviteCode: generateRandomCode(6),
      ...(sanitizedMessage && { inviteMessage: sanitizedMessage }),
    };

    if (roles.length) {
      Object.assign(data, {
        roles,
      });
    }

    /**
     * A new invite supersedes every earlier pending invite to the same person
     * in this workspace: only the newest one can be accepted. Both writes run
     * in one transaction so the earlier invites close only if the new one is
     * created.
     */
    const invite = await db
      .$transaction(async (tx) => {
        await lockInviteAddress(tx, organizationId, inviteeEmail);

        await tx.invite.updateMany({
          where: {
            organizationId,
            inviteeEmail: caseInsensitiveEmailFilter(inviteeEmail),
            status: InviteStatuses.PENDING,
          },
          data: { status: InviteStatuses.INVALIDATED },
        });

        return tx.invite.create({
          data,
          include: {
            organization: true,
            inviter: {
              select: {
                firstName: true,
                lastName: true,
                displayName: true,
              },
            },
          },
        });
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          message: "Failed to create invite in database",
          additionalData: { data },
          label,
        });
      });

    const token = jwt.sign({ id: invite.id }, INVITE_TOKEN_SECRET, {
      expiresIn: `${INVITE_EXPIRY_TTL_DAYS}d`,
    }); //keep only needed data in token to maintain the size

    sendEmail({
      to: inviteeEmail,
      subject: `✉️ You have been invited to ${invite.organization.name}`,
      text: inviteEmailText({ invite, token, extraMessage: sanitizedMessage }),
      html: await invitationTemplateString({
        invite,
        token,
        extraMessage: sanitizedMessage,
      }),
    });

    void captureWorkspaceMilestone({
      userId: inviterId,
      event: "first_invite_created",
      properties: { organizationId, invites: 1 },
    });

    return invite;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        cause instanceof ShelfError
          ? cause.message
          : "Something went wrong with creating your invite. Please try again. If the problem persists, please contact support",
      additionalData: { payload },
      label,
    });
  }
}

/**
 * The refusal for an invite whose team member another user has claimed, for
 * example through a second invite to the same team member accepted first.
 */
function teamMemberAlreadyClaimedError(
  invite: Pick<Invite, "id" | "teamMemberId" | "organizationId">
) {
  return new ShelfError({
    cause: null,
    title: "Invite is no longer valid",
    message:
      "The team member this invite is for is already linked to another user. Please ask your administrator to send you a new invite.",
    additionalData: {
      inviteId: invite.id,
      teamMemberId: invite.teamMemberId,
      organizationId: invite.organizationId,
    },
    label,
    status: 400,
    shouldBeCaptured: false,
  });
}

/**
 * Moves an invite from PENDING to its answer in one conditional write, so of an
 * acceptance and a replacing invite, only the first one to write wins.
 *
 * @param invite - The invite being answered
 * @param status - The answer, ACCEPTED or REJECTED
 * @param client - The Prisma client or the active transaction
 * @throws {ShelfError} 400 when the invite is no longer pending: it was
 *   replaced by a newer invite, answered, or cancelled since it was read
 */
async function claimPendingInvite(
  invite: Pick<Invite, "id" | "organizationId">,
  status: Invite["status"],
  client: Pick<typeof db, "invite"> = db
) {
  const { id, organizationId } = invite;
  const claimed = await client.invite.updateMany({
    where: { id, organizationId, status: InviteStatuses.PENDING },
    data: { status },
  });

  if (claimed.count === 0) {
    throw new ShelfError({
      cause: null,
      title: "Invite is no longer valid",
      message:
        "This invitation was replaced by a newer one or has already been answered. Please use the most recent invite you received.",
      additionalData: { inviteId: id, status },
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }
}

/**
 * Takes a transaction-scoped lock on one person's invites in one workspace.
 *
 * Creating an invite and handing back a failed acceptance both decide which
 * invite to that person stays live. Two of them at the same moment could each
 * miss the other's uncommitted row, leaving two live invites. Taking this lock
 * first makes them run one after the other. It is released at commit or
 * rollback.
 *
 * @param tx - The active transaction
 * @param organizationId - The invite's workspace
 * @param inviteeEmail - The invitee's address, in any letter case
 */
async function lockInviteAddress(
  tx: Pick<typeof db, "$queryRaw">,
  organizationId: Organization["id"],
  inviteeEmail: string
) {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${organizationId} || ':' || lower(${inviteeEmail})))`;
}

/**
 * Hands a claimed invite back after its acceptance failed.
 *
 * The invite goes back to PENDING so the invitee can retry, unless a newer
 * invite to the same person in the workspace now exists: a replacement sent
 * while the acceptance was running did not close this one (it was not pending
 * then), and reopening it would let it grant its older roles. In that case it
 * is closed instead. The check and the write run in one transaction.
 *
 * @param invite - The invite that was claimed
 * @param status - The status the claim wrote
 */
async function releaseInviteClaim(
  invite: Pick<Invite, "id" | "organizationId" | "inviteeEmail" | "createdAt">,
  status: Invite["status"]
) {
  await db.$transaction(async (tx) => {
    await lockInviteAddress(tx, invite.organizationId, invite.inviteeEmail);

    const newerInvite = await tx.invite.findFirst({
      where: {
        organizationId: invite.organizationId,
        inviteeEmail: caseInsensitiveEmailFilter(invite.inviteeEmail),
        id: { not: invite.id },
        createdAt: { gt: invite.createdAt },
      },
      select: { id: true },
    });

    await tx.invite.updateMany({
      where: { id: invite.id, organizationId: invite.organizationId, status },
      data: {
        status: newerInvite
          ? InviteStatuses.INVALIDATED
          : InviteStatuses.PENDING,
      },
    });
  });
}

/**
 * Invalidates every other pending invite to the same person in the invite's
 * workspace. Once a person answers one invite, any other pending one (sent
 * twice by mistake, or resent) is moot.
 *
 * @param client - The Prisma client or the active transaction
 * @param invite - The invite that was just answered
 */
async function invalidateOtherPendingInvites(
  client: Pick<typeof db, "invite">,
  invite: Pick<Invite, "inviteeEmail" | "organizationId">
) {
  await client.invite.updateMany({
    where: {
      status: InviteStatuses.PENDING,
      inviteeEmail: caseInsensitiveEmailFilter(invite.inviteeEmail),
      organizationId: invite.organizationId,
    },
    data: { status: InviteStatuses.INVALIDATED },
  });
}

//when user clicks on accept/reject route action will validate the jwt if its valid it will call this
export async function updateInviteStatus({
  id,
  status,
  password,
  formatPrefs,
}: Pick<Invite, "id" | "status"> & {
  password: string;
  /** Browser-detected prefs from the accept-invite action; stamped on new users. */
  formatPrefs?: DetectedFormatPrefs;
}) {
  try {
    const invite = await db.invite.findFirst({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: pre-org invite-acceptance flow; `id` comes from a JWT verified with INVITE_TOKEN_SECRET in the accept-invite action and the user is not yet a member of the org, so there is no caller organizationId to scope by — the invite record establishes the org relationship
      where: { id },
      include: { inviteeTeamMember: true },
    });

    if (!invite || invite.status !== InviteStatuses.PENDING) {
      let title = "Invite not found";
      let message =
        "The invitation you are trying to accept is either not found or expired";

      if (invite?.status === InviteStatuses.ACCEPTED) {
        title = "Invite already accepted";
        message =
          "Please login to your account to access the organization. <br/> If you have not set a password yet, you must use the <b>OTP login</b> the first time you access your account.";
      }

      if (invite?.status === InviteStatuses.REJECTED) {
        title = "Invite is rejected";
        message =
          "The invitation you are trying to accept is already rejected. If you think this is a mistake, please ask your administrator to send you a new invite.";
      }

      if (invite?.status === InviteStatuses.INVALIDATED) {
        title = "Invite is invalidated";
        message =
          "The invitation you are trying to accept is already invalidated. If you think this is a mistake, please ask your administrator to send you a new invite.";
      }

      if (invite?.expiresAt && invite.expiresAt < new Date()) {
        title = "Invite expired";
        message =
          "The invitation you are trying to accept is expired. Please ask your administrator to send you a new invite.";
      }

      throw new ShelfError({
        cause: null,
        message,
        title,
        label,
      });
    }

    let updatedInvite: Invite;

    if (status === "ACCEPTED") {
      /**
       * The creation-time guards cannot protect an invite that already exists.
       * Rows written before those guards landed — or by any future path that
       * forgets to validate — still carry their stored roles, and they are
       * handed to `createUserOrAttachOrg` verbatim below, which writes them
       * straight into `UserOrganization.roles`.
       *
       * An invite granting OWNER can only have come from that gap, so it is
       * refused outright rather than silently downgraded: honouring it in any
       * form would hand out access the workspace owner never approved through a
       * supported flow, and quietly rewriting the role would hide that
       * something anomalous happened.
       */
      if (!invite.roles.every(isInvitableRole)) {
        throw new ShelfError({
          cause: null,
          title: "Invite is no longer valid",
          message:
            "This invite grants a role that can no longer be assigned. Please ask your administrator to send you a new invite.",
          additionalData: { inviteId: invite.id, roles: invite.roles },
          label,
          status: 400,
          shouldBeCaptured: false,
        });
      }

      /**
       * The team member must still be free for this person before any access
       * is granted: unclaimed, or already linked to the invitee's own account.
       * Two invites can name the same team member, and the one accepted first
       * claims it.
       */
      const { inviteeTeamMember } = invite;
      if (inviteeTeamMember.organizationId !== invite.organizationId) {
        throw teamMemberAlreadyClaimedError(invite);
      }

      if (inviteeTeamMember.userId) {
        const claimedByInvitee = await db.user.findFirst({
          where: {
            id: inviteeTeamMember.userId,
            email: caseInsensitiveEmailFilter(invite.inviteeEmail),
          },
          select: { id: true },
        });

        if (!claimedByInvitee) {
          throw teamMemberAlreadyClaimedError(invite);
        }
      }

      await claimPendingInvite(invite, status);

      /**
       * The invite is claimed from here on. If granting access fails, the claim
       * is released (see `releaseInviteClaim`) so the invite stays answerable,
       * unless a newer invite has replaced it meanwhile.
       */
      try {
        const { firstName, lastName } = splitName(inviteeTeamMember.name);

        const user = await createUserOrAttachOrg({
          // A stored invite can hold capitals; the account is keyed on the
          // normalised address.
          email: normalizeInviteEmail(invite.inviteeEmail),
          organizationId: invite.organizationId,
          roles: invite.roles,
          password,
          firstName,
          lastName,
          createdWithInvite: true,
          formatPrefs,
        });

        updatedInvite = await db.$transaction(async (tx) => {
          /**
           * Links the team member only while it is unclaimed or already this
           * user's, so an acceptance racing another one for the same team
           * member cannot take it over. A deleted team member is restored.
           */
          const linked = await tx.teamMember.updateMany({
            where: {
              id: invite.teamMemberId,
              organizationId: invite.organizationId,
              OR: [{ userId: null }, { userId: user.id }],
            },
            data: { deletedAt: null, userId: user.id },
          });

          if (linked.count === 0) {
            throw teamMemberAlreadyClaimedError(invite);
          }

          /**
           * Bookings can be assigned to a team member while its invite is still
           * pending. Linking them to the user lets the user see them on their
           * bookings index.
           */
          await tx.booking.updateMany({
            where: {
              custodianTeamMemberId: invite.teamMemberId,
              organizationId: invite.organizationId,
            },
            data: { custodianUserId: user.id },
          });

          await invalidateOtherPendingInvites(tx, invite);

          return tx.invite.update({
            where: { id, organizationId: invite.organizationId },
            data: { inviteeUser: { connect: { id: user.id } } },
          });
        });
      } catch (cause) {
        await releaseInviteClaim(invite, status).catch((releaseCause) => {
          // The original failure is what the invitee sees. A failed release
          // leaves the invite ACCEPTED with its acceptance unfinished
          // (workspace membership may already exist), so it must be logged.
          Logger.error(
            new ShelfError({
              cause: releaseCause,
              message:
                "Failed to release a claimed invite after its acceptance failed",
              additionalData: { inviteId: id },
              label,
            })
          );
        });
        throw cause;
      }
    } else {
      // The answer and the closing of the person's other pending invites
      // commit together.
      await db.$transaction(async (tx) => {
        await claimPendingInvite(invite, status, tx);
        await invalidateOtherPendingInvites(tx, invite);
      });
      updatedInvite = { ...invite, status };
    }

    return updatedInvite;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong with updating your invite. Please try again",
      additionalData: { id, status },
      label,
    });
  }
}

/**
 * Checks that the signed-in user is the person the invite was sent to.
 *
 * Emails are compared without regard to letter case, because a stored invite
 * can keep the capitals of the address it was created with.
 *
 * @throws {ShelfError} "Wrong user" when the addresses differ
 */
export async function checkUserAndInviteMatch({
  context,
  invite,
}: {
  context: AppLoadContext;
  invite: Invite;
}) {
  const authSession = context.getSession();
  const { userId } = authSession;

  /** We get the user, selecting only the email */
  const user = await db.user
    .findFirst({
      where: {
        id: userId,
      },
      select: {
        email: true,
      },
    })
    .catch(() => null);

  const isInvitedUser =
    !!user &&
    normalizeInviteEmail(user.email) ===
      normalizeInviteEmail(invite.inviteeEmail);

  if (!isInvitedUser) {
    throw new ShelfError({
      cause: null,
      title: "Wrong user",
      message:
        "Your user's email doesn't match with the invited user so you cannot accept the invite. If you already have a user, make sure that you are logged in with the correct user. If the issue persists, feel free to contact support.",
      label: "Invite",
    });
  }
}

/** Gets invites for settings.team.invites page */
export async function getPaginatedAndFilterableSettingInvites({
  organizationId,
  request,
}: {
  organizationId: Organization["id"];
  request: LoaderFunctionArgs["request"];
}) {
  const searchParams = getCurrentSearchParams(request);
  const paramsValues = getParamsValues(searchParams);

  const { page, perPageParam, search } = paramsValues;

  const inviteStatus =
    searchParams.get("inviteStatus") === "ALL"
      ? null
      : (searchParams.get("inviteStatus") as InviteStatuses);

  const cookie = await updateCookieWithPerPage(request, perPageParam);
  const { perPage } = cookie;

  try {
    const skip = page > 1 ? (page - 1) * perPage : 0;
    const take = perPage >= 1 && perPage <= 100 ? perPage : 200;

    const inviteWhere: Prisma.InviteWhereInput = {
      organizationId,
      status: InviteStatuses.PENDING,
      inviteeEmail: { not: "" },
    };

    if (search) {
      /** Or search the input against input user/teamMember */
      inviteWhere.OR = [
        {
          inviteeTeamMember: {
            name: { contains: search, mode: "insensitive" },
          },
        },
        {
          // `displayName` replaces first/last name in the UI for users who set
          // one, so it is the name a searcher can actually see on the row.
          inviteeUser: {
            OR: [
              { firstName: { contains: search, mode: "insensitive" } },
              { lastName: { contains: search, mode: "insensitive" } },
              { displayName: { contains: search, mode: "insensitive" } },
            ],
          },
        },
      ];
    }

    if (inviteStatus) {
      inviteWhere.status = inviteStatus;
    }

    const [invites, totalItemsGrouped] = await Promise.all([
      /** Get the invites */
      db.invite.findMany({
        where: inviteWhere,
        distinct: ["inviteeEmail"],
        skip,
        take,
        select: {
          id: true,
          teamMemberId: true,
          inviteeEmail: true,
          status: true,
          inviteeTeamMember: { select: { name: true } },
          roles: true,
          inviteMessage: true,
        },
      }),

      db.invite.groupBy({
        by: ["inviteeEmail"],
        where: inviteWhere,
      }),
    ]);

    /**
     * Create the same structure for the invites
     */
    const items = invites.map((invite) => {
      // The invite's effective role; an invite with no role resolves to BASE.
      const roleEnum = resolveRole(invite.roles);
      return {
        id: invite.id,
        name: invite.inviteeTeamMember.name,
        img: "/static/images/default_pfp.jpg",
        email: invite.inviteeEmail,
        status: invite.status,
        role: ROLE_LABELS[roleEnum],
        roleEnum,
        roles: invite.roles,
        userId: null,
        sso: false,
        inviteMessage: invite.inviteMessage,
      };
    });
    const totalItems = totalItemsGrouped.length;
    const totalPages = Math.ceil(totalItems / perPage);

    return {
      page,
      perPage,
      totalPages,
      search,
      items,
      totalItems,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while getting registered users",
      additionalData: { organizationId },
      label,
    });
  }
}

/**
 * Refuses a users CSV with the problems its pre-flight found, as the 400 the
 * import dialog renders as a row list.
 *
 * @param args.preflight - The pre-flight result, with at least one error
 * @param args.organizationId - The importing workspace, for the log line
 * @throws {ShelfError} Always: 400, not captured, row errors in additionalData
 */
function throwImportFileErrors({
  preflight,
  organizationId,
}: {
  preflight: ImportPreflightResult;
  organizationId: string;
}): never {
  throw new ShelfError({
    cause: null,
    title: "Import file has errors",
    message: `Found ${preflight.totalErrors} problem(s) in your file. Nothing was imported. Fix the rows below and upload again.`,
    additionalData: {
      organizationId,
      rowErrors: preflight.errors,
      totalErrors: preflight.totalErrors,
    },
    label,
    status: 400,
    shouldBeCaptured: false,
  });
}

export async function bulkInviteUsers({
  users,
  userId,
  organizationId,
  extraMessage,
  actorOwnsWorkspace,
}: {
  /** The CSV rows as parsed, before any validation. */
  users: ImportUserCsvRow[];
  userId: User["id"];
  organizationId: Organization["id"];
  extraMessage?: string | null;
  /**
   * `access.ownsWorkspace` of the inviter; only the owner may grant an
   * owner-only role.
   */
  actorOwnsWorkspace: boolean;
}) {
  try {
    // Validate and sanitize invitation message
    const messageResult = processInvitationMessage(extraMessage);
    if (!messageResult.success) {
      sendNotification({
        title: "Invalid invitation message",
        message: messageResult.error || "The invitation message is invalid",
        icon: { name: "x", variant: "error" },
        senderId: userId,
      });
      throw new ShelfError({
        cause: null,
        message: messageResult.error || "Invalid invitation message",
        additionalData: { extraMessage },
        label,
      });
    }
    const sanitizedMessage = messageResult.message;

    /**
     * Validate the whole file before anything is written, as the asset import
     * does: every row is checked and every problem reported, and a file with
     * any problem imports nothing. The facts that need the database are read
     * once for the whole file, so the cost does not grow per row: one team
     * member lookup, and the SSO checks, which run once per email domain.
     */
    // An oversized file is refused before anything is read, so its size
    // cannot drive the lookups below.
    if (users.length > MAX_IMPORT_USERS_ROWS) {
      throwImportFileErrors({
        preflight: validateImportUserRows({
          rows: users,
          workspaceTeamMemberIds: new Set(),
          ssoRefusalByEmail: new Map(),
        }),
        organizationId,
      });
    }

    // The actor rule, before any lookup: only the workspace owner may grant an
    // owner-only role, and one such row refuses the whole file. Roles are read
    // with the preflight's own parser, so a role written as its label
    // ("Administrator") is checked exactly as the row will be written. Rows
    // whose role is not invitable at all are left to the preflight to report.
    assertCanAssignRoles({
      actorOwnsWorkspace,
      roles: users
        .map((user) => parseInvitableRole(user.role ?? ""))
        .filter((role): role is InvitableRole => role !== null),
      organizationId,
    });

    const csvTeamMemberIds = [
      ...new Set(
        users
          .map((user) => user.teamMemberId?.trim())
          .filter((id): id is string => Boolean(id))
      ),
    ];
    const candidateEmails = [
      ...new Set(
        users
          .map((user) => normalizeInviteEmail(user.email ?? ""))
          .filter((email) => validEmail(email))
      ),
    ];

    const [workspaceTeamMembers, ssoRefusalByEmail] = await Promise.all([
      csvTeamMemberIds.length > 0
        ? db.teamMember.findMany({
            // Scoped to the importing workspace, so an id from another
            // workspace is not found and its row is refused.
            where: { id: { in: csvTeamMemberIds }, organizationId },
            select: { id: true, userId: true },
          })
        : Promise.resolve([]),
      resolveSsoInviteRefusals({ emails: candidateEmails, organizationId }),
    ]);

    const preflight = validateImportUserRows({
      rows: users,
      workspaceTeamMemberIds: new Set(workspaceTeamMembers.map((tm) => tm.id)),
      ssoRefusalByEmail,
    });

    if (preflight.totalErrors > 0) {
      throwImportFileErrors({ preflight, organizationId });
    }

    const uniquePayloads = preflight.validRows;

    /**
     * These teamMembers has a user already associated.
     * So we will skip them from the invite process.
     * */
    const teamMembersWithUserId = workspaceTeamMembers
      .filter((tm) => !!tm.userId)
      .map((tm) => tm.id);

    // Batch check for existing users
    const emails = uniquePayloads.map((p) => p.email);
    const existingUsers = await db.user.findMany({
      where: {
        email: caseInsensitiveEmailFilter(emails),
        userOrganizations: {
          some: { organizationId },
        },
      },
      select: { email: true },
    });

    // Stored emails can contain capitals; compare in normalised form.
    const existingEmailsInOrg = new Set(
      existingUsers.map((u) => normalizeInviteEmail(u.email))
    );

    // Batch check for existing invites in one query
    const existingInvites = await db.invite.findMany({
      where: {
        organizationId,
        inviteeEmail: caseInsensitiveEmailFilter(emails),
        status: InviteStatuses.PENDING,
        expiresAt: { gt: new Date() },
      },
      select: {
        inviteeEmail: true,
        inviteeTeamMember: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    /**
     * One person can have several pending invites (for example, the same
     * address stored with different capitals), so the "all skipped" checks
     * below compare sets of addresses, not row counts.
     */
    const existingInviteEmails = new Set(
      existingInvites.map((i) => normalizeInviteEmail(i.inviteeEmail))
    );

    /* All emails are already invited */
    if (emails.every((email) => existingInviteEmails.has(email))) {
      sendNotification({
        title: "Users already invited",
        message:
          "All users in csv file are already invited to the organization.",
        icon: { name: "success", variant: "error" },
        senderId: userId,
      });

      return {
        inviteSentUsers: [],
        skippedUsers: users,
        extraMessage:
          "All users in csv file are already invited to the organization.",
      };
    }

    /* All emails are already in organization */
    if (emails.every((email) => existingEmailsInOrg.has(email))) {
      sendNotification({
        title: "Users already member of organization",
        message: "All user in csv file are already part of your organization.",
        icon: { name: "success", variant: "error" },
        senderId: userId,
      });

      return {
        inviteSentUsers: [],
        skippedUsers: users,
        extraMessage:
          "All user in csv file are already part of your organization.",
      };
    }

    /* All emails are either in organization already or invited already */
    if (
      emails.every(
        (email) =>
          existingInviteEmails.has(email) || existingEmailsInOrg.has(email)
      )
    ) {
      sendNotification({
        title: "0 users invited",
        message:
          "All users in file are either in organization or already invited.",
        icon: { name: "success", variant: "error" },
        senderId: userId,
      });

      return {
        inviteSentUsers: [],
        skippedUsers: users,
        extraMessage:
          "All users in file are either in organization or already invited.",
      };
    }

    /**
     * We only have to send invite to the
     * - users who have not PENDING invitation and
     * - users who are not part of organization already
     */
    let validPayloads = uniquePayloads.filter(
      (p) =>
        !existingInviteEmails.has(p.email) && !existingEmailsInOrg.has(p.email)
    );

    /** Remove the users with teamMemberId who already have a user associated */
    validPayloads = validPayloads.filter((payload) => {
      if (!payload.teamMemberId) {
        return true;
      }

      return !teamMembersWithUserId.includes(payload.teamMemberId);
    });

    // Prepare invite data
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + INVITE_EXPIRY_TTL_DAYS);

    const INVITE_INCLUDE = {
      inviter: {
        select: { firstName: true, lastName: true, displayName: true },
      },
      organization: true,
    } satisfies Prisma.InviteInclude;

    type InviteWithRelations = Prisma.InviteGetPayload<{
      include: typeof INVITE_INCLUDE;
    }>;

    let createdInvites: InviteWithRelations[] = [];

    const scheduleInviteEmailSending = (
      invites: InviteWithRelations[],
      extraInviteMessage?: string | null
    ) => {
      invites.forEach((invite, index) => {
        const batchIndex = Math.floor(index / INVITE_EMAIL_BATCH_SIZE);
        const positionInBatch = index % INVITE_EMAIL_BATCH_SIZE;
        const delay =
          batchIndex * INVITE_EMAIL_BATCH_DELAY_MS +
          positionInBatch * INVITE_EMAIL_SPACING_MS;

        setTimeout(async () => {
          const token = jwt.sign({ id: invite.id }, INVITE_TOKEN_SECRET, {
            expiresIn: `${INVITE_EXPIRY_TTL_DAYS}d`,
          });

          const html = await invitationTemplateString({
            invite,
            token,
            extraMessage: extraInviteMessage,
          });

          sendEmail({
            to: invite.inviteeEmail,
            subject: `✉️ You have been invited to ${invite.organization.name}`,
            text: inviteEmailText({
              invite,
              token,
              extraMessage: extraInviteMessage,
            }),
            html,
          });
        }, delay);
      });
    };

    /**
     * Each invitee without a team member gets a new one, with its id generated
     * here so every row maps to its own member. Matching them back by name
     * would merge two invitees whose addresses start the same way.
     */
    const invitees = validPayloads.map((payload) => ({
      ...payload,
      isNewTeamMember: !payload.teamMemberId,
      teamMemberId: payload.teamMemberId ?? id(),
    }));

    await db.$transaction(async (tx) => {
      const newTeamMembers = invitees
        .filter((invitee) => invitee.isNewTeamMember)
        .map((invitee) => ({
          id: invitee.teamMemberId,
          name: invitee.name,
          organizationId,
        }));

      if (newTeamMembers.length > 0) {
        await tx.teamMember.createMany({ data: newTeamMembers });
      }

      const invitesToCreate = invitees.map((payload) => ({
        inviterId: userId,
        organizationId,
        inviteeEmail: payload.email,
        teamMemberId: payload.teamMemberId,
        roles: [payload.role],
        expiresAt,
        inviteCode: generateRandomCode(6),
        status: InviteStatuses.PENDING,
        ...(sanitizedMessage && { inviteMessage: sanitizedMessage }),
      }));

      // Bulk create invites
      createdInvites = await tx.invite.createManyAndReturn({
        data: invitesToCreate,
        include: INVITE_INCLUDE,
      });
    });

    if (createdInvites.length > 0) {
      scheduleInviteEmailSending(createdInvites, sanitizedMessage);
      void captureWorkspaceMilestone({
        userId,
        event: "first_invite_created",
        properties: { organizationId, invites: createdInvites.length },
      });
    }

    sendNotification({
      title: "Successfully invited users",
      message: `${createdInvites.length} user(s) have been invited successfully. They will receive an email in which they can complete their registration.`,
      icon: { name: "success", variant: "success" },
      senderId: userId,
    });

    const skippedUsers = users.filter((user) => {
      const email = user.email ? normalizeInviteEmail(user.email) : "";

      if (existingInviteEmails.has(email)) {
        return true;
      }

      if (existingEmailsInOrg.has(email)) {
        return true;
      }

      if (
        user.teamMemberId &&
        teamMembersWithUserId.includes(user.teamMemberId)
      ) {
        return true;
      }

      return false;
    });

    return {
      inviteSentUsers: validPayloads,
      skippedUsers,
      extraMessage:
        createdInvites.length > 10
          ? "You are sending more than 10 invites, so some of the emails might get slightly delayed. If one of the invitees hasn't received the email within 5-10 minutes, you can use the Resend invite feature to send the email again."
          : undefined,
    };
  } catch (cause) {
    // A ShelfError already says what went wrong and carries what the caller
    // needs, such as the row errors the import dialog lists, so it passes
    // through unchanged.
    if (isLikeShelfError(cause)) {
      throw cause;
    }

    // The rows themselves stay out: they are the file's email addresses.
    throw new ShelfError({
      cause,
      message: "Something went wrong while inviting users.",
      label,
      additionalData: { userId, organizationId, rowCount: users.length },
    });
  }
}
