import { AuditAssetStatus } from "@prisma/client";
import { AuditStatus } from "@prisma/client";
import type { AssetType } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import type {
  AuditAssignment,
  AuditSession,
  Organization,
} from "@prisma/client";
import type { UserOrganization } from "@prisma/client";
import type { ITXClientDenyList } from "@prisma/client/runtime/library";
import { deleteConfirmationMatches, isAuditCompleted } from "@shelf/labels";
import chunk from "lodash/chunk";
import { z } from "zod";

import type { SortingDirection } from "~/components/list/filters/sort-by";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { db } from "~/database/db.server";
import { LONG_TRANSACTION_OPTIONS } from "~/database/transaction-options.server";
import { ASSET_MODEL_IMAGE_SELECT } from "~/modules/asset/image-select";
import { resolveAssetSearchIds } from "~/modules/asset/search-ids.server";
import type { CustodySearchScope } from "~/modules/asset/search-union.server";
import { splitAssetSearchTerms } from "~/modules/asset/search.server";
import {
  ASSET_IMAGE_RESIGN_LIMITS,
  refreshExpiredAssetImages,
} from "~/modules/asset/service.server";
import {
  AUDIT_CLOSED_TO_COMMENTS_MESSAGE,
  auditAcceptsComments,
} from "~/modules/audit/comment-policy";
import {
  canCompleteAudit,
  SHARED_AUDIT_COMPLETION_MESSAGE,
} from "~/modules/audit/completion-policy";
import {
  createAssetNotesForAuditAddition,
  createAssetNotesForAuditRemoval,
} from "~/modules/note/service.server";
import { recordAuditScanNonFatal } from "~/modules/scan/service.server";
import { USER_NAME_SELECT } from "~/modules/user/fields";
import type { ClientHint } from "~/utils/client-hints";
import { redactCustodianForViewer } from "~/utils/custody-visibility.server";
import type { RawFormatPrefs } from "~/utils/date-format";
import { assertBulkDeleteConfirmed } from "~/utils/delete-confirmation.server";
import type { ErrorLabel } from "~/utils/error";
import {
  isHandledClientError,
  isLikeShelfError,
  rethrowIfClientError,
  ShelfError,
} from "~/utils/error";
import { getRedirectUrlFromRequest } from "~/utils/http";
import { ALL_SELECTED_KEY, resolveListSort } from "~/utils/list";
import { Logger } from "~/utils/logger";
import { wrapUserLinkForNote } from "~/utils/markdoc-wrappers";
import {
  assertAssetsBelongToOrg,
  assertUsersBelongToOrg,
  filterUsersInOrg,
} from "~/utils/org-validation.server";
import { QueueNames, scheduler } from "~/utils/scheduler.server";
import { removePublicFile } from "~/utils/storage.server";
import type { UserNameFields } from "~/utils/user";
import { resolveUserDisplayName } from "~/utils/user";

import { AUDIT_FILTER_TYPES } from "./audit-filter-utils";
import type { AuditFilterType } from "./audit-filter-utils";
import { AUDIT_SORTING_OPTIONS } from "./constants";
import {
  sendAuditCancelledEmails,
  sendAuditCompletedEmail,
} from "./email-helpers";
import {
  createAssetScanNote,
  createAuditCreationNote,
  createAuditStartedNote,
  createAuditResumedNote,
  createAuditCompletedNote,
  createAuditUpdateNote,
  createDueDateChangedNote,
  createAssigneesChangedNote,
  createAssetsAddedToAuditNote,
  createAssetRemovedFromAuditNote,
  createAssetsRemovedFromAuditNote,
  createAssetScanRemovedNote,
  createAuditCountUpdatedNote,
} from "./helpers.server";
import type {
  AuditLocatedLineKind,
  AuditResult,
  AuditUnitScope,
} from "./quantity";
import {
  auditLineCountsFromRows,
  auditResultLines,
  auditUnitScope,
  expectedQuantityFor,
  locatedLineKind,
  MAX_AUDIT_FOUND_QUANTITY,
  scopedExpectedUnits,
  summarizeAudit,
  withoutScopeCustodian,
} from "./quantity";
import type { AuditSchedulerData } from "./types";
import { recordEvent, recordEvents } from "../activity-event/service.server";
import { resolveAssetImage } from "../asset/image-resolution";
import { unitsPlacedOnce } from "../asset/placed-units";
import { getPrimaryLocation, isQuantityTracked } from "../asset/utils";
import { TAG_WITH_COLOR_SELECT } from "../tag/constants";
const label: ErrorLabel = "Audit";

/**
 * Options for every transaction that locks or writes an audit's session row:
 * the writers that take {@link lockAuditSession} (scans, recounts, scan
 * removals, completion, add-assets chunks, removing assets), the audit edit
 * in `updateAuditSession`, comments and photo notes (the
 * `assertAuditAcceptsCommentsOnLockedRow` transactions, including
 * `createWhileAuditAcceptsComments`), and archiving or deleting audits.
 *
 * Waiting for the row counts toward the transaction's `timeout`, and the one
 * ahead uses these same options, so no writer of the row is held to Prisma's
 * 5 s default behind a longer one. Together `maxWait` (the wait for a pooled
 * connection) and `timeout` stay under the companion's 20 s request timeout
 * (`REQUEST_TIMEOUT_MS` in `apps/companion/lib/api/client.ts`): the phone
 * retries a timed-out scan, removal or completion once, and that retry must
 * not queue behind its own first attempt, which has already given up.
 * The add-assets chunks and bulk asset removal, which the companion never
 * calls, use {@link AUDIT_LOCK_BULK_TRANSACTION_OPTIONS}: the same timeout
 * with a longer connection wait.
 */
export const AUDIT_LOCK_TRANSACTION_OPTIONS = {
  maxWait: 2_000,
  timeout: 17_000,
} as const;

/**
 * {@link AUDIT_LOCK_TRANSACTION_OPTIONS} for the two writers of the session
 * row that the companion never calls: each add-assets chunk and bulk asset
 * removal (`removeAssetsFromAudit`), both web only. With no phone retry to
 * outrun, they keep the longer wait for a pooled connection that large
 * writes get (`LONG_TRANSACTION_OPTIONS.maxWait`), so a busy pool does not
 * stop an add partway; the timeout is the shared one.
 */
export const AUDIT_LOCK_BULK_TRANSACTION_OPTIONS = {
  ...AUDIT_LOCK_TRANSACTION_OPTIONS,
  maxWait: LONG_TRANSACTION_OPTIONS.maxWait,
} as const;

/**
 * Rejects writes against archived audits.
 * Call immediately after loading the session in every mutating service
 * so the archive/read-only contract is enforced server-side.
 */
function assertAuditNotArchived(
  status: AuditStatus,
  details: { auditSessionId: string; organizationId: string }
) {
  if (status === AuditStatus.ARCHIVED) {
    throw new ShelfError({
      cause: null,
      message: "Archived audits are read-only.",
      additionalData: details,
      label,
      status: 400,
    });
  }
}

/**
 * Refuses a new comment on a finished audit.
 *
 * @param status - The audit's current status
 * @param details - Identifies the audit in the error's additional data
 * @throws {ShelfError} 400 when the audit is completed, cancelled or archived
 */
export function assertAuditAcceptsComments(
  status: AuditStatus,
  details: { auditSessionId: string; organizationId: string }
) {
  if (!auditAcceptsComments(status)) {
    throw new ShelfError({
      cause: null,
      message: AUDIT_CLOSED_TO_COMMENTS_MESSAGE,
      additionalData: { ...details, status },
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }
}

/**
 * Runs a comment write while the audit is held open for it.
 *
 * Checking the status and then inserting leaves a gap: a complete or cancel can
 * commit in between, and the comment lands on a finished audit. Locking the
 * audit row first closes it in both orders. If the transition commits first, the
 * lock waits for it and then reads the finished status, so the comment is
 * refused. If the comment takes the lock first, the transition's own guarded
 * write waits, and the comment becomes part of the audit before it closes.
 *
 * Every audit writer takes this row first too (`lockAuditSession`, FOR NO
 * KEY UPDATE, which this FOR UPDATE waits for and blocks), so comments and
 * writers queue on the one row and never lock in two orders.
 *
 * @param auditSessionId - The audit the comment belongs to
 * @param organizationId - Its organization
 * @param write - Creates the comment, through the transaction it is handed
 * @returns Whatever `write` returns
 * @throws {ShelfError} 404 when the audit is not in the organization; 400 when
 *   it no longer accepts comments
 */
export async function createWhileAuditAcceptsComments<T>(
  {
    auditSessionId,
    organizationId,
  }: { auditSessionId: string; organizationId: string },
  write: (tx: Omit<ExtendedPrismaClient, ITXClientDenyList>) => Promise<T>
): Promise<T> {
  return db.$transaction(async (tx) => {
    await assertAuditAcceptsCommentsOnLockedRow(tx, {
      auditSessionId,
      organizationId,
    });

    return write(tx);
  }, AUDIT_LOCK_TRANSACTION_OPTIONS);
}

/**
 * Takes the audit row and refuses unless it still accepts comments.
 *
 * For a caller that already has a transaction of its own; everything else goes
 * through {@link createWhileAuditAcceptsComments}.
 *
 * @param tx - The caller's transaction, which must hold the lock until it ends
 * @param auditSessionId - The audit the comment belongs to
 * @param organizationId - Its organization
 * @throws {ShelfError} 404 when the audit is not in the organization; 400 when
 *   it no longer accepts comments
 */
export async function assertAuditAcceptsCommentsOnLockedRow(
  tx: Omit<ExtendedPrismaClient, ITXClientDenyList>,
  {
    auditSessionId,
    organizationId,
  }: { auditSessionId: string; organizationId: string }
): Promise<void> {
  const [session] = await tx.$queryRaw<{ status: AuditStatus }[]>`
    SELECT status FROM "AuditSession"
    WHERE id = ${auditSessionId} AND "organizationId" = ${organizationId}
    FOR UPDATE
  `;

  if (!session) {
    throw new ShelfError({
      cause: null,
      message: "Audit not found",
      additionalData: { auditSessionId, organizationId },
      label,
      status: 404,
      shouldBeCaptured: false,
    });
  }

  assertAuditAcceptsComments(session.status, {
    auditSessionId,
    organizationId,
  });
}

export const AUDIT_LIST_INCLUDE = {
  createdBy: {
    select: {
      firstName: true,
      lastName: true,
      displayName: true,
      email: true,
      profilePicture: true,
    },
  },
  assignments: {
    include: {
      user: {
        select: {
          firstName: true,
          lastName: true,
          displayName: true,
          email: true,
          profilePicture: true,
        },
      },
    },
  },
  _count: {
    select: {
      assets: true,
      scans: true,
      assignments: true,
    },
  },
} satisfies Prisma.AuditSessionInclude;

export type AuditScopeMeta = {
  contextType?: string | null;
  contextName?: string | null;
  /**
   * The locations a location audit covers (child locations included when the
   * auditor chose them). A quantity-tracked asset then expects only the units
   * placed there. See `auditUnitScope` in `./quantity.ts`.
   */
  locationIds?: string[] | null;
  /** The kits a kit audit covers: a pool expects the units in these kits. */
  kitIds?: string[] | null;
  /** The person a custody audit covers: a pool expects the units they hold. */
  custodianUserId?: string | null;
};

export type CreateAuditSessionInput = {
  name: string;
  description?: string | null;
  assetIds: string[];
  organizationId: string;
  createdById: string;
  /** User ids to assign. Every id must belong to a workspace member. */
  assigneeIds?: string[];
  /**
   * What happens to an assignee who is not a workspace member. `"reject"`
   * (the default) fails the create with a 400, for ids a person just picked.
   * `"drop"` leaves them out, for a team carried over from an older audit
   * whose members may have left since.
   */
  nonMemberAssignees?: "reject" | "drop";
  scopeMeta?: AuditScopeMeta | null;
  dueDate?: Date;
};

export type AuditExpectedAsset = {
  id: string;
  name: string;
  auditAssetId: string;
  /**
   * Units expected and counted on this row (see `./quantity.ts`). Both null
   * for an individual asset; `foundQuantity` null until it is counted.
   */
  expectedQuantity: number | null;
  foundQuantity: number | null;
  /** `Asset.unitOfMeasure`, for labelling the counts. */
  unitOfMeasure: string | null;
  /** The row's stored status: MISSING once a finished audit closed it unscanned. */
  status: AuditAssetStatus;
  auditNotesCount?: number;
  auditImagesCount?: number;
  mainImage?: string | null;
  thumbnailImage?: string | null;
  locationName?: string | null;
  /** Asset category name (only loaded on the mobile audit detail path). */
  categoryName?: string | null;
  /**
   * Display name of the team member holding the asset (custody.custodian).
   * Prefers User.displayName → first+last → TeamMember.name. Null if the
   * asset isn't currently in custody, if the viewer may not see who holds it,
   * or on paths that don't load it.
   */
  custodianName?: string | null;
};

export type CreateAuditSessionResult = {
  session: AuditSession & { assignments: AuditAssignment[] };
  expectedAssets: AuditExpectedAsset[];
};

export type GetAuditSessionResult = {
  session: AuditSession & {
    assignments: (AuditAssignment & {
      user: UserNameFields & {
        id: string;
        email: string;
        profilePicture: string | null;
      };
    })[];
    createdBy: UserNameFields & {
      id: string;
      email: string;
      profilePicture: string | null;
    };
  };
  expectedAssets: AuditExpectedAsset[];
};

/**
 * Input parameters for recording an audit scan.
 * Contains all necessary information to persist a scan event to the database.
 */
export type RecordAuditScanInput = {
  /** The ID of the audit session this scan belongs to */
  auditSessionId: string;
  /** The scanned QR code or barcode value */
  qrId: string;
  /** The ID of the asset that was scanned */
  assetId: string;
  /**
   * Deliberately absent: whether the asset was expected is NOT an input.
   * A scanning device's copy of the expected list goes stale, so
   * `recordAuditScan` derives it from the audit's own AuditAsset row inside
   * the transaction. Callers may still accept an `isExpected` flag on the
   * wire for older clients, but must not forward it.
   */
  /** The ID of the user who performed the scan */
  userId: string;
  /** The organization ID for security validation */
  organizationId: string;
  /** The scanning device's User-Agent, stored on the asset's scan record */
  userAgent?: string | null;
  /**
   * Units the auditor counted, for a quantity-tracked asset. Ignored for
   * individual assets. On a quantity-tracked asset a scan without a count is
   * not recorded (the result asks for one, see {@link AuditScanCountRequired})
   * unless `acceptUncounted` is set. Scanning an already-scanned
   * quantity-tracked asset again with a count replaces the count.
   */
  foundQuantity?: number | null;
  /**
   * Records a quantity-tracked scan that carries no count as Found with no
   * count, instead of asking for one. Reserved for clients that cannot ask:
   * app builds without the audit count prompt, whose queued scans would
   * otherwise fail for good.
   */
  acceptUncounted?: boolean;
};

/**
 * Returned instead of recording, when a quantity-tracked asset is scanned
 * without a count. Nothing was written; the caller asks the auditor for a
 * count and scans again with `foundQuantity`.
 */
export type AuditScanCountRequired = {
  status: "count-required";
  assetId: string;
  assetTitle: string;
  /** The row's expected-units snapshot (the asset's stock when there is no row yet). */
  expectedQuantity: number;
  /** The count already on the row, null when it has none. */
  foundQuantity: number | null;
  unitOfMeasure: string | null;
};

/**
 * Result returned after successfully recording an audit scan.
 * Contains the scan ID and updated audit statistics.
 */
export type RecordAuditScanResult = {
  status: "recorded";
  /** The ID of the newly created scan record */
  scanId: string;
  /** The ID of the associated audit asset record, if one exists */
  auditAssetId: string | null;
  /** Updated count of found assets in the audit */
  foundAssetCount: number;
  /** Updated count of unexpected assets in the audit */
  unexpectedAssetCount: number;
  /** The row's expected-units snapshot. Null for individual assets. */
  expectedQuantity: number | null;
  /** The row's count after this scan. Null for individual assets and uncounted scans. */
  foundQuantity: number | null;
};

/**
 * Represents a single scan in an audit session.
 * Used when fetching existing scans to restore audit state.
 */
export type AuditScanData = {
  /** AuditScan row id — the identity that survives asset deletion */
  id: string;
  /** The QR code or barcode that was scanned */
  code: string;
  /** The ID of the asset that was scanned */
  assetId: string;
  /** The type of item scanned (currently only 'asset' is supported) */
  type: "asset" | "kit";
  /** When the scan occurred */
  scannedAt: Date;
  /** Whether this asset was expected in the audit */
  isExpected: boolean;
  /** Asset title for display */
  assetTitle: string;
  /** The audit asset ID for notes/images */
  auditAssetId: string | null;
  /** Number of notes on this audit asset */
  auditNotesCount: number;
  /** Number of images on this audit asset */
  auditImagesCount: number;
  /** Asset location name for display */
  assetLocationName: string | null;
  /** True when the scanned asset has since been deleted. */
  assetDeleted: boolean;
  /**
   * Units expected and counted on this row (see `./quantity.ts`). Both null
   * for an individual asset; `foundQuantity` null until it is counted.
   */
  expectedQuantity: number | null;
  foundQuantity: number | null;
  /** `Asset.unitOfMeasure`, for labelling the counts. */
  unitOfMeasure: string | null;
};

/**
 * Reads the expected units for one scanned asset whose row has no snapshot
 * yet, through the given client (the open transaction when there is one).
 */
type SnapshotForRow = (
  client: Pick<typeof db, "assetLocation" | "assetKit" | "custody">
) => Promise<number | null>;

/**
 * The expected-units snapshot for new audit rows, keyed by asset id.
 *
 * A scoped audit expects the units in its scope: placed at its locations
 * (`AssetLocation.quantity`), held in its kits (`AssetKit.quantity`) or held
 * by its person (`Custody.quantity`). Never more than the pool. Manual and
 * kit-driven placements are separate views of the same units, each bounded by
 * `Asset.quantity` on its own, so a location audit counts the units both
 * claim once (see `unitsPlacedOnce`). A pool with no units in scope, and
 * every pool of an unscoped audit, expects the whole pool (see
 * `scopedExpectedUnits`). Individual assets get null.
 *
 * @param assets - the assets getting rows, with their type and stock
 * @param scope - the audit's unit scope, or null
 * @param client - the database client or open transaction
 */
async function snapshotExpectedQuantities(
  assets: ReadonlyArray<{
    id: string;
    type: AssetType | null;
    quantity: number | null;
  }>,
  scope: AuditUnitScope | null,
  client: Pick<typeof db, "assetLocation" | "assetKit" | "custody">
): Promise<Map<string, number | null>> {
  const snapshots = new Map<string, number | null>(
    assets.map((asset) => [asset.id, expectedQuantityFor(asset)])
  );
  const pools = assets.filter((asset) => isQuantityTracked(asset));
  if (!scope || pools.length === 0) return snapshots;

  const poolIds = { in: pools.map((asset) => asset.id) };
  if (scope.kind === "locations") {
    // Every placement of the pools, not only those in scope: how many units
    // the two axes both claim depends on the totals.
    const placements = await client.assetLocation.findMany({
      where: { assetId: poolIds },
      select: {
        assetId: true,
        locationId: true,
        assetKitId: true,
        quantity: true,
      },
    });
    const placementsByPool = new Map<string, typeof placements>();
    for (const placement of placements) {
      const rows = placementsByPool.get(placement.assetId) ?? [];
      rows.push(placement);
      placementsByPool.set(placement.assetId, rows);
    }
    const locationIds = new Set(scope.locationIds);
    for (const pool of pools) {
      const poolUnits = pool.quantity ?? 0;
      snapshots.set(
        pool.id,
        scopedExpectedUnits(
          unitsPlacedOnce({
            placements: placementsByPool.get(pool.id) ?? [],
            pool: poolUnits,
            locationIds,
          }),
          poolUnits
        )
      );
    }
    return snapshots;
  }
  const sums =
    scope.kind === "kits"
      ? await client.assetKit.groupBy({
          by: ["assetId"],
          where: { assetId: poolIds, kitId: { in: scope.kitIds } },
          _sum: { quantity: true },
        })
      : await client.custody.groupBy({
          by: ["assetId"],
          where: {
            assetId: poolIds,
            custodian: { userId: scope.custodianUserId },
          },
          _sum: { quantity: true },
        });
  const scopedById = new Map(
    sums.map((row) => [row.assetId, row._sum.quantity ?? 0])
  );
  for (const pool of pools) {
    snapshots.set(
      pool.id,
      scopedExpectedUnits(scopedById.get(pool.id) ?? 0, pool.quantity ?? 0)
    );
  }
  return snapshots;
}

export async function createAuditSession(
  input: CreateAuditSessionInput
): Promise<CreateAuditSessionResult> {
  const {
    name,
    description,
    assetIds,
    organizationId,
    createdById,
    assigneeIds,
    nonMemberAssignees = "reject",
    scopeMeta,
    dueDate,
  } = input;

  const uniqueAssetIds = Array.from(new Set(assetIds));

  if (uniqueAssetIds.length === 0) {
    throw new ShelfError({
      cause: null,
      message: "You need to select at least one asset to start an audit.",
      label,
      additionalData: { organizationId, createdById },
      status: 400,
    });
  }

  const assets = await db.asset.findMany({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: existence check for audit scope; audits may include archived assets (e.g. created from a kit)
    where: {
      id: { in: uniqueAssetIds },
      organizationId,
    },
    select: {
      id: true,
      title: true,
      type: true,
      quantity: true,
      unitOfMeasure: true,
    },
  });

  if (assets.length !== uniqueAssetIds.length) {
    throw new ShelfError({
      cause: null,
      message:
        "Some of the selected assets could not be found. Please refresh the page and try again.",
      label,
      additionalData: { organizationId, createdById, assetIds: uniqueAssetIds },
      status: 400,
    });
  }

  const expectedQuantities = await snapshotExpectedQuantities(
    assets,
    auditUnitScope(scopeMeta),
    db
  );

  // Only add assignees who are explicitly selected
  // Creator is NOT automatically added as an assignee
  const requestedAssigneeIds = Array.from(new Set(assigneeIds ?? []));

  const result = await db.$transaction(
    async (tx) => {
      // Only workspace members may be assigned: the assignment gives them
      // access to the audit. Read inside the transaction, so a member removed
      // a moment earlier is either refused or dropped, never assigned.
      let uniqueAssigneeIds = requestedAssigneeIds;
      if (nonMemberAssignees === "drop") {
        uniqueAssigneeIds = await filterUsersInOrg(
          { userIds: requestedAssigneeIds, organizationId },
          tx
        );
      } else {
        await assertUsersBelongToOrg(
          { userIds: requestedAssigneeIds, organizationId },
          tx
        );
      }

      const session = await tx.auditSession.create({
        data: {
          name,
          description,
          organizationId,
          createdById,
          expectedAssetCount: assets.length,
          missingAssetCount: assets.length,
          scopeMeta: scopeMeta ?? undefined,
          dueDate,
        },
      });

      if (assets.length > 0) {
        await tx.auditAsset.createMany({
          data: assets.map((asset) => ({
            auditSessionId: session.id,
            assetId: asset.id,
            expected: true,
            expectedQuantity: expectedQuantities.get(asset.id) ?? null,
          })),
        });
      }

      if (uniqueAssigneeIds.length > 0) {
        await tx.auditAssignment.createMany({
          data: uniqueAssigneeIds.map((userId) => ({
            auditSessionId: session.id,
            userId,
            // LEAD/PARTICIPANT roles are reserved; every assignee is a peer today
            role: undefined,
          })),
          skipDuplicates: true,
        });

        // One event per assignee, the same shape updateAuditSession records, so
        // a count of assignments reads one action whether the person was picked
        // at creation or added by an edit.
        await recordEvents(
          uniqueAssigneeIds.map((targetUserId) => ({
            organizationId,
            actorUserId: createdById,
            action: "AUDIT_ASSIGNEE_ADDED" as const,
            entityType: "AUDIT" as const,
            entityId: session.id,
            auditSessionId: session.id,
            targetUserId,
          })),
          tx
        );
      }

      const sessionWithAssignments = await tx.auditSession.findFirst({
        where: { id: session.id, organizationId },
        include: {
          assignments: true,
        },
      });

      if (!sessionWithAssignments) {
        throw new ShelfError({
          cause: null,
          message: "Unable to load the newly created audit session.",
          label,
          additionalData: { sessionId: session.id },
        });
      }

      // Create automatic note for audit creation
      await createAuditCreationNote({
        auditSessionId: session.id,
        createdById,
        expectedAssetCount: assets.length,
        tx,
      });

      // Activity event: AUDIT_CREATED.
      await recordEvent(
        {
          organizationId,
          actorUserId: createdById,
          action: "AUDIT_CREATED",
          entityType: "AUDIT",
          entityId: session.id,
          auditSessionId: session.id,
          meta: { expectedAssetCount: assets.length },
        },
        tx
      );

      // Fetch the created audit assets to get their IDs
      const createdAuditAssets = await tx.auditAsset.findMany({
        where: {
          auditSessionId: session.id,
          expected: true,
        },
        select: {
          id: true,
          assetId: true,
        },
      });

      // Create a map for quick lookup
      const auditAssetMap = new Map(
        createdAuditAssets.map((aa) => [aa.assetId, aa.id])
      );

      // One note on each asset's own timeline, in this transaction so a
      // failure rolls the audit back instead of leaving it half recorded.
      await createAssetNotesForAuditAddition(
        {
          assetIds: assets.map((asset) => asset.id),
          userId: createdById,
          organizationId,
          audit: { id: session.id, name: session.name },
        },
        tx
      );

      return {
        session: sessionWithAssignments,
        expectedAssets: assets.map((asset) => ({
          id: asset.id,
          name: asset.title,
          auditAssetId: auditAssetMap.get(asset.id) ?? "",
          expectedQuantity: expectedQuantities.get(asset.id) ?? null,
          foundQuantity: null,
          unitOfMeasure: asset.unitOfMeasure,
          status: AuditAssetStatus.PENDING,
        })),
      } satisfies CreateAuditSessionResult;
    },
    // The asset rows, the membership check, the assignee events and the
    // notes all share this transaction; a large audit outgrows the 5s default.
    { timeout: 15_000 }
  );

  return result;
}

/**
 * Updates an audit session's details (name, description, due date, and/or assignees).
 * Creates automatic notes for tracked changes.
 * Optimized to perform minimal database queries.
 *
 * `assigneeUserIds` is the FULL desired set: undefined leaves assignments
 * untouched, an empty array removes everyone. Returns who was added and
 * removed so the caller can notify the newcomers.
 */
export async function updateAuditSession({
  id,
  organizationId,
  userId,
  data,
}: {
  id: string;
  organizationId: string;
  userId: string;
  data: {
    name?: string;
    description?: string | null;
    dueDate?: Date | null;
    assigneeUserIds?: string[];
  };
}) {
  // Use transaction to ensure atomicity
  return db.$transaction(
    async (tx) => {
      // Serialise concurrent edits of the same audit: a second editor waits
      // here and then reads the list the first one committed, so a person
      // both admins added is inserted, noted and emailed exactly once instead
      // of the second insert failing on the unique assignment. Scoped to the
      // workspace so an audit id from another one locks nothing before its 404.
      // NO KEY UPDATE, not UPDATE: it still serialises edits, but lets a member
      // removal write a note on this audit while this edit waits on that
      // member's membership lock, instead of the two deadlocking.
      await lockAuditSession(tx, { auditSessionId: id, organizationId });

      // Fetch the current audit to track changes
      const currentAudit = await tx.auditSession.findUnique({
        where: { id, organizationId },
        select: {
          name: true,
          description: true,
          status: true,
          dueDate: true,
          assignments: {
            select: {
              userId: true,
            },
          },
        },
      });

      if (!currentAudit) {
        throw new ShelfError({
          cause: null,
          message: "Audit not found",
          additionalData: { id, organizationId },
          label: "Audit",
          status: 404,
        });
      }

      assertAuditNotArchived(currentAudit.status, {
        auditSessionId: id,
        organizationId,
      });

      if (currentAudit.status === AuditStatus.CANCELLED) {
        throw new ShelfError({
          cause: null,
          message: "Cancelled audits cannot be edited.",
          additionalData: { id, organizationId },
          label: "Audit",
          status: 400,
        });
      }

      if (currentAudit.status === AuditStatus.COMPLETED) {
        throw new ShelfError({
          cause: null,
          message: "Completed audits cannot be edited.",
          additionalData: { id, organizationId },
          label: "Audit",
          status: 400,
        });
      }

      // Track what changed for activity logging
      const changes: Array<{ field: string; from: string; to: string }> = [];

      // Assignees are diffed as sets: whoever is in the new list but not the
      // old is added, whoever is in the old list but not the new is removed.
      const currentAssigneeIds = currentAudit.assignments.map(
        (assignment) => assignment.userId
      );
      const nextAssigneeIds =
        data.assigneeUserIds === undefined
          ? undefined
          : Array.from(new Set(data.assigneeUserIds));
      const addedAssigneeIds = nextAssigneeIds
        ? nextAssigneeIds.filter((id) => !currentAssigneeIds.includes(id))
        : [];
      const removedAssigneeIds = nextAssigneeIds
        ? currentAssigneeIds.filter((id) => !nextAssigneeIds.includes(id))
        : [];

      // Added assignees arrive from the form: prove they are workspace
      // members before the assignments give them access to the audit.
      await assertUsersBelongToOrg(
        { userIds: addedAssigneeIds, organizationId },
        tx
      );

      // Track basic field changes
      if (data.name !== undefined && data.name !== currentAudit.name) {
        changes.push({
          field: "name",
          from: currentAudit.name,
          to: data.name,
        });
      }

      if (
        data.description !== undefined &&
        data.description !== currentAudit.description
      ) {
        changes.push({
          field: "description",
          from: currentAudit.description || "(empty)",
          to: data.description || "(empty)",
        });
      }

      // Check if due date changed
      const dueDateChanged =
        data.dueDate !== undefined &&
        ((currentAudit.dueDate === null && data.dueDate !== null) ||
          (currentAudit.dueDate !== null && data.dueDate === null) ||
          (currentAudit.dueDate !== null &&
            data.dueDate !== null &&
            currentAudit.dueDate.getTime() !== data.dueDate.getTime()));

      const assigneesChanged =
        addedAssigneeIds.length > 0 || removedAssigneeIds.length > 0;

      // Single update for all audit session fields
      const updatedAudit = await tx.auditSession.update({
        where: { id, organizationId },
        data: {
          name: data.name,
          description: data.description,
          dueDate: data.dueDate,
        },
      });

      // Two batch operations cover any size of assignee change
      if (removedAssigneeIds.length > 0) {
        await tx.auditAssignment.deleteMany({
          where: { auditSessionId: id, userId: { in: removedAssigneeIds } },
        });
      }
      if (addedAssigneeIds.length > 0) {
        await tx.auditAssignment.createMany({
          data: addedAssigneeIds.map((userId) => ({
            auditSessionId: id,
            userId,
          })),
          skipDuplicates: true,
        });
      }

      // Create all activity notes in batch (minimize DB round trips)
      const notePromises: Promise<any>[] = [];

      // Basic field changes note
      if (changes.length > 0) {
        notePromises.push(
          createAuditUpdateNote({
            auditSessionId: id,
            userId,
            changes,
            tx,
          })
        );
      }

      // Due date change note
      if (dueDateChanged) {
        notePromises.push(
          createDueDateChangedNote({
            auditSessionId: id,
            userId,
            oldDate: currentAudit.dueDate,
            newDate: data.dueDate!,
            tx,
          })
        );
      }

      // One note for the whole assignee change, plus one event per person so
      // reports can count assignments without parsing note text.
      if (assigneesChanged) {
        notePromises.push(
          createAssigneesChangedNote({
            auditSessionId: id,
            userId,
            addedUserIds: addedAssigneeIds,
            removedUserIds: removedAssigneeIds,
            tx,
          })
        );
        // One batched write: recordEvents resolves the actor once and
        // inserts every row together, so a large team change costs the
        // transaction two statements, not two per person.
        const assigneeEvent = (
          action: "AUDIT_ASSIGNEE_ADDED" | "AUDIT_ASSIGNEE_REMOVED",
          targetUserId: string
        ) => ({
          organizationId,
          actorUserId: userId,
          action,
          entityType: "AUDIT" as const,
          entityId: id,
          auditSessionId: id,
          targetUserId,
        });
        notePromises.push(
          recordEvents(
            [
              ...addedAssigneeIds.map((targetUserId) =>
                assigneeEvent("AUDIT_ASSIGNEE_ADDED", targetUserId)
              ),
              ...removedAssigneeIds.map((targetUserId) =>
                assigneeEvent("AUDIT_ASSIGNEE_REMOVED", targetUserId)
              ),
            ],
            tx
          )
        );
      }

      // Execute all note creations in parallel
      if (notePromises.length > 0) {
        await Promise.all(notePromises);
      }

      return { audit: updatedAudit, addedAssigneeIds, removedAssigneeIds };
    },
    // It locks the audit's session row, so it waits like every writer of
    // that row (see AUDIT_LOCK_TRANSACTION_OPTIONS).
    AUDIT_LOCK_TRANSACTION_OPTIONS
  );
}

export async function getAuditSessionDetails({
  id,
  organizationId,
  userOrganizations,
  request,
  refreshExpectedAssetImages,
  custodyVisibility,
}: {
  id: AuditSession["id"];
  organizationId: string;
  userOrganizations?: Pick<UserOrganization, "organizationId">[];
  request?: Request;
  /**
   * Re-sign lapsed photo URLs on the expected assets. Pass `true` only from a
   * caller that renders `expectedAssets`; a caller that reads `session` alone
   * passes `false` and makes no storage calls. Required so every caller states
   * which one it is.
   */
  refreshExpectedAssetImages: boolean;
  /**
   * The viewer and their `access.custody.seeAll`. The returned `session`
   * carries every audited asset with its custody, and callers send it to the
   * client whole, so the custodians the viewer may not see are emptied here.
   */
  custodyVisibility: { canSeeAllCustody: boolean; userId: string };
}): Promise<GetAuditSessionResult> {
  try {
    const otherOrganizationIds = userOrganizations?.map(
      (org) => org.organizationId
    );

    const session = await db.auditSession.findFirst({
      where: {
        OR: [
          { id, organizationId },
          ...(userOrganizations?.length
            ? [{ id, organizationId: { in: otherOrganizationIds } }]
            : []),
        ],
      },
      include: {
        assignments: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                displayName: true,
                email: true,
                profilePicture: true,
              },
            },
          },
        },
        createdBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            displayName: true,
            email: true,
            profilePicture: true,
          },
        },
        assets: {
          include: {
            asset: {
              select: {
                id: true,
                title: true,
                unitOfMeasure: true,
                mainImage: true,
                thumbnailImage: true,
                // Lets the re-sign below tell a lapsed photo URL.
                mainImageExpiration: true,
                // Model cover image for assets with no image of their own
                ...ASSET_MODEL_IMAGE_SELECT,
                // Asset-code resolution: surface code data so the audit
                // field worker can match the physical asset to the row.
                // See `app/modules/barcode/display.ts`.
                sequentialId: true,
                preferredBarcodeId: true,
                qrCodes: { take: 1, select: { id: true } },
                barcodes: { select: { id: true, type: true, value: true } },
                assetLocations: {
                  select: {
                    location: {
                      select: {
                        name: true,
                      },
                    },
                  },
                },
                // why: surface category + active custodian on the
                // audit detail row so the field worker can find the
                // asset without leaving the audit context. The mobile
                // endpoint plumbs these straight through to
                // AuditExpectedAsset.
                category: {
                  select: {
                    name: true,
                  },
                },
                custody: {
                  select: {
                    custodian: {
                      select: {
                        // Required by `redactCustodianForViewer` to recognise
                        // the viewer's own custody.
                        userId: true,
                        name: true,
                        user: {
                          select: {
                            firstName: true,
                            lastName: true,
                            displayName: true,
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            _count: {
              select: {
                notes: {
                  where: { type: "COMMENT" },
                },
                images: true,
              },
            },
          },
        },
      },
    });

    if (!session) {
      throw new ShelfError({
        cause: null,
        message: "Audit session not found",
        additionalData: { id, organizationId },
        status: 404,
        label,
      });
    }

    /* User is accessing the audit in the wrong organization. In that case we need special 404 handling. */
    if (
      userOrganizations?.length &&
      session.organizationId !== organizationId &&
      otherOrganizationIds?.includes(session.organizationId)
    ) {
      const redirectTo =
        typeof request !== "undefined"
          ? getRedirectUrlFromRequest(request)
          : undefined;

      throw new ShelfError({
        cause: null,
        title: "Audit not found",
        message: "",
        additionalData: {
          id,
          model: "audit",
          organization: userOrganizations.find(
            (org) => org.organizationId === session.organizationId
          ),
          redirectTo,
        },
        label,
        status: 404,
        shouldBeCaptured: false, // In this case we shouldn't be capturing the error
      });
    }

    // Everything below reads this copy, `custodianName` included.
    const visibleSession = {
      ...withoutScopeCustodian(session),
      assets: session.assets.map((auditAsset) => ({
        ...auditAsset,
        asset: redactCustodianForViewer(
          [auditAsset.asset],
          custodyVisibility
        )[0],
      })),
    };

    const expectedAuditAssets = visibleSession.assets.flatMap((auditAsset) =>
      auditAsset.expected && auditAsset.asset
        ? [{ auditAsset, asset: auditAsset.asset }]
        : []
    );
    const expectedAssetRows = expectedAuditAssets.map(({ asset }) => asset);
    // Only expected rows are rendered, so only they are re-signed. The owning
    // workspace scopes the write-back, since a sibling-workspace session also
    // resolves here. The result lines up with `expectedAuditAssets`.
    const refreshedExpectedAssets = refreshExpectedAssetImages
      ? await refreshExpiredAssetImages(expectedAssetRows, {
          organizationId: session.organizationId,
          ...ASSET_IMAGE_RESIGN_LIMITS,
        })
      : expectedAssetRows;

    const expectedAssets: AuditExpectedAsset[] = expectedAuditAssets.map(
      ({ auditAsset }, index) => {
        // why: prefer the User's display fields when the custodian is a
        // real user; fall back to the TeamMember's name for non-user
        // "external" custodians (contractors etc.). Routes through the
        // shared `resolveUserDisplayName` helper so the precedence
        // (displayName → first+last) stays in one place.
        // `custody` is an array on the quantities data model (an asset can
        // be split across multiple custodians); surface the first row the
        // viewer may see. For a viewer limited to their own custody that is
        // their own row, wherever it sits in the list.
        const custody = auditAsset.asset?.custody;
        const custodian = (
          custodyVisibility.canSeeAllCustody
            ? custody?.[0]
            : custody?.find(
                (row) => row.custodian.userId === custodyVisibility.userId
              )
        )?.custodian;
        const custodianName =
          (custodian?.user && resolveUserDisplayName(custodian.user)) ||
          custodian?.name ||
          null;

        /**
         * Resolve the model-image cascade HERE rather than forwarding the raw
         * columns. This is a hand-written projection, so nothing downstream can
         * reach `asset.assetModel` — `GetAuditSessionResult.session` doesn't
         * even declare the relation. Both consumers of this payload (the mobile
         * audit screen and the web scan drawer) read the flat fields, so an
         * asset inheriting its model's cover renders blank unless it is
         * collapsed at this point.
         *
         * Placeholder stays `null` so the existing client-side "no image"
         * branches keep working — same contract as `serializeAssetImage`.
         */
        const asset = refreshedExpectedAssets[index];
        const image = resolveAssetImage({
          mainImage: asset.mainImage,
          thumbnailImage: asset.thumbnailImage,
          assetModel: asset.assetModel,
        });
        const hasImage = image.source !== "placeholder";

        return {
          id: auditAsset.assetId,
          name: auditAsset.asset?.title ?? "",
          auditAssetId: auditAsset.id, // ID of the AuditAsset record (for notes/images)
          expectedQuantity: auditAsset.expectedQuantity,
          foundQuantity: auditAsset.foundQuantity,
          unitOfMeasure: auditAsset.asset?.unitOfMeasure ?? null,
          status: auditAsset.status,
          auditNotesCount: auditAsset._count?.notes ?? 0,
          auditImagesCount: auditAsset._count?.images ?? 0,
          mainImage: hasImage ? image.fullUrl : null,
          thumbnailImage: hasImage ? image.thumbnailUrl : null,
          // An asset can sit at multiple locations via the AssetLocation
          // pivot; surface only its single primary placement on the row.
          locationName: getPrimaryLocation(auditAsset.asset)?.name ?? null,
          categoryName: auditAsset.asset?.category?.name ?? null,
          custodianName,
        };
      }
    );

    return {
      session: visibleSession,
      expectedAssets,
    };
  } catch (cause) {
    // Re-throw special 404 errors without modification
    if (isLikeShelfError(cause) && cause.additionalData?.model === "audit") {
      throw cause;
    }

    throw new ShelfError({
      cause,
      message: "Failed to load audit session",
      additionalData: { id, organizationId },
      label,
    });
  }
}

/**
 * Schedule the next audit reminder job using PgBoss scheduler
 * This follows the same pattern as booking reminders
 */
export async function scheduleNextAuditJob({
  data,
  when,
}: {
  data: AuditSchedulerData;
  when: Date;
}) {
  try {
    const id = await scheduler.sendAfter(QueueNames.auditQueue, data, {}, when);
    if (id) {
      await db.auditSession.update({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: internal scheduler bookkeeping. data is AuditSchedulerData (no organizationId); callers are the background pg-boss worker and org-validated audit-create/update flows. The id is a trusted internal payload, not user request input; update() requires a unique-only where regardless.
        where: { id: data.id },
        data: { activeSchedulerReference: id },
      });
    }
    Logger.info(
      `Scheduled audit job: ${data.eventType} for audit ${
        data.id
      } at ${when.toISOString()}`
    );
    return id;
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to schedule audit job",
        additionalData: { data, when },
        label: "Audit",
      })
    );
    throw cause;
  }
}

/**
 * Cancel all scheduled reminder jobs for an audit
 * Should be called when audit is completed or cancelled
 *
 * @param auditId - The audit session whose reminders should be cancelled
 * @param organizationId - Caller's organization; scopes the lookup so a
 *   cross-org audit id can never resolve here (defense-in-depth — callers
 *   already org-validate the audit before invoking this helper)
 */
async function cancelAuditReminders(auditId: string, organizationId: string) {
  try {
    const auditSession = await db.auditSession.findFirst({
      where: { id: auditId, organizationId },
      select: { activeSchedulerReference: true },
    });

    if (!auditSession?.activeSchedulerReference) {
      Logger.info(
        `Skipping audit reminder cancellation for audit ${auditId} because no activeSchedulerReference was found.`
      );
      return;
    }

    await scheduler.cancel(auditSession.activeSchedulerReference);
    await db.auditSession.update({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: auditId proven org-owned by the findFirst above (returns early if not found in organizationId); update() requires a unique-only where so organizationId cannot be added here.
      where: { id: auditId },
      data: { activeSchedulerReference: null },
    });
    Logger.info(`Cancelled all reminder jobs for audit ${auditId}`);
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to cancel audit reminder jobs",
        additionalData: { auditId },
        label: "Audit",
      })
    );
  }
}

/** The overview filters that list one split of the located lines. */
const LOCATED_KIND_BY_FILTER: Partial<
  Record<AuditFilterType, AuditLocatedLineKind>
> = {
  FULLY_FOUND: "found",
  COUNTED_SHORT: "countedShort",
  NOT_COUNTED: "notCounted",
};

/**
 * The assets of an audit session, filtered by the request's audit status
 * (`?auditStatus=`) and search (`?s=`). Returned as one page: the audit
 * overview lists every match.
 *
 * The search is the shared asset search, so it reads the same input as the
 * asset index (see `.claude/rules/asset-lists-use-the-shared-search.md`).
 *
 * @param input.request - Carries the status filter and the search
 * @param input.organizationId - Tenant scope
 * @param input.auditSessionId - The audit whose assets are listed
 * @param input.custodySearchScope - Whose custody the search may match by
 *   custodian name (see `custodySearchScopeFor`)
 * @returns The matching assets with their audit data
 * @throws {ShelfError} If the assets cannot be loaded
 */
export async function getAssetsForAuditSession({
  request,
  organizationId,
  auditSessionId,
  custodySearchScope,
}: {
  request: Request;
  organizationId: string;
  auditSessionId: string;
  custodySearchScope: CustodySearchScope;
}) {
  const searchParams = new URL(request.url).searchParams;
  const search = searchParams.get("s") || null;

  // Validate audit status with Zod schema
  const auditStatusSchema = z.object({
    auditStatus: z.enum(AUDIT_FILTER_TYPES).optional(),
  });

  const { auditStatus } = auditStatusSchema.parse({
    auditStatus: searchParams.get("auditStatus") || "ALL",
  });

  try {
    // Build where clause for audit assets based on status filter
    const auditAssetWhere: Prisma.AuditAssetWhereInput = {
      auditSessionId,
    };

    // Apply status filter
    if (auditStatus && auditStatus !== "ALL") {
      switch (auditStatus) {
        case "EXPECTED":
          // Assets that are expected in the audit
          auditAssetWhere.expected = true;
          break;
        case "FOUND":
          // Assets that were found (scanned)
          auditAssetWhere.status = AuditAssetStatus.FOUND;
          break;
        case "FULLY_FOUND":
        case "COUNTED_SHORT":
        case "NOT_COUNTED":
          // Located expected lines; split by their counts below, since the
          // split compares two columns of one row.
          auditAssetWhere.expected = true;
          auditAssetWhere.status = AuditAssetStatus.FOUND;
          break;
        case "MISSING":
          // Assets that are expected but not found
          // During active audits, unscanned assets have PENDING status;
          // after completion they become MISSING.
          auditAssetWhere.expected = true;
          auditAssetWhere.status = {
            in: [AuditAssetStatus.MISSING, AuditAssetStatus.PENDING],
          };
          break;
        case "UNEXPECTED":
          // Assets that were scanned but not expected
          auditAssetWhere.expected = false;
          auditAssetWhere.status = AuditAssetStatus.UNEXPECTED;
          break;
      }
    }
    // If auditStatus is "ALL" or not provided, no filter is applied
    // This shows all assets (expected + unexpected)

    // The split of the located lines each of those filters keeps.
    const locatedKind = LOCATED_KIND_BY_FILTER[auditStatus ?? "ALL"];

    // Get the filtered audit assets
    const matchingAuditAssets = await db.auditAsset.findMany({
      where: auditAssetWhere,
      select: {
        id: true,
        assetId: true,
        expected: true,
        status: true,
        expectedQuantity: true,
        foundQuantity: true,
        // why: so the overview row can SAY it holds evidence. The notes and
        // photos were always reachable — via the Activity feed, or by opening
        // a row on the off-chance — but nothing in the assets table indicated
        // which rows were worth opening. On a 200-asset audit that makes the
        // one damaged item indistinguishable from the 199 clean ones.
        //
        // COMMENT only, matching `getAuditScans`: system notes are audit
        // trail, not something a person wrote about the asset's condition,
        // and counting them would inflate every row to a uniform number.
        _count: {
          select: {
            notes: { where: { type: "COMMENT" } },
            images: true,
          },
        },
      },
    });

    const auditAssets = locatedKind
      ? matchingAuditAssets.filter(
          (row) => locatedLineKind(row) === locatedKind
        )
      : matchingAuditAssets;

    const assetIds = auditAssets.map((aa) => aa.assetId);

    // Create lookup map for audit status data
    const auditStatusMap = new Map(
      auditAssets.map((aa) => [
        aa.assetId,
        {
          auditAssetId: aa.id,
          expected: aa.expected,
          auditStatus: aa.status,
          expectedQuantity: aa.expectedQuantity,
          foundQuantity: aa.foundQuantity,
          auditNotesCount: aa._count.notes,
          auditImagesCount: aa._count.images,
        },
      ])
    );

    if (assetIds.length === 0) {
      return {
        page: 1,
        perPage: 0,
        items: [],
        totalItems: 0,
        totalPages: 0,
        search,
      };
    }

    // Build where clause
    const where: Prisma.AssetWhereInput = {
      organizationId,
      id: { in: assetIds },
    };

    // Search through the shared asset search (comma means "any of these",
    // across every source the asset index searches), limited to this audit's
    // assets so a broad term is only weighed against the audit.
    if (search) {
      const terms = splitAssetSearchTerms(search);
      const matchingIds =
        terms.length > 0
          ? new Set(
              await resolveAssetSearchIds({
                organizationId,
                terms,
                custodySearchScope,
                withinAssetIds: assetIds,
              })
            )
          : // Typed input with no searchable term (whitespace, bare commas)
            // matches nothing, as on the asset index.
            new Set<string>();
      where.id = { in: assetIds.filter((id) => matchingIds.has(id)) };
    }

    // Fetch assets with full details
    const assets = await db.asset.findMany({
      where,
      select: {
        id: true,
        title: true,
        unitOfMeasure: true,
        // Surfaced so the audit row can flag an archived asset with the
        // "Archived" badge (issue #382), and an out-of-service one with its chip.
        archivedAt: true,
        outOfServiceAt: true,
        mainImage: true,
        thumbnailImage: true,
        // Model cover image for assets with no image of their own
        ...ASSET_MODEL_IMAGE_SELECT,
        mainImageExpiration: true,
        // Asset-code resolution fields. Audits are the strongest use case —
        // a field worker matches the physical label to a row. See
        // `app/modules/barcode/display.ts`.
        sequentialId: true,
        preferredBarcodeId: true,
        qrCodes: { take: 1, select: { id: true } },
        barcodes: { select: { id: true, type: true, value: true } },
        category: {
          select: {
            id: true,
            name: true,
            color: true,
          },
        },
        tags: TAG_WITH_COLOR_SELECT,
        assetLocations: {
          select: {
            quantity: true,
            location: {
              select: {
                id: true,
                name: true,
                parentId: true,
                _count: {
                  select: {
                    children: true,
                  },
                },
              },
            },
          },
        },
        custody: {
          select: {
            custodian: {
              select: {
                id: true,
                name: true,
                user: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    displayName: true,
                    email: true,
                    profilePicture: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: {
        title: "asc",
      },
    });

    // Enrich assets with audit status data for "ALL" filter
    const enrichedAssets = assets.map((asset) => ({
      ...asset,
      location: getPrimaryLocation(asset),
      auditData: auditStatusMap.get(asset.id) || null,
    }));

    const totalItems = assets.length;

    return {
      page: 1,
      perPage: totalItems,
      items: enrichedAssets,
      totalItems,
      totalPages: 1,
      search,
    };
  } catch (cause) {
    // A search that matched too many assets is the reader's to fix: they get
    // the message that tells them to narrow it, not a generic failure.
    rethrowIfClientError(cause);
    throw new ShelfError({
      cause,
      message: "Failed to load assets for audit session",
      additionalData: { auditSessionId, organizationId },
      label,
    });
  }
}

/**
 * Detects a Prisma P2003 foreign-key violation specifically on the
 * `AuditScan.assetId` constraint.
 *
 * Used to recognise the TOCTOU race where the scanned asset is deleted or
 * moved to another organization between the pre-transaction guard and
 * `tx.auditScan.create`. Uses a structural check (rather than
 * `instanceof Prisma.PrismaClientKnownRequestError`) to stay consistent with
 * the value-free `@prisma/client` import style used elsewhere in this file,
 * and narrows to the `assetId` FK so unrelated FK failures (e.g. a deleted
 * scanning user hitting `scannedById`) are still reported as real errors.
 *
 * @param cause - The thrown value from the scan transaction.
 * @returns `true` only for a P2003 on the AuditScan asset foreign key.
 */
function isAuditAssetFkViolation(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) {
    return false;
  }
  const code = "code" in cause ? (cause as { code?: unknown }).code : undefined;
  if (code !== "P2003") {
    return false;
  }
  const meta = "meta" in cause ? (cause as { meta?: unknown }).meta : undefined;
  const constraint =
    typeof meta === "object" && meta !== null && "constraint" in meta
      ? String((meta as { constraint?: unknown }).constraint)
      : "";
  const message =
    "message" in cause ? String((cause as { message?: unknown }).message) : "";
  // Prisma reports the constraint in `meta.constraint`; some adapters only
  // include it in the message text, so check both.
  return (
    constraint.includes("AuditScan_assetId_fkey") ||
    message.includes("AuditScan_assetId_fkey")
  );
}

/**
 * Records a scan in the audit session and updates the audit asset status.
 * This allows audits to be persisted and resumed across sessions.
 *
 * @param input - Contains audit session ID, QR code, asset ID, and whether asset was expected
 * @returns Scan ID and updated counts for the audit session
 */
export async function recordAuditScan(
  input: RecordAuditScanInput
): Promise<RecordAuditScanResult | AuditScanCountRequired> {
  const {
    auditSessionId,
    qrId,
    assetId,
    userId,
    organizationId,
    userAgent,
    acceptUncounted = false,
  } = input;

  try {
    // Verify the audit session exists and belongs to the organization
    const session = await db.auditSession.findFirst({
      where: {
        id: auditSessionId,
        organizationId,
      },
    });

    if (!session) {
      throw new ShelfError({
        cause: null,
        message: "Audit session not found",
        additionalData: { auditSessionId, organizationId },
        status: 404,
        label,
      });
    }

    assertAuditNotArchived(session.status, {
      auditSessionId,
      organizationId,
    });

    // Pre-fetch user and asset data for note creation outside the transaction.
    const [scannerUser, scannedAsset] = await Promise.all([
      db.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        },
      }),
      db.asset.findUnique({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries, local-rules/require-archived-at-check-on-asset-queries -- idor-safe: deliberate fetch-then-verify — organizationId is selected and explicitly checked immediately below (`if (!scannedAsset || scannedAsset.organizationId !== organizationId) throw 404`), giving a clean cross-org message instead of a raw P2003.; why: a scanned label must resolve to its asset even when archived; audits badge archived assets
        where: { id: assetId },
        select: {
          id: true,
          title: true,
          organizationId: true,
          sequentialId: true,
          type: true,
          quantity: true,
          unitOfMeasure: true,
        },
      }),
    ]);

    // Guard the AuditScan.assetId foreign key. Without this, a deleted asset,
    // a cross-org asset, or a bogus id reaches `tx.auditScan.create` and
    // surfaces as a raw Prisma P2003 (`AuditScan_assetId_fkey`) wrapped in a
    // captured "Failed to record audit scan". Returning a clean, non-captured
    // 404 keeps Sentry quiet and gives real users a meaningful message when
    // they scan something that is not a valid asset in this workspace.
    //
    // This runs BEFORE the duplicate-scan short-circuit on purpose: a stale
    // AuditScan row pointing at a cross-org/deleted asset (legacy rows from
    // the previously unguarded path, or imported bad data) must not let a
    // retry report success and bypass this check.
    //
    // why: the residual "asset moved to another org between this read and
    // `tx.auditScan.create`" race is not reachable here — `Asset.organizationId`
    // is set at creation and never mutated anywhere in the codebase (org
    // ownership transfer reassigns an org's owner, not an asset's org). The
    // only reachable mid-window race is deletion, handled by the P2003
    // fallback below. An in-transaction SELECT ... FOR UPDATE / composite-FK
    // migration would add lock contention to this hot scan path to guard an
    // unreachable state, so it is intentionally out of scope.
    if (!scannedAsset || scannedAsset.organizationId !== organizationId) {
      throw new ShelfError({
        cause: null,
        message:
          "The scanned asset could not be found in this workspace. It may have been deleted or belong to a different organization.",
        additionalData: { auditSessionId, assetId, organizationId },
        status: 404,
        shouldBeCaptured: false,
        label,
      });
    }

    const isQuantityAsset = isQuantityTracked(scannedAsset);
    // Individual assets count as one: a count sent for one is ignored.
    const count = isQuantityAsset
      ? parseFoundQuantity(input.foundQuantity, { auditSessionId, assetId })
      : null;
    // The snapshot a row gets when it has none yet: a new unexpected row, or
    // an expected row created before audits counted units. Location audits
    // snapshot the units placed at their locations. Read only when a row
    // turns out to need it.
    const snapshotForRow: SnapshotForRow = (client) =>
      isQuantityAsset
        ? snapshotExpectedQuantities(
            [scannedAsset],
            auditUnitScope(session.scopeMeta),
            client
          ).then((snapshots) => snapshots.get(scannedAsset.id) ?? null)
        : Promise.resolve(null);

    // Check if this asset was already scanned in this audit. Read before the
    // count prompt: a scan the client took for a first one, with no count, of
    // an asset the audit already found is answered as already recorded, with
    // its stored count. A first-count prompt there would let the client
    // discard locally a scan the server keeps as Found.
    const existingScan = await db.auditScan.findFirst({
      where: {
        auditSessionId,
        assetId,
      },
      select: {
        id: true,
        auditAssetId: true,
        auditAsset: {
          select: { expectedQuantity: true, foundQuantity: true },
        },
      },
    });

    if (
      !existingScan &&
      isQuantityAsset &&
      count === null &&
      !acceptUncounted
    ) {
      const row = await db.auditAsset.findUnique({
        where: { auditSessionId_assetId: { auditSessionId, assetId } },
        select: { expectedQuantity: true, foundQuantity: true },
      });

      return {
        status: "count-required",
        assetId,
        assetTitle: scannedAsset.title,
        expectedQuantity:
          row?.expectedQuantity ?? (await snapshotForRow(db)) ?? 0,
        foundQuantity: row?.foundQuantity ?? null,
        unitOfMeasure: scannedAsset.unitOfMeasure,
      };
    }

    if (existingScan) {
      // A second scan of a quantity-tracked asset carries a recount.
      if (isQuantityAsset && count !== null) {
        return await updateAuditScanCount({
          session,
          auditAssetId: existingScan.auditAssetId,
          scanId: existingScan.id,
          assetId,
          organizationId,
          userId,
          count,
          snapshotForRow,
          prefetchedUser: scannerUser,
          prefetchedAsset: scannedAsset,
        });
      }

      // Already scanned, just return current counts
      return {
        status: "recorded",
        scanId: existingScan.id,
        auditAssetId: existingScan.auditAssetId,
        foundAssetCount: session.foundAssetCount,
        unexpectedAssetCount: session.unexpectedAssetCount,
        expectedQuantity: existingScan.auditAsset?.expectedQuantity ?? null,
        foundQuantity: existingScan.auditAsset?.foundQuantity ?? null,
      };
    }

    // Record the scan in a transaction. `recordedMeanwhile` marks a scan
    // another request recorded while this one waited for the lock: nothing
    // was written, so the asset's own scan record is not added again.
    const { recordedMeanwhile, ...result } = await db.$transaction(
      async (tx) => {
        // Session row first, as every audit write takes it (see
        // lockAuditSession).
        const lockedStatus = await lockAuditSession(tx, {
          auditSessionId,
          organizationId,
        });
        // The status checked before this transaction can predate a change
        // that committed since, so it is checked again on the locked row. An
        // audit gone by now was archived and then deleted: refused like one
        // that was never there. Archived audits are refused; completed audits
        // still take scans.
        if (!lockedStatus) {
          throw new ShelfError({
            cause: null,
            message: "Audit session not found",
            additionalData: { auditSessionId, organizationId },
            status: 404,
            shouldBeCaptured: false,
            label,
          });
        }
        assertAuditNotArchived(lockedStatus, {
          auditSessionId,
          organizationId,
        });

        // The duplicate check above ran before the lock, so a scan of this
        // asset that another request recorded while this one waited is read
        // again here. It is answered as already recorded, with what the audit
        // holds, and nothing is written: no scan, note, event or count change.
        // A racing first count does not become a recount: the count the first
        // scan saved stays, and the client is told what the audit kept.
        const scannedMeanwhile = await tx.auditScan.findFirst({
          where: { auditSessionId, assetId },
          select: {
            id: true,
            auditAssetId: true,
            auditAsset: {
              select: { expectedQuantity: true, foundQuantity: true },
            },
          },
        });
        if (scannedMeanwhile) {
          // The session's counts as they stand under the lock, not the
          // snapshot read before it.
          const counts = await tx.auditSession.findFirstOrThrow({
            where: { id: auditSessionId, organizationId },
            select: { foundAssetCount: true, unexpectedAssetCount: true },
          });
          return {
            recordedMeanwhile: true,
            status: "recorded" as const,
            scanId: scannedMeanwhile.id,
            auditAssetId: scannedMeanwhile.auditAssetId,
            foundAssetCount: counts.foundAssetCount,
            unexpectedAssetCount: counts.unexpectedAssetCount,
            expectedQuantity: isQuantityAsset
              ? scannedMeanwhile.auditAsset?.expectedQuantity ?? null
              : null,
            foundQuantity: isQuantityAsset
              ? scannedMeanwhile.auditAsset?.foundQuantity ?? null
              : null,
          };
        }

        // Activate a PENDING audit on its first scan.
        //
        // Gated on the pre-transaction snapshot so an already-ACTIVE audit
        // (every scan after the first) issues no session-status writes at
        // all. Ungated, both updates below match zero rows on every one of
        // them: two wasted round-trips per scan inside this transaction.
        //
        // The concurrency case the claim exists for is *both* scanners seeing
        // PENDING in their own snapshot, so gating on the snapshot does not
        // weaken it: whoever sees PENDING still has to win the claim.
        if (session.status === AuditStatus.PENDING) {
          // The claim is a guarded updateMany INSIDE the transaction, not a
          // read from the pre-transaction `session` snapshot: two scanners
          // hitting a fresh audit at the same moment would both see
          // PENDING/startedAt null and both write a start note and an
          // AUDIT_STARTED event. Only the row that actually matches
          // `startedAt: null` can win, so exactly one of them records the
          // first start.
          //
          // Scoping the update to `status: PENDING` also stops a scan in
          // flight from resurrecting an audit someone cancelled or completed a
          // moment earlier, which an unconditional update would overwrite.
          //
          // `startedAt` is stamped only by this claim, so an audit that returns
          // to PENDING and is scanned again keeps the moment it truly began,
          // and records one "started the audit" entry, not one per return.
          const firstStartClaim = await tx.auditSession.updateMany({
            where: {
              id: auditSessionId,
              organizationId,
              status: AuditStatus.PENDING,
              startedAt: null,
            },
            data: {
              status: AuditStatus.ACTIVE,
              startedAt: new Date(),
            },
          });

          if (firstStartClaim.count === 1) {
            // Automatic note for the audit being started. Guarded by the
            // claim, so the activity feed cannot show one audit starting
            // several times.
            await createAuditStartedNote({
              auditSessionId,
              userId,
              tx,
              prefetchedUser: scannerUser,
            });

            // Activity event: AUDIT_STARTED.
            await recordEvent(
              {
                organizationId,
                actorUserId: userId,
                action: "AUDIT_STARTED",
                entityType: "AUDIT",
                entityId: auditSessionId,
                auditSessionId,
              },
              tx
            );
          } else {
            // Still PENDING but already carrying a startedAt: it was started
            // before. Bring it back to ACTIVE without restamping the original
            // start or re-noting it.
            const resumeClaim = await tx.auditSession.updateMany({
              where: {
                id: auditSessionId,
                organizationId,
                status: AuditStatus.PENDING,
              },
              data: { status: AuditStatus.ACTIVE },
            });

            // PENDING -> ACTIVE is a tracked status transition, so it needs a
            // trail of its own: without one the audit silently reappears as
            // ACTIVE with nothing in the feed or the event stream explaining
            // it. Reported as a status change rather than a second
            // AUDIT_STARTED, which stays reserved for the genuine first start
            // so reports can still count how many audits ever began.
            //
            // Guarded on the claim so the scanner that lost this race (the
            // audit was flipped to ACTIVE a moment ago by someone else) does
            // not add a duplicate entry.
            if (resumeClaim.count === 1) {
              await createAuditResumedNote({
                auditSessionId,
                userId,
                tx,
                prefetchedUser: scannerUser,
              });

              await recordEvent(
                {
                  organizationId,
                  actorUserId: userId,
                  action: "AUDIT_UPDATED",
                  entityType: "AUDIT",
                  entityId: auditSessionId,
                  auditSessionId,
                  field: "status",
                  fromValue: AuditStatus.PENDING,
                  toValue: AuditStatus.ACTIVE,
                },
                tx
              );
            }
          }
        }

        // Create the scan record
        const scan = await tx.auditScan.create({
          data: {
            auditSessionId,
            code: qrId,
            assetId,
            scannedById: userId,
            scannedAt: new Date(),
            // Snapshot what was scanned, so this row still means something
            // once the asset is gone. `scannedAsset` is the org-verified
            // fetch above, so this is the title as it stood at scan time.
            // `wasExpected` is not known yet: it is derived from the audit's
            // own rows below and written with `auditAssetId` in the same
            // transaction.
            assetTitle: scannedAsset.title,
          },
        });

        // Whether this asset was expected is derived from the audit's own
        // rows, never taken from the request body.
        //
        // A scanning device sends the flag from the expected list it cached at
        // audit start, and that copy goes stale: an admin can remove an asset
        // from a still-PENDING audit (`removeAssetFromAudit`) after the device
        // loaded it. A stale flag would match no row on the expected-asset
        // update, leaving the scan without an AuditAsset row (so notes and
        // photos could not attach) while the session counts still moved.
        //
        // AuditAsset is unique on (auditSessionId, assetId), so that one row is
        // the authority on whether this asset belongs to the audit.
        let auditAssetRow = await tx.auditAsset.findUnique({
          where: { auditSessionId_assetId: { auditSessionId, assetId } },
          select: {
            id: true,
            expected: true,
            status: true,
            expectedQuantity: true,
          },
        });

        // Session-count movements for this scan, applied as relative
        // increments below. 0 means "this scan does not move that count".
        let foundDelta = 0;
        let missingDelta = 0;
        let unexpectedDelta = 0;

        // Tracks whether THIS scan is the one that inserted the row, which is
        // what decides who owns the unexpected count.
        let insertedUnexpectedRow = false;

        if (!auditAssetRow) {
          // The asset is not part of the audit yet: add it as unexpected,
          // idempotently.
          //
          // A scan of the same asset recorded by another request is read
          // again above under the lock, and `addAssetsToAudit` takes the same
          // lock, so the row is not expected to appear between that read and
          // this write. The insert stays idempotent as a guard: a plain
          // `create` that met an existing row would raise
          // Prisma P2002 on the (auditSessionId, assetId) unique, which neither
          // `isLikeShelfError` nor `isAuditAssetFkViolation` (P2003 only)
          // recognises, and roll the whole scan back as a 500.
          //
          // `skipDuplicates` compiles to ON CONFLICT DO NOTHING, which does not
          // abort the transaction, and its `count` is exactly the "did WE
          // insert it" signal the count below needs.
          const created = await tx.auditAsset.createMany({
            data: [
              {
                auditSessionId,
                assetId,
                expected: false,
                status: AuditAssetStatus.UNEXPECTED,
                scannedAt: new Date(),
                scannedById: userId,
                expectedQuantity: await snapshotForRow(tx),
                foundQuantity: count,
              },
            ],
            skipDuplicates: true,
          });
          insertedUnexpectedRow = created.count === 1;

          // Re-read rather than trust what we tried to write: on a conflict the
          // winner's row is what persisted, and it may be an EXPECTED row.
          // ON CONFLICT DO NOTHING waits for the conflicting transaction, so by
          // now that row is committed and visible to this statement.
          auditAssetRow = await tx.auditAsset.findUniqueOrThrow({
            where: { auditSessionId_assetId: { auditSessionId, assetId } },
            select: {
              id: true,
              expected: true,
              status: true,
              expectedQuantity: true,
            },
          });
        }

        const isExpected = auditAssetRow.expected;
        const auditAssetId = auditAssetRow.id;
        const expectedQuantity = isQuantityAsset
          ? auditAssetRow.expectedQuantity ?? (await snapshotForRow(tx))
          : null;
        // Count columns written with the scan. Individual rows keep both null.
        const countData = isQuantityAsset
          ? { expectedQuantity, foundQuantity: count }
          : {};
        // What the row holds once this scan is written. A concurrent first
        // scan that claimed the row first keeps its count (see below).
        let storedCount = count;
        let storedExpected = expectedQuantity;

        if (insertedUnexpectedRow) {
          // We created the row, already UNEXPECTED and stamped with this scan.
          unexpectedDelta = 1;
        } else if (auditAssetRow.expected) {
          // Expected asset - update its status to FOUND.
          //
          // Reached normally, or when the guarded insert above met an
          // expected row. Either way a scanned asset must not be left
          // PENDING, or completion would report it missing.
          //
          // Scoped to a row that is not already FOUND so the counts move
          // exactly once: a row already FOUND without a scan of this request
          // (a scan of the same asset is answered by the re-read above) must
          // not decrement `missingAssetCount` again.
          const foundClaim = await tx.auditAsset.updateMany({
            where: {
              auditSessionId,
              assetId,
              expected: true,
              status: { not: AuditAssetStatus.FOUND },
            },
            data: {
              status: AuditAssetStatus.FOUND,
              scannedAt: new Date(),
              scannedById: userId,
              ...countData,
            },
          });

          if (foundClaim.count === 1) {
            foundDelta = 1;
            missingDelta = -1;
          } else if (isQuantityAsset) {
            // The row was already FOUND, with its own count. That count stays
            // (a recount replaces it, not a first scan), so this scan reports
            // and records what is stored.
            const stored = await tx.auditAsset.findUnique({
              where: { auditSessionId_assetId: { auditSessionId, assetId } },
              select: { expectedQuantity: true, foundQuantity: true },
            });
            storedCount = stored?.foundQuantity ?? null;
            storedExpected = stored?.expectedQuantity ?? expectedQuantity;
          }
        } else {
          // An unexpected row already exists for this asset: its scan was
          // removed but the row survived. The unique constraint rules out a
          // second row, so reuse this one and refresh its scan metadata.
          //
          // A row still UNEXPECTED keeps the count it carries (a recount
          // replaces it, not a first scan): this scan reports and records
          // what is stored.
          const keepsStoredCount =
            isQuantityAsset &&
            auditAssetRow.status === AuditAssetStatus.UNEXPECTED;
          await tx.auditAsset.update({
            where: { id: auditAssetRow.id },
            data: {
              status: AuditAssetStatus.UNEXPECTED,
              scannedAt: new Date(),
              scannedById: userId,
              ...(keepsStoredCount ? {} : countData),
            },
          });
          if (keepsStoredCount) {
            const stored = await tx.auditAsset.findUnique({
              where: { auditSessionId_assetId: { auditSessionId, assetId } },
              select: { expectedQuantity: true, foundQuantity: true },
            });
            storedCount = stored?.foundQuantity ?? null;
            storedExpected = stored?.expectedQuantity ?? expectedQuantity;
          }

          // Only count it if it was not already counted as unexpected: a row
          // still UNEXPECTED is already in the count.
          if (auditAssetRow.status !== AuditAssetStatus.UNEXPECTED) {
            unexpectedDelta = 1;
          }
        }

        // Link the scan to the audit asset so we can query it later. Always
        // resolvable now: every branch above either found or created the row.
        await tx.auditScan.update({
          where: { id: scan.id },
          data: {
            auditAssetId,
            // why: recorded here rather than at create because expectedness is
            // derived from AuditAsset above, never trusted from the request.
            // Snapshotting it is what lets a deleted asset's row still say
            // whether it belonged to the audit, once the cascade has taken the
            // AuditAsset row that would otherwise answer that.
            wasExpected: isExpected,
          },
        });

        // Update the audit session counts.
        //
        // Every field is written as a RELATIVE increment, 0 for the ones this
        // scan does not move: `session` is a pre-transaction snapshot, so
        // writing its absolute values back would undo a concurrent scanner's
        // change to a field this scan does not touch.
        const updatedSession = await tx.auditSession.update({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: auditSessionId proven org-owned by the db.auditSession.findFirst({ where: { id: auditSessionId, organizationId } }) guard earlier in this fn (throws 404 otherwise); update() requires a unique-only where.
          where: { id: auditSessionId },
          data: {
            foundAssetCount: { increment: foundDelta },
            missingAssetCount: { increment: missingDelta },
            unexpectedAssetCount: { increment: unexpectedDelta },
          },
        });

        // Create automatic note for asset scan using pre-fetched data
        await createAssetScanNote({
          auditSessionId,
          assetId,
          organizationId,
          userId,
          isExpected,
          count:
            storedCount === null
              ? null
              : {
                  found: storedCount,
                  expected: isExpected ? storedExpected : null,
                },
          tx,
          prefetchedUser: scannerUser,
        });

        // Activity event: AUDIT_ASSET_SCANNED.
        await recordEvent(
          {
            organizationId,
            actorUserId: userId,
            action: "AUDIT_ASSET_SCANNED",
            entityType: "AUDIT",
            entityId: auditSessionId,
            auditSessionId,
            auditAssetId,
            assetId,
            meta: isQuantityAsset
              ? {
                  isExpected,
                  expectedQuantity: storedExpected,
                  foundQuantity: storedCount,
                }
              : { isExpected },
          },
          tx
        );

        return {
          recordedMeanwhile: false,
          status: "recorded" as const,
          scanId: scan.id,
          auditAssetId,
          foundAssetCount: updatedSession.foundAssetCount,
          unexpectedAssetCount: updatedSession.unexpectedAssetCount,
          expectedQuantity: isQuantityAsset ? storedExpected : null,
          foundQuantity: storedCount,
        };
      },
      AUDIT_LOCK_TRANSACTION_OPTIONS
    );

    // The audit scan is also a scan of the asset, so it counts towards the
    // asset's scan record and "Last scan". Recorded once per audit scan (a scan
    // already recorded, found before or under the lock, adds none), after the audit
    // commits, and non-fatally: it must never fail or roll back the audit.
    if (!recordedMeanwhile) {
      await recordAuditScanNonFatal({
        code: qrId,
        asset: scannedAsset,
        organizationId,
        userId,
        userAgent,
      });
    }

    return result;
  } catch (cause) {
    // Preserve already-typed ShelfErrors (e.g. the asset/session 404s above)
    // so their status and `shouldBeCaptured: false` survive instead of being
    // re-wrapped into a captured generic 500. Matches the pattern used by
    // other handlers in this file.
    if (isLikeShelfError(cause)) {
      throw cause;
    }
    // TOCTOU fallback: the pre-transaction guard validated the asset, but it
    // can still be deleted or moved to another org between that check and
    // `tx.auditScan.create`. That race surfaces as a Prisma P2003 foreign-key
    // violation on `AuditScan_assetId_fkey`. Convert it to the same clean,
    // non-captured 404 the guard returns instead of a captured generic 500.
    if (isAuditAssetFkViolation(cause)) {
      throw new ShelfError({
        cause: null,
        message:
          "The scanned asset could not be found in this workspace. It may have been deleted or belong to a different organization.",
        additionalData: { auditSessionId, assetId, organizationId },
        status: 404,
        shouldBeCaptured: false,
        label,
      });
    }
    throw new ShelfError({
      cause,
      message: "Failed to record audit scan",
      additionalData: { auditSessionId, assetId, userId },
      label,
    });
  }
}

/**
 * Reads the count sent with a scan.
 *
 * @returns the count, or null when none was sent
 * @throws {ShelfError} 400 when it is not a whole number from 0 to
 *   {@link MAX_AUDIT_FOUND_QUANTITY}
 */
function parseFoundQuantity(
  value: number | null | undefined,
  additionalData: { auditSessionId: string; assetId: string }
): number | null {
  if (value === null || value === undefined) return null;
  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_AUDIT_FOUND_QUANTITY
  ) {
    throw new ShelfError({
      cause: null,
      message: `The count must be a whole number from 0 to ${MAX_AUDIT_FOUND_QUANTITY}.`,
      additionalData: { ...additionalData, foundQuantity: value },
      status: 400,
      shouldBeCaptured: false,
      label,
    });
  }
  return value;
}

/**
 * Replaces the count on an already-scanned quantity-tracked audit row: the
 * auditor scanned the asset again to correct it. The row's status and the
 * session's asset counters do not move; only `foundQuantity` changes, with a
 * note and an AUDIT_UPDATED event for the field.
 *
 * Nothing changes, and the stored count is returned, when the audit is no
 * longer live or the scan was removed in the meantime. That answer is final on
 * purpose: both clients retry a refused scan, and a finished audit would refuse
 * it forever. The write itself carries both conditions (row still FOUND or
 * UNEXPECTED, audit still PENDING or ACTIVE), so a completion or a scan
 * removal that commits between the read and the write makes it match no row,
 * and the recount is refused instead of landing on a finished record.
 */
async function updateAuditScanCount({
  session,
  auditAssetId,
  scanId,
  assetId,
  organizationId,
  userId,
  count,
  snapshotForRow,
  prefetchedUser,
  prefetchedAsset,
}: {
  session: {
    id: string;
    foundAssetCount: number;
    unexpectedAssetCount: number;
  };
  /** The scan's linked row, or null when the link was lost; then it is looked up. */
  auditAssetId: string | null;
  scanId: string;
  assetId: string;
  organizationId: string;
  userId: string;
  count: number;
  /** Reads the snapshot for a row that has none yet. */
  snapshotForRow: SnapshotForRow;
  prefetchedUser: (UserNameFields & { id: string }) | null;
  /** The scanned asset, already checked against the caller's organization. */
  prefetchedAsset: { id: string; title: string };
}): Promise<RecordAuditScanResult> {
  return db.$transaction(async (tx) => {
    // A completion in flight holds the lock; once it commits, the status
    // read below sees the audit completed and the recount writes nothing.
    await lockAuditSession(tx, { auditSessionId: session.id, organizationId });
    const [liveSession, row] = await Promise.all([
      tx.auditSession.findFirst({
        where: {
          id: session.id,
          organizationId,
          status: { in: [AuditStatus.PENDING, AuditStatus.ACTIVE] },
        },
        select: { foundAssetCount: true, unexpectedAssetCount: true },
      }),
      tx.auditAsset.findFirst({
        where: auditAssetId
          ? { id: auditAssetId, auditSessionId: session.id }
          : { auditSessionId: session.id, assetId },
        select: {
          id: true,
          expected: true,
          status: true,
          expectedQuantity: true,
          foundQuantity: true,
        },
      }),
    ]);

    const unchanged: RecordAuditScanResult = {
      status: "recorded",
      scanId,
      auditAssetId: row?.id ?? auditAssetId,
      foundAssetCount: liveSession?.foundAssetCount ?? session.foundAssetCount,
      unexpectedAssetCount:
        liveSession?.unexpectedAssetCount ?? session.unexpectedAssetCount,
      expectedQuantity: row?.expectedQuantity ?? null,
      foundQuantity: row?.foundQuantity ?? null,
    };

    // Only a scanned row of a live audit takes a recount.
    const isScanned =
      row?.status === AuditAssetStatus.FOUND ||
      row?.status === AuditAssetStatus.UNEXPECTED;
    if (!liveSession || !row || !isScanned) {
      return unchanged;
    }

    const expectedQuantity = row.expectedQuantity ?? (await snapshotForRow(tx));

    if (row.foundQuantity === count && row.expectedQuantity !== null) {
      return { ...unchanged, auditAssetId: row.id };
    }

    const written = await tx.auditAsset.updateMany({
      where: {
        id: row.id,
        status: {
          in: [AuditAssetStatus.FOUND, AuditAssetStatus.UNEXPECTED],
        },
        auditSession: {
          status: { in: [AuditStatus.PENDING, AuditStatus.ACTIVE] },
        },
      },
      data: { foundQuantity: count, expectedQuantity },
    });

    if (written.count === 0) {
      // Completed or removed since the read: answer with what is stored now.
      const stored = await tx.auditAsset.findFirst({
        where: { id: row.id, auditSessionId: session.id },
        select: { expectedQuantity: true, foundQuantity: true },
      });
      return {
        ...unchanged,
        auditAssetId: row.id,
        expectedQuantity: stored?.expectedQuantity ?? null,
        foundQuantity: stored?.foundQuantity ?? null,
      };
    }

    if (row.foundQuantity !== count) {
      await createAuditCountUpdatedNote({
        auditSessionId: session.id,
        assetId,
        organizationId,
        userId,
        from: row.foundQuantity,
        count: {
          found: count,
          expected: row.expected ? expectedQuantity : null,
        },
        tx,
        prefetchedUser,
        prefetchedAsset,
      });

      await recordEvent(
        {
          organizationId,
          actorUserId: userId,
          action: "AUDIT_UPDATED",
          entityType: "AUDIT",
          entityId: session.id,
          auditSessionId: session.id,
          auditAssetId: row.id,
          assetId,
          field: "foundQuantity",
          fromValue: row.foundQuantity,
          toValue: count,
        },
        tx
      );
    }

    return {
      ...unchanged,
      auditAssetId: row.id,
      expectedQuantity,
      foundQuantity: count,
    };
  }, AUDIT_LOCK_TRANSACTION_OPTIONS);
}

/** The columns of an audit row that {@link getAuditResult} reads. */
const AUDIT_RESULT_ROW_SELECT = {
  expected: true,
  status: true,
  expectedQuantity: true,
  foundQuantity: true,
} satisfies Prisma.AuditAssetSelect;

/**
 * The result of an audit: its line counts split into fully found, counted
 * short and not counted, with the unit totals of its quantity-tracked rows.
 * For the overview's statistics, the Complete Audit dialog, the completion
 * note and the completion email. Callers must already have proven the audit
 * belongs to the caller's organization (for example through
 * `getAuditSessionDetails`).
 *
 * Without `isAuditCompleted`, the audit's completion state, its counters and
 * its rows are read in one snapshot. An open audit's line counts come from
 * its rows; a completed audit keeps the lines it was completed with, its
 * counters, and its rows only split them (`auditResultLines`). Whether the
 * audit is completed also decides how a MISSING row without a count reads, so
 * an audit completed in between cannot pair its MISSING rows with an open
 * state.
 *
 * With `isAuditCompleted` (completion, from inside its transaction, before it
 * writes the counters) the line counts come from the rows; completion then
 * writes them to the counters.
 *
 * @param auditSessionId - the audit, already org-checked by the caller
 * @param options.isAuditCompleted - the completion state, when the caller
 *   decides it (completion passes true from inside its transaction)
 * @param options.client - the active `tx`; requires `isAuditCompleted`
 * @param options.organizationId - the caller's organization, which scopes the
 *   read of the completion state
 * @returns the result every audit surface reports
 */
export async function getAuditResult(
  auditSessionId: string,
  options:
    | {
        isAuditCompleted?: undefined;
        client?: undefined;
        /** Scopes the read of the audit's completion state. */
        organizationId: string;
      }
    | {
        isAuditCompleted: boolean;
        client?: Pick<ExtendedPrismaClient, "auditAsset">;
      }
): Promise<AuditResult> {
  if (options.isAuditCompleted !== undefined) {
    const rows = await (options.client ?? db).auditAsset.findMany({
      where: { auditSessionId },
      select: AUDIT_RESULT_ROW_SELECT,
    });
    return summarizeAudit({
      lines: auditLineCountsFromRows(rows),
      rows,
      isAuditCompleted: options.isAuditCompleted,
    });
  }

  const [session, rows] = await db.$transaction(
    [
      db.auditSession.findFirst({
        where: { id: auditSessionId, organizationId: options.organizationId },
        select: {
          completedAt: true,
          expectedAssetCount: true,
          foundAssetCount: true,
          missingAssetCount: true,
          unexpectedAssetCount: true,
        },
      }),
      db.auditAsset.findMany({
        where: {
          auditSessionId,
          auditSession: { organizationId: options.organizationId },
        },
        select: AUDIT_RESULT_ROW_SELECT,
      }),
    ],
    // One snapshot for both reads; READ COMMITTED would read each apart.
    { isolationLevel: "RepeatableRead" }
  );
  return summarizeAudit({
    lines: auditResultLines({ session, rows }),
    rows,
    isAuditCompleted: isAuditCompleted(session),
  });
}

/** Arguments for {@link removeAuditScan}. */
export interface RemoveAuditScanInput {
  auditSessionId: string;
  assetId: string;
  userId: string;
  organizationId: string;
  /**
   * Set when the caller never saw a save of this scan confirmed (a scan whose
   * save failed and is being retried): only a scan the caller recorded is
   * removed, so another auditor's scan of the same asset stays.
   */
  onlyOwnScan?: boolean;
}

/** Result of {@link removeAuditScan}, with the recalculated aggregate counts. */
export interface RemoveAuditScanResult {
  /**
   * False when nothing changed: no scan for this asset existed, or, with
   * `onlyOwnScan`, the scan was another auditor's.
   */
  removed: boolean;
  foundAssetCount: number;
  missingAssetCount: number;
  unexpectedAssetCount: number;
}

/**
 * Removes a recorded scan from a live audit — the undo for a mis-scan.
 *
 * An expected asset's row returns to MISSING with its scan fields cleared; an
 * unexpected asset's row is deleted outright, since only the scan created it.
 * Aggregate counts are recomputed from the rows inside the same transaction,
 * so the session's numbers can never drift from its rows, and a system note
 * records the removal.
 *
 * Only a live audit (PENDING or ACTIVE) accepts removal: a COMPLETED or
 * CANCELLED audit is a finished record whose numbers have been reported, and a
 * removal would rewrite them after the fact. Callers own authentication and
 * assignee gating.
 *
 * @param input - the scan to remove, org-proven by the session fetch
 * @returns whether a scan was removed, plus the recalculated counts
 * @throws {ShelfError} 404 when the session is not in this organization
 */
export async function removeAuditScan(
  input: RemoveAuditScanInput
): Promise<RemoveAuditScanResult> {
  const { auditSessionId, assetId, userId, organizationId, onlyOwnScan } =
    input;

  try {
    return await db.$transaction(async (tx) => {
      // Session row first, as every audit write takes it (see
      // lockAuditSession).
      await lockAuditSession(tx, { auditSessionId, organizationId });
      // Read the session inside the transaction, after the lock: a status
      // read outside it can predate a completion that committed before the
      // write, and a removal must not rewrite a reported audit's numbers.
      const session = await tx.auditSession.findFirst({
        where: { id: auditSessionId, organizationId },
        select: {
          status: true,
          foundAssetCount: true,
          missingAssetCount: true,
          unexpectedAssetCount: true,
        },
      });

      if (!session) {
        throw new ShelfError({
          cause: null,
          message: "Audit session not found",
          additionalData: { auditSessionId, organizationId },
          status: 404,
          label,
        });
      }

      if (session.status !== "PENDING" && session.status !== "ACTIVE") {
        throw new ShelfError({
          cause: null,
          message:
            "This audit is no longer live, so its scans cannot be changed.",
          additionalData: { auditSessionId, status: session.status },
          status: 400,
          label,
          shouldBeCaptured: false,
        });
      }

      const existingScan = await tx.auditScan.findFirst({
        where: {
          auditSessionId,
          assetId,
          auditSession: { organizationId },
        },
        include: {
          auditAsset: { select: { id: true, expected: true } },
        },
      });

      // Nothing to remove, or, for a scan the caller never saw saved, one
      // another auditor recorded: that scan stays, and nothing is written.
      if (
        !existingScan ||
        (onlyOwnScan && existingScan.scannedById !== userId)
      ) {
        return {
          removed: false,
          foundAssetCount: session.foundAssetCount,
          missingAssetCount: session.missingAssetCount,
          unexpectedAssetCount: session.unexpectedAssetCount,
        };
      }

      if (existingScan.auditAsset?.expected) {
        // Expected asset: the row predates the scan, so it stays and returns
        // to MISSING with its scan facts cleared.
        await Promise.all([
          tx.auditAsset.update({
            where: { id: existingScan.auditAsset.id },
            data: {
              status: "MISSING",
              scannedAt: null,
              scannedById: null,
              foundQuantity: null,
            },
          }),
          tx.auditScan.delete({ where: { id: existingScan.id } }),
        ]);
      } else if (existingScan.auditAsset?.id) {
        // Unexpected asset: only the scan created the row, so both go.
        await Promise.all([
          tx.auditAsset.delete({ where: { id: existingScan.auditAsset.id } }),
          tx.auditScan.delete({ where: { id: existingScan.id } }),
        ]);
      } else {
        await tx.auditScan.delete({ where: { id: existingScan.id } });
      }

      // Recompute aggregates from the rows rather than incrementing, so the
      // session's numbers cannot drift from what its rows actually say.
      // `missingAssetCount` counts every expected row not located, PENDING
      // included: creation starts it at every expected asset, a scan takes
      // one off, and adding or removing assets moves it with the expected
      // count.
      const [foundAssetCount, missingAssetCount, unexpectedAssetCount] =
        await Promise.all([
          tx.auditAsset.count({
            where: { auditSessionId, expected: true, status: "FOUND" },
          }),
          tx.auditAsset.count({
            where: { auditSessionId, expected: true, status: { not: "FOUND" } },
          }),
          tx.auditAsset.count({
            where: { auditSessionId, expected: false, status: "UNEXPECTED" },
          }),
        ]);

      await Promise.all([
        updateAuditSessionWhileInStatus(tx, {
          auditSessionId,
          organizationId,
          allowedStatuses: [AuditStatus.PENDING, AuditStatus.ACTIVE],
          data: { foundAssetCount, missingAssetCount, unexpectedAssetCount },
        }),
        createAssetScanRemovedNote({
          auditSessionId,
          assetId,
          organizationId,
          userId,
          tx,
        }),
        // Activity event — AUDIT_ASSET_SCAN_REMOVED, the counterpart to the
        // AUDIT_ASSET_SCANNED that `recordAuditScan` emits. Without it the
        // stream shows scans going in and never coming out, so a report
        // counting scans on a corrected audit overstates it.
        //
        // `auditAssetId` is carried even on the unexpected branch, where the
        // row has just been deleted: it is a plain scalar with no FK, and
        // keeping it is what lets a reader pair this event with the
        // AUDIT_ASSET_SCANNED that created that row.
        recordEvent(
          {
            organizationId,
            actorUserId: userId,
            action: "AUDIT_ASSET_SCAN_REMOVED",
            entityType: "AUDIT",
            entityId: auditSessionId,
            auditSessionId,
            auditAssetId: existingScan.auditAsset?.id,
            assetId,
            meta: { isExpected: existingScan.auditAsset?.expected ?? false },
          },
          tx
        ),
      ]);

      return {
        removed: true,
        foundAssetCount,
        missingAssetCount,
        unexpectedAssetCount,
      };
    }, AUDIT_LOCK_TRANSACTION_OPTIONS);
  } catch (cause) {
    // ShelfErrors carry their own status and message; rethrow untouched so a
    // 400/404 reaches the caller as itself rather than as a generic 500.
    if (cause instanceof ShelfError) throw cause;
    throw new ShelfError({
      cause,
      message: "Failed to remove the scan",
      additionalData: { auditSessionId, assetId, organizationId },
      label,
    });
  }
}

/**
 * Retrieves all scans for a given audit session.
 * Used to restore the audit state when resuming an audit.
 *
 * @param auditSessionId - The ID of the audit session
 * @param organizationId - The organization ID for security check
 * @returns Array of scan data with QR codes and asset IDs
 */
export async function getAuditScans({
  auditSessionId,
  organizationId,
}: {
  auditSessionId: string;
  organizationId: string;
}): Promise<AuditScanData[]> {
  try {
    // Verify the audit session exists and belongs to the organization
    const session = await db.auditSession.findFirst({
      where: {
        id: auditSessionId,
        organizationId,
      },
    });

    if (!session) {
      throw new ShelfError({
        cause: null,
        message: "Audit session not found",
        additionalData: { auditSessionId, organizationId },
        status: 404,
        label,
      });
    }

    const scans = await db.auditScan.findMany({
      where: { auditSessionId },
      include: {
        asset: {
          select: {
            id: true,
            title: true,
            unitOfMeasure: true,
            assetLocations: {
              select: {
                location: {
                  select: {
                    name: true,
                  },
                },
              },
            },
          },
        },
        auditAsset: {
          select: {
            id: true,
            expected: true,
            expectedQuantity: true,
            foundQuantity: true,
            _count: {
              select: {
                notes: {
                  where: { type: "COMMENT" },
                },
                images: true,
              },
            },
          },
        },
      },
      orderBy: { scannedAt: "asc" },
    });

    // For scans without auditAsset relation (created before the fix that links them),
    // look up AuditAsset by assetId
    const assetIdsWithoutLink = scans
      .filter((s) => !s.auditAsset && s.assetId)
      .map((s) => s.assetId as string);

    const auditAssetsByAssetId = new Map<
      string,
      {
        id: string;
        expected: boolean;
        expectedQuantity: number | null;
        foundQuantity: number | null;
        _count: { notes: number; images: number };
      }
    >();

    if (assetIdsWithoutLink.length > 0) {
      const auditAssets = await db.auditAsset.findMany({
        where: {
          auditSessionId,
          assetId: { in: assetIdsWithoutLink },
        },
        select: {
          id: true,
          assetId: true,
          expected: true,
          expectedQuantity: true,
          foundQuantity: true,
          _count: {
            select: {
              notes: {
                where: { type: "COMMENT" },
              },
              images: true,
            },
          },
        },
      });

      for (const aa of auditAssets) {
        if (aa.assetId) {
          auditAssetsByAssetId.set(aa.assetId, {
            id: aa.id,
            expected: aa.expected,
            expectedQuantity: aa.expectedQuantity,
            foundQuantity: aa.foundQuantity,
            _count: aa._count,
          });
        }
      }
    }

    return scans.map((scan) => {
      // Use direct relation if available, otherwise fall back to lookup by assetId
      const auditAsset =
        scan.auditAsset ??
        (scan.assetId ? auditAssetsByAssetId.get(scan.assetId) : undefined);

      // The asset is gone precisely when `assetId` is null: `AuditScan.asset`
      // is SetNull, so deletion is the only thing that empties it.
      const assetDeleted = scan.assetId === null;

      // The live row wins over the snapshot: a rename must show the CURRENT
      // name. The snapshot's job is to survive deletion, not to freeze naming.
      // A row written before the snapshot columns existed has neither and
      // falls back to "", leaving the client the `code`, which also outlives
      // the asset.
      const assetTitle = scan.asset?.title ?? scan.assetTitle ?? "";

      // Expectedness falls back to the snapshot ONLY once the asset is gone.
      // `AuditScan.auditAsset` is SetNull too, so a missing AuditAsset does not
      // imply deletion — removing an asset from a pending audit leaves the scan
      // behind with its asset intact, and that row is genuinely no longer part
      // of the audit. Keying on deletion keeps the snapshot from resurrecting
      // it as expected.
      const isExpected = assetDeleted
        ? scan.wasExpected ?? false
        : auditAsset?.expected ?? false;

      return {
        id: scan.id,
        code: scan.code ?? "",
        assetId: scan.assetId ?? "",
        type: "asset" as const,
        scannedAt: scan.scannedAt,
        isExpected,
        assetTitle,
        // Distinguishes "the asset is gone" from "this scan predates the
        // snapshot columns", so the client can say which it is instead of
        // guessing from an empty title.
        assetDeleted,
        auditAssetId: auditAsset?.id ?? null,
        auditNotesCount: auditAsset?._count?.notes ?? 0,
        auditImagesCount: auditAsset?._count?.images ?? 0,
        assetLocationName: getPrimaryLocation(scan.asset)?.name ?? null,
        expectedQuantity: auditAsset?.expectedQuantity ?? null,
        foundQuantity: auditAsset?.foundQuantity ?? null,
        unitOfMeasure: scan.asset?.unitOfMeasure ?? null,
      };
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Failed to fetch audit scans",
      additionalData: { auditSessionId, organizationId },
      label,
    });
  }
}

/**
 * Takes the audit's session row for the rest of the transaction, before any
 * audit row is read or written. Every write that changes an audit's rows or
 * counters takes it first (scans, recounts, scan removals, adding and removing
 * assets, completion, edits and comments), so they run one at a time per
 * audit, always in the same order: no two of them can deadlock, and each reads
 * what the one before it committed. Completion therefore records every scan,
 * recount and added asset that committed before it. A later recount, scan
 * removal, asset change or edit re-checks the status under this lock and
 * writes nothing. A later scan does not: `recordAuditScan` refuses only archived
 * audits, so a scan that waited on a completion still writes to the
 * completed audit's rows and counters.
 *
 * NO KEY UPDATE, like the audit edit, so a row inserted for this audit by
 * another transaction (its foreign-key check) does not wait on it.
 *
 * @param tx - the caller's transaction, which holds the lock until it ends
 * @param auditSessionId - the audit to lock
 * @param organizationId - its organization; another one's audit locks nothing
 * @returns the audit's status as committed when the lock was granted, or null
 *   when no audit matched
 */
async function lockAuditSession(
  tx: Omit<ExtendedPrismaClient, ITXClientDenyList>,
  {
    auditSessionId,
    organizationId,
  }: { auditSessionId: string; organizationId: string }
): Promise<AuditStatus | null> {
  const rows = await tx.$queryRaw<{ status: AuditStatus }[]>`
    SELECT id, status FROM "AuditSession"
    WHERE id = ${auditSessionId} AND "organizationId" = ${organizationId}
    FOR NO KEY UPDATE
  `;
  return rows?.[0]?.status ?? null;
}

/**
 * Writes to an audit session only while it is still in one of `allowedStatuses`.
 *
 * A status read earlier in the same transaction does not hold: under READ
 * COMMITTED a concurrent complete, cancel or archive can commit between that
 * read and this write. With the status in the write's own predicate, Postgres
 * re-checks it against the committed row, so a transition that already landed
 * matches nothing. That is refused here, and because it throws, the caller's
 * transaction rolls back everything it did before the write — asset rows,
 * notes and events included.
 *
 * Callers that change an audit's rows take {@link lockAuditSession} first,
 * so this write never waits on a session lock held by a transaction that is
 * itself waiting on one of their rows.
 *
 * @param tx - The caller's transaction
 * @param auditSessionId - The audit being written
 * @param organizationId - Its organization
 * @param allowedStatuses - The statuses in which this write is still valid
 * @param data - The session fields to write
 * @throws {ShelfError} 409 when the audit has moved out of `allowedStatuses`
 */
async function updateAuditSessionWhileInStatus(
  tx: Omit<ExtendedPrismaClient, ITXClientDenyList>,
  {
    auditSessionId,
    organizationId,
    allowedStatuses,
    data,
  }: {
    auditSessionId: string;
    organizationId: string;
    allowedStatuses: AuditStatus[];
    data: Prisma.AuditSessionUpdateManyMutationInput;
  }
): Promise<void> {
  const result = await tx.auditSession.updateMany({
    where: {
      id: auditSessionId,
      organizationId,
      status: { in: allowedStatuses },
    },
    data,
  });

  if (result.count !== 1) {
    throw new ShelfError({
      cause: null,
      message:
        "This audit changed while your change was being saved. Please refresh and try again.",
      additionalData: { auditSessionId, organizationId, allowedStatuses },
      label,
      status: 409,
      shouldBeCaptured: false,
    });
  }
}

/**
 * Gives every quantity-tracked row of an audit that still has no expected
 * units its snapshot, by the audit's scope rule. Rows created without one
 * (by code that predates unit counts, for example during a deploy) would
 * otherwise read as individual assets on the receipt, and a pool never
 * scanned would drop out of the units line instead of reading "0 of N".
 *
 * @param args.auditSessionId - the audit being completed
 * @param args.scopeMeta - the audit's stored scope
 * @param args.tx - the completion transaction
 */
async function fillMissingExpectedQuantities({
  auditSessionId,
  scopeMeta,
  tx,
}: {
  auditSessionId: string;
  scopeMeta: unknown;
  tx: Pick<typeof db, "auditAsset" | "assetLocation" | "assetKit" | "custody">;
}) {
  const rows = await tx.auditAsset.findMany({
    where: {
      auditSessionId,
      expectedQuantity: null,
      asset: { type: "QUANTITY_TRACKED" },
    },
    select: {
      id: true,
      asset: { select: { id: true, type: true, quantity: true } },
    },
  });
  if (rows.length === 0) return;

  const snapshots = await snapshotExpectedQuantities(
    rows.map((row) => row.asset),
    auditUnitScope(scopeMeta),
    tx
  );
  // One write per distinct snapshot value, not one per row.
  const rowIdsByQuantity = new Map<number, string[]>();
  for (const row of rows) {
    const quantity = snapshots.get(row.asset.id) ?? 0;
    const ids = rowIdsByQuantity.get(quantity) ?? [];
    ids.push(row.id);
    rowIdsByQuantity.set(quantity, ids);
  }
  for (const [expectedQuantity, ids] of rowIdsByQuantity) {
    await tx.auditAsset.updateMany({
      where: { id: { in: ids } },
      data: { expectedQuantity },
    });
  }
}

/**
 * Refuses a caller who may not complete this audit because it is shared by
 * several assignees (`canCompleteAudit`). `requireAuditAssignee` separately
 * decides whether they may act on the audit at all.
 *
 * The answer holds only while the assignees stay the same. Pass, as `client`,
 * a transaction that holds the audit's session lock to have it stand until
 * that commits: every change of the assignees takes the lock first.
 *
 * @throws {ShelfError} 403 with `SHARED_AUDIT_COMPLETION_MESSAGE`
 */
export async function assertMayCompleteAudit({
  auditSessionId,
  organizationId,
  canManageOthers,
  client = db,
}: {
  auditSessionId: string;
  organizationId: string;
  /** The caller's `access.policy.audits.manageOthers`. */
  canManageOthers: boolean;
  client?: Pick<typeof db, "auditAssignment">;
}): Promise<void> {
  if (canManageOthers) return;

  const assigneeCount = await client.auditAssignment.count({
    where: { auditSessionId, auditSession: { organizationId } },
  });
  if (canCompleteAudit({ assigneeCount, canManageOthers })) return;

  throw new ShelfError({
    cause: null,
    title: "Not allowed",
    message: SHARED_AUDIT_COMPLETION_MESSAGE,
    additionalData: { auditSessionId, organizationId, assigneeCount },
    status: 403,
    label,
    shouldBeCaptured: false,
  });
}

/**
 * Completes an audit session by finalizing all asset statuses.
 * Expected assets that were not scanned are marked as MISSING.
 * Updates the session status to COMPLETED and sets completedAt timestamp.
 *
 * @param input - Session ID, organization ID, user ID and whether the caller
 *   manages other people's audits
 * @throws {ShelfError} 403 when several people share the audit and the caller
 *   does not manage other people's audits
 */
export async function completeAuditSession({
  sessionId,
  organizationId,
  userId,
  canManageOthers,
  completionNote,
  hints,
}: {
  sessionId: string;
  organizationId: string;
  userId: string;
  /** The caller's `access.policy.audits.manageOthers`. */
  canManageOthers: boolean;
  completionNote?: string;
  hints: ClientHint;
}): Promise<void> {
  try {
    const result = await db.$transaction(async (tx) => {
      // Before any read: every scan, recount and added asset that committed
      // first is in the rows read below. A later one waits for this
      // transaction (see lockAuditSession for which of them are then refused).
      await lockAuditSession(tx, { auditSessionId: sessionId, organizationId });
      // Verify session exists and belongs to organization
      const session = await tx.auditSession.findUnique({
        where: { id: sessionId, organizationId },
        select: { id: true, status: true, scopeMeta: true },
      });

      if (!session) {
        throw new ShelfError({
          cause: null,
          message: "Audit session not found",
          additionalData: { sessionId, organizationId },
          status: 404,
          label,
        });
      }

      assertAuditNotArchived(session.status, {
        auditSessionId: sessionId,
        organizationId,
      });

      if (
        session.status === AuditStatus.COMPLETED ||
        session.status === AuditStatus.CANCELLED
      ) {
        throw new ShelfError({
          cause: null,
          message:
            session.status === AuditStatus.COMPLETED
              ? "Audit session is already completed"
              : "Cancelled audits cannot be completed.",
          additionalData: { sessionId, status: session.status },
          status: 400,
          label,
        });
      }

      // Under the lock, so an assignee added at the same moment is counted.
      await assertMayCompleteAudit({
        auditSessionId: sessionId,
        organizationId,
        canManageOthers,
        client: tx,
      });

      await fillMissingExpectedQuantities({
        auditSessionId: sessionId,
        scopeMeta: session.scopeMeta,
        tx,
      });

      // Mark all expected assets that weren't scanned as MISSING
      await tx.auditAsset.updateMany({
        where: {
          auditSessionId: sessionId,
          expected: true,
          status: "PENDING",
        },
        data: {
          status: "MISSING",
        },
      });

      // Read after the unscanned rows turned MISSING above, so every expected
      // line is either located or missing. The note, the email, the event
      // and the session's missing count all report this one result.
      const result = await getAuditResult(sessionId, {
        isAuditCompleted: true,
        client: tx,
      });

      // Update session to completed — only if it is still open, so a cancel or
      // archive that landed since the check above is not overwritten.
      await updateAuditSessionWhileInStatus(tx, {
        auditSessionId: sessionId,
        organizationId,
        allowedStatuses: [AuditStatus.PENDING, AuditStatus.ACTIVE],
        // The counters keep the lines this result reports, so the audit
        // reads the same after an asset is deleted (`auditResultLines`).
        data: {
          status: AuditStatus.COMPLETED,
          completedAt: new Date(),
          expectedAssetCount: result.expected,
          foundAssetCount: result.located,
          missingAssetCount: result.missing,
          unexpectedAssetCount: result.unexpected,
        },
      });

      // Create automatic completion note with stats and optional user message
      await createAuditCompletedNote({
        auditSessionId: sessionId,
        userId,
        result,
        completionNote,
        tx,
      });

      // Activity event — AUDIT_COMPLETED. Counters go in meta so reports
      // can aggregate without re-running audit queries.
      await recordEvent(
        {
          organizationId,
          actorUserId: userId,
          action: "AUDIT_COMPLETED",
          entityType: "AUDIT",
          entityId: sessionId,
          auditSessionId: sessionId,
          // `foundCount` is every expected line located, at any count, as
          // the session's `foundAssetCount` counts it.
          // The split of the located lines and the units short are kept
          // too: the rows that give them go when an asset is deleted.
          meta: {
            expectedCount: result.expected,
            foundCount: result.located,
            missingCount: result.missing,
            unexpectedCount: result.unexpected,
            countedShortCount: result.countedShort,
            notCountedCount: result.notCounted,
            shortUnits: result.units?.shortUnits ?? 0,
          },
        },
        tx
      );

      return result;
    }, AUDIT_LOCK_TRANSACTION_OPTIONS);

    // Fetch full audit details for email notification
    const completedAudit = await db.auditSession.findFirst({
      where: { id: sessionId, organizationId },
      select: {
        id: true,
        name: true,
        description: true,
        dueDate: true,
        completedAt: true,
        organizationId: true,
        organization: {
          select: {
            name: true,
            customEmailFooter: true,
            owner: {
              select: { email: true },
            },
          },
        },
        _count: {
          select: { assets: true },
        },
        createdBy: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            displayName: true,
            // Recipient format prefs so the completion email renders dates in
            // the creator's locale/timezone (resolved from the loaded row).
            dateFormat: true,
            timeFormat: true,
            weekStart: true,
            timeZone: true,
          },
        },
        assignments: {
          include: {
            user: {
              select: {
                email: true,
                firstName: true,
                lastName: true,
                displayName: true,
                // Recipient format prefs (resolved from the loaded row).
                dateFormat: true,
                timeFormat: true,
                weekStart: true,
                timeZone: true,
              },
            },
          },
        },
      },
    });

    if (completedAudit && completedAudit.completedAt) {
      // Calculate if audit was overdue
      const wasOverdue =
        completedAudit.dueDate &&
        completedAudit.completedAt > completedAudit.dueDate;

      // Get assignees to notify (exclude the user who completed it)
      // Normalize assignments to email payload shape to allow creator injection.
      const assigneesToNotify = completedAudit.assignments
        .filter((assignment) => assignment.user.email)
        .map((assignment) => ({
          userId: assignment.userId,
          user: assignment.user,
        }));

      // Always notify the audit creator even if they are not an assignee.
      if (
        completedAudit.createdBy.email &&
        !assigneesToNotify.some(
          (assignment) => assignment.userId === completedAudit.createdBy.id
        )
      ) {
        assigneesToNotify.push({
          userId: completedAudit.createdBy.id,
          user: {
            email: completedAudit.createdBy.email,
            firstName: completedAudit.createdBy.firstName,
            lastName: completedAudit.createdBy.lastName,
            displayName: completedAudit.createdBy.displayName,
            // Carry the creator's format prefs so their notify row resolves the
            // same way an assignee row does (from the loaded row, no N+1).
            dateFormat: completedAudit.createdBy.dateFormat,
            timeFormat: completedAudit.createdBy.timeFormat,
            weekStart: completedAudit.createdBy.weekStart,
            timeZone: completedAudit.createdBy.timeZone,
          },
        });
      }

      // Send completion email
      sendAuditCompletedEmail({
        audit: completedAudit,
        assigneesToNotify,
        hints,
        completedAt: completedAudit.completedAt,
        wasOverdue: Boolean(wasOverdue),
        result,
      });
    }

    // Cancel all scheduled reminder jobs
    await cancelAuditReminders(sessionId, organizationId);
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);
    throw new ShelfError({
      cause,
      message: isShelfError
        ? cause.message
        : "Failed to complete audit session",
      additionalData: { sessionId, organizationId, userId },
      label,
      shouldBeCaptured: isShelfError ? cause.shouldBeCaptured : undefined,
    });
  }
}

/**
 * Get all audits for an organization with pagination and search
 */
export async function getAuditsForOrganization(params: {
  organizationId: AuditSession["organizationId"];
  userId?: string;
  /** Restrict to audits assigned to `userId` (the caller's `audits.seeAll` is false). */
  assignedOnly?: boolean;
  /** Page number. Starts at 1 */
  page?: number;
  /** Items to be loaded per page */
  perPage?: number;
  search?: string | null;
  /**
   * Filter by status. A list keeps audits in any of the listed statuses, in
   * the database, so `page`/`perPage` and the total count stay exact.
   */
  status?: AuditStatus | AuditStatus[] | null;
  /** Sort field. Must be a key of AUDIT_SORTING_OPTIONS; falls back to "createdAt". */
  orderBy?: string;
  /** Sort direction */
  orderDirection?: SortingDirection;
  /**
   * When set, restricts the result to audits this user is assigned to.
   * Used by the mobile companion's "Assigned to me" filter — admins/owners
   * normally see every audit, so this gives them an opt-in way to scope
   * the list to their own work without losing visibility into the rest
   * (toggle off → see everything). Layered on top of the role-based
   * auto-filter for BASE/SELF_SERVICE: if either condition demands the
   * filter, it applies.
   */
  assignedToUserId?: string | null;
  /**
   * When true, sort by `(dueDate asc nulls last, createdAt desc, id asc)` so
   * the companion's audit list surfaces overdue and upcoming-due items first,
   * and consecutive pages never repeat or skip a row. Overrides `orderBy` /
   * `orderDirection`. Mobile only: the webapp uses its own column-sort UI.
   */
  prioritizeDeadlines?: boolean;
  /**
   * Restricts the result to audits whose expected or scanned assets include
   * this asset. The caller must already have verified the asset belongs to
   * `organizationId`.
   */
  assetId?: string | null;
  /**
   * Keeps ARCHIVED audits in the result when no explicit `status` is given.
   * Off by default so every other list keeps hiding archived audits.
   */
  includeArchived?: boolean;
}) {
  const {
    organizationId,
    userId,
    assignedOnly,
    page = 1,
    perPage = 8,
    search,
    status,
    orderBy = "createdAt",
    orderDirection = "desc",
    assignedToUserId,
    prioritizeDeadlines = false,
    assetId,
    includeArchived = false,
  } = params;

  // why: a caller limited to assigned audits MUST pass `userId`: without it
  // the predicate would collapse to null and list the whole workspace. Fails
  // loud, outside the try/catch, so the precise error reaches the caller.
  if (assignedOnly && !userId) {
    throw new ShelfError({
      cause: null,
      message: "Missing user context for assignment-scoped audit query.",
      additionalData: { organizationId, assignedOnly },
      label,
      status: 400,
    });
  }

  try {
    const skip = page > 1 ? (page - 1) * perPage : 0;
    const take = perPage >= 1 ? perPage : 8;

    const where: Prisma.AuditSessionWhereInput = { organizationId };

    // Filter by assignee when the caller is limited to assigned audits, or
    // asks for "assigned to me". Both use the same predicate. The first
    // branch relies on `userId` being non-null thanks to the guard above.
    const assigneeFilterUserId =
      (assignedOnly ? userId : null) ?? assignedToUserId ?? null;
    if (assigneeFilterUserId) {
      where.assignments = {
        some: {
          userId: assigneeFilterUserId,
        },
      };
    }

    // Add search filter
    if (search) {
      where.OR = [
        { name: { contains: search, mode: "insensitive" } },
        { description: { contains: search, mode: "insensitive" } },
      ];
    }

    // Only audits that list this asset (expected or scanned)
    if (assetId) {
      where.assets = { some: { assetId } };
    }

    // An explicit status always wins. With none (or an empty list), ARCHIVED
    // audits are hidden unless the caller opts in through `includeArchived`.
    const statuses = status == null ? [] : [status].flat();
    if (statuses.length > 0) {
      where.status = statuses.length === 1 ? statuses[0] : { in: statuses };
    } else if (!includeArchived) {
      where.status = { notIn: [AuditStatus.ARCHIVED] };
    }

    // The sort column and direction come from the URL (see resolveListSort).
    const { orderBy: sortField, orderDirection: sortDirection } =
      resolveListSort({
        orderBy,
        orderDirection,
        allowed: AUDIT_SORTING_OPTIONS,
        fallback: "createdAt",
      });

    // why: the companion's `prioritizeDeadlines` order surfaces work the user
    // has to act on next: overdue first (asc dueDate puts the earliest dates
    // first), then upcoming dues, then audits without a deadline (`nulls:
    // "last"`). `createdAt desc` breaks ties between same-day dues.
    // Every order ends on `id`, which makes it total: audits sharing a sort
    // value (a status, a due date) keep one order across requests, so
    // consecutive offset pages never repeat or skip a row.
    const resolvedOrderBy: Prisma.AuditSessionOrderByWithRelationInput[] =
      prioritizeDeadlines
        ? [
            { dueDate: { sort: "asc", nulls: "last" } },
            { createdAt: "desc" },
            { id: "asc" },
          ]
        : [{ [sortField]: sortDirection }, { id: "asc" }];

    const [audits, totalAudits] = await Promise.all([
      db.auditSession.findMany({
        skip,
        take,
        where,
        orderBy: resolvedOrderBy,
        include: AUDIT_LIST_INCLUDE,
      }),
      db.auditSession.count({ where }),
    ]);

    return { audits: audits.map(withoutScopeCustodian), totalAudits };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while fetching audits. Please try again or contact support.",
      additionalData: { organizationId },
      label,
    });
  }
}

/**
 * Validates that the user may act on the audit session.
 *
 * Callers who see every audit (`access.audits.seeAll`) always pass; everyone
 * else must be an assignee.
 *
 * @throws {ShelfError} 404 if the audit is not in the workspace, 403 if a
 *   caller limited to assigned audits is not an assignee
 */
export async function requireAuditAssignee({
  auditSessionId,
  organizationId,
  userId,
  assignedOnly = true,
}: {
  auditSessionId: string;
  organizationId: string;
  userId: string;
  /** When true, the caller must be an assignee; when false (the caller's `audits.seeAll`), always allowed. */
  assignedOnly?: boolean;
}): Promise<void> {
  // Callers who see every audit act on any audit in their workspace, so there
  // is no assignment to look up. This does NOT prove the audit is in
  // `organizationId`: every write that follows must check that itself
  // (recordAuditScan, completeAuditSession and requireAuditAssetInSession
  // 404 on cross-org ids; uploadAuditImage asserts it before storing).
  if (!assignedOnly) {
    return;
  }

  // why: this guard runs on the per-scan hot path, so it fetches only the
  // assignment user ids — not the full session details with every expected
  // asset (that would make an N-asset audit O(N²) in transferred data).
  let session: { assignments: { userId: string }[] } | null;
  try {
    session = await db.auditSession.findFirst({
      where: { id: auditSessionId, organizationId },
      select: { assignments: { select: { userId: true } } },
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while validating audit access. Please try again or contact support.",
      additionalData: { auditSessionId, organizationId },
      label,
    });
  }

  if (!session) {
    throw new ShelfError({
      cause: null,
      message: "Audit session not found",
      additionalData: { auditSessionId, organizationId },
      status: 404,
      label,
      // An authorization outcome, not a fault: this fires whenever a caller
      // names an audit outside their workspace, which the read routes hit on
      // ordinary use. Capturing it turns routine refusals into Sentry volume.
      shouldBeCaptured: false,
    });
  }

  const isAssignee = session.assignments.some(
    (assignment) => assignment.userId === userId
  );

  if (!isAssignee) {
    throw new ShelfError({
      cause: null,
      message:
        "Only users assigned to this audit can perform this action. Please contact the audit creator to be assigned.",
      additionalData: { auditSessionId, userId },
      status: 403,
      label,
      // Same reasoning as the 404 above, and it matters more here: the
      // evidence route runs this on every row tap, so an unassigned user
      // browsing generates one capture per request.
      shouldBeCaptured: false,
    });
  }
}

/**
 * Refuses an audit the caller is not assigned to when the caller is limited
 * to assigned audits (`!access.audits.seeAll`). Callers who see every audit
 * pass unchecked.
 *
 * @param args.audit - The audit, with its assignments already loaded
 * @param args.userId - The caller
 * @param args.assignedOnly - The caller sees only audits assigned to them
 * @param args.auditId - The audit id, for error context
 * @throws {ShelfError} 403 if the caller is limited to assigned audits and is
 *   not an assignee
 */
export function requireAuditAssigneeForScopedViewer({
  audit,
  userId,
  assignedOnly,
  auditId,
}: {
  audit: { assignments: { userId: string }[] };
  userId: string;
  assignedOnly: boolean;
  auditId: string;
}) {
  if (assignedOnly) {
    const isAssignee = audit.assignments.some(
      (assignment) => assignment.userId === userId
    );

    if (!isAssignee) {
      throw new ShelfError({
        cause: null,
        title: "Unauthorized",
        message: "You don't have permission to view this audit",
        additionalData: { auditId, userId },
        status: 403,
        label,
        shouldBeCaptured: false,
      });
    }
  }
}

/**
 * Cancels an audit session.
 *
 * The creator of an audit can always cancel it. A caller who manages audits
 * created by others can also cancel any audit in the workspace, so
 * team-managed audits don't get stuck when the creator is unavailable or no
 * longer responsible. This matches archive/delete permissions.
 *
 * Cannot cancel an audit that is already COMPLETED, CANCELLED, or ARCHIVED.
 *
 * @param canManageOthers - The caller may manage audits created by others
 *   (`access.policy.audits.manageOthers`). The route layer derives this from
 *   the membership and passes it in; the service trusts it.
 * @throws {ShelfError} 404 if the audit isn't found, 403 if the user is
 *   neither the creator nor allowed to manage others' audits, 400 if the
 *   audit is in a terminal status that can't be cancelled.
 */
export async function cancelAuditSession({
  auditSessionId,
  organizationId,
  userId,
  canManageOthers,
  hints,
}: {
  auditSessionId: string;
  organizationId: string;
  userId: string;
  canManageOthers: boolean;
  hints: ClientHint;
}) {
  try {
    // Fetch audit session with creator and assignee info
    const auditSession = await db.auditSession.findUnique({
      where: { id: auditSessionId, organizationId },
      include: {
        createdBy: {
          select: {
            email: true,
            firstName: true,
            lastName: true,
            displayName: true,
            // Recipient format prefs so the cancellation email renders dates in
            // the creator's locale/timezone (resolved from the loaded row).
            dateFormat: true,
            timeFormat: true,
            weekStart: true,
            timeZone: true,
          },
        },
        organization: {
          include: {
            owner: {
              select: { email: true },
            },
          },
        },
        assignments: {
          include: {
            user: {
              select: {
                email: true,
                firstName: true,
                lastName: true,
                displayName: true,
                // Recipient format prefs (resolved from the loaded row).
                dateFormat: true,
                timeFormat: true,
                weekStart: true,
                timeZone: true,
              },
            },
          },
        },
        _count: {
          select: { assets: true },
        },
      },
    });

    if (!auditSession) {
      throw new ShelfError({
        cause: null,
        message: "Audit not found",
        additionalData: { auditSessionId, organizationId },
        label,
        status: 404,
      });
    }

    assertAuditNotArchived(auditSession.status, {
      auditSessionId,
      organizationId,
    });

    // The creator may cancel their own audit. A caller who manages others'
    // audits may cancel any audit in the workspace, so a supervisor can clean
    // up audits team members created.
    if (auditSession.createdById !== userId && !canManageOthers) {
      throw new ShelfError({
        cause: null,
        message:
          "Only the audit creator or a workspace admin/owner can cancel the audit",
        additionalData: {
          auditSessionId,
          userId,
          creatorId: auditSession.createdById,
        },
        label,
        status: 403,
      });
    }

    // Check if audit can be cancelled
    if (
      auditSession.status === AuditStatus.COMPLETED ||
      auditSession.status === AuditStatus.CANCELLED
    ) {
      throw new ShelfError({
        cause: null,
        message: `Cannot cancel an audit that is already ${auditSession.status.toLowerCase()}`,
        additionalData: { auditSessionId, status: auditSession.status },
        label,
        status: 400,
      });
    }

    // Atomic state transition guarded by status. The earlier read-then-check
    // is informational only — between that read and this write, a concurrent
    // complete/archive could land. updateMany with a status guard prevents
    // overwriting a now-terminal audit and skips the side effects (note,
    // event, email, reminder cancel) when nothing actually changed. Same
    // pattern the delete path uses.
    const cancelledAt = new Date();
    const transition = await db.auditSession.updateMany({
      where: {
        id: auditSessionId,
        organizationId,
        status: {
          notIn: [
            AuditStatus.COMPLETED,
            AuditStatus.CANCELLED,
            AuditStatus.ARCHIVED,
          ],
        },
      },
      data: { status: AuditStatus.CANCELLED, cancelledAt },
    });

    if (transition.count !== 1) {
      throw new ShelfError({
        cause: null,
        message:
          "Audit status changed before cancellation could complete. Please refresh and try again.",
        additionalData: { auditSessionId, organizationId },
        label,
        status: 409,
      });
    }

    // Re-fetch to return the up-to-date row (preserves the previous return
    // contract — callers expect the AuditSession back).
    const updatedAudit = await db.auditSession.findFirstOrThrow({
      where: { id: auditSessionId, organizationId },
    });

    // Fetch acting user's info for the activity note + email attribution.
    // displayName is selected so resolveUserDisplayName picks it up.
    const actingUser = await db.user.findFirst({
      where: { id: userId },
      select: { firstName: true, lastName: true, displayName: true },
    });

    // Create activity note for cancellation
    await db.auditNote.create({
      data: {
        content: `${wrapUserLinkForNote({
          ...(actingUser ?? { displayName: null }),
          id: userId,
        })} cancelled the audit`,
        type: "UPDATE",
        userId,
        auditSessionId,
      },
    });

    // Activity event — AUDIT_CANCELLED.
    await recordEvent({
      organizationId,
      actorUserId: userId,
      action: "AUDIT_CANCELLED",
      entityType: "AUDIT",
      entityId: auditSessionId,
      auditSessionId,
    });

    // Build the notify list for the cancellation email:
    //  - All assignees other than the canceller (existing behavior)
    //  - PLUS the audit creator when they didn't cancel themselves and
    //    aren't already an assignee — without this branch, an admin
    //    cancelling a team member's audit would silently fail to inform
    //    the creator that their audit was killed.
    const assigneesToNotify: Array<{
      userId: string;
      // Raw format-preference columns travel on each recipient row so the email
      // helper resolves prefs from the loaded row (no per-recipient DB fetch).
      user: UserNameFields & { email: string } & RawFormatPrefs;
    }> = auditSession.assignments
      .filter(
        (assignment) => assignment.userId !== userId && assignment.user.email
      )
      .map((assignment) => ({
        userId: assignment.userId,
        user: assignment.user,
      }));

    const creatorAlreadyNotified = assigneesToNotify.some(
      (a) => a.userId === auditSession.createdById
    );
    if (
      auditSession.createdById !== userId &&
      !creatorAlreadyNotified &&
      auditSession.createdBy.email
    ) {
      assigneesToNotify.push({
        userId: auditSession.createdById,
        user: {
          email: auditSession.createdBy.email,
          firstName: auditSession.createdBy.firstName,
          lastName: auditSession.createdBy.lastName,
          displayName: auditSession.createdBy.displayName,
          // Carry the creator's format prefs so their notify row resolves the
          // same way an assignee row does (from the loaded row, no N+1).
          dateFormat: auditSession.createdBy.dateFormat,
          timeFormat: auditSession.createdBy.timeFormat,
          weekStart: auditSession.createdBy.weekStart,
          timeZone: auditSession.createdBy.timeZone,
        },
      });
    }

    // Use email helper to send cancellation emails with HTML template.
    // The fallback names who cancelled when the acting user has no
    // resolvable display name: "a workspace admin" when the caller manages
    // others' audits, "the audit creator" otherwise.
    const resolvedCancellerName = resolveUserDisplayName(actingUser);
    const fallbackCancellerName = canManageOthers
      ? "a workspace admin"
      : "the audit creator";
    sendAuditCancelledEmails({
      audit: auditSession,
      assigneesToNotify,
      cancelledByName: resolvedCancellerName || fallbackCancellerName,
      hints,
    });

    // Cancel all scheduled reminder jobs
    await cancelAuditReminders(auditSessionId, organizationId);

    return updatedAudit;
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);

    throw new ShelfError({
      cause,
      message: isShelfError
        ? cause.message
        : "Something went wrong while cancelling the audit.",
      additionalData: isShelfError
        ? cause.additionalData
        : { auditSessionId, organizationId, userId },
      label,
    });
  }
}

/**
 * Fetches the pending audits a member may add assets to.
 * Used in the "Add to existing audit" bulk action selector.
 *
 * A member whose role sees only assigned audits (`access.audits.seeAll` is
 * false) gets only the pending audits assigned to them, matching the audits
 * index. The result carries audit names, creators and assignee names, so it
 * must never be wider than what that member can see on the audits page.
 *
 * @param params.organizationId - The caller's (validated) organization ID
 * @param params.userId - The caller, used as the assignee when `assignedOnly`
 * @param params.assignedOnly - Restrict to audits assigned to `userId`
 * @returns Pending audits, newest first
 */
export async function getPendingAuditsForOrganization({
  organizationId,
  userId,
  assignedOnly,
}: {
  organizationId: string;
  userId: string;
  assignedOnly: boolean;
}) {
  return db.auditSession.findMany({
    where: {
      organizationId,
      status: AuditStatus.PENDING,
      ...(assignedOnly ? { assignments: { some: { userId } } } : {}),
    },
    select: {
      id: true,
      name: true,
      createdAt: true,
      expectedAssetCount: true,
      createdBy: {
        select: {
          firstName: true,
          lastName: true,
          displayName: true,
        },
      },
      assignments: {
        select: {
          user: {
            select: {
              firstName: true,
              lastName: true,
              displayName: true,
            },
          },
        },
      },
    },
    orderBy: {
      createdAt: "desc",
    },
  });
}

/**
 * Audit asset rows written per transaction when assets are added to an
 * existing audit. A selection may cover a whole workspace, so its rows (and
 * the event and note per asset) are written in transactions of this size:
 * each one holds a pooled connection and the audit row's lock for a bounded
 * time, however many assets are added.
 */
export const AUDIT_ASSET_WRITE_CHUNK_SIZE = 1_000;

/**
 * Writes expected rows for `assetIds` into a pending audit, inside `tx`.
 *
 * Skips assets already in the audit, proves the rest belong to the workspace,
 * inserts their rows with an expected-quantity snapshot, raises the audit's
 * counts by the rows it inserted (refusing unless the audit is still
 * pending), and records one event and one timeline note per asset. A row another
 * writer inserted between the duplicate read and the insert is skipped and
 * left to that writer's count.
 *
 * @param tx - The transaction the rows commit or roll back with
 * @param args.auditSessionId - The audit receiving the assets
 * @param args.assetIds - Assets to add, without repeats
 * @param args.organizationId - The caller's workspace
 * @param args.userId - Who adds them (event actor and note author)
 * @param args.audit - The audit's id, name and stored scope (for notes and
 *   the expected-quantity snapshot)
 * @returns The ids of the assets this call inserted
 * @throws {ShelfError} When an asset is outside the workspace or the audit is
 *   no longer pending
 */
async function writeExpectedAuditAssets(
  tx: Omit<ExtendedPrismaClient, ITXClientDenyList>,
  {
    auditSessionId,
    assetIds,
    organizationId,
    userId,
    audit,
  }: {
    auditSessionId: string;
    assetIds: string[];
    organizationId: string;
    userId: string;
    audit: { id: string; name: string; scopeMeta: unknown };
  }
): Promise<string[]> {
  // Session row first, as every audit write takes it: a completion running
  // now either finishes first, and the status guard below refuses this
  // chunk, or waits for it (see lockAuditSession).
  await lockAuditSession(tx, { auditSessionId, organizationId });
  const existing = await tx.auditAsset.findMany({
    where: { auditSessionId, assetId: { in: assetIds } },
    select: { assetId: true },
  });
  const existingIds = new Set(existing.map((row) => row.assetId));
  const newIds = assetIds.filter((id) => !existingIds.has(id));
  if (newIds.length === 0) return newIds;

  // why: assetIds come from request input. Prove every one belongs to the
  // caller's org before connecting them to the audit, so no request can
  // attach another workspace's assets to its audit.
  await assertAssetsBelongToOrg({ assetIds: newIds, organizationId }, tx);

  const newAssets = await tx.asset.findMany({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: reads the unit snapshot of assets already proven to be in the org; an archived asset added to an audit is counted like any other
    where: { id: { in: newIds }, organizationId },
    select: { id: true, type: true, quantity: true },
  });
  const expectedQuantityById = await snapshotExpectedQuantities(
    newAssets,
    auditUnitScope(audit.scopeMeta),
    tx
  );

  // A concurrent add can insert some of these rows between the read above and
  // this write. Skip those conflicts and keep only the rows inserted here, so
  // counts, events and notes cover each asset once.
  const inserted = await tx.auditAsset.createManyAndReturn({
    data: newIds.map((assetId) => ({
      auditSessionId,
      assetId,
      expected: true,
      status: AuditAssetStatus.PENDING,
      expectedQuantity: expectedQuantityById.get(assetId) ?? null,
    })),
    skipDuplicates: true,
    select: { assetId: true },
  });
  const insertedIds = inserted.map((row) => row.assetId);
  if (insertedIds.length === 0) return insertedIds;

  // Raise the counts only while the audit is still pending; a refusal rolls
  // back these rows with it.
  await updateAuditSessionWhileInStatus(tx, {
    auditSessionId,
    organizationId,
    allowedStatuses: [AuditStatus.PENDING],
    data: {
      expectedAssetCount: { increment: insertedIds.length },
      missingAssetCount: { increment: insertedIds.length },
    },
  });

  await recordEvents(
    insertedIds.map((assetId) => ({
      organizationId,
      actorUserId: userId,
      action: "AUDIT_ASSETS_ADDED" as const,
      entityType: "AUDIT" as const,
      entityId: auditSessionId,
      auditSessionId,
      assetId,
    })),
    tx
  );

  await createAssetNotesForAuditAddition(
    {
      assetIds: insertedIds,
      userId,
      organizationId,
      audit: { id: audit.id, name: audit.name },
    },
    tx
  );

  return insertedIds;
}

/**
 * Adds assets to a pending audit in transactions of
 * {@link AUDIT_ASSET_WRITE_CHUNK_SIZE} assets, each written by
 * {@link writeExpectedAuditAssets}. A failure rolls back only its own chunk:
 * earlier chunks stay, counts included, and running the add again skips them.
 *
 * @param args.assetIds - Assets to add; repeats and assets already in the
 *   audit are skipped
 * @param args.onChunkWritten - Called after each chunk commits, with the ids
 *   it added and how many input ids it covered (added plus already present)
 * @returns The ids of the assets added, in input order
 * @throws {ShelfError} When a chunk fails; earlier chunks stay committed
 */
async function addExpectedAuditAssetsInChunks({
  onChunkWritten,
  assetIds,
  ...args
}: Parameters<typeof writeExpectedAuditAssets>[1] & {
  onChunkWritten: (addedIds: string[], processedCount: number) => void;
}): Promise<string[]> {
  const added: string[] = [];
  // One row per asset: a repeated id must not count, note or event twice.
  const uniqueAssetIds = Array.from(new Set(assetIds));

  for (const chunkIds of chunk(uniqueAssetIds, AUDIT_ASSET_WRITE_CHUNK_SIZE)) {
    const chunkAdded = await db.$transaction(
      (tx) => writeExpectedAuditAssets(tx, { ...args, assetIds: chunkIds }),
      // A chunk writes up to its size in rows, events and notes; web only, so
      // it may wait longer for a connection (see the options' JSDoc).
      AUDIT_LOCK_BULK_TRANSACTION_OPTIONS
    );

    added.push(...chunkAdded);
    onChunkWritten(chunkAdded, chunkIds.length);
  }

  return added;
}

/**
 * Adds assets to an existing pending audit, skipping assets already in it.
 *
 * The rows are written in bounded transactions (see
 * {@link addExpectedAuditAssetsInChunks}), so adding a whole workspace never
 * holds one connection for long. One activity note on the audit sums up what
 * was added. If a chunk fails, the assets added before it stay, the note
 * records them, and the error says how many were added. A server failure
 * suggests adding again, which skips them and adds the rest; a refusal (an
 * asset outside the workspace, the audit no longer pending) keeps its own
 * status and message, since a retry would be refused the same way.
 *
 * @returns How many assets were added and how many were already in the audit
 * @throws {ShelfError} 404 when the audit is not in the workspace, 400 when it
 *   is not pending, or when a chunk fails (with the count added before it)
 */
export async function addAssetsToAudit({
  auditId,
  assetIds,
  organizationId,
  userId,
}: {
  auditId: string;
  assetIds: string[];
  organizationId: string;
  userId: string;
}): Promise<{
  addedCount: number;
  skippedCount: number;
}> {
  const audit = await db.auditSession.findUnique({
    where: { id: auditId, organizationId },
    select: { id: true, name: true, status: true, scopeMeta: true },
  });

  if (!audit) {
    throw new ShelfError({
      cause: null,
      message: "Audit not found",
      additionalData: { auditId, organizationId },
      label,
      status: 404,
    });
  }

  if (audit.status !== AuditStatus.PENDING) {
    throw new ShelfError({
      cause: null,
      message: "Can only add assets to pending audits",
      additionalData: { auditId, status: audit.status },
      label,
      status: 400,
    });
  }

  const addedIds: string[] = [];
  /** Distinct input ids covered by committed chunks, added or already in. */
  let processedCount = 0;
  /** A repeated id is one asset: it is neither added twice nor "skipped". */
  const requestedCount = new Set(assetIds).size;

  /**
   * One note on the audit for every asset added, however many chunks. Its
   * skipped count is only the assets found already in the audit: after a
   * failure, the ids no chunk reached are neither added nor skipped.
   *
   * The rows, their events and their asset notes are already committed, so a
   * failure here is logged rather than thrown: the caller still learns what
   * was added.
   */
  const writeSummaryNote = async () => {
    if (addedIds.length === 0) return;
    try {
      await createAssetsAddedToAuditNote({
        auditSessionId: auditId,
        userId,
        addedAssetIds: addedIds,
        organizationId,
        skippedCount: processedCount - addedIds.length,
        tx: db,
      });
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          message: "Failed to write the audit note for added assets",
          additionalData: {
            auditId,
            organizationId,
            addedCount: addedIds.length,
          },
          label,
        })
      );
    }
  };

  try {
    await addExpectedAuditAssetsInChunks({
      auditSessionId: auditId,
      assetIds,
      organizationId,
      userId,
      audit,
      onChunkWritten: (ids, processed) => {
        addedIds.push(...ids);
        processedCount += processed;
      },
    });
  } catch (cause) {
    if (addedIds.length === 0) throw cause;
    await writeSummaryNote();

    const added = `${addedIds.length} of ${requestedCount} assets were added`;
    const additionalData = {
      auditId,
      organizationId,
      addedCount: addedIds.length,
    };
    // A 409 means the audit left PENDING (started or cancelled), and any
    // other client error refuses the same assets on every retry: report it
    // with its own status and no retry advice.
    if (isHandledClientError(cause) && isLikeShelfError(cause)) {
      throw new ShelfError({
        cause: null,
        title: "Some assets were not added",
        message:
          cause.status === 409
            ? `${added}. The audit is no longer pending, so the rest could not be added.`
            : `${added}. The rest were refused: ${cause.message}`,
        additionalData,
        label,
        status: cause.status,
        shouldBeCaptured: false,
      });
    }

    // The chunk's own failure is logged here and kept off the thrown error:
    // `makeShelfError` replaces any error with a database cause by a generic
    // connectivity message, and the user needs the count of what committed.
    Logger.error(
      new ShelfError({
        cause,
        message: "An audit asset chunk failed after earlier chunks committed",
        additionalData,
        label,
      })
    );
    throw new ShelfError({
      cause: null,
      title: "Some assets were not added",
      message: `${added} before an error. Add the assets again to add the rest; the ones already in the audit are skipped.`,
      additionalData,
      label,
      shouldBeCaptured: false,
    });
  }

  await writeSummaryNote();

  return {
    addedCount: addedIds.length,
    skippedCount: requestedCount - addedIds.length,
  };
}

/**
 * Removes a single asset from an audit session.
 * Only allowed for PENDING audits.
 * Deletes the AuditAsset entry and any associated AuditScan entries (cascade).
 * Updates audit counts and creates automatic activity note.
 */
export async function removeAssetFromAudit({
  auditId,
  auditAssetId,
  organizationId,
  userId,
}: {
  auditId: string;
  auditAssetId: string;
  organizationId: string;
  userId: string;
}): Promise<void> {
  return db.$transaction(async (tx) => {
    // Session row first, as every audit write takes it (see
    // lockAuditSession).
    await lockAuditSession(tx, { auditSessionId: auditId, organizationId });
    // Verify audit exists and is PENDING
    const audit = await tx.auditSession.findUnique({
      where: { id: auditId, organizationId },
      select: { id: true, name: true, status: true },
    });

    if (!audit) {
      throw new ShelfError({
        cause: null,
        message: "Audit not found",
        additionalData: { auditId, organizationId },
        label,
        status: 404,
      });
    }

    if (audit.status !== AuditStatus.PENDING) {
      throw new ShelfError({
        cause: null,
        message: "Can only remove assets from pending audits",
        additionalData: { auditId, status: audit.status },
        label,
        status: 400,
      });
    }

    // SECURITY (cross-tenant IDOR): scope the lookup to THIS audit.
    //
    // `auditAssetId` arrives from the request body. `AuditAsset` carries no
    // `organizationId` of its own: it inherits the tenant purely through
    // `auditSession`, so `auditSessionId` is the only thing that can scope
    // it, and an id-only `findUnique` matched any row in the table. Proving
    // the AUDIT is org-owned above does not help: nothing tied the audit
    // asset to that audit. A caller could delete another organization's
    // audit rows (cascading to their scans), and the count decrement below
    // would then corrupt their OWN audit's totals as well.
    const auditAsset = await tx.auditAsset.findFirst({
      where: { id: auditAssetId, auditSessionId: auditId },
      select: { assetId: true, expected: true },
    });

    if (!auditAsset) {
      throw new ShelfError({
        cause: null,
        // Deliberately does not distinguish "no such row" from "belongs to
        // another audit": the id is caller-supplied and the difference is
        // an existence oracle.
        message: "Audit asset not found in this audit",
        additionalData: { auditAssetId, auditId },
        label,
        status: 404,
        shouldBeCaptured: false,
      });
    }

    // Delete the audit asset. `AuditScan.auditAsset` is SetNull, so any scan
    // of this asset SURVIVES with its `auditAssetId` emptied: the row stays
    // in the audit's scan history while ceasing to be part of the audit.
    // `getAuditScans` relies on that distinction. Scoped
    // again rather than by id alone: defence in depth, so the write cannot
    // outlive a future refactor of the check above.
    const removed = await tx.auditAsset.deleteMany({
      where: { id: auditAssetId, auditSessionId: auditId },
    });

    // `deleteMany` reports zero rows where `delete` would have thrown
    // P2025, so the count has to be checked explicitly or the scoping change
    // above would have quietly cost us a concurrency guard: two simultaneous
    // removals of the same asset would both pass the read, the second would
    // delete nothing, and it would still decrement the counters and write a
    // second note. Throwing here rolls the whole transaction back.
    if (removed.count !== 1) {
      throw new ShelfError({
        cause: null,
        message: "Audit asset not found in this audit",
        additionalData: { auditAssetId, auditId },
        label,
        status: 404,
        shouldBeCaptured: false,
      });
    }

    // Update audit session counts, which move only for an expected asset.
    // Written unconditionally (a zero delta for an unexpected one) so the
    // removal is refused whenever the audit is no longer pending.
    const expectedDelta = auditAsset.expected ? 1 : 0;
    await updateAuditSessionWhileInStatus(tx, {
      auditSessionId: auditId,
      organizationId,
      allowedStatuses: [AuditStatus.PENDING],
      data: {
        expectedAssetCount: { decrement: expectedDelta },
        missingAssetCount: { decrement: expectedDelta },
      },
    });

    // Create activity note
    await createAssetRemovedFromAuditNote({
      auditSessionId: auditId,
      assetId: auditAsset.assetId,
      organizationId,
      userId,
      tx,
    });

    // Activity event: AUDIT_ASSETS_REMOVED (single asset).
    await recordEvent(
      {
        organizationId,
        actorUserId: userId,
        action: "AUDIT_ASSETS_REMOVED",
        entityType: "AUDIT",
        entityId: auditId,
        auditSessionId: auditId,
        auditAssetId,
        assetId: auditAsset.assetId,
      },
      tx
    );

    await createAssetNotesForAuditRemoval(
      { assetIds: [auditAsset.assetId], userId, organizationId, audit },
      tx
    );
  }, AUDIT_LOCK_TRANSACTION_OPTIONS);
}

/**
 * Removes multiple assets from an audit session (bulk operation).
 * Only allowed for PENDING audits.
 * Deletes the AuditAsset entries and any associated AuditScan entries (cascade).
 * Updates audit counts and creates automatic activity note.
 */
export async function removeAssetsFromAudit({
  auditId,
  auditAssetIds,
  organizationId,
  userId,
}: {
  auditId: string;
  auditAssetIds: string[];
  organizationId: string;
  userId: string;
}): Promise<{ removedCount: number }> {
  return db.$transaction(
    async (tx) => {
      // Session row first, as every audit write takes it (see
      // lockAuditSession).
      await lockAuditSession(tx, { auditSessionId: auditId, organizationId });
      // Verify audit exists and is PENDING
      const audit = await tx.auditSession.findUnique({
        where: { id: auditId, organizationId },
        select: { id: true, name: true, status: true },
      });

      if (!audit) {
        throw new ShelfError({
          cause: null,
          message: "Audit not found",
          additionalData: { auditId, organizationId },
          label,
          status: 404,
        });
      }

      if (audit.status !== AuditStatus.PENDING) {
        throw new ShelfError({
          cause: null,
          message: "Can only remove assets from pending audits",
          additionalData: { auditId, status: audit.status },
          label,
          status: 400,
        });
      }

      // SECURITY (cross-tenant IDOR): same unscoped lookup as the singular
      // path; see the comment there. The current web caller happens to
      // resolve these ids itself from `auditSessionId`, so it is safe by
      // construction, but that is the CALLER's property and not this
      // function's. Scoping here is what makes it true for every caller.
      const auditAssets = await tx.auditAsset.findMany({
        where: { id: { in: auditAssetIds }, auditSessionId: auditId },
        select: { id: true, assetId: true, expected: true },
      });

      if (auditAssets.length === 0) {
        return { removedCount: 0 };
      }

      const assetIds = auditAssets.map((aa) => aa.assetId);
      const expectedCount = auditAssets.filter((aa) => aa.expected).length;

      // Delete only the rows just PROVEN to belong to this audit, rather than
      // the caller's original id list: a foreign id in the input must not
      // reach the delete even though it was filtered out of the counts above.
      const provenAuditAssetIds = auditAssets.map((aa) => aa.id);
      const removed = await tx.auditAsset.deleteMany({
        where: { id: { in: provenAuditAssetIds }, auditSessionId: auditId },
      });

      // Same reasoning as the singular path. `expectedCount` was derived from
      // the READ, so if a concurrent removal took some of these rows first,
      // decrementing by it would overshoot, and the `expected` flag needed to
      // pick the right counter cannot be recovered from a row that is already
      // gone. Aborting and letting the caller retry keeps the counters honest;
      // silently proceeding would corrupt audit totals, which is the thing
      // this whole path exists to keep accurate.
      if (removed.count !== provenAuditAssetIds.length) {
        throw new ShelfError({
          cause: null,
          message:
            "Some of those assets were removed by someone else while this request was running. Nothing was changed. Please reload the audit and try again.",
          additionalData: {
            auditId,
            expected: provenAuditAssetIds.length,
            removed: removed.count,
          },
          label,
          status: 409,
          shouldBeCaptured: false,
        });
      }

      // Update audit session counts. Written unconditionally (a zero delta
      // when only unexpected assets were removed) so the removal is refused
      // whenever the audit is no longer pending.
      await updateAuditSessionWhileInStatus(tx, {
        auditSessionId: auditId,
        organizationId,
        allowedStatuses: [AuditStatus.PENDING],
        data: {
          expectedAssetCount: { decrement: expectedCount },
          missingAssetCount: { decrement: expectedCount },
        },
      });

      // Create activity note
      await createAssetsRemovedFromAuditNote({
        auditSessionId: auditId,
        assetIds,
        organizationId,
        userId,
        tx,
      });

      // Activity events: one AUDIT_ASSETS_REMOVED per asset, inside the tx.
      await recordEvents(
        auditAssets.map((aa) => ({
          organizationId,
          actorUserId: userId,
          action: "AUDIT_ASSETS_REMOVED",
          entityType: "AUDIT",
          entityId: auditId,
          auditSessionId: auditId,
          auditAssetId: aa.id,
          assetId: aa.assetId,
        })),
        tx
      );

      await createAssetNotesForAuditRemoval(
        { assetIds, userId, organizationId, audit },

        tx
      );

      return { removedCount: auditAssets.length };
    },
    // The body grows with the asset list: audit rows, one event and one note
    // per asset. Web only, so it may wait longer for a connection.
    AUDIT_LOCK_BULK_TRANSACTION_OPTIONS
  );
}

/**
 * Archives a completed or cancelled audit session.
 * Only audits in a terminal state (COMPLETED or CANCELLED) can be archived.
 * This is irreversible — there is no "unarchive" action.
 *
 * @param auditSessionId - The ID of the audit to archive
 * @param organizationId - The organization ID for scoping
 * @param userId - The user performing the archive action
 * @throws {ShelfError} If the audit is not found or not in a terminal status
 */
export async function archiveAuditSession({
  auditSessionId,
  organizationId,
  userId,
}: {
  auditSessionId: AuditSession["id"];
  organizationId: string;
  userId: string;
}): Promise<void> {
  try {
    // Wrap status update + activity note in a transaction so both
    // succeed or fail together (prevents orphaned state changes).
    // The updateMany WHERE clause atomically validates existence,
    // org scoping, and terminal status — no pre-read needed.
    await db.$transaction(async (tx) => {
      const result = await tx.auditSession.updateMany({
        where: {
          id: auditSessionId,
          organizationId,
          status: { in: [AuditStatus.COMPLETED, AuditStatus.CANCELLED] },
        },
        data: { status: AuditStatus.ARCHIVED },
      });

      if (result.count === 0) {
        throw new ShelfError({
          cause: null,
          message:
            "Audit could not be archived. It may not exist, is not in a terminal state, or was already modified.",
          additionalData: { auditSessionId, organizationId },
          label,
          status: 409,
        });
      }

      // Fetch user info for the activity note
      const user = await tx.user.findFirst({
        where: { id: userId },
        select: { firstName: true, lastName: true, displayName: true },
      });

      // Create activity note: "[User] archived the audit"
      await tx.auditNote.create({
        data: {
          content: `${wrapUserLinkForNote({
            ...(user ?? { displayName: null }),
            id: userId,
          })} archived the audit`,
          type: "UPDATE",
          userId,
          auditSessionId,
        },
      });

      // Activity event — AUDIT_ARCHIVED.
      await recordEvent(
        {
          organizationId,
          actorUserId: userId,
          action: "AUDIT_ARCHIVED",
          entityType: "AUDIT",
          entityId: auditSessionId,
          auditSessionId,
        },
        tx
      );
    }, AUDIT_LOCK_TRANSACTION_OPTIONS);
  } catch (cause) {
    if (isLikeShelfError(cause)) throw cause;
    throw new ShelfError({
      cause,
      message: "Failed to archive audit session",
      additionalData: { auditSessionId, organizationId, userId },
      label,
      status: 500,
    });
  }
}

/**
 * Builds a Prisma WHERE clause for audits based on the current URL search
 * params. Used by bulk operations when the user selects "all" items across
 * pages so the operation respects any active filters.
 *
 * @param organizationId - The organization ID for scoping
 * @param currentSearchParams - Serialized URL search params from the index page
 * @param userId - The current user (used for assignment-scoped filters)
 * @param assignedOnly - When true (the caller's `audits.seeAll` is false),
 *   restrict to audits assigned to userId (mirrors the loader's behavior in
 *   {@link getAuditsForOrganization})
 */
export function getAuditWhereInput({
  organizationId,
  currentSearchParams,
  userId,
  assignedOnly,
}: {
  organizationId: Organization["id"];
  currentSearchParams?: string | null;
  userId?: string;
  assignedOnly?: boolean;
}): Prisma.AuditSessionWhereInput {
  const where: Prisma.AuditSessionWhereInput = { organizationId };

  // Callers limited to assigned audits: select-all must never reach an
  // audit outside their visible scope
  if (assignedOnly && userId) {
    where.assignments = {
      some: {
        userId,
      },
    };
  }

  // Always parse params — even when empty/null, we need to apply
  // default filters (e.g. exclude ARCHIVED) to mirror the index loader
  const searchParams = new URLSearchParams(currentSearchParams ?? "");

  // Normalize + validate the status param against the AuditStatus enum.
  // "ALL" and any unknown value fall through to the default branch so we
  // always exclude ARCHIVED unless a specific valid status is selected.
  const rawStatus = searchParams.get("status");
  const normalized = rawStatus ? rawStatus.toUpperCase() : null;
  const status =
    normalized &&
    normalized !== "ALL" &&
    (Object.values(AuditStatus) as string[]).includes(normalized)
      ? (normalized as AuditStatus)
      : null;

  if (status) {
    where.status = status;
  } else {
    // Mirror the index loader: exclude ARCHIVED by default when no
    // explicit status filter is set, so select-all never pulls in
    // audits the user didn't see in the list
    where.status = { notIn: [AuditStatus.ARCHIVED] };
  }

  // Respect the active search term so select-all only targets the
  // filtered subset the user sees, not every audit in the org
  const search = searchParams.get("s");
  if (search) {
    where.OR = [
      { name: { contains: search, mode: "insensitive" } },
      { description: { contains: search, mode: "insensitive" } },
    ];
  }

  return where;
}

/**
 * Archives multiple audit sessions in a single transaction.
 * Only audits in a terminal state (COMPLETED or CANCELLED) will be archived.
 * Creates an activity note on each archived audit.
 *
 * Supports the "select all across pages" pattern via {@link ALL_SELECTED_KEY}.
 *
 * @param params.auditIds - Array of audit IDs (or containing ALL_SELECTED_KEY)
 * @param params.organizationId - Scoping organization
 * @param params.userId - The user performing the archive (for activity notes)
 * @param params.currentSearchParams - Serialized URL params for select-all filtering
 * @param params.assignedOnly - When true (the caller's `audits.seeAll` is
 *   false), restrict select-all resolution to audits assigned to userId
 *   (matches the index loader's assignment scope)
 * @throws {ShelfError} If the selection is empty or any selected audit is not
 *   in a terminal state
 */
export async function bulkArchiveAudits({
  auditIds,
  organizationId,
  userId,
  currentSearchParams,
  assignedOnly,
}: {
  auditIds: AuditSession["id"][];
  organizationId: Organization["id"];
  userId: string;
  currentSearchParams?: string | null;
  assignedOnly?: boolean;
}) {
  try {
    /** When all items are selected, resolve from filters instead of IDs */
    const where: Prisma.AuditSessionWhereInput = auditIds.includes(
      ALL_SELECTED_KEY
    )
      ? getAuditWhereInput({
          currentSearchParams,
          organizationId,
          userId,
          assignedOnly,
        })
      : { id: { in: auditIds }, organizationId };

    const audits = await db.auditSession.findMany({
      where,
      select: { id: true, status: true },
    });

    if (audits.length === 0) {
      throw new ShelfError({
        cause: null,
        message: "No archivable audits were found for your selection.",
        label,
        additionalData: { auditIds, organizationId },
        status: 400,
      });
    }

    const someNotTerminal = audits.some(
      (a) =>
        a.status !== AuditStatus.COMPLETED && a.status !== AuditStatus.CANCELLED
    );

    if (someNotTerminal) {
      throw new ShelfError({
        cause: null,
        message:
          "Some audits are not in a completed or cancelled state. Only completed or cancelled audits can be archived.",
        label,
        additionalData: { auditIds, organizationId },
      });
    }

    // Fetch user info once up-front for activity notes. Hoisted out of the
    // transaction to keep the write-only work inside $transaction small and
    // avoid holding a DB connection while reading unrelated data.
    const user = await db.user.findFirst({
      where: { id: userId },
      select: { ...USER_NAME_SELECT },
    });

    await db.$transaction(async (tx) => {
      // Keep terminal-state predicate on the write to guard against
      // concurrent status changes between the read and this update,
      // mirroring the single-item archiveAuditSession() pattern
      const result = await tx.auditSession.updateMany({
        where: {
          id: { in: audits.map((a) => a.id) },
          // Defense-in-depth: ids already came from an org-scoped findMany
          // above, but scope the write too so a cross-org id can never be
          // archived even if the read filter regresses.
          organizationId,
          status: { in: [AuditStatus.COMPLETED, AuditStatus.CANCELLED] },
        },
        data: { status: AuditStatus.ARCHIVED },
      });

      if (result.count !== audits.length) {
        throw new ShelfError({
          cause: null,
          message:
            "Some audits could not be archived because their status changed. Please refresh and try again.",
          label,
          additionalData: {
            expected: audits.length,
            actual: result.count,
            organizationId,
          },
          status: 409,
        });
      }

      // Create an activity note on each archived audit
      await tx.auditNote.createMany({
        data: audits.map((a) => ({
          content: `${wrapUserLinkForNote({
            ...(user ?? { displayName: null }),
            id: userId,
          })} archived the audit`,
          type: "UPDATE" as const,
          userId,
          auditSessionId: a.id,
        })),
      });

      // Activity events — one AUDIT_ARCHIVED per audit, inside the tx.
      await recordEvents(
        audits.map((a) => ({
          organizationId,
          actorUserId: userId,
          action: "AUDIT_ARCHIVED",
          entityType: "AUDIT",
          entityId: a.id,
          auditSessionId: a.id,
          meta: { bulk: true },
        })),
        tx
      );
    }, AUDIT_LOCK_TRANSACTION_OPTIONS);
  } catch (cause) {
    if (isLikeShelfError(cause)) throw cause;
    throw new ShelfError({
      cause,
      message: "Failed to bulk archive audits",
      additionalData: { auditIds, organizationId, userId },
      label,
      status: 500,
    });
  }
}

/**
 * Removes an audit image's underlying files from Supabase storage.
 * Swallows per-file failures and logs them: a stale storage object is
 * a lesser evil than aborting the DB delete and leaving an orphaned
 * AuditSession row behind. Caller is responsible for deleting the DB
 * record afterwards (cascades from AuditSession handle that for us).
 *
 * @param image - The image record with public URLs to clean up
 */
async function safeRemoveAuditImageFiles(image: {
  id: string;
  imageUrl: string;
  thumbnailUrl: string | null;
}): Promise<void> {
  try {
    await removePublicFile({ publicUrl: image.imageUrl });
  } catch (cause) {
    // Intentionally omit the raw URL from additionalData — public
    // Supabase URLs contain storage object keys and a trailing token;
    // `imageId` is enough to trace the record if we need to.
    Logger.error(
      new ShelfError({
        cause: null,
        message: "Failed to remove audit image from storage during delete",
        additionalData: {
          imageId: image.id,
          storageError:
            cause instanceof Error ? cause.message : "Unknown storage error",
        },
        label,
      })
    );
  }

  if (image.thumbnailUrl) {
    try {
      await removePublicFile({ publicUrl: image.thumbnailUrl });
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause: null,
          message:
            "Failed to remove audit thumbnail from storage during delete",
          additionalData: {
            imageId: image.id,
            storageError:
              cause instanceof Error ? cause.message : "Unknown storage error",
          },
          label,
        })
      );
    }
  }
}

/**
 * Permanently deletes an archived audit session and all related data.
 *
 * Prerequisites:
 * - Audit must be in status `ARCHIVED` (enforced here and at the route).
 *   Delete is the intentional escape hatch past the archive-first contract,
 *   so `assertAuditNotArchived` is deliberately NOT called.
 * - Caller supplies the user's typed confirmation via `expectedName`. The
 *   compare is server-side, with `deleteConfirmationMatches` from
 *   `@shelf/labels` (NFC, trimmed, whitespace collapsed, case-insensitive),
 *   so a tampered client value can't bypass the name check.
 *
 * Cascade behavior (via Prisma `onDelete: Cascade`):
 * - AuditAsset, AuditScan, AuditNote, AuditImage, AuditAssignment all
 *   removed by the database when the parent AuditSession row is deleted.
 *
 * Storage cleanup:
 * - Image URLs are captured BEFORE the DB delete (the AuditImage rows
 *   cascade-delete with the session, so we'd lose them afterwards).
 * - Supabase storage removal runs AFTER the DB commit succeeds. A DB
 *   rollback or ARCHIVED-guard miss must never leave a zombie audit row
 *   pointing at already-deleted storage objects.
 * - Per-file failures on cleanup are logged and swallowed — see
 *   {@link safeRemoveAuditImageFiles}.
 *
 * @param auditSessionId - ID of the audit to delete
 * @param organizationId - Scoping organization (enforces tenant isolation)
 * @param userId - User performing the delete (for error context + log trail)
 * @param expectedName - Confirmation string the user typed in the dialog
 * @throws {ShelfError} 400 if confirmation doesn't match the stored name;
 *   404 if not found; 409 if not ARCHIVED; 500 on DB failure
 */
export async function deleteAuditSession({
  auditSessionId,
  organizationId,
  userId,
  expectedName,
}: {
  auditSessionId: AuditSession["id"];
  organizationId: Organization["id"];
  userId: string;
  expectedName: string;
}): Promise<void> {
  try {
    // Pre-read to validate existence, org scoping, name, and ARCHIVED
    // status — also the only chance to collect image URLs before cascade
    // wipes AuditImage rows.
    const audit = await db.auditSession.findFirst({
      where: { id: auditSessionId, organizationId },
      select: { id: true, status: true, name: true },
    });

    if (!audit) {
      throw new ShelfError({
        cause: null,
        message: "Audit not found.",
        additionalData: { auditSessionId, organizationId, userId },
        label,
        status: 404,
      });
    }

    // The shared typed-confirmation rule, the same one the dialog applies.
    if (!deleteConfirmationMatches(expectedName, audit.name)) {
      throw new ShelfError({
        cause: null,
        message: "Confirmation did not match the audit name.",
        additionalData: { auditSessionId, organizationId },
        label,
        status: 400,
        shouldBeCaptured: false,
      });
    }

    if (audit.status !== AuditStatus.ARCHIVED) {
      throw new ShelfError({
        cause: null,
        message: "Only archived audits can be deleted. Archive it first.",
        additionalData: {
          auditSessionId,
          organizationId,
          status: audit.status,
        },
        label,
        status: 409,
      });
    }

    // Capture image URLs for post-commit cleanup. Don't touch storage yet —
    // if the guarded deleteMany finds 0 rows due to a concurrent status
    // change, we must leave both the DB row AND its files intact.
    const images = await db.auditImage.findMany({
      where: { auditSessionId, organizationId },
      select: { id: true, imageUrl: true, thumbnailUrl: true },
    });

    // Final guard on the write: re-check ARCHIVED status atomically so a
    // concurrent status change between the pre-read and here can't sneak
    // a non-archived delete through.
    const result = await db.auditSession.deleteMany({
      where: {
        id: auditSessionId,
        organizationId,
        status: AuditStatus.ARCHIVED,
      },
    });

    if (result.count === 0) {
      throw new ShelfError({
        cause: null,
        message:
          "Audit could not be deleted. Its status may have changed, or it was removed by another process — please refresh and try again.",
        additionalData: { auditSessionId, organizationId },
        label,
        status: 409,
      });
    }

    // Permanent deletion leaves no AuditNote trail (cascade wipes them).
    // Emit a server-side info log so we retain a trace of who deleted what.
    Logger.info(
      `Permanently deleted audit ${auditSessionId} (org=${organizationId}, user=${userId})`
    );

    // DB commit succeeded — now best-effort storage cleanup. Failures are
    // logged; stale storage objects are recoverable, a zombie DB row
    // wouldn't be. Sequential is fine here: a single audit has at most a
    // handful of images.
    for (const image of images) {
      await safeRemoveAuditImageFiles(image);
    }
  } catch (cause) {
    if (isLikeShelfError(cause)) throw cause;
    throw new ShelfError({
      cause,
      message: "Failed to delete audit session",
      additionalData: { auditSessionId, organizationId, userId },
      label,
      status: 500,
    });
  }
}

/**
 * Permanently deletes multiple archived audit sessions in a single operation.
 *
 * Supports the "select all across pages" pattern via {@link ALL_SELECTED_KEY}.
 * When all items are selected, resolution goes through
 * {@link getAuditWhereInput} AND is further narrowed to `status: ARCHIVED`
 * so non-archived audits in the filtered view can never be pulled in.
 *
 * Note: `assignedOnly` is intentionally not a parameter here.
 * `PermissionAction.delete` on the audit entity is granted only to roles
 * that see every audit (see `permission.data.ts`), so by the time we reach
 * this function the caller is not limited to assigned audits. Wiring the
 * flag through would be dead plumbing that implies a policy choice
 * (delete-your-assigned-archives) no one has actually made.
 *
 * Ordering is all-or-nothing:
 * 1. Pre-read the target audits (ARCHIVED only).
 * 2. Capture image URLs for every target — needed BEFORE the cascade wipes
 *    the AuditImage rows.
 * 3. Run the guarded `deleteMany` inside a transaction. If the final count
 *    doesn't match the pre-read count (concurrent status change), the
 *    transaction throws and rolls back — no DB rows deleted.
 * 4. After commit, best-effort Supabase storage cleanup using the
 *    captured URLs. Per-file failures are logged and swallowed.
 *
 * Storage cleanup runs AFTER commit on purpose: a rolled-back transaction
 * must never leave zombie DB rows pointing at already-deleted files. We
 * don't wrap storage in the transaction because holding a DB connection
 * across N external Supabase HTTP calls invites pool starvation.
 *
 * @param auditIds - Array of audit IDs, or `[ALL_SELECTED_KEY]` for select-all
 * @param organizationId - Scoping organization
 * @param userId - User performing the bulk delete (for error context + log trail)
 * @param currentSearchParams - Serialized URL params, used when ALL_SELECTED_KEY
 * @returns Object with the count of audits actually deleted
 * @throws {ShelfError} If selection is empty, any audit is not ARCHIVED, or
 *   if a concurrent status change makes the bulk delete non-atomic
 */
export async function bulkDeleteAudits({
  auditIds,
  organizationId,
  userId,
  currentSearchParams,
  confirmation,
}: {
  auditIds: AuditSession["id"][];
  organizationId: Organization["id"];
  userId: string;
  currentSearchParams?: string | null;
  /**
   * The number the user typed in the delete dialog. Must equal the number of
   * audits this call removes, see {@link assertBulkDeleteConfirmed}.
   */
  confirmation: string | null | undefined;
}): Promise<{ count: number }> {
  try {
    const selectAll = auditIds.includes(ALL_SELECTED_KEY);

    // Defense-in-depth for select-all: if the caller's active status
    // filter isn't ARCHIVED, refuse to force-narrow and delete only the
    // archived subset behind the user's back. The UI already gates this
    // (`audit-index-bulk-actions-dropdown.tsx`), but a direct POST to
    // this endpoint would otherwise bypass that check. Fail closed on an
    // irreversible operation.
    if (selectAll) {
      const paramStatus = new URLSearchParams(currentSearchParams ?? "")
        .get("status")
        ?.toUpperCase();
      if (paramStatus !== AuditStatus.ARCHIVED) {
        throw new ShelfError({
          cause: null,
          message:
            "Select-all delete requires the status filter to be set to Archived.",
          additionalData: { paramStatus, organizationId },
          label,
          status: 400,
        });
      }
    }

    // Rebuild the where clause from the current filters for select-all,
    // then narrow to ARCHIVED regardless — belt-and-suspenders for the
    // status guard above.
    const baseWhere: Prisma.AuditSessionWhereInput = selectAll
      ? getAuditWhereInput({
          currentSearchParams,
          organizationId,
        })
      : { id: { in: auditIds }, organizationId };

    const where: Prisma.AuditSessionWhereInput = {
      ...baseWhere,
      status: AuditStatus.ARCHIVED,
    };

    const audits = await db.auditSession.findMany({
      where,
      select: { id: true, status: true },
    });

    if (audits.length === 0) {
      throw new ShelfError({
        cause: null,
        message: "No deletable audits were found for your selection.",
        additionalData: { auditIds, organizationId },
        label,
        status: 400,
      });
    }

    // For explicit id-list (not select-all), make sure the user hadn't
    // selected any non-archived rows. Silent filtering would be confusing
    // ("I selected 10 but only 6 got deleted"). Better to block and tell
    // them.
    if (!selectAll) {
      const foundIds = new Set(audits.map((a) => a.id));
      const missing = auditIds.filter(
        (id) => id !== ALL_SELECTED_KEY && !foundIds.has(id)
      );
      if (missing.length > 0) {
        throw new ShelfError({
          cause: null,
          message:
            "Some selected audits are not archived. Only archived audits can be deleted.",
          additionalData: { missing, organizationId },
          label,
          status: 409,
        });
      }
    }

    // Before any write: the typed count must be the number about to go.
    assertBulkDeleteConfirmed({
      selectedIds: auditIds,
      confirmation,
      matchedCount: audits.length,
      noun: { one: "audit", many: "audits" },
      label,
    });

    const targetIds = audits.map((a) => a.id);

    // Capture every image URL BEFORE the delete so post-commit cleanup has
    // something to work with (the AuditImage rows cascade away with the
    // session). No storage side-effect yet — if the transaction rolls back
    // we must not have touched any file.
    const images = await db.auditImage.findMany({
      where: {
        auditSessionId: { in: targetIds },
        organizationId,
      },
      select: { id: true, imageUrl: true, thumbnailUrl: true },
    });

    // All-or-nothing: either every pre-read audit deletes, or the whole
    // thing rolls back. A mid-flight status change that shifts an audit
    // out of ARCHIVED must not produce a partial result.
    const { count } = await db.$transaction(async (tx) => {
      const deleted = await tx.auditSession.deleteMany({
        where: {
          id: { in: targetIds },
          organizationId,
          status: AuditStatus.ARCHIVED,
        },
      });

      if (deleted.count !== targetIds.length) {
        throw new ShelfError({
          cause: null,
          // The pre-read already confirmed every id was ARCHIVED + in-org,
          // so a mismatch here means a concurrent process either changed
          // an audit's status OR deleted an audit outright between the
          // pre-read and this write. Cover both causes in the message.
          message:
            "Some audits could not be deleted because their status changed or they were removed by another process. Please refresh and try again.",
          additionalData: {
            expected: targetIds.length,
            actual: deleted.count,
            organizationId,
          },
          label,
          status: 409,
        });
      }

      return deleted;
    }, AUDIT_LOCK_TRANSACTION_OPTIONS);

    // Permanent deletion leaves no AuditNote trail for any of these rows
    // (cascade wipes them). Structured info log retains a trace.
    Logger.info(
      `Permanently deleted ${count} audits (org=${organizationId}, user=${userId}, ids=${targetIds.join(
        ","
      )})`
    );

    // Transaction committed — safe to remove storage objects now.
    // safeRemoveAuditImageFiles already logs + swallows per-file failures,
    // so parallelism is strictly a latency win. A select-all delete for a
    // large org could fan out thousands of concurrent Supabase requests
    // (throttling + event-loop pressure), so cap concurrency with a small
    // batch size.
    const STORAGE_CLEANUP_BATCH_SIZE = 10;
    for (let i = 0; i < images.length; i += STORAGE_CLEANUP_BATCH_SIZE) {
      await Promise.allSettled(
        images
          .slice(i, i + STORAGE_CLEANUP_BATCH_SIZE)
          .map((image) => safeRemoveAuditImageFiles(image))
      );
    }

    return { count };
  } catch (cause) {
    if (isLikeShelfError(cause)) throw cause;
    throw new ShelfError({
      cause,
      message: "Failed to bulk delete audits",
      additionalData: { auditIds, organizationId, userId },
      label,
      status: 500,
    });
  }
}

/**
 * Audit statuses that allow duplication. Source of truth shared between
 * the duplicate-audit route loader (UX guard so we don't render the dialog
 * for a non-terminal audit) and {@link duplicateAuditSession} (the service
 * contract for any caller — route action, background job, future internal
 * use). Keep these in sync — the loader and service both reference this
 * constant.
 */
export const DUPLICATE_AUDIT_ALLOWED_STATUSES = [
  AuditStatus.COMPLETED,
  AuditStatus.CANCELLED,
  AuditStatus.ARCHIVED,
] as const satisfies readonly AuditStatus[];

/** Result returned from {@link duplicateAuditSession}. */
export type DuplicateAuditResult = {
  /** The newly created audit session. */
  newSession: AuditSession;
  /** Number of assets that were dropped because they no longer exist. */
  droppedAssetCount: number;
  /** Total number of assets in the original audit. */
  originalAssetCount: number;
  /** Assignees carried over from the original (still workspace members). */
  carriedOverAssigneeIds: string[];
};

/**
 * Duplicates an audit session into a new PENDING audit.
 *
 * Copies the original audit's name (with `" (Copy)"` suffix), description, and
 * `scopeMeta` as-is. Only the originally-expected assets carry over —
 * unexpected scan records (`AuditAsset.expected: false`) are excluded so the
 * duplicate's scope matches the source. Surviving asset IDs are validated
 * against the org; missing ones are silently dropped and reported via
 * `droppedAssetCount`. If every expected asset is gone, throws so the caller
 * can show a blocking error.
 *
 * Refuses non-terminal audits (PENDING / ACTIVE) with a 400 — the dropdown
 * gate is client-side, so the service owns the contract for any caller
 * (route action, background jobs, future internal callers).
 *
 * Assignees carry over (those still in the workspace); notes, scans, images,
 * and the due date are NOT copied: the new audit starts clean. Creator is set
 * to `userId`.
 *
 * @param auditSessionId - ID of the audit to duplicate
 * @param organizationId - Workspace scoping
 * @param userId - User performing the duplication (becomes creator)
 * @returns The new audit session and missing-asset counts for warning UX
 * @throws {ShelfError} 404 if the audit isn't found, 400 if the source is not
 *   in a terminal status, 400 if every original asset is gone
 */
export async function duplicateAuditSession({
  auditSessionId,
  organizationId,
  userId,
}: {
  auditSessionId: string;
  organizationId: string;
  userId: string;
}): Promise<DuplicateAuditResult> {
  try {
    const originalAudit = await db.auditSession.findFirst({
      where: { id: auditSessionId, organizationId },
      include: {
        // Only the originally-scoped assets carry over. AuditAsset rows
        // also include unexpected scans (`expected: false`) — those must
        // not be promoted to expected in the duplicate.
        assets: { where: { expected: true }, select: { assetId: true } },
        // The team carries over: with several assignees, a copy without them
        // locks every base member out until an admin re-picks each one.
        assignments: { select: { userId: true } },
      },
    });

    if (!originalAudit) {
      throw new ShelfError({
        cause: null,
        message: "Audit not found.",
        additionalData: { auditSessionId, organizationId },
        label,
        status: 404,
      });
    }

    // Defense in depth: the route loader/action also check terminal status,
    // but the service owns the contract for any internal caller (background
    // jobs, future routes). Mirrors the pattern archive/delete enforce.
    if (
      !DUPLICATE_AUDIT_ALLOWED_STATUSES.includes(
        originalAudit.status as (typeof DUPLICATE_AUDIT_ALLOWED_STATUSES)[number]
      )
    ) {
      throw new ShelfError({
        cause: null,
        message:
          "Only completed, cancelled, or archived audits can be duplicated.",
        additionalData: {
          auditSessionId,
          organizationId,
          status: originalAudit.status,
        },
        label,
        status: 400,
      });
    }

    const originalAssetCount = originalAudit.assets.length;
    const resolvedAssetIds = await validateExistingAssetIds(
      originalAudit.assets.map((a) => a.assetId),
      organizationId
    );

    const droppedAssetCount = originalAssetCount - resolvedAssetIds.length;

    if (resolvedAssetIds.length === 0) {
      throw new ShelfError({
        cause: null,
        message: "None of the original assets exist anymore. Cannot duplicate.",
        additionalData: { auditSessionId, organizationId },
        label,
        status: 400,
      });
    }

    const { session: newSession } = await createAuditSession({
      name: `${originalAudit.name} (Copy)`,
      description: originalAudit.description,
      assetIds: resolvedAssetIds,
      organizationId,
      createdById: userId,
      // The original team: anyone who has left the workspace since is dropped
      // inside the create transaction rather than failing the duplicate.
      assigneeIds: originalAudit.assignments.map(
        (assignment) => assignment.userId
      ),
      nonMemberAssignees: "drop",
      // PRD: scopeMeta copied as-is. The DB column is Json?, the typed surface
      // is AuditScopeMeta — cast through and let createAuditSession persist it.
      scopeMeta: (originalAudit.scopeMeta ?? null) as AuditScopeMeta | null,
    });

    return {
      newSession,
      droppedAssetCount,
      originalAssetCount,
      // Read from the rows written, so it names exactly who was assigned.
      carriedOverAssigneeIds: newSession.assignments.map(
        (assignment) => assignment.userId
      ),
    };
  } catch (cause) {
    if (isLikeShelfError(cause)) throw cause;
    throw new ShelfError({
      cause,
      message: "Something went wrong while duplicating the audit.",
      additionalData: { auditSessionId, organizationId, userId },
      label,
      status: 500,
    });
  }
}

/**
 * Returns the subset of `assetIds` that still exist in the given organization.
 * Used by {@link duplicateAuditSession} to drop assets that have been deleted
 * or moved to another org since the original audit was created.
 */
async function validateExistingAssetIds(
  assetIds: string[],
  organizationId: string
): Promise<string[]> {
  if (assetIds.length === 0) return [];

  const existingAssets = await db.asset.findMany({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: duplicating an audit keeps the original scope, which may hold archived assets; only deleted/foreign ids are dropped
    where: {
      id: { in: assetIds },
      organizationId,
    },
    select: { id: true },
  });

  return existingAssets.map((a) => a.id);
}
