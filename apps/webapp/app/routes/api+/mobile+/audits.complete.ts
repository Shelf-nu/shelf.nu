import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import {
  getMobileUserContext,
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { parseMobileBody } from "~/modules/api/mobile-body.server";
import {
  completeAuditSession,
  requireAuditAssignee,
} from "~/modules/audit/service.server";
import { getClientHint, type ClientHint } from "~/utils/client-hints";
import { makeShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { enforceUserRateLimit } from "~/utils/rate-limit.server";

/**
 * POST /api/mobile/audits/complete
 *
 * Completes an active audit session. Marks all unscanned expected assets
 * as MISSING and transitions the session to COMPLETED status.
 *
 * Query params:
 *   - orgId (required): organization ID
 *
 * Body:
 *   - sessionId: string — the audit session to complete
 *   - completionNote (optional): string — a note to attach to the completion
 *   - timeZone (optional): string — client timezone for formatting (defaults to UTC)
 */
export async function action({ request }: ActionFunctionArgs) {
  try {
    const { user } = await requireMobileAuth(request);
    await enforceUserRateLimit(user.id, "bulk");

    const organizationId = await requireOrganizationAccess(request, user.id);

    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.audit,
      action: PermissionAction.update,
    });

    const { access, canUseAudits } = await getMobileUserContext(
      user.id,
      organizationId
    );
    if (!canUseAudits) {
      return data(
        {
          error: {
            message:
              "Audits are not enabled for this workspace. Contact your admin to enable this feature.",
          },
        },
        { status: 403 }
      );
    }
    const { sessionId, completionNote, timeZone } = await parseMobileBody(
      z.object({
        sessionId: z.string().min(1),
        completionNote: z.string().optional(),
        timeZone: z.string().optional(),
      }),
      request,
      "Audit"
    );

    // Assignee-gated (matches webapp behavior): callers who see every audit
    // may complete any audit, everyone else only when assigned.
    // completeAuditSession also refuses members when several people share it.
    await requireAuditAssignee({
      auditSessionId: sessionId,
      organizationId,
      userId: user.id,
      assignedOnly: !access.audits.seeAll,
    });

    // Derive hints the standard way: locale from the request's Accept-Language
    // header and timeZone from the CH-time-zone cookie (UTC fallback). Native
    // clients can't set that cookie, so they pass their device timeZone in the
    // body — prefer it when present.
    const hints: ClientHint = {
      ...getClientHint(request),
      ...(timeZone ? { timeZone } : {}),
    };

    await completeAuditSession({
      sessionId,
      organizationId,
      userId: user.id,
      canManageOthers: access.policy.audits.manageOthers,
      completionNote,
      hints,
    });

    return data({ success: true });
  } catch (cause) {
    const reason = makeShelfError(cause);
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
