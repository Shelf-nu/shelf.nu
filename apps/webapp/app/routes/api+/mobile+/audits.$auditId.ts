import { data, type LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import { db } from "~/database/db.server";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
  getMobileUserContext,
} from "~/modules/api/mobile-auth.server";
import {
  getAuditResult,
  getAuditSessionDetails,
  getAuditScans,
  requireAuditAssignee,
} from "~/modules/audit/service.server";
import { makeShelfError } from "~/utils/error";
import { getParams } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";

/**
 * GET /api/mobile/audits/:auditId
 *
 * Returns full audit session detail including assignments, expected assets,
 * and existing scans. Also includes capability flags for the mobile client.
 *
 * Query params:
 *   - orgId (required): organization ID
 */
export async function loader({ request, params }: LoaderFunctionArgs) {
  try {
    const { user } = await requireMobileAuth(request);
    const organizationId = await requireOrganizationAccess(request, user.id);

    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.audit,
      action: PermissionAction.read,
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

    const { auditId } = getParams(
      params,
      z.object({ auditId: z.string().min(1) })
    );

    // Gate the READ, not merely the CTA below: without it a caller limited
    // to assigned audits could fetch the full audit (its assets, scans, notes
    // and progress) for any audit in the workspace. The web overview loader
    // applies the same gate.
    const canSeeAllAudits = access.audits.seeAll;
    await requireAuditAssignee({
      auditSessionId: auditId,
      organizationId,
      userId: user.id,
      assignedOnly: !canSeeAllAudits,
    });

    // Session details, scans, and which of the audit's assets are archived or
    // out of service (so the app can say so on those rows), all in parallel.
    // The state read is scoped through the audit's own relations, so it needs
    // no id list: an asset belongs to the audit when it is expected in it or
    // was scanned in it. Assets in neither state are not read.
    const details = getAuditSessionDetails({
      id: auditId,
      organizationId,
      refreshExpectedAssetImages: true,
      custodyVisibility: {
        canSeeAllCustody: access.custody.seeAll,
        userId: user.id,
      },
    });
    const [{ session, expectedAssets }, scans, flaggedAssets, result] =
      await Promise.all([
        details,
        getAuditScans({ auditSessionId: auditId, organizationId }),
        db.asset.findMany({
          // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: reads the archived and the out-of-service stamps together; `archivedAt` is named inside the first OR
          where: {
            organizationId,
            AND: [
              {
                OR: [
                  { archivedAt: { not: null } },
                  { outOfServiceAt: { not: null } },
                ],
              },
              {
                OR: [
                  { auditEntries: { some: { auditSessionId: auditId } } },
                  { auditScans: { some: { auditSessionId: auditId } } },
                ],
              },
            ],
          },
          select: { id: true, archivedAt: true, outOfServiceAt: true },
        }),
        // The audit's result from one read of its rows, by the rule every web
        // surface reports with. It is read once `details` has proven the
        // audit is in this workspace, as `getAuditResult` requires. A phone
        // that does not know the field ignores it.
        details.then(() => getAuditResult(auditId, { organizationId })),
      ]);
    const archivedAtById = new Map(
      flaggedAssets.map((a) => [a.id, a.archivedAt?.toISOString() ?? null])
    );
    const outOfServiceAtById = new Map(
      flaggedAssets.map((a) => [a.id, a.outOfServiceAt?.toISOString() ?? null])
    );

    // why: completing is assignee-gated server-side (requireAuditAssignee in
    // audits.complete.ts): callers who see every audit may complete any
    // audit, everyone else only when assigned. Encode that eligibility in
    // `canComplete` so the client never shows a "Complete Audit" CTA that
    // 403s after confirmation. Mirrors the endpoint's own rule exactly.
    const isAssignee = session.assignments.some((a) => a.user.id === user.id);
    const canCompleteAudit =
      (session.status === "ACTIVE" || session.status === "PENDING") &&
      (isAssignee || canSeeAllAudits);

    return data({
      audit: {
        id: session.id,
        name: session.name,
        description: session.description,
        status: session.status,
        expectedAssetCount: session.expectedAssetCount,
        foundAssetCount: session.foundAssetCount,
        missingAssetCount: session.missingAssetCount,
        unexpectedAssetCount: session.unexpectedAssetCount,
        // The summary's figures as the web overview shows them, from one read
        // (`getAuditResult`): an open audit's from its rows, a completed
        // audit's lines from its stored counters with its rows splitting the
        // located ones. The session counters above are kept apart.
        result: {
          expected: result.expected,
          located: result.located,
          found: result.found,
          countedShort: result.countedShort,
          notCounted: result.notCounted,
          missing: result.missing,
          unexpected: result.unexpected,
        },
        dueDate: session.dueDate?.toISOString() ?? null,
        startedAt: session.startedAt?.toISOString() ?? null,
        completedAt: session.completedAt?.toISOString() ?? null,
        createdAt: session.createdAt.toISOString(),
        createdBy: {
          firstName: session.createdBy?.firstName ?? null,
          lastName: session.createdBy?.lastName ?? null,
          displayName: session.createdBy?.displayName ?? null,
          profilePicture: session.createdBy?.profilePicture ?? null,
        },
        assignments: session.assignments.map((a) => ({
          userId: a.user.id,
          firstName: a.user.firstName ?? null,
          lastName: a.user.lastName ?? null,
          displayName: a.user.displayName,
          profilePicture: a.user.profilePicture,
          role: a.role,
        })),
      },
      expectedAssets: expectedAssets.map((a) => ({
        id: a.id,
        name: a.name,
        auditAssetId: a.auditAssetId,
        // Units expected and counted. Both null for an individual asset; the
        // app asks for a count when it scans a row whose expectedQuantity is
        // set.
        expectedQuantity: a.expectedQuantity,
        foundQuantity: a.foundQuantity,
        unitOfMeasure: a.unitOfMeasure,
        // Evidence can exist WITHOUT a scan: an auditor photographs an empty
        // shelf from the web scan screen, which attaches the note or photo to
        // the expected `AuditAsset` directly. Serving these only on the scan
        // shape below left those rows looking empty on the phone. The service
        // already counts them per expected asset, so this costs no query.
        auditNotesCount: a.auditNotesCount ?? 0,
        auditImagesCount: a.auditImagesCount ?? 0,
        mainImage: a.mainImage ?? null,
        thumbnailImage: a.thumbnailImage ?? null,
        // why: surface where the asset should be, what category it
        // belongs to, and who currently has it so the field worker can
        // resolve the audit row without leaving the audit context. All
        // nullable: location/category may be unset, custody is sparse, and
        // the custodian is null when the viewer may not see who holds it.
        locationName: a.locationName ?? null,
        categoryName: a.categoryName ?? null,
        custodianName: a.custodianName ?? null,
        // The app shows an "Archived" badge on the row. Null while active.
        archivedAt: archivedAtById.get(a.id) ?? null,
        // The app says "Out of service" on the row, unless it is archived.
        // Null while in service.
        outOfServiceAt: outOfServiceAtById.get(a.id) ?? null,
      })),
      existingScans: scans.map((s) => ({
        id: s.id,
        code: s.code,
        assetId: s.assetId,
        assetTitle: s.assetTitle,
        isExpected: s.isExpected,
        scannedAt:
          s.scannedAt instanceof Date ? s.scannedAt.toISOString() : s.scannedAt,
        auditAssetId: s.auditAssetId,
        assetLocationName: s.assetLocationName,
        // why: lets the app say "deleted" instead of inferring it from an
        // empty title, which is also what a pre-snapshot row looks like.
        assetDeleted: s.assetDeleted,
        archivedAt: s.assetId ? archivedAtById.get(s.assetId) ?? null : null,
        outOfServiceAt: s.assetId
          ? outOfServiceAtById.get(s.assetId) ?? null
          : null,
        auditNotesCount: s.auditNotesCount,
        auditImagesCount: s.auditImagesCount,
        expectedQuantity: s.expectedQuantity,
        foundQuantity: s.foundQuantity,
        unitOfMeasure: s.unitOfMeasure,
      })),
      // why: same eligibility as record-scan's server-side gate, so the app
      // never offers a scanner whose submissions are guaranteed to 403
      canScan:
        (session.status === "PENDING" || session.status === "ACTIVE") &&
        (isAssignee || canSeeAllAudits),
      canComplete: canCompleteAudit,
    });
  } catch (cause) {
    const reason = makeShelfError(cause);
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
