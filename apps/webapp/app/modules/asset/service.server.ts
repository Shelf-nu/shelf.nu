import type {
  Category,
  Location,
  Qr,
  Asset,
  User,
  Tag,
  Organization,
  TeamMember,
  Kit,
  AssetIndexSettings,
  UserOrganization,
  BarcodeType,
  ConsumptionType,
  Currency,
} from "@prisma/client";
import {
  AssetStatus,
  AssetType,
  BookingStatus,
  ConsumptionCategory,
  ErrorCorrection,
  KitStatus,
  Prisma,
  TagUseFor,
} from "@prisma/client";
import type { ITXClientDenyList } from "@prisma/client/runtime/library";
import { withPrismaRetry } from "@shelf/database";
import {
  archivedAssetsRefusal,
  KIT_IN_USE_REINSTATE_REASON,
} from "@shelf/labels";
import { releaseCategory } from "@shelf/quantity-control";
import { LRUCache } from "lru-cache";
import type { LoaderFunctionArgs } from "react-router";
import { extractStoragePath } from "~/components/assets/asset-image/utils";
import type { Filter } from "~/components/assets/assets-index/advanced-filters/schema";
import type {
  SortingDirection,
  SortingOptions,
} from "~/components/list/filters/sort-by";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { db } from "~/database/db.server";
import { LONG_TRANSACTION_OPTIONS } from "~/database/transaction-options.server";
import { getSupabaseAdmin } from "~/integrations/supabase/client";
// Imported from the dependency-free leaf (NOT `availability.server`) so that
// importing asset/service.server does NOT drag in the heavy
// `availability.server → booking/service.server` graph (which transitively
// pulls canvas/lottie UI deps and crashes happy-dom at collection time — e.g.
// the reports `*.server.test.ts` files import this module via
// `refreshExpiredAssetImages`). See the leaf's header doc.
import {
  assertAssetQuantityNotBelowReservations,
  computeCustodyAvailability,
} from "~/modules/asset/availability-primitives.server";
import type { ReleaseLine } from "~/modules/asset/custody-source";
import {
  UNPLACED_SOURCE,
  bookedOutFromSource,
  custodyFromSource,
  custodySourceKey,
  hasMultipleSources,
  isUnplacedSource,
  placedAtSource,
  planDrainRelease,
  resolveCustodySource,
  sourceShortfall,
  unitsLeftAtSource,
  unplacedUnits,
} from "~/modules/asset/custody-source";
import {
  createCustodyRehomeNote,
  createCustodySourceLocationNote,
  loadCustodySources,
  rehomeCustodyForPlacementChange,
} from "~/modules/asset/custody-source.server";
import type { BookableListScope } from "~/modules/asset/list-scope.server";
import {
  assertStockNotBelowManualPlacements,
  reconcileManualPlacementsForStockDecrease,
  reportAmbiguousPlacementReconcile,
} from "~/modules/asset/placement-reconcile.server";
import { attachUnitsOutOnHolderBookings } from "~/modules/asset/quantity-breakdown.server";
import {
  canDuplicateAsset,
  getPrimaryLocation,
  isQuantityTracked,
} from "~/modules/asset/utils";
import { planModelDefaultFill } from "~/modules/asset-model/defaults";
import {
  applyAssetModelDefaultsToAssets,
  getAssetModelDefaults,
  getAssetModelsDefaults,
} from "~/modules/asset-model/defaults.server";
import {
  assertBarcodeCountWithinLimit,
  assertBarcodeIdsBelongToItem,
  assertBarcodeValuesValid,
  explainBarcodeValueConflict,
  updateBarcodes,
  validateBarcodeUniqueness,
  parseBarcodesFromImportData,
  releaseUnattachedBarcodes,
  importDataHasBarcodes,
} from "~/modules/barcode/service.server";
import { assertNoShelfQrBarcodes } from "~/modules/barcode/shelf-qr-guard.server";
import { normalizeBarcodeValue } from "~/modules/barcode/validation";
import {
  assertBookingsLockedFirst,
  LockSetChangedError,
  lockBookingsForUpdate,
  lockOrderedTransaction,
} from "~/modules/booking/out-of-service-guard.server";
import {
  findModelReservationsShortAfterArchive,
  lockAssetModelPoolsForShrink,
  MODEL_SHORTFALL_BOOKING_STATUSES,
} from "~/modules/booking-model-request/service.server";
import {
  createCategoriesIfNotExists,
  getCategory,
} from "~/modules/category/service.server";
import { custodyOnCreateRecords } from "~/modules/custody/custody-on-create";
import {
  assertNoKitDerivedCustody,
  assertNotKitMembers,
} from "~/modules/custody/service.server";
import {
  getPrimaryCustody,
  hasCustody,
  holderNameForViewer,
} from "~/modules/custody/utils";
import {
  createCustomFieldsIfNotExists,
  getActiveCustomFields,
} from "~/modules/custom-field/service.server";
import { bulkAssignKitCustody } from "~/modules/kit/service.server";
import {
  createLocationChangeNote,
  createLocationsIfNotExists,
} from "~/modules/location/service.server";
import { createLoadUserForNotes } from "~/modules/note/load-user-for-notes.server";
import { getQr, parseQrCodesFromImportData } from "~/modules/qr/service.server";
import { createTagsIfNotExists } from "~/modules/tag/service.server";
import {
  createTeamMemberIfNotExists,
  getTeamMemberForCustodianFilter,
  scopeCustodianFilterIds,
} from "~/modules/team-member/service.server";
import type { AllowedModelNames } from "~/routes/api+/model-filters";
import { assetQtyMeta, formatUnitCount } from "~/utils/asset-quantity";
import { withBackgroundWriteSlot } from "~/utils/background-write-limiter.server";
import { getLocale } from "~/utils/client-hints";
import {
  ASSET_MAX_IMAGE_UPLOAD_SIZE,
  LEGACY_CUID_LENGTH,
} from "~/utils/constants";
import {
  getFiltersFromRequest,
  setCookie,
  updateCookieWithPerPage,
  userPrefs,
} from "~/utils/cookies.server";
import {
  buildCustomFieldValue,
  formatInvalidNumericCustomFieldMessage,
  getDefinitionFromCsvHeader,
} from "~/utils/custom-fields";
import { dateTimeInUnix } from "~/utils/date-time-in-unix";
import {
  assertBulkDeleteConfirmed,
  assertDeleteConfirmedFor,
} from "~/utils/delete-confirmation.server";
import type { AdditionalData, ErrorLabel } from "~/utils/error";
import {
  ShelfError,
  isLikeShelfError,
  isNotFoundError,
  maybeUniqueConstraintViolation,
  rethrowIfClientError,
  throwIfAssetQuantityOverAllocation,
} from "~/utils/error";
import { getRedirectUrlFromRequest } from "~/utils/http";
import { getCurrentSearchParams } from "~/utils/http.server";
import { id } from "~/utils/id/id.server";
import { detectImageFormat } from "~/utils/image-format.server";
import * as importImageCacheServer from "~/utils/import.image-cache.server";
import type { CachedImage } from "~/utils/import.image-cache.server";
import { getParamsValues, resolveListSort } from "~/utils/list";
import { Logger } from "~/utils/logger";
import {
  wrapUserLinkForNote,
  wrapCustodianForNote,
  wrapAssetWithCountForNote,
  wrapLinkForNote,
  wrapNameForNote,
} from "~/utils/markdoc-wrappers";
import { isValidImageUrl } from "~/utils/misc";
import { threeDaysFromNow } from "~/utils/one-week-from-now";
import {
  assertAssetModelBelongsToOrg,
  assertAssetsAreInService,
  assertAssetsAreNotArchived,
  assertAssetsBelongToOrg,
  assertCategoryBelongsToOrg,
  assertCustomFieldsBelongToOrg,
  assertKitsBelongToOrg,
  assertLocationBelongsToOrg,
  assertTagsBelongToOrg,
  assertTeamMemberBelongsToOrg,
  userCanReinstateAssets,
} from "~/utils/org-validation.server";
import type { RoleAccess } from "~/utils/permissions/role-access";
import { findNameSortedPage, sortByName } from "~/utils/sort-by-name";
import {
  createSignedUrl,
  parseFileFormData,
  uploadImageFromUrl,
} from "~/utils/storage.server";
import type { UserNameFields } from "~/utils/user";
import { resolveTeamMemberName, resolveUserDisplayName } from "~/utils/user";
import { lockAssetsForArchiveGuard } from "./archive-lock.server";
import { formatModelShortfallMessage } from "./archive-shortfall";
import type { ModelReservationShortfall } from "./archive-shortfall";
import { resolveAssetIdsForBulkOperation } from "./bulk-operations-helper.server";
import { setCustodyDrivenAssetStatus } from "./custody-status.server";
import { assetIndexFields } from "./fields";
import { removeImageFilesOfDeletedAssets } from "./image-files.server";
import { validateContentImportRows } from "./import-preflight.server";
import {
  LAST_AUDIT_DATE_COLUMN,
  canQueryLastAuditDate,
} from "./last-audit-date-access";
import type { LastAuditDateAccess } from "./last-audit-date-access";
import {
  buildAssetListWhere,
  resolveAssetListFilters,
} from "./list-where.server";
import type { AssetListFilters } from "./list-where.server";
import type {
  MoveAssetLocationUnitsArgs,
  MoveUnitsResult,
  PlaceUnplacedUnitsArgs,
  PlaceUnplacedUnitsResult,
} from "./move-units.types";
import { assertLocationChangeKeepsPlacements } from "./placement-guard.server";
import { validateQtyTrackedFields } from "./qty-validation.server";
import {
  buildAdvancedAssetsQuery,
  generateWhereClause,
  parseFiltersWithHierarchy,
  parseSortingOptions,
} from "./query.server";
import { custodySearchScopeFor } from "./search-union.server";
import type { CustodySearchScope } from "./search-union.server";
import { getNextSequentialId } from "./sequential-id.server";
import { ASSET_SORTING_OPTIONS } from "./sort-options";
import type {
  AdvancedIndexAsset,
  AdvancedIndexQueryResult,
  CreateAssetFromContentImportPayload,
  ShelfAssetCustomFieldValueType,
  UpdateAssetPayload,
} from "./types";
import type { AllowedCustodianFilterIds } from "./utils.server";
import {
  getLocationUpdateNoteContent,
  getCustomFieldUpdateNoteContent,
  detectPotentialChanges,
  detectCustomFieldChanges,
  planCustomFieldValueWrites,
  type CustomFieldChangeInfo,
  getArchivedFilterFromParams,
  type ArchivedFilter,
} from "./utils.server";
import { recordEvent, recordEvents } from "../activity-event/service.server";
import type { FieldChangeEventInput } from "../activity-event/types";
import type { Column } from "../asset-index-settings/helpers";
import {
  createAssetModelsIfNotExists,
  resolveImportedAssetModel,
  getAssetModel,
} from "../asset-model/service.server";
import { cancelAssetReminderScheduler } from "../asset-reminder/scheduler.server";
import { createSystemBookingNotes } from "../booking-note/service.server";
import { ASSET_EDIT_ADJUSTMENT_NOTE } from "../consumption-log/constants";
import {
  checkAndNotifyLowStock,
  syncLowStockMarkers,
} from "../consumption-log/low-stock.server";
import { lockAssetForQuantityUpdate } from "../consumption-log/quantity-lock.server";
import { createConsumptionLog } from "../consumption-log/service.server";
import { emptyStockState } from "../consumption-log/stock-ledger";
import {
  readStockState,
  recordStockChanges,
} from "../consumption-log/stock-ledger.server";
import { createKitsIfNotExists } from "../kit/service.server";
import type { AssetLocationMove } from "../location-note/service.server";
import {
  createAssetLocationMoveNotes,
  createSystemLocationNote,
  firstPlacementMove,
  placementChangeMoves,
} from "../location-note/service.server";
import {
  buildAssetModelChangeNote,
  buildAvailableToBookChangeNote,
  buildCategoryChangeNote,
  resolveUserLink,
} from "../note/helpers.server";
import {
  createAssetCategoryChangeNote,
  createAssetModelChangeNote,
  createAssetDescriptionChangeNote,
  createAssetNameChangeNote,
  createAssetQuantityChangeNote,
  createAssetValuationChangeNote,
  createNote,
  createNotes,
  createNotesPerAsset,
  createTagChangeNoteIfNeeded,
  type TagSummary,
} from "../note/service.server";
import { USER_NAME_SELECT } from "../user/fields";
import { getUserByID } from "../user/service.server";

const label: ErrorLabel = "Assets";

/**
 * Options for the write transaction of a bulk asset action (archive,
 * reinstate, custody, location, category).
 *
 * The locks, checks and writes inside those transactions all grow with the
 * selection, so a select-all over a large workspace needs more than Prisma's
 * 5s interactive-transaction default.
 */
const BULK_ASSET_TX_OPTIONS = { timeout: 15000 };

const ASSET_BEFORE_UPDATE_SELECT = Prisma.validator<Prisma.AssetSelect>()({
  title: true,
  description: true,
  preferredBarcodeId: true,
  // The model the asset is leaving, so a change note can name both sides.
  assetModel: { select: { id: true, name: true } },
  category: {
    select: {
      id: true,
      name: true,
      color: true,
    },
  },
  valuation: true,
  quantity: true,
  minQuantity: true,
  consumptionType: true,
  unitOfMeasure: true,
  organization: {
    select: {
      currency: true,
    },
  },
  tags: {
    select: {
      id: true,
      name: true,
    },
  },
});

/**
 * Fetches the snapshot of fields required to build change notes before an update.
 */
async function fetchAssetBeforeUpdate({
  id,
  organizationId,
  shouldFetch,
}: {
  id: Asset["id"];
  organizationId: Asset["organizationId"];
  shouldFetch: boolean;
}) {
  if (!shouldFetch) {
    return null;
  }

  return db.asset.findUnique({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: by-id before-state snapshot for updateAsset, which refuses archived assets via assertAssetsAreNotArchived
    where: { id, organizationId },
    select: ASSET_BEFORE_UPDATE_SELECT,
  });
}

/**
 * Sets kit custody for imported assets after all assets have been created
 */
/**
 * Assigns kit custody for imported assets after all assets have been created.
 *
 * A CSV row carrying both a `kit` and a `custodian` means the KIT is in that
 * person's custody (`validateKitCustodyConflicts` has already guaranteed a single
 * custodian per kit). This groups the affected kits by custodian and delegates to
 * the canonical {@link bulkAssignKitCustody} flow — one call per custodian —
 * which creates the `KitCustody`, sets the kit and its member assets to
 * `IN_CUSTODY`, inherits a kit-driven `Custody` row onto every member asset, and
 * records the matching notes + `CUSTODY_ASSIGNED` events. Rows lacking either a
 * kit or a custodian are ignored. Must run after the create loop because it
 * relies on the `AssetKit` pivot rows already existing.
 *
 * @param args.data - The parsed import rows (source of kit/custodian names).
 * @param args.kits - Kit-name → Kit, from the org-scoped `createKitsIfNotExists` map.
 * @param args.teamMembers - Custodian-name → TeamMember (org-scoped).
 * @param args.userId - The importing user (actor for the custody events/notes).
 * @param args.organizationId - The workspace the import runs in.
 */
export async function setKitCustodyAfterAssetImport({
  data,
  kits,
  teamMembers,
  userId,
  organizationId,
}: {
  data: CreateAssetFromContentImportPayload[];
  kits: Record<string, Kit>;
  teamMembers: Record<string, TeamMember>;
  userId: string;
  organizationId: string;
}) {
  // A row's `custodian` combined with a `kit` means the KIT is in that person's
  // custody (validateKitCustodyConflicts already guarantees a single custodian
  // per kit). Group the kits that need custody by their custodian so we make one
  // bulkAssignKitCustody call per custodian.
  const kitIdsByCustodian = new Map<
    string,
    { custodianName: string; kitIds: Set<string> }
  >();

  for (const asset of data) {
    const kitName = asset.kit?.trim();
    const custodianName = asset.custodian?.trim();
    if (!kitName || !custodianName) continue;

    const kit = kits[kitName];
    const teamMember = teamMembers[custodianName];
    if (!kit || !teamMember) continue;

    const existing = kitIdsByCustodian.get(teamMember.id);
    if (existing) {
      existing.kitIds.add(kit.id);
    } else {
      kitIdsByCustodian.set(teamMember.id, {
        custodianName: teamMember.name,
        kitIds: new Set([kit.id]),
      });
    }
  }

  // Reuse the canonical kit-custody flow: it creates the KitCustody, sets kit +
  // member-asset status to IN_CUSTODY, and inherits a kit-driven Custody row to
  // every member asset (with matching notes + CUSTODY_ASSIGNED events). This
  // keeps imports in lock-step with the interactive "assign custody to a kit".
  for (const [custodianId, { custodianName, kitIds }] of kitIdsByCustodian) {
    await bulkAssignKitCustody({
      kitIds: [...kitIds],
      organizationId,
      custodianId,
      custodianName,
      userId,
      // CSV import, gated on `asset: import` — ADMIN/OWNER only. Doubly inert
      // here anyway: the kit ids are explicit (never ALL_SELECTED_KEY) and no
      // `currentSearchParams` is passed, so no custodian filter is ever built.
      allowedTeamMemberIds: "all",
    });
  }
}

/**
 * Validates custody conflicts for kits during import.
 * This includes:
 * - Assets with custody being imported into kits that exist but are not in custody,
 * - Existing kits with different custodians,
 * - Multiple custodians assigned to the same kit within the same import.
 *
 * @param args.data - Import rows; only rows with both a kit and a custodian matter
 * @param args.organizationId - Workspace whose kits are checked
 * @throws {ShelfError} 400 when a kit would end up with conflicting custodians
 */
export async function validateKitCustodyConflicts({
  data,
  organizationId,
}: {
  data: CreateAssetFromContentImportPayload[];
  organizationId: Organization["id"];
}) {
  // Extract assets that have both a kit and a custodian
  // Normalize kit/custodian names so padded CSV values don't bypass conflict checks.
  const conflictCandidates = data
    .map((asset) => ({
      title: asset.title,
      kit: asset.kit?.trim(),
      custodian: asset.custodian?.trim(),
    }))
    .filter((asset) => asset.kit && asset.custodian);

  if (conflictCandidates.length === 0) {
    return; // No conflicts possible
  }

  // Get unique kit names that might have conflicts
  const kitNames = [
    ...new Set(conflictCandidates.map((asset) => asset.kit)),
  ].filter(Boolean) as string[];

  // Fetch existing kits and their custody status in one query.
  const existingKitsRaw = await db.kit.findMany({
    where: {
      name: { in: kitNames },
      organizationId,
    },
    select: {
      id: true,
      name: true,
      custody: {
        select: {
          id: true,
          custodian: {
            select: {
              name: true,
            },
          },
        },
      },
      assetKits: {
        select: {
          asset: { select: { id: true } },
        },
      },
    },
  });

  // Flatten pivot rows into the in-memory `assets` shape the existing
  // conflict logic expects.
  const existingKits = existingKitsRaw.map((kit) => ({
    ...kit,
    assets: kit.assetKits.map((ak) => ak.asset),
  }));

  // Find conflicts: existing kits without custody that would receive assets with custody
  const conflicts: Array<{
    asset: string;
    custodian: string;
    kit: string;
    issue: string;
  }> = [];
  const existingKitsMap = new Map(existingKits.map((kit) => [kit.name, kit]));

  // Check for conflicts within the import data itself - assets going to same kit with different custodians
  const kitToCustodiansMap = new Map<string, Set<string>>();
  for (const asset of conflictCandidates) {
    if (!kitToCustodiansMap.has(asset.kit!)) {
      kitToCustodiansMap.set(asset.kit!, new Set());
    }
    kitToCustodiansMap.get(asset.kit!)!.add(asset.custodian!);
  }

  // Add conflicts for kits with multiple custodians in the same import
  for (const [kitName, custodians] of kitToCustodiansMap) {
    if (custodians.size > 1) {
      const custodiansArray = Array.from(custodians);
      const assetsForThisKit = conflictCandidates.filter(
        (asset) => asset.kit === kitName
      );

      for (const asset of assetsForThisKit) {
        conflicts.push({
          asset: asset.title,
          custodian: asset.custodian!,
          kit: asset.kit!,
          issue: `Kit has assets with multiple custodians: ${custodiansArray.join(
            ", "
          )}`,
        });
      }
    }
  }

  for (const asset of conflictCandidates) {
    const existingKit = existingKitsMap.get(asset.kit!);

    if (existingKit) {
      if (!existingKit.custody && existingKit.assets.length > 0) {
        conflicts.push({
          asset: asset.title,
          custodian: asset.custodian!,
          kit: asset.kit!,
          issue: `Kit exists without custody but has ${
            existingKit.assets.length
          } existing asset${existingKit.assets.length === 1 ? "" : "s"}`,
        });
      } else if (existingKit.custody) {
        conflicts.push({
          asset: asset.title,
          custodian: asset.custodian!,
          kit: asset.kit!,
          issue: `Kit already has a custodian (${existingKit.custody.custodian.name}). Importing custody for kits that already have a custodian is not allowed`,
        });
      }
    }
  }

  if (conflicts.length > 0) {
    throw new ShelfError({
      cause: null,
      message:
        "Some rows have conflicting kit custody assignments. See the issue on each row.",
      additionalData: {
        kitCustodyConflicts: conflicts,
      },
      label: "Assets",
      status: 400,
      shouldBeCaptured: false,
    });
  }
}

type AssetWithInclude<T extends Prisma.AssetInclude | undefined> =
  T extends Prisma.AssetInclude
    ? Prisma.AssetGetPayload<{ include: T }>
    : Asset;

export async function getAsset<T extends Prisma.AssetInclude | undefined>({
  id,
  organizationId,
  userOrganizations,
  request,
  include,
}: Pick<Asset, "id"> & {
  organizationId: Asset["organizationId"];
  userOrganizations?: Pick<UserOrganization, "organizationId">[];
  request?: Request;
  include?: T;
}): Promise<AssetWithInclude<T>> {
  try {
    const otherOrganizationIds = userOrganizations?.map(
      (org) => org.organizationId
    );

    const asset = await db.asset.findFirstOrThrow({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: serves the asset detail page and its sub-pages, which archived assets keep
      where: {
        OR: [
          { id, organizationId },
          ...(userOrganizations?.length
            ? [{ id, organizationId: { in: otherOrganizationIds } }]
            : []),
        ],
      },
      include: { ...include },
    });

    /* User is accessing the asset in the wrong organization. In that case we need special 404 handling. */
    if (
      userOrganizations?.length &&
      asset.organizationId !== organizationId &&
      otherOrganizationIds?.includes(asset.organizationId)
    ) {
      const redirectTo =
        typeof request !== "undefined"
          ? getRedirectUrlFromRequest(request)
          : undefined;

      throw new ShelfError({
        cause: null,
        title: "Asset not found",
        message: "",
        additionalData: {
          model: "asset",
          organization: userOrganizations.find(
            (org) => org.organizationId === asset.organizationId
          ),
          redirectTo,
        },
        label,
        status: 404,
        shouldBeCaptured: false, // In this case we shouldnt be capturing the error
      });
    }

    return asset as AssetWithInclude<T>;
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);
    throw new ShelfError({
      cause,
      title: "Asset not found",
      message:
        "The asset you are trying to access does not exist or you do not have permission to access it.",
      additionalData: {
        id,
        organizationId,
        ...(isShelfError ? cause.additionalData : {}),
      },
      label,
      shouldBeCaptured: isShelfError
        ? cause.shouldBeCaptured
        : !isNotFoundError(cause),
    });
  }
}

/** This is used by both  getAssetsFromView & getAssets
 * Those are the statuses that are considered unavailable for booking assets
 */
const unavailableBookingStatuses = [
  BookingStatus.RESERVED,
  BookingStatus.ONGOING,
  BookingStatus.OVERDUE,
];

/**
 * Fetches assets directly from the asset table with enhanced search capabilities
 * @param params Search and filtering parameters for asset queries
 * @returns Assets and total count matching the criteria
 */
export async function getAssets(
  params: AssetListFilters & {
    page: number;
    orderBy: SortingOptions;
    orderDirection: SortingDirection;
    perPage?: number;
    extraInclude?: Prisma.AssetInclude;
  }
) {
  const {
    orderBy,
    orderDirection,
    page = 1,
    perPage = 8,
    bookingFrom,
    bookingTo,
    extraInclude,
  } = params;

  // The sort column and direction come from the URL (see resolveListSort).
  const sort = resolveListSort({
    orderBy,
    orderDirection,
    allowed: ASSET_SORTING_OPTIONS,
    fallback: "createdAt",
  });

  try {
    const skip = page > 1 ? (page - 1) * perPage : 0;
    const take = perPage >= 1 && perPage <= 100 ? perPage : 20;

    const where = await buildAssetListWhere(params);

    /**
     * Runs the paginated asset query and its total count for a given `where`
     * clause, with the list's include and ordering config.
     *
     * @param assetWhere - The Prisma where clause to fetch and count against
     * @returns A tuple of `[assets, totalAssets]`
     */
    const fetchAssetsForWhere = (assetWhere: Prisma.AssetWhereInput) =>
      Promise.all([
        db.asset.findMany({
          skip,
          take,
          where: assetWhere,
          include: {
            ...assetIndexFields({
              bookingFrom,
              bookingTo,
              unavailableBookingStatuses,
            }),
            ...extraInclude,
          },
          // Stable `id` tiebreaker for deterministic skip/take paging when
          // rows tie on the sort key (bulk-imported assets share createdAt
          // down to the millisecond). Mirrors the tiebreaker the advanced
          // index uses (parseSortingOptions in query.server.ts).
          orderBy: [{ [sort.orderBy]: sort.orderDirection }, { id: "asc" }],
        }),
        db.asset.count({ where: assetWhere }),
      ]);

    const [assets, totalAssets] = await fetchAssetsForWhere(where);

    return { assets, totalAssets };
  } catch (cause) {
    // A deliberate client error — e.g. the >65k bind-param ceiling 400 thrown by
    // resolveAssetSearchIds — must reach the caller with its own actionable
    // message intact. The generic wrapper below inherits the 400 status from the
    // cause but overwrites the message ("refine your search" → "something went
    // wrong"), so pass it straight through. Also covers Cmd+K, which shares
    // getAssets without the getPaginatedAndFilterableAssets wrapper.
    rethrowIfClientError(cause);
    throw new ShelfError({
      cause,
      message: "Something went wrong while fetching assets",
      additionalData: { ...params },
      label,
    });
  }
}

/**
 * Fetches filtered and paginated assets for advanced asset index view.
 * @param request - The incoming request
 * @param organizationId - Organization ID to filter assets by
 * @param filters - String of filter parameters
 * @param settings - Asset index settings containing column configuration
 * @param takeAll - When true, returns all matching assets without pagination
 * @param assetIds - Optional array of specific asset IDs to filter by
 * @returns Object containing assets data, pagination info, and search parameters
 */
export async function getAdvancedPaginatedAndFilterableAssets({
  request,
  organizationId,
  settings,
  filters = "",
  takeAll = false,
  assetIds,
  getBookings = false,
  canUseBarcodes = false,
  bookableScope = null,
  preParsedFilters,
  timeZone = "UTC",
  honorArchivedView = false,
  archivedFilter,
  lastAuditDateAccess = "hidden",
  includeHiddenColumns = false,
  custodySearchScope,
}: {
  request: LoaderFunctionArgs["request"];
  organizationId: Organization["id"];
  settings: AssetIndexSettings;
  /**
   * Whose custody the search may match by custodian name (see
   * `custodySearchScopeFor`). Required so every caller states the viewer's
   * custody visibility.
   */
  custodySearchScope: CustodySearchScope;
  filters?: string;
  takeAll?: boolean;
  assetIds?: string[];
  getBookings?: boolean;
  canUseBarcodes?: boolean;
  /** The caller's list scope; `null` or omitted lists every asset. */
  bookableScope?: BookableListScope | null;
  /** Pre-parsed filters — pass these to skip redundant parseFiltersWithHierarchy call */
  preParsedFilters?: Filter[];
  /**
   * IANA timezone the acting user displays dates in. Threaded into
   * `generateWhereClause` so built-in date-column filters truncate the day in
   * the user's tz (avoids an off-by-one for non-UTC users). Defaults to "UTC"
   * for callers that don't resolve the acting user's prefs.
   */
  timeZone?: string;
  /**
   * Honour the `?archived=` view param (issue #382). Off by default, so every
   * list shows active assets unless its caller opts in: the asset index and
   * export pass it for members holding `asset: archive`. A picker, or a
   * member without the grant, gets active assets whatever the URL says.
   */
  honorArchivedView?: boolean;
  /**
   * Explicit Active/Archived/All dimension, winning over `honorArchivedView`.
   * For a request that names its own `assetIds`: the ids are the user's pick,
   * archived rows included, whatever view the request came from.
   */
  archivedFilter?: ArchivedFilter;
  /**
   * How the last audit date column is exposed to the caller. Anything other
   * than `available` never reaches the database: its filter and sort are
   * dropped. Defaults to `hidden`.
   */
  lastAuditDateAccess?: LastAuditDateAccess;
  /**
   * Compute the last audit date even when the column is hidden in the
   * caller's settings (exports include every column). Still requires
   * `available` access.
   */
  includeHiddenColumns?: boolean;
}) {
  const currentFilterParams = new URLSearchParams(filters || "");
  const searchParams = filters
    ? currentFilterParams
    : getCurrentSearchParams(request);
  const paramsValues = getParamsValues(searchParams);
  const { page, perPageParam, search } = paramsValues;
  const cookie = await updateCookieWithPerPage(request, perPageParam);
  const { perPage } = cookie;

  /** "Low stock" quick filter toggle — a `lowStockOnly=true` URL param set
   * via the assets-index UI toggle, not a `settings.columns` field. See
   * {@link generateWhereClause}'s `lowStockOnly` param for the predicate. */
  const lowStockOnly = searchParams.get("lowStockOnly") === "true";

  const settingColumns = settings?.columns as Column[];

  const isUpcomingBookingsColumnVisible =
    settings.mode === "ADVANCED" &&
    settingColumns?.some(
      (col) => col.name === "upcomingBookings" && col.visible
    );

  try {
    // `take` first, and `skip` from it: a stale cookie can carry a page size
    // above the cap, and an OFFSET stepped by the raw value walks past the
    // result set while LIMIT only ever returns `take` rows — the UI then
    // advertises pages that come back empty.
    const take = Math.min(Math.max(perPage, 1), 100);
    const skip = page > 1 ? (page - 1) * take : 0;
    const canQueryAuditDate = canQueryLastAuditDate(lastAuditDateAccess);
    const allParsedFilters =
      preParsedFilters ??
      (await parseFiltersWithHierarchy(
        filters,
        settingColumns,
        organizationId
      ));
    // Without queryable access the audit date filter must not reach SQL.
    const parsedFilters = canQueryAuditDate
      ? allParsedFilters
      : allParsedFilters.filter((f) => f.name !== LAST_AUDIT_DATE_COLUMN);

    const whereClause = generateWhereClause(
      organizationId,
      search ? { text: search, custodySearchScope } : null,
      parsedFilters,
      assetIds,
      bookableScope,
      timeZone,
      lowStockOnly,
      // Active/Archived/All dimension, which keeps the advanced (raw-SQL)
      // index in sync with the simple index's default-hide-archived behavior.
      archivedFilter ??
        (honorArchivedView
          ? getArchivedFilterFromParams(searchParams)
          : "active")
    );
    // Without queryable access the audit date sort must not reach SQL either.
    const sortByValues = searchParams
      .getAll("sortBy")
      .filter(
        (spec) =>
          canQueryAuditDate || spec.split(":")[0] !== LAST_AUDIT_DATE_COLUMN
      );
    const { orderByInner, customFieldSortings } =
      parseSortingOptions(sortByValues);
    const isLastAuditDateColumnVisible = settingColumns?.some(
      (col) => col.name === LAST_AUDIT_DATE_COLUMN && col.visible
    );
    // Modify query to conditionally include LIMIT/OFFSET
    const paginationClause = takeAll
      ? Prisma.empty
      : Prisma.sql`LIMIT ${take} OFFSET ${skip}`;

    // Paginate-first assembly: a slim id+sort-keys CTE is paged via an integer
    // ROW_NUMBER rank, counted cheaply, then the full heavy projection runs
    // once per page row via LEFT JOIN LATERAL. See buildAdvancedAssetsQuery.
    const query = buildAdvancedAssetsQuery({
      whereClause,
      orderByInner,
      customFieldSortings,
      sortBy: sortByValues,
      parsedFilters,
      lowStockOnly,
      withBookings: getBookings || isUpcomingBookingsColumnVisible,
      withBarcodes: canUseBarcodes,
      withLastAuditDate:
        canQueryAuditDate &&
        (Boolean(isLastAuditDateColumnVisible) || includeHiddenColumns),
      paginationClause,
    });

    // Retry the raw read on transient DB failures. The client extension retries
    // raw SQL too, but only where the connection never opened — it cannot read
    // a raw statement to tell a pure read from one that consumes a sequence or
    // takes locks, so it assumes the worst. This one IS a pure read, which
    // `operationIsRead: true` declares: safe to re-run mid-flight. That matters
    // because this heavy query trips Postgres shared-lock-table exhaustion
    // (SQLSTATE 53200) under the per-request fan-out on large workspaces
    // (SHELF-WEBAPP-227), where the pressure is momentary and a short backed-off
    // retry usually succeeds. The extension steps aside while this runs, so the
    // attempts below are the only ones. On exhausted retries it rethrows to the
    // catch below, which surfaces as the friendly retryable 503 (makeShelfError).
    const result = await withPrismaRetry(
      () => db.$queryRaw<AdvancedIndexQueryResult>(query),
      { operationIsRead: true }
    );
    const totalAssets = result[0].total_count;
    const assets: AdvancedIndexAsset[] = result[0].assets;
    const totalPages = Math.ceil(totalAssets / take);
    return {
      search,
      totalAssets,
      perPage: take,
      page,
      assets,
      totalPages,
      cookie,
    };
  } catch (cause) {
    // A deliberate client error (an unknown filter value, the search
    // bind-param ceiling) keeps its own status and message.
    rethrowIfClientError(cause);
    throw new ShelfError({
      cause,
      message: "Failed to fetch paginated and filterable assets",
      additionalData: {
        organizationId,
        paramsValues,
      },
      label,
    });
  }
}

/** A just-created asset, as `createAsset` returns it. */
type CreatedAssetWithPlacement = {
  id: string;
  title: string;
  type: AssetType;
  unitOfMeasure: string | null;
  assetLocations?: {
    quantity: number;
    location: { id: string; name: string } | null;
  }[];
  user?: (UserNameFields & { id: string }) | null;
};

/**
 * The location Activity lines for assets just created at a location: one move
 * each, from no location to where the asset was placed, named after the user
 * who created them. Passing every asset of a batch in one call lets
 * `createAssetLocationMoveNotes` group them into one line per location.
 *
 * @param assets - Assets as `createAsset` returns them
 * @returns The helper's arguments, or `null` when no asset was placed
 */
function firstPlacementNotes(
  assets: CreatedAssetWithPlacement[]
): Parameters<typeof createAssetLocationMoveNotes>[0] | null {
  const moves = assets.flatMap((asset): AssetLocationMove[] => {
    const placement = asset.assetLocations?.[0];
    if (!placement?.location) return [];
    return [firstPlacementMove(asset, placement.location, placement.quantity)];
  });
  // Every asset of a batch is created by the same user.
  const actor = assets.find((asset) => asset.user)?.user;
  return moves.length > 0 && actor ? { moves, actor } : null;
}

/**
 * Builds the `assetKits` nested-create fragment that attaches a newly-created
 * asset to a kit via the `AssetKit` pivot.
 *
 * `Asset.kit`/`kitId` was replaced by the `AssetKit` pivot, so kit membership
 * must be written through `assetKits`; a `kit: { connect }` throws
 * `Unknown argument kit` at runtime (the create-with-kit crash this restores).
 * The pivot quantity mirrors `addedAssetKitQuantity` in `kit/service.server.ts`:
 * the asset's full tracked pool for QUANTITY_TRACKED assets, otherwise 1.
 *
 * @param args.kitId - The kit to attach to (must be org-scoped by the caller).
 * @param args.organizationId - The owning workspace.
 * @param args.type - The asset type (drives the pivot quantity).
 * @param args.quantity - The asset's tracked quantity (QUANTITY_TRACKED only).
 * @returns An `AssetCreateInput` fragment: `{ assetKits: { create: {...} } }`.
 */
export function buildAssetKitCreateData({
  kitId,
  organizationId,
  type,
  quantity,
}: {
  kitId: string;
  organizationId: string;
  type?: AssetType | null;
  quantity?: number | null;
}): Pick<Prisma.AssetCreateInput, "assetKits"> {
  return {
    assetKits: {
      create: {
        kit: { connect: { id: kitId } },
        organization: { connect: { id: organizationId } },
        quantity:
          type === AssetType.QUANTITY_TRACKED && quantity ? quantity : 1,
      },
    },
  };
}

export async function createAsset({
  title,
  description,
  userId,
  kitId,
  categoryId,
  locationId,
  qrId,
  tags,
  custodian,
  customFieldsValues,
  organizationId,
  valuation,
  availableToBook = true,
  mainImage,
  mainImageExpiration,
  barcodes,
  id: assetId, // Add support for passing an ID
  type,
  quantity,
  minQuantity,
  consumptionType,
  unitOfMeasure,
  assetModelId,
  writeLocationNote = true,
}: Pick<
  Asset,
  "description" | "title" | "categoryId" | "userId" | "valuation"
> & {
  kitId?: Kit["id"];
  qrId?: Qr["id"];
  locationId?: Location["id"];
  tags?: { set: { id: string }[] };
  custodian?: TeamMember["id"];
  customFieldsValues?: ShelfAssetCustomFieldValueType[];
  barcodes?: { type: BarcodeType; value: string; existingId?: string }[];
  organizationId: Organization["id"];
  availableToBook?: Asset["availableToBook"];
  id?: Asset["id"]; // Make ID optional
  mainImage?: Asset["mainImage"];
  mainImageExpiration?: Asset["mainImageExpiration"];
  type?: Asset["type"];
  quantity?: Asset["quantity"];
  minQuantity?: Asset["minQuantity"];
  consumptionType?: Asset["consumptionType"];
  unitOfMeasure?: Asset["unitOfMeasure"];
  assetModelId?: string;
  /**
   * Whether to add the new asset to its location's Activity tab. Callers that
   * create many assets pass `false` and write one grouped line for all of
   * them with {@link firstPlacementNotes}.
   */
  writeLocationNote?: boolean;
}) {
  assertBarcodeCountWithinLimit({ barcodes: barcodes ?? [], item: "new" });
  // A Shelf QR code offered as an ExternalQR is refused on its own field.
  await assertNoShelfQrBarcodes(barcodes ?? []);

  // Server-side validation for quantity-tracked assets
  if (isQuantityTracked(type)) {
    if (!quantity || quantity <= 0) {
      throw new ShelfError({
        cause: null,
        message: "Quantity is required for quantity-tracked assets",
        label,
        status: 400,
      });
    }
    if (!consumptionType) {
      throw new ShelfError({
        cause: null,
        message: "Consumption type is required for quantity-tracked assets",
        label,
        status: 400,
      });
    }
    // AssetModel is an INDIVIDUAL-only concept: a model groups N
    // distinguishable units of the same template (e.g. 100 MacBook Pro
    // 2025 laptops). A QUANTITY_TRACKED asset is itself one record
    // representing a stock pool, so a model link makes no semantic
    // sense — reject up-front rather than silently dropping it.
    if (assetModelId) {
      throw new ShelfError({
        cause: null,
        title: "Asset model not allowed",
        message:
          "Asset models can only be linked to individually tracked assets. Remove the model or change the tracking method to INDIVIDUAL.",
        label,
        status: 400,
        shouldBeCaptured: false,
      });
    }
  }

  let attempts = 0;
  const maxAttempts = 3;

  while (attempts < maxAttempts) {
    try {
      // Generate sequential ID
      const sequentialId = await getNextSequentialId(organizationId);

      /** User connection data */
      const user = {
        connect: {
          id: userId,
        },
      };

      const organization = {
        connect: {
          id: organizationId as string,
        },
      };

      /**
       * If a qr code is passed, link to that QR
       * Otherwise, create a new one
       * Here we also need to double check:
       * 1. If the qr code exists
       * 2. If the qr code belongs to the current organization
       * 3. If the qr code is not linked to an asset or a kit
       */

      const qr = qrId ? await getQr({ id: qrId }) : null;
      const qrCodes =
        qr &&
        (qr.organizationId === organizationId || !qr.organizationId) &&
        qr.assetId === null &&
        qr.kitId === null
          ? { connect: { id: qrId } }
          : {
              create: [
                {
                  id: id(),
                  version: 0,
                  errorCorrection: ErrorCorrection["L"],
                  user,
                  organization,
                },
              ],
            };

      /** Data object we send via prisma to create Asset */
      const data: Prisma.AssetCreateInput = {
        id: assetId, // Use provided ID if available
        title,
        description,
        sequentialId, // Add the generated sequential ID
        user,
        qrCodes,
        valuation,
        organization,
        availableToBook,
        mainImage,
        mainImageExpiration,
        type,
        quantity,
        minQuantity,
        consumptionType,
        unitOfMeasure,
      };

      /**
       * If a kitId is passed, attach the asset to the kit via the `AssetKit`
       * pivot. `Asset.kit` no longer exists, so a `kit: { connect }` here throws
       * `Unknown argument kit`. The kit id is proven to belong to this org
       * inside the transaction below (assertKitsBelongToOrg), matching the
       * assetModel / custom-field IDOR guards.
       */
      const hasKit = Boolean(kitId && kitId !== "uncategorized");
      if (hasKit) {
        Object.assign(
          data,
          buildAssetKitCreateData({
            kitId: kitId!,
            organizationId,
            type,
            quantity,
          })
        );
      }

      /**
       * If a categoryId is passed, link the category to the asset. The id is
       * proven to belong to this org inside the transaction below
       * (assertCategoryBelongsToOrg), matching the kit / assetModel /
       * custom-field IDOR guards.
       */
      const hasCategory = Boolean(categoryId && categoryId !== "uncategorized");
      if (hasCategory) {
        Object.assign(data, {
          category: {
            connect: {
              id: categoryId,
            },
          },
        });
      }

      /**
       * If an assetModelId is passed, link the asset model to the asset.
       * Org-scope-guard before the connect — Prisma's FK only enforces that
       * the row exists, not that it belongs to the caller's organization, so
       * without this check a user in Org A could link their new asset to
       * Org B's model. Same pattern as the other org-scope guards in this
       * file (assertLocationBelongsToOrg, assertTagsBelongToOrg).
       */
      if (assetModelId) {
        await assertAssetModelBelongsToOrg({ assetModelId, organizationId });
        Object.assign(data, {
          assetModel: {
            connect: {
              id: assetModelId,
            },
          },
        });
      }

      // Placement can't be set inline in the asset create (the AssetLocation
      // pivot needs the assetId), so it's created in the tx below right
      // after the asset row.

      /** If a tags is passed, link the category to the asset. */
      if (tags && tags?.set?.length > 0) {
        Object.assign(data, {
          tags: {
            connect: tags?.set,
          },
        });
      }

      /** If a custodian is passed, create a Custody relation with that asset
       * `custodian` represents the id of a {@link TeamMember}.
       *
       * A quantity-tracked asset goes to its custodian whole: every unit it
       * is created with, as a custodian on an individual asset holds that
       * asset. Without this the `Custody.quantity` default of 1 would leave
       * the rest of the pool free. The import writer applies the same rule
       * (`toCustodyCreateManyInput` in `asset-import/chunk-writer.server.ts`).
       *
       * A quantity-tracked asset created at a location is placed there in
       * full (see the placement below), so that location is where the
       * custody's units come from, the same source `checkOutQuantity` fills
       * in for a pool at one location. `locationId` is org-verified in the
       * create transaction below, before this nested create runs.
       *
       * An asset created into a kit gets no direct custody: the kit slice
       * already holds its units, and a kit member's custody comes from the
       * kit. Giving the custodian the same units would count them twice. */
      if (custodian && !hasKit) {
        Object.assign(data, {
          custody: {
            create: {
              custodian: {
                connect: {
                  id: custodian,
                },
              },
              ...(type === AssetType.QUANTITY_TRACKED && quantity
                ? { quantity }
                : {}),
              ...(type === AssetType.QUANTITY_TRACKED && locationId
                ? { location: { connect: { id: locationId } } }
                : {}),
            },
          },
          status: AssetStatus.IN_CUSTODY,
        });
      }

      /** Custom-field ids referenced by this create. Sourced from form input
       * and validated for org ownership inside the create transaction below
       * (cross-org IDOR guard). */
      let customFieldIdsToValidate: string[] = [];

      /** If custom fields are passed, create them */
      if (customFieldsValues && customFieldsValues.length > 0) {
        const customFieldValuesToAdd = customFieldsValues.filter(
          (cf) => !!cf.value
        );

        // SECURITY (cross-org IDOR): these ids get connected to a CustomField
        // by the nested `create` below, which has no org scoping of its own.
        // Collected here and validated inside the transaction (see the
        // assertCustomFieldsBelongToOrg call there).
        customFieldIdsToValidate = customFieldValuesToAdd
          .map(({ id }) => id)
          .filter(Boolean);

        Object.assign(data, {
          /** Custom fields here refers to the values, check the Schema for more info */
          customFields: {
            create: customFieldValuesToAdd?.map(
              ({ id, value }) =>
                id &&
                value && {
                  value,
                  customFieldId: id,
                }
            ),
          },
        });
      }

      /**
       * Orphaned barcodes being reused, grouped by the type the caller asked
       * for. A reused row keeps whatever type it was created with, so it is
       * retyped inside the create transaction before being connected:
       * otherwise a `barcode_ExternalQR` import cell that matches a leftover
       * Code128 row attaches as Code128.
       */
      const reusedBarcodeIdsByType = new Map<BarcodeType, string[]>();

      /**
       * Barcodes this create writes as new rows. Their values are freed from
       * unattached rows inside the create transaction, so a value left behind
       * by a deleted asset or kit can be used again.
       */
      const newBarcodes: { type: BarcodeType; value: string }[] = [];

      /** If barcodes are passed, handle reusing orphaned barcodes or creating new ones */
      if (barcodes && barcodes.length > 0) {
        const barcodesToAdd = barcodes.filter(
          (barcode) => !!barcode.value && !!barcode.type
        );

        if (barcodesToAdd.length > 0) {
          const reusedBarcodes = barcodesToAdd.filter((b) => b.existingId);
          reusedBarcodes.forEach(({ type, existingId }) => {
            reusedBarcodeIdsByType.set(type, [
              ...(reusedBarcodeIdsByType.get(type) ?? []),
              existingId!,
            ]);
          });

          const barcodesToConnect = reusedBarcodes.map((b) => ({
            id: b.existingId!,
          }));

          newBarcodes.push(...barcodesToAdd.filter((b) => !b.existingId));

          const barcodesToCreate = newBarcodes.map(({ type, value }) => ({
            type,
            value: normalizeBarcodeValue(type, value),
            organizationId,
          }));

          // Build barcodes relation data
          const barcodeRelationData: any = {};

          if (barcodesToConnect.length > 0) {
            barcodeRelationData.connect = barcodesToConnect;
          }

          if (barcodesToCreate.length > 0) {
            barcodeRelationData.create = barcodesToCreate;
          }

          if (Object.keys(barcodeRelationData).length > 0) {
            Object.assign(data, { barcodes: barcodeRelationData });
          }
        }
      }

      // Use transaction to ensure asset creation and activity event are atomic
      const asset = await db.$transaction(async (tx) => {
        // SECURITY (cross-org IDOR): prove every form-supplied custom-field id
        // belongs to this org before the nested create connects them. Run inside
        // the tx so the ownership check shares the write's transaction (no-op
        // when there are no custom-field ids).
        await assertCustomFieldsBelongToOrg(
          { customFieldIds: customFieldIdsToValidate, organizationId },
          tx
        );

        // SECURITY (cross-org IDOR): the kitId comes from form/CSV input and is
        // connected by the assetKits nested create above with no org scoping of
        // its own. Prove it belongs to this org before the write (same pattern
        // as the assetModel / custom-field guards).
        if (hasKit) {
          await assertKitsBelongToOrg({ kitIds: [kitId!], organizationId }, tx);
        }

        // SECURITY (cross-org IDOR): the categoryId comes from form/CSV input
        // and is connected by the nested create above with no org scoping of
        // its own. Prisma's foreign key only proves the row exists, not that
        // it belongs to this workspace, so prove ownership before the write.
        if (hasCategory) {
          await assertCategoryBelongsToOrg(
            { categoryId: categoryId!, organizationId },
            tx
          );
        }

        // SECURITY (cross-org IDOR): the locationId is written into the
        // placement below and, for a quantity-tracked asset with a
        // custodian, connected as the custody's source. Prove it belongs to
        // this org before either write.
        if (locationId) {
          await assertLocationBelongsToOrg({ locationId, organizationId }, tx);
        }

        // SECURITY (cross-org IDOR): the custodian id is connected by the
        // nested custody create above with no org scoping of its own. Prove
        // the team member belongs to this org before the write.
        if (custodian && !hasKit) {
          await assertTeamMemberBelongsToOrg(
            { teamMemberId: custodian, organizationId },
            tx
          );
        }

        // SECURITY (cross-org IDOR): the tag ids come from form/CSV input and
        // are connected by the nested create above with no org scoping of
        // their own. Prove they belong to this org before the write, so every
        // caller of createAsset is covered, not only the ones that check first.
        if (tags?.set?.length) {
          await assertTagsBelongToOrg(
            { tagIds: tags.set.map((tag) => tag.id), organizationId },
            tx
          );
        }

        // The value already matches (that is how the orphan was found), so
        // only the type needs to follow the import. Org-scoped: the ids come
        // from an org-scoped lookup, and this keeps the write that way too.
        for (const [type, ids] of reusedBarcodeIdsByType) {
          await tx.barcode.updateMany({
            where: { id: { in: ids }, organizationId },
            data: { type },
          });
        }

        if (newBarcodes.length > 0) {
          await releaseUnattachedBarcodes(tx, {
            barcodes: newBarcodes,
            organizationId,
            // The release matches values ignoring case, so a new value can
            // match a reused row (ExternalQR `zz-code` vs `ZZ-CODE`). The
            // create connects those rows by id, so they must survive.
            keepIds: [...reusedBarcodeIdsByType.values()].flat(),
          });
        }

        const created = await tx.asset.create({
          data,
          include: {
            assetLocations: { include: { location: true } },
            user: true,
            custody: true,
          },
        });

        // Create the AssetLocation pivot row now that we have the assetId.
        // Quantity is type-aware to match the sum-within-total trigger
        // semantics: qty-tracked = full pool, INDIVIDUAL = 1.
        if (locationId) {
          await tx.assetLocation.create({
            data: {
              assetId: created.id,
              locationId,
              organizationId,
              quantity:
                type === AssetType.QUANTITY_TRACKED && quantity ? quantity : 1,
            },
          });
        }

        // The stock the pool starts with, where it landed.
        if (type === AssetType.QUANTITY_TRACKED && quantity) {
          await recordStockChanges(tx, {
            organizationId,
            userId,
            changes: [
              {
                assetId: created.id,
                before: emptyStockState(),
                events: [{ category: "INITIAL", change: quantity, locationId }],
              },
            ],
          });
        }

        // Activity event must be inside transaction for atomicity
        await recordEvent(
          {
            organizationId,
            actorUserId: userId,
            action: "ASSET_CREATED",
            entityType: "ASSET",
            entityId: created.id,
            assetId: created.id,
          },
          tx
        );

        // A custodian given at creation gets the records an assignment
        // writes: the CUSTODY_ASSIGNED event and, for a quantity-tracked
        // asset, the CHECKOUT log of the units handed out.
        if (custodian && !hasKit) {
          const custodianMember = await tx.teamMember.findFirst({
            where: { id: custodian, organizationId },
            select: { userId: true },
          });
          const isPool = type === AssetType.QUANTITY_TRACKED;
          const { events, checkoutLogs } = custodyOnCreateRecords({
            organizationId,
            userId,
            custodies: [
              {
                assetId: created.id,
                type: type ?? AssetType.INDIVIDUAL,
                teamMemberId: custodian,
                targetUserId: custodianMember?.userId,
                // The same units and source as the nested custody create.
                quantity: isPool && quantity ? quantity : 1,
                locationId: isPool && locationId ? locationId : null,
              },
            ],
          });
          await recordEvents(events, tx);
          if (checkoutLogs.length > 0) {
            await tx.consumptionLog.createMany({ data: checkoutLogs });
          }
        }

        // The first placement, in the same shape as a move from nowhere, so
        // the Activity Summary shows where the asset arrived.
        if (locationId) {
          await recordEvent(
            {
              organizationId,
              actorUserId: userId,
              action: "ASSET_LOCATION_CHANGED",
              entityType: "ASSET",
              entityId: created.id,
              assetId: created.id,
              locationId,
              field: "locationId",
              fromValue: null,
              toValue: locationId,
              // Qty-tracked: the units placed. No-op for INDIVIDUAL.
              meta: assetQtyMeta(
                { type: type ?? AssetType.INDIVIDUAL },
                quantity
              ),
            },
            tx
          );
        }

        // Re-read so the returned shape has the pivot we just created
        // (the initial create's include came back empty for it).
        return locationId
          ? tx.asset.findUniqueOrThrow({
              // eslint-disable-next-line local-rules/require-org-scope-on-id-queries, local-rules/require-archived-at-check-on-asset-queries -- idor-safe: `created.id` is from the `tx.asset.create` above (org-scoped via the create payload's organizationId); re-read of our own just-created row; why: re-read of the row just created in this transaction
              where: { id: created.id },
              include: {
                assetLocations: { include: { location: true } },
                user: true,
                custody: true,
              },
            })
          : created;
      }, LONG_TRANSACTION_OPTIONS);

      // The first placement on the location's Activity tab, written after the
      // commit.
      const locationNotes = writeLocationNote
        ? firstPlacementNotes([asset])
        : null;
      if (locationNotes) await createAssetLocationMoveNotes(locationNotes);

      // Successfully created asset, exit the retry loop
      return asset;
    } catch (cause) {
      // A deliberate client error from a guard inside the transaction (a tag,
      // category, kit or location outside this workspace) carries its own
      // actionable message. The constraint wrapper below would replace it with
      // a generic one, so pass it straight through.
      rethrowIfClientError(cause);

      // Check for sequential ID unique constraint violation and retry
      if (cause instanceof Error && "code" in cause && cause.code === "P2002") {
        const prismaError = cause as any;
        const target = prismaError.meta?.target;

        // Handle sequential ID conflicts with retry
        if (
          target &&
          target.includes("sequentialId") &&
          attempts < maxAttempts - 1
        ) {
          attempts++;
          continue; // Retry with next sequential ID
        }

        // If it's a Prisma unique constraint violation on barcode values,
        // use our detailed validation to provide specific field errors
        if (
          target &&
          target.includes("value") &&
          barcodes &&
          barcodes.length > 0
        ) {
          const barcodesToAdd = barcodes.filter(
            (barcode) => !!barcode.value && !!barcode.type
          );
          if (barcodesToAdd.length > 0) {
            // Use existing validation function for detailed error messages
            await validateBarcodeUniqueness(barcodesToAdd, organizationId);
          }
        }
      }

      throw maybeUniqueConstraintViolation(cause, "Asset", {
        additionalData: { userId, organizationId },
      });
    }
  }

  // If we reach here, all retry attempts failed
  throw new ShelfError({
    cause: null,
    message:
      "Failed to create asset after maximum retry attempts for sequential ID generation",
    label: "Assets",
    additionalData: { userId, organizationId, maxAttempts },
  });
}

/**
 * Hard cap on `bulkCreateAssetsFromModel` batch size. Tuned to keep a single
 * synchronous request comfortable (each underlying `createAsset` opens its
 * own tx); for higher counts users should reach for CSV import.
 */
export const BULK_CREATE_MAX = 100;

const BULK_NAME_TEMPLATE_TOKEN = /\{i\}/g;

/**
 * Renders the title for the Nth bulk-created asset from a template string.
 *
 * - If the template contains the literal `{i}` token, every occurrence is
 *   replaced with `indexValue`. Multiple tokens are supported (e.g.
 *   `"Batt-{i}-{i}"` with `5` → `"Batt-5-5"`).
 * - If the template contains no `{i}` token, `indexValue` is appended with
 *   a single space separator (mirrors the spreadsheet-fill convention).
 *
 * Final string is trimmed.
 *
 * @param template - User-supplied template (already sanitised against
 *   Markdoc injection by the caller)
 * @param indexValue - The number to substitute / append (typically
 *   `startNumber + i` from the bulk-create loop)
 */
export function renderBulkAssetTitle(
  template: string,
  indexValue: number
): string {
  if (template.includes("{i}")) {
    return template
      .replace(BULK_NAME_TEMPLATE_TOKEN, String(indexValue))
      .trim();
  }
  return `${template.trim()} ${indexValue}`.trim();
}

/**
 * Bulk-creates N `INDIVIDUAL` assets from an `AssetModel` template.
 *
 * The use case is "I want 20 separate distinguishable Dell Latitudes" —
 * each asset gets its own row, QR code, sequential ID, and (if SAM
 * barcodes are enabled at the workspace level) auto-allocated barcode.
 * All N assets share the same model-derived defaults (category +
 * valuation) and any caller-supplied overrides (location, kit, tags,
 * custom fields, description, valuation override, image) — values are
 * applied uniformly across the batch.
 *
 * **`QUANTITY_TRACKED` is intentionally NOT supported via this primitive.**
 * A stock pool is one asset with `Asset.quantity = N`, not N assets. Users
 * onboarding stock should reach for single-create + restock instead.
 *
 * **Transaction semantics — pragmatic, not all-or-nothing.** Each underlying
 * `createAsset` opens its own `db.$transaction` with a sequential-ID retry
 * loop; nesting these under one outer transaction would break the retry
 * semantics. So on a mid-loop failure at index K, indices `[0..K-1]` stay
 * committed and the caller receives `failedAt: K + error`. Aggressive
 * up-front validation makes mid-loop failures rare in practice (most
 * recoverable conditions trip the synchronous validators first).
 *
 * @param params.assetModelId - The AssetModel to inherit defaults from
 * @param params.count - Batch size; must be between 2 and `BULK_CREATE_MAX`
 * @param params.nameTemplate - Title template; supports `{i}` token, falls
 *   back to `"{template} {i}"` if absent. Sanitised against Markdoc
 *   injection.
 * @param params.startNumber - First value substituted for `{i}` (default 1)
 * @param params.organizationId - Caller's validated org id
 * @param params.userId - Authoring user id
 * @param params.categoryId - Optional override; defaults to model's
 *   `defaultCategoryId`
 * @param params.valuation - Optional override; defaults to model's
 *   `defaultValuation`
 * @param params.locationId - Optional shared primary location
 * @param params.kitId - Optional shared kit membership
 * @param params.tags - Optional shared tag set
 * @param params.customFieldsValues - Optional shared custom-field values
 * @param params.description - Optional shared description
 * @param params.mainImage / mainImageExpiration - Optional shared cover image
 * @param params.availableToBook - Optional override (default true)
 * @returns On full success: `{ createdAssetIds }`. On partial failure at
 *   index K: `{ createdAssetIds: [the K already-committed], failedAt: K,
 *   error }` — recovery is re-running for the remainder.
 * @throws {ShelfError} 400 for pre-validation failures (count out of range,
 *   empty / malformed template, duplicate titles within batch, foreign org
 *   IDs). These happen BEFORE any writes.
 */
export async function bulkCreateAssetsFromModel({
  assetModelId,
  count,
  nameTemplate,
  startNumber = 1,
  organizationId,
  userId,
  categoryId,
  valuation,
  description,
  locationId,
  kitId,
  tags,
  customFieldsValues,
  mainImage,
  mainImageExpiration,
  availableToBook,
}: {
  assetModelId: string;
  count: number;
  nameTemplate: string;
  startNumber?: number;
  organizationId: Organization["id"];
  userId: User["id"];
  categoryId?: Category["id"];
  valuation?: number | null;
  description?: string | null;
  locationId?: Location["id"];
  kitId?: Kit["id"];
  tags?: { set: { id: string }[] };
  customFieldsValues?: ShelfAssetCustomFieldValueType[];
  mainImage?: Asset["mainImage"];
  mainImageExpiration?: Asset["mainImageExpiration"];
  availableToBook?: boolean;
}): Promise<{
  createdAssetIds: Asset["id"][];
  failedAt?: number;
  error?: ShelfError;
}> {
  // ── Synchronous pre-validation ────────────────────────────────────────
  // Everything that can be rejected without a DB write gets rejected
  // here. After this block, mid-loop failures are rare (mostly transient
  // DB issues).

  if (!Number.isInteger(count) || count < 2 || count > BULK_CREATE_MAX) {
    throw new ShelfError({
      cause: null,
      title: "Invalid count",
      message: `Asset count must be a whole number between 2 and ${BULK_CREATE_MAX}.`,
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { count, max: BULK_CREATE_MAX },
    });
  }

  if (!Number.isInteger(startNumber) || startNumber < 0) {
    throw new ShelfError({
      cause: null,
      title: "Invalid start number",
      message: "Start number must be a non-negative whole number.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { startNumber },
    });
  }

  // Strip Markdoc tokens (`{`, `%`, `}`) without destroying whitespace
  // adjacent to the `{i}` substitution token. The earlier chunked
  // implementation used `sanitizeUnitOfMeasureLabel` per-chunk, which
  // also `.trim()`-ed each chunk — so `"Asset {i}"` collapsed to
  // `"Asset{i}"` (trailing space on the left chunk dropped). Fix:
  // protect `{i}` with a private-use placeholder, strip Markdoc chars
  // globally, then restore.
  const rawTemplate = (nameTemplate ?? "").toString();
  const I_TOKEN_PLACEHOLDER = "I_TOKEN";
  const protectedTemplate = rawTemplate.replace(/\{i\}/g, I_TOKEN_PLACEHOLDER);
  const strippedTemplate = protectedTemplate.replace(/[{%}]/g, "");
  const sanitisedTemplate = strippedTemplate.replace(
    new RegExp(I_TOKEN_PLACEHOLDER, "g"),
    "{i}"
  );
  const trimmedTemplate = sanitisedTemplate.trim();
  if (!trimmedTemplate || trimmedTemplate === "{i}") {
    // Pure `{i}` alone with no surrounding text would produce raw integers
    // ("1", "2", ...) as titles — almost certainly a user mistake.
    throw new ShelfError({
      cause: null,
      title: "Invalid name template",
      message:
        'Name template must include some text alongside the {i} number token (e.g. "Battery {i}").',
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }

  const titles = Array.from({ length: count }, (_, i) =>
    renderBulkAssetTitle(trimmedTemplate, startNumber + i)
  );
  if (titles.some((t) => t.length === 0)) {
    throw new ShelfError({
      cause: null,
      title: "Invalid name template",
      message:
        "The name template produced an empty title for one or more assets.",
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }
  if (new Set(titles).size !== titles.length) {
    // Duplicates only happen when the template has no `{i}` token AND the
    // user supplied a fixed suffix, OR (theoretical) when startNumber
    // arithmetic collides. Either way the result would be confusing.
    throw new ShelfError({
      cause: null,
      title: "Duplicate titles",
      message:
        "The name template produced duplicate titles within the batch. Include {i} so each asset gets a distinct name.",
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }

  // ── Org-scope all entity references ──────────────────────────────────

  await assertAssetModelBelongsToOrg({ assetModelId, organizationId });

  if (locationId) {
    await assertLocationBelongsToOrg({ locationId, organizationId });
  }

  // createAsset proves tags again inside each create transaction. This check
  // still runs first so a foreign tag refuses the whole batch with a thrown
  // 400 before any asset is written, rather than as a failure at index 0.
  if (tags?.set && tags.set.length > 0) {
    await assertTagsBelongToOrg({
      tagIds: tags.set.map((t) => t.id),
      organizationId,
    });
  }
  // kitId, customFieldsValues and categoryId need no assert here: createAsset
  // proves each of them against this organization inside its own transaction.

  // ── Read model + resolve defaults ────────────────────────────────────

  const model = await getAssetModel({ id: assetModelId, organizationId });
  const resolvedCategoryId: string | null =
    categoryId ?? model.defaultCategoryId ?? null;
  const resolvedValuation: number | null =
    valuation ?? model.defaultValuation ?? null;

  // ── Sequential create loop ──────────────────────────────────────────
  // Each `createAsset` runs its own transaction with sequential-ID retry.
  // Nesting under an outer tx would break that retry; instead we accept
  // partial-success semantics and surface `failedAt` on mid-loop failure.

  const created: CreatedAssetWithPlacement[] = [];
  const createdAssetIds: Asset["id"][] = [];
  /**
   * One grouped line on the location's Activity tab for every asset saved,
   * including those saved before a failure part-way through.
   */
  const writeLocationNotes = async () => {
    const locationNotes = firstPlacementNotes(created);
    if (locationNotes) await createAssetLocationMoveNotes(locationNotes);
  };
  for (let i = 0; i < titles.length; i++) {
    const title = titles[i];
    try {
      const asset = await createAsset({
        title,
        description: description ?? null,
        userId,
        organizationId,
        assetModelId,
        categoryId: resolvedCategoryId,
        valuation: resolvedValuation,
        kitId,
        locationId,
        tags,
        customFieldsValues,
        mainImage,
        mainImageExpiration,
        availableToBook: availableToBook ?? true,
        type: AssetType.INDIVIDUAL,
        writeLocationNote: false,
      });
      created.push(asset);
      createdAssetIds.push(asset.id);
    } catch (cause) {
      const error = isLikeShelfError(cause)
        ? (cause as ShelfError)
        : new ShelfError({
            cause,
            title: "Bulk create failed",
            message:
              "Something went wrong while creating one of the assets in the batch. Earlier assets in the batch were saved successfully.",
            label,
            additionalData: {
              assetModelId,
              organizationId,
              failedAtIndex: i,
            },
          });
      await writeLocationNotes();
      return { createdAssetIds, failedAt: i, error };
    }
  }

  await writeLocationNotes();
  return { createdAssetIds };
}

/**
 * Resolves the `AssetLocation.quantity` to write when the asset-overview
 * "Update location" dialog rewrites the asset's single primary placement.
 *
 * QUANTITY_TRACKED honours the submitted dialog value (already validated
 * against `Asset.quantity` upstream). When the dialog omitted the input
 * (legacy callers — bulk update, scan drawer, mobile API), falls back to
 * the asset's full pool. INDIVIDUAL ignores the input entirely — that
 * type's pivot row is always 1 unit per the BEFORE trigger.
 */
function resolveNewLocationQuantity(
  asset: { type: AssetType; quantity: number | null },
  submitted?: number
): number {
  if (asset.type !== AssetType.QUANTITY_TRACKED) return 1;
  if (typeof submitted === "number") return submitted;
  return asset.quantity ?? 1;
}

export async function updateAsset({
  title,
  description,
  mainImage,
  mainImageExpiration,
  thumbnailImage,
  categoryId,
  assetModelId,
  tags,
  id,
  newLocationId,
  currentLocationId,
  newLocationQuantity,
  userId,
  valuation,
  customFieldsValues: customFieldsValuesFromForm,
  barcodes,
  preferredBarcodeId,
  organizationId,
  request,
  quantity,
  minQuantity,
  consumptionType,
  unitOfMeasure,
}: UpdateAssetPayload) {
  try {
    /**
     * Archived assets are frozen: reinstate or permanently delete, nothing
     * else (issue #382). The guard lives HERE rather than on each route
     * because `updateAsset` is the single write chokepoint every surface goes
     * through — web routes, the CSV import-update, and all of the companion
     * app's asset writes. A guard on each route would have to be repeated on
     * every one of them, mobile included.
     *
     * There is no carve-out. Re-signing an expired image URL writes the
     * column directly (`api+/asset.refresh-main-image`, the mobile refresh)
     * and never comes through here, so every caller is a user edit.
     */
    await assertAssetsAreNotArchived({
      assetIds: [id],
      organizationId,
      actorUserId: userId,
    });

    const isChangingLocation = newLocationId !== currentLocationId;
    /**
     * The asset-overview "Update location" dialog surfaces a per-asset
     * qty input for QUANTITY_TRACKED rows. Setting a new qty (with or
     * without changing the target location) is also a placement edit
     * — both branches share the kit-guard and the pivot rewrite.
     * INDIVIDUAL submissions ignore the qty entirely (forced to 1 at
     * write time).
     */
    const isSettingNewQuantity = newLocationQuantity != null;
    const shouldUpdatePlacement = isChangingLocation || isSettingNewQuantity;

    // Check if asset belongs to a kit and prevent location updates.
    // the parent kit (today: ≤1 pivot row per asset) through
    // `assetKits.kit` and read it as `assetWithKit?.assetKits[0]?.kit`.
    // Also pull `type` + `quantity` so the qty validator below has the
    // asset's total without a second round-trip.
    let assetForValidation: {
      type: AssetType;
      quantity: number | null;
    } | null = null;
    if (shouldUpdatePlacement) {
      const assetWithKit = await db.asset.findUnique({
        // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: by-id read after assertAssetsAreNotArchived already refused archived assets
        where: { id, organizationId },
        select: {
          type: true,
          quantity: true,
          assetKits: {
            select: { kit: { select: { id: true, name: true } } },
          },
          // Manual placements only (`assetKitId IS NULL`): the
          // multi-placement guard below counts these rows.
          assetLocations: {
            where: { assetKitId: null },
            select: { id: true },
          },
        },
      });

      // Defensive `?.` on `assetKits` itself tolerates fixtures /
      // payloads that omit the pivot relation entirely.
      const parentKit = assetWithKit?.assetKits?.[0]?.kit;
      if (parentKit) {
        throw new ShelfError({
          cause: null,
          message: `This asset's location is managed by its parent kit "${parentKit.name}". Please update the kit's location instead.`,
          additionalData: {
            assetId: id,
            kitId: parentKit.id,
            kitName: parentKit.name,
          },
          label: "Assets",
          status: 400,
          shouldBeCaptured: false,
        });
      }
      assetForValidation = assetWithKit
        ? { type: assetWithKit.type, quantity: assetWithKit.quantity }
        : null;

      /**
       * Multi-placement guard. A QUANTITY_TRACKED pool can be placed at
       * several locations at once (5 at A, 5 at B, 4 at C), but the
       * placement rewrite below deletes every manual row and creates at
       * most one, so a plain location change would silently move the
       * whole pool to the new location. The surfaces that submit a
       * location change WITHOUT a per-location quantity (the asset edit
       * form, the companion edit screen, the CSV import update) show no
       * warning before saving, so this guard refuses the change here, at
       * the single write chokepoint every surface goes through, and
       * points at the flows built for this: the manage-placements dialog
       * moves units between locations, and the asset-overview "Update
       * location" dialog, which warns that saving replaces all
       * placements and submits an explicit `newLocationQuantity`, stays
       * available for a deliberate collapse, so it is exempt.
       */
      if (assetWithKit && !isSettingNewQuantity) {
        assertLocationChangeKeepsPlacements({
          assetId: id,
          type: assetWithKit.type,
          manualPlacementCount: assetWithKit.assetLocations?.length ?? 0,
          clearsLocation: !newLocationId,
        });
      }
    }

    /**
     * Validate the submitted qty against the asset's pool. The dialog
     * collapses any existing multi-placement back to one row at this
     * location, so the bound is simply `Asset.quantity`. No "other
     * locations" subtraction (those rows get cleared in the transaction
     * below). INDIVIDUAL submissions ignore the qty — write path forces
     * it to 1.
     *
     * The bound is the total this patch LEAVES BEHIND, not the one it found:
     * a single request can carry both a new `quantity` and a placement, and
     * measuring against the stale total refuses valid edits in both
     * directions (raising 10 → 100 while placing 50, or lowering 100 → 50
     * while moving locations). The in-transaction check re-runs this against
     * the locked row; this one exists to produce the friendly message before
     * any write.
     */
    if (
      isSettingNewQuantity &&
      newLocationId &&
      assetForValidation?.type === AssetType.QUANTITY_TRACKED
    ) {
      const totalQty = quantity ?? assetForValidation.quantity ?? 0;
      if (
        typeof newLocationQuantity === "number" &&
        newLocationQuantity > totalQty
      ) {
        throw new ShelfError({
          cause: null,
          title: "Quantity exceeds available pool",
          message: `Requested ${newLocationQuantity} but the asset has only ${totalQty} units total.`,
          additionalData: {
            assetId: id,
            newLocationQuantity,
            totalQty,
          },
          label: "Assets",
          status: 400,
          shouldBeCaptured: false,
        });
      }
    }

    const isTagUpdate = Boolean(tags?.set);

    const trackedFieldUpdates = Boolean(
      typeof title !== "undefined" ||
        typeof description !== "undefined" ||
        typeof categoryId !== "undefined" ||
        typeof valuation !== "undefined" ||
        typeof quantity !== "undefined" ||
        typeof minQuantity !== "undefined" ||
        typeof consumptionType !== "undefined" ||
        typeof unitOfMeasure !== "undefined" ||
        typeof preferredBarcodeId !== "undefined" ||
        typeof assetModelId !== "undefined"
    );

    const assetBeforeUpdate = await fetchAssetBeforeUpdate({
      id,
      organizationId,
      shouldFetch: trackedFieldUpdates || isTagUpdate,
    });

    const previousTags: TagSummary[] = isTagUpdate
      ? (assetBeforeUpdate?.tags ?? []).map((tag) => ({
          id: tag.id,
          name: tag.name ?? "",
        }))
      : [];

    const loadUserForNotes = createLoadUserForNotes(userId);

    const data: Prisma.AssetUpdateInput = {
      title,
      description,
      valuation,
      mainImage,
      mainImageExpiration,
      thumbnailImage,
      // Quantity-tracked fields (type is immutable, never updated here).
      // The direct `quantity` write is audited below: the quantity/placement
      // transaction writes a `ConsumptionLog` ADJUSTMENT for the stock delta
      // and the `fieldChangeEvents` block emits `ASSET_QUANTITY_CHANGED` /
      // `ASSET_MIN_QUANTITY_CHANGED`, so the full-attribution trail the PRD
      // requires is preserved.
      quantity,
      minQuantity,
      consumptionType,
      unitOfMeasure,
    };

    /** If uncategorized is passed, disconnect the category */
    if (categoryId === "uncategorized") {
      Object.assign(data, {
        category: {
          disconnect: true,
        },
      });
    }

    // If category id is passed and is different than uncategorized, connect the category
    if (categoryId && categoryId !== "uncategorized") {
      // why: connect: { id } is unscoped — verify the category belongs to this
      // org before connecting, otherwise an attacker who knows a foreign-org
      // category id could attach it to their asset (cross-org IDOR).
      await getCategory({ id: categoryId, organizationId });
      Object.assign(data, {
        category: {
          connect: {
            id: categoryId,
          },
        },
      });
    }

    /** If assetModelId is null, disconnect the asset model */
    if (assetModelId === null) {
      Object.assign(data, {
        assetModel: {
          disconnect: true,
        },
      });
    } else if (assetModelId) {
      // Org-scope guard before the connect — Prisma's FK only enforces
      // that the AssetModel row exists, not that it belongs to the
      // caller's org, so without this check a user in Org A could
      // link their asset to Org B's model (hex-security r3341845640
      // / r3350881506). Runs before the type-check below so a
      // cross-org id is rejected with the "not in your workspace"
      // 404 instead of leaking a "not allowed for qty-tracked" 400.
      await assertAssetModelBelongsToOrg({
        assetModelId,
        organizationId,
      });

      // AssetModel is INDIVIDUAL-only (see the matching guard in
      // createAsset). Block the connect for a QUANTITY_TRACKED asset
      // with a labelled 400 rather than letting it silently link.
      // Reads `type` directly off the asset row — sub-millisecond
      // org-scoped index lookup, only on the link branch.
      const currentAsset = await db.asset.findUnique({
        // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: by-id type check after assertAssetsAreNotArchived already refused archived assets
        where: { id, organizationId },
        select: { type: true },
      });
      if (currentAsset && currentAsset.type === AssetType.QUANTITY_TRACKED) {
        throw new ShelfError({
          cause: null,
          title: "Asset model not allowed",
          message:
            "Asset models can only be linked to individually tracked assets. This asset is tracked by quantity.",
          label,
          status: 400,
          shouldBeCaptured: false,
          additionalData: { assetId: id, assetModelId },
        });
      }
      /** If assetModelId is a valid ID, connect the asset model */
      Object.assign(data, {
        assetModel: {
          connect: {
            id: assetModelId,
          },
        },
      });
    }

    /**
     * The destination as the org-scoped check below read it, reused for the
     * location activity log so the log needs no lookup of its own.
     */
    let newLocationRow: { id: string; name: string } | null = null;

    /** Connect the new location id */
    if (newLocationId) {
      // why: same IDOR concern as category — verify the location is in this
      // org before connecting. Lightweight findFirst, getLocation() loads
      // paginated assets and is too heavy here.
      const orgLocation = await db.location.findFirst({
        where: { id: newLocationId, organizationId },
        select: { id: true, name: true },
      });
      if (!orgLocation) {
        throw new ShelfError({
          cause: null,
          title: "Location not found",
          message:
            "The selected location does not exist or you don't have access to it.",
          additionalData: { newLocationId, organizationId },
          label,
          status: 404,
          shouldBeCaptured: false,
        });
      }
      newLocationRow = orgLocation;
      // We can't inline a `connect` on `data` for location anymore — the
      // AssetLocation pivot write happens in the $transaction below
      // alongside the asset update.
    }

    /** disconnecting location relation if a user clears locations */
    // (no-op here too; the pivot deleteMany happens in the tx below.)

    /**
     * If tags are passed, replace the asset's tags with them. Their org
     * ownership is asserted at the top of the write transaction below.
     */
    if (isTagUpdate) {
      Object.assign(data, {
        tags,
      });
    }

    /** If custom fields are passed, create/update them */
    let currentCustomFieldsValuesWithFields: {
      id: string;
      customFieldId: string;
      value: any;
      customField: { id: string; name: string; type: any };
    }[] = [];

    if (customFieldsValuesFromForm && customFieldsValuesFromForm.length > 0) {
      /** We get the current values with field information for comparison. We need this to detect changes for notes */
      currentCustomFieldsValuesWithFields =
        await db.assetCustomFieldValue.findMany({
          where: {
            assetId: id,
          },
          select: {
            id: true,
            customFieldId: true,
            value: true,
            customField: {
              select: {
                id: true,
                name: true,
                type: true,
              },
            },
          },
        });

      const customFieldValuesToAdd = customFieldsValuesFromForm.filter(
        (cf) => !!cf.value
      );

      // SECURITY (cross-org IDOR): the create/updateMany writes below connect
      // values to a CustomField by an id sourced from form input. Prove every
      // referenced custom field belongs to this org before writing. (Removals
      // go through `deleteMany` scoped to this asset's own value rows, so only
      // the added/updated ids need the check.)
      await assertCustomFieldsBelongToOrg({
        customFieldIds: customFieldValuesToAdd
          .map(({ id }) => id)
          .filter(Boolean),
        organizationId,
      });

      /**
       * Write only what changed. Every nested `updateMany` entry and the
       * nested `deleteMany` each cost Prisma a lookup query before the write,
       * and the form submits every field, so unchanged fields and fields that
       * were already empty are left out. Creates and updates are split here
       * rather than using a nested `upsert`, which Prisma emulates with a
       * lookup per field.
       */
      const { toCreate, toUpdate, toRemoveFieldIds } =
        planCustomFieldValueWrites(
          currentCustomFieldsValuesWithFields,
          customFieldsValuesFromForm
        );

      Object.assign(data, {
        customFields: {
          ...(toCreate.length > 0 ? { create: toCreate } : {}),
          /**
           * `updateMany`, not a nested `update`: if a concurrent edit deleted
           * the row after the `findMany` above, `update` throws P2025 and
           * fails the whole save, while `updateMany` matches zero rows and
           * the delete wins.
           */
          ...(toUpdate.length > 0
            ? {
                updateMany: toUpdate.map(({ valueId, value }) => ({
                  where: { id: valueId },
                  data: { value },
                })),
              }
            : {}),
          /**
           * One `deleteMany` with an `IN` filter: the array form of
           * `deleteMany` runs a lookup and a delete per entry.
           */
          ...(toRemoveFieldIds.length > 0
            ? { deleteMany: { customFieldId: { in: toRemoveFieldIds } } }
            : {}),
        },
      });
    }

    // Normalize the form-submitted preferredBarcodeId early so the same
    // value is used by the pre-flight validation below and the actual write
    // further down. Both undefined (field absent from patch) and empty
    // string (form sends "" for "workspace default") collapse to null —
    // any non-null branch is then guarded by `preferredBarcodeId !== undefined`
    // so we never mistake "field omitted from patch" for "user picked
    // workspace default" when writing.
    const targetPreferred: string | null =
      preferredBarcodeId === null ||
      preferredBarcodeId === undefined ||
      preferredBarcodeId.length === 0
        ? null
        : preferredBarcodeId;

    /**
     * P1 atomicity guard (pre-flight):
     *
     * The preferred-barcode override must reference a barcode that will
     * still exist on this asset AFTER `updateBarcodes` runs. Without this
     * pre-flight, a save that simultaneously (a) removes the currently-
     * preferred barcode from the `barcodes` array AND (b) keeps the now-
     * stale `preferredBarcodeId` would delete the barcode first, then
     * fail validation, returning a 400 to the user while leaving the
     * barcodes table mutated. We surface the error before any write so
     * the rejected save is genuinely atomic.
     *
     * Membership-check semantics:
     * - If `barcodes` is being submitted, compute the post-update id-set
     *   from the submission (only entries that already have an `id` —
     *   freshly-created ones have no id yet and can't be referenced).
     * - If `barcodes` is NOT being submitted, the current DB set is the
     *   post-update set, so query the live barcodes table scoped to
     *   `{ assetId, organizationId }` (also closes cross-org IDOR).
     */
    if (preferredBarcodeId !== undefined && targetPreferred !== null) {
      // Addon entitlement gate. Non-addon (and addon-revoked) orgs must not
      // be able to persist a non-null `preferredBarcodeId` via a tampered
      // form post — the UI gates the override section by `canUseBarcodes`,
      // but the server-side action must enforce the same invariant. The
      // resolver already silently falls back to QR for addon-revoked orgs
      // (the override branch is gated by `barcodesEnabled` in display.ts),
      // so this check is belt-and-suspenders: it prevents the stale value
      // from being written in the first place rather than leaving silent
      // drift in the DB. `null` overrides are always allowed — that's the
      // "clear my override" intent and shouldn't require the addon.
      const orgEntitlement = await db.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: { barcodesEnabled: true },
      });
      if (!orgEntitlement.barcodesEnabled) {
        throw new ShelfError({
          cause: null,
          message:
            "Per-asset preferred-barcode overrides require the alternative-barcodes add-on. " +
            "Enable the add-on or clear the override (leave it on workspace default).",
          additionalData: {
            assetId: id,
            organizationId,
            preferredBarcodeId: targetPreferred,
          },
          label,
          status: 403,
          shouldBeCaptured: false,
        });
      }

      // Org-scoped ownership check — ALWAYS run, even when `barcodes` is
      // being submitted. The submitted-array check below proves the id will
      // survive `updateBarcodes`'s mutation, but it does NOT prove the id
      // actually belongs to this asset/org: a forged form could include
      // `barcodes: [{ id: "victim-barcode-id", ... }]` to slip past the
      // earlier check. The DB lookup closes the cross-asset / cross-org
      // IDOR vector authoritatively.
      const owned = await db.barcode.findFirst({
        where: {
          id: targetPreferred,
          assetId: id,
          organizationId,
        },
        select: { id: true },
      });
      let isMember = Boolean(owned);

      // Additional gate when the patch is also rewriting the `barcodes`
      // collection: the target must still be in the post-update set
      // (i.e., not being deleted in the same save). Without this, a save
      // that simultaneously removes the preferred barcode and keeps the
      // override would partially-commit (barcodes deleted, then 400 on
      // membership) — the original P1 from Codex.
      if (isMember && barcodes !== undefined) {
        isMember = barcodes.some(
          (bc) => typeof bc.id === "string" && bc.id === targetPreferred
        );
      }

      if (!isMember) {
        throw new ShelfError({
          cause: null,
          message:
            "The selected preferred barcode is not linked to this asset.",
          additionalData: {
            assetId: id,
            preferredBarcodeId: targetPreferred,
          },
          label,
          status: 400,
          shouldBeCaptured: false,
        });
      }
    }

    /**
     * Refuse an invalid barcode value, one another asset or kit holds, or a
     * barcode id this asset does not hold, before the transaction opens and
     * takes its locks. `updateBarcodes` writes inside the transaction and
     * repeats these checks, so a value another item takes in between still
     * rolls the whole edit back.
     */
    if (barcodes !== undefined && barcodes.length > 0) {
      assertBarcodeCountWithinLimit({ barcodes, item: "existing" });
      assertBarcodeValuesValid(barcodes, organizationId);
      await assertBarcodeIdsBelongToItem({
        barcodes,
        organizationId,
        assetId: id,
      });
      await validateBarcodeUniqueness(barcodes, organizationId, id, "asset");
    }

    // The per-row `AssetLocation.quantity` affected by this placement edit,
    // used to label the qty-tracked location note/event ("placed 50 units").
    // For a placement it's the qty written to the new pivot row; for a
    // removal it's the MANUAL row qty dropped (read pre-delete from the
    // captured `assetLocations`). Captured inside the tx so the removal qty
    // survives the deleteMany below. `null` for INDIVIDUAL via the helpers.
    let locationChangeQuantity: number | null = null;
    /**
     * The manual placements as they stood before a placement rewrite, read
     * inside the transaction, so the location activity log can say what left
     * each location.
     */
    let manualPlacementsBefore: Array<{
      location: { id: string; name: string };
      quantity: number;
    }> = [];
    /**
     * The manual placement the rewrite wrote, with the unit count exactly as
     * written, so the location activity log never shows a guessed count.
     * `null` when the rewrite clears the location.
     */
    let writtenPlacement: {
      location: { id: string; name: string };
      quantity: number;
    } | null = null;

    // Bundle the asset update and AssetLocation pivot ops in a single tx
    // so a location change is atomic (and so the sum-within-total trigger
    // sees the final state at COMMIT).
    // Captured from the locked pre-update row so the post-update
    // ConsumptionLog ADJUSTMENT (below) can compute the stock delta, AND so
    // the post-transaction low-stock check can tell whether this patch LOWERED
    // a QUANTITY_TRACKED asset's total. Hoisted out of the tx callback so both
    // signals survive past the commit. Only populated when a quantity write is
    // actually part of this patch.
    let quantityBeforeUpdate: number | null = null;
    let lockedAssetType: AssetType | null = null;
    /** Where custody went when this patch collapsed the placements. */
    let placementRehome: Awaited<
      ReturnType<typeof rehomeCustodyForPlacementChange>
    > | null = null;
    const asset = await db.$transaction(async (tx) => {
      // SECURITY (cross-org IDOR): the tag ids come from form input and the
      // `tags.set` in the update below connects them with no org scoping of
      // its own. Prove they belong to this org inside the write transaction.
      if (isTagUpdate) {
        await assertTagsBelongToOrg(
          { tagIds: (tags?.set ?? []).map((tag) => tag.id), organizationId },
          tx
        );
      }

      /** Custody sources before a placement rewrite, for the re-home. */
      let custodyBefore: Awaited<ReturnType<typeof loadCustodySources>> | null =
        null;
      /** The pool's stock under the lock, before this patch writes. */
      let stockBefore: Awaited<ReturnType<typeof readStockState>> = null;

      // Block lowering a QUANTITY_TRACKED asset's total below the units
      // already committed to custody, kits, or overlapping bookings. Lock the
      // asset row first so the read-then-write is race-safe (mirrors
      // `adjustQuantity` and the booking write guards). Also covers the CSV
      // update-existing import, which routes through `updateAsset`.
      //
      // The lock is also taken for a placement-only patch: the pivot rewrite
      // below raises the manual `AssetLocation` sum, and
      // `asset_location_sum_within_total` validating at COMMIT only covers one
      // interleaving. Without the lock a concurrent stock decrease can read
      // the pre-rewrite placements, decide they fit, and commit a lower total
      // that no trigger re-checks. Single-asset only, so it cannot deadlock
      // against the multi-asset lockers in the booking paths.
      if (quantity != null || shouldUpdatePlacement) {
        const locked = await lockAssetForQuantityUpdate(tx, id, organizationId);
        if (locked.type === AssetType.QUANTITY_TRACKED) {
          stockBefore = await readStockState(tx, {
            assetId: id,
            organizationId,
          });
        }
        if (quantity != null) {
          quantityBeforeUpdate = locked.quantity ?? 0;
          lockedAssetType = locked.type;
        }
        if (
          shouldUpdatePlacement &&
          locked.type === AssetType.QUANTITY_TRACKED
        ) {
          custodyBefore = await loadCustodySources(tx, {
            assetId: id,
            total: locked.quantity ?? 0,
          });
        }

        // Re-check the multi-placement guard under the lock. The
        // pre-transaction count can go stale: a placement added between
        // that read and this lock would otherwise be collapsed by the
        // placement rewrite below.
        if (
          shouldUpdatePlacement &&
          !isSettingNewQuantity &&
          locked.type === AssetType.QUANTITY_TRACKED
        ) {
          const manualPlacementsInTx = await tx.assetLocation.findMany({
            where: { assetId: id, assetKitId: null },
            select: { id: true },
          });
          assertLocationChangeKeepsPlacements({
            assetId: id,
            type: locked.type,
            manualPlacementCount: manualPlacementsInTx.length,
            clearsLocation: !newLocationId,
          });
        }

        /**
         * The total this patch leaves behind — the submitted `quantity` when
         * the patch carries one, otherwise the asset's current total.
         */
        const effectiveTotal = quantity ?? locked.quantity ?? 0;

        if (
          locked.type === AssetType.QUANTITY_TRACKED &&
          quantity != null &&
          quantity < (locked.quantity ?? 0)
        ) {
          await assertAssetQuantityNotBelowReservations({
            assetId: id,
            organizationId,
            tx,
            newTotal: quantity,
            assetTitle: locked.title,
            unitOfMeasure: locked.unitOfMeasure,
          });
        }

        if (locked.type === AssetType.QUANTITY_TRACKED) {
          /**
           * Placement axis, which the reservations guard does not cover
           * (custody / kits / bookings are overlapping claims on the same
           * units; placement carries its own `sum <= Asset.quantity`).
           *
           * WHICH placements to measure depends on whether this same patch
           * rewrites them. `shouldUpdatePlacement` means the transaction below
           * deletes every manual row and creates at most one new one, so the
           * pre-patch rows are about to stop existing — validating against
           * them refuses edits whose end state is perfectly valid (lower the
           * total to 50 and move the asset to another location in one save,
           * which the asset edit form submits as a single request).
           */
          if (shouldUpdatePlacement) {
            // Mirror of the pivot write below: one row at `newLocationId` with
            // `resolveNewLocationQuantity` against the POST-patch total, or no
            // manual row at all when the location is being cleared.
            const resultingManualSum = newLocationId
              ? resolveNewLocationQuantity(
                  { type: locked.type, quantity: effectiveTotal },
                  newLocationQuantity
                )
              : 0;

            if (resultingManualSum > effectiveTotal) {
              throw new ShelfError({
                cause: null,
                title: "Quantity exceeds available pool",
                message: `Cannot place ${resultingManualSum} ${
                  locked.unitOfMeasure || "units"
                } at this location — "${
                  locked.title
                }" will only have ${effectiveTotal} in total.`,
                additionalData: {
                  assetId: id,
                  organizationId,
                  resultingManualSum,
                  effectiveTotal,
                },
                label,
                status: 400,
                shouldBeCaptured: false,
              });
            }
          } else if (quantity != null && quantity < (locked.quantity ?? 0)) {
            /**
             * No placement rewrite in this patch, so the existing manual rows
             * are what the new total has to accommodate. Refusing (rather than
             * trimming a location) keeps the choice of WHICH location loses
             * units with the person who knows.
             */
            await assertStockNotBelowManualPlacements({
              assetId: id,
              organizationId,
              tx,
              newTotal: quantity,
              assetTitle: locked.title,
              unitOfMeasure: locked.unitOfMeasure,
            });
          }
        }
      }

      const updated = await tx.asset.update({
        where: {
          id,
          organizationId,
          // The `assertAssetsAreNotArchived` call at the top of this function
          // is a read; an archive committed between it and this write would
          // otherwise still mutate a frozen row. Riding the predicate on the
          // UPDATE itself closes that window — no match becomes P2025, which
          // the catch below reports as the archived conflict it almost always
          // is.
          archivedAt: null,
        },
        data,
        include: {
          assetLocations: { include: { location: true } },
          tags: true,
          category: true,
          organization: true,
          // Carried so the model change note can compare the row before
          // against the row after. Deriving the "after" from the request
          // payload instead would read an absent field as a removal.
          assetModel: { select: { id: true, name: true } },
        },
      });

      if (shouldUpdatePlacement) {
        // `updated.assetLocations` is the pre-delete snapshot.
        // Oldest first, as the mobile route reads them, so both surfaces pair
        // the same moves.
        manualPlacementsBefore = updated.assetLocations
          .filter((al) => al.assetKitId == null)
          .sort(
            (a, b) =>
              a.createdAt.getTime() - b.createdAt.getTime() ||
              a.id.localeCompare(b.id)
          )
          .map((al) => ({
            location: { id: al.location.id, name: al.location.name },
            quantity: al.quantity,
          }));
        if (newLocationId) {
          locationChangeQuantity = resolveNewLocationQuantity(
            updated,
            newLocationQuantity
          );
        } else {
          // Removal: name the manual row being dropped at the prior
          // location. `updated.assetLocations` is the pre-delete snapshot.
          locationChangeQuantity =
            updated.assetLocations.find(
              (al) =>
                al.locationId === currentLocationId && al.assetKitId == null
            )?.quantity ?? null;
        }

        // Clear existing MANUAL primary placement(s) first. Kit-driven
        // rows (`assetKitId IS NOT NULL`) are owned by the kit's flow
        // and stay untouched — the user editing the asset-overview
        // single-location dialog can replace their manual placement
        // without nuking the kit-driven row. INDIVIDUAL is capped at
        // 1 manual row by trigger; QUANTITY_TRACKED multi-placement
        // edits go through the manage-placements dialog or the
        // location picker.
        await tx.assetLocation.deleteMany({
          where: { assetId: id, assetKitId: null },
        });
        if (newLocationId) {
          const writtenQuantity = resolveNewLocationQuantity(
            updated,
            newLocationQuantity
          );
          await tx.assetLocation.create({
            data: {
              assetId: id,
              locationId: newLocationId,
              organizationId,
              quantity: writtenQuantity,
            },
          });
          if (newLocationRow) {
            writtenPlacement = {
              location: newLocationRow,
              quantity: writtenQuantity,
            };
          }
        }

        /**
         * The rewrite collapses every manual placement into at most one.
         * Booking units out on converted slices follow first, then custody:
         * from a dropped location both follow the units to the new location
         * (as far as it holds them), and become unplaced when the location
         * is cleared (booking units with no room there go to UNKNOWN).
         * Pending booking holds stay at their sources and may become short.
         * Never refused.
         */
        if (custodyBefore) {
          placementRehome = await rehomeCustodyForPlacementChange(tx, {
            assetId: id,
            organizationId,
            total: updated.quantity ?? 0,
            before: custodyBefore,
            destinationLocationId: newLocationId ?? null,
          });
        }
      }

      /**
       * Ledger rows for the patch: a total typed into the edit form is an
       * `ADJUSTMENT` (the form has no category input), and units the
       * placement rewrite moved are `MOVE`s. Written IN this tx (not via
       * `adjustQuantity`, which opens its own tx and re-locks the row held
       * here).
       */
      const totalChange =
        quantity != null &&
        lockedAssetType === AssetType.QUANTITY_TRACKED &&
        quantityBeforeUpdate != null
          ? quantity - quantityBeforeUpdate
          : 0;
      await recordStockChanges(tx, {
        organizationId,
        userId,
        changes: [
          {
            assetId: id,
            before: stockBefore,
            events:
              totalChange !== 0
                ? [
                    {
                      category: ConsumptionCategory.ADJUSTMENT,
                      change: totalChange,
                      note: ASSET_EDIT_ADJUSTMENT_NOTE,
                    },
                  ]
                : [],
          },
        ],
      });

      // Barcodes are written in this transaction, so a value refused here
      // (another item took it since the check above) rolls the whole edit
      // back, the main image included.
      if (barcodes !== undefined) {
        await updateBarcodes({
          barcodes,
          assetId: id,
          organizationId,
          userId,
          tx,
        });
      }

      // Re-read so the returned `assetLocations` reflects the pivot ops.
      return shouldUpdatePlacement
        ? tx.asset.findUniqueOrThrow({
            // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: by-id re-read of the row this transaction just updated
            where: { id, organizationId },
            include: {
              assetLocations: { include: { location: true } },
              tags: true,
              category: true,
              organization: true,
              assetModel: { select: { id: true, name: true } },
            },
          })
        : updated;
    });

    /**
     * Per-asset preferred-barcode override.
     * Membership of `targetPreferred` was already proven by the pre-flight
     * guard above (either against the submitted `barcodes` array or against
     * the current DB set), so this block is now purely the write + audit.
     */
    if (preferredBarcodeId !== undefined) {
      const previousPreferred = assetBeforeUpdate?.preferredBarcodeId ?? null;

      // Did THIS request's `updateBarcodes` call delete the previously-
      // preferred barcode? True only when (a) a previously-preferred
      // barcode existed AND (b) the patch submitted a `barcodes` array
      // that no longer contains it (so updateBarcodes deleted it and the
      // FK `onDelete: SetNull` cascade nulled `preferredBarcodeId`).
      // This is the "explicit clear-by-this-request" signal we need to
      // distinguish "we caused the cascade" from "someone else moved
      // preferredBarcodeId concurrently".
      const weDeletedPreferredViaCascade =
        previousPreferred !== null &&
        barcodes !== undefined &&
        !barcodes.some(
          (bc) => typeof bc.id === "string" && bc.id === previousPreferred
        );

      // Wrap the read + update + audit in one transaction so the *write*
      // decision is based on the committed current state (defeats
      // concurrent-external-write TOCTOU). The *audit* fires only when
      // THIS request actually caused the change — either via the explicit
      // write below, or via the cascade-delete branch above. We must NOT
      // audit when the value simply differs between the pre-request
      // snapshot and the in-tx read because of a concurrent external
      // write — that would misattribute someone else's change to this actor.
      const wroteOrAudited = await db.$transaction(async (tx) => {
        const current = await tx.asset.findUniqueOrThrow({
          // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: by-id read after assertAssetsAreNotArchived already refused archived assets
          where: { id, organizationId },
          select: { preferredBarcodeId: true },
        });
        const currentPreferred = current.preferredBarcodeId ?? null;

        const needsWrite = currentPreferred !== targetPreferred;
        if (needsWrite) {
          await tx.asset.update({
            where: { id, organizationId },
            data: { preferredBarcodeId: targetPreferred },
          });
        }

        // Audit when THIS request caused the row change. Two attribution
        // paths:
        //   1. We performed the explicit DB write (target differed from
        //      the in-tx current state).
        //   2. The cascade-delete from THIS request's `updateBarcodes`
        //      nulled the row AND the user's target is null too (the
        //      cascade fulfilled the user's "clear my override" intent
        //      silently; we still want an audit row).
        // Concurrent external writes can't satisfy either condition.
        const auditAttributableToUs =
          needsWrite ||
          (weDeletedPreferredViaCascade &&
            targetPreferred === null &&
            currentPreferred === null);

        if (auditAttributableToUs && previousPreferred !== targetPreferred) {
          // Structured event per `.claude/rules/use-record-event.md`.
          await recordEvent(
            {
              organizationId,
              actorUserId: userId,
              action: "ASSET_PREFERRED_BARCODE_CHANGED",
              entityType: "ASSET",
              entityId: id,
              assetId: id,
              field: "preferredBarcodeId",
              fromValue: previousPreferred,
              toValue: targetPreferred,
            },
            tx
          );
          return true;
        }

        return false;
      });

      if (wroteOrAudited) {
        // Sync the in-memory `asset` object so the returned shape reflects
        // the post-update state — callers that destructure
        // `preferredBarcodeId` (e.g., to drive an immediate cache
        // invalidation) would otherwise see the stale value from the
        // earlier `db.asset.update` snapshot.
        asset.preferredBarcodeId = targetPreferred;
      }
    }

    if (placementRehome) {
      await createCustodyRehomeNote({
        result: placementRehome,
        asset: {
          id,
          type: asset.type,
          unitOfMeasure: asset.unitOfMeasure,
        },
        userId,
        organizationId,
      });
    }

    /** If the location id was passed, we create a note for the move */
    if (isChangingLocation) {
      /**
       * Create a note for the move
       * Here we actually need to query the locations so we can print their names
       * */

      /**
       * The edit is already saved, so a failed lookup or write here is
       * logged and never turns the saved edit into an error response.
       */
      try {
        const user = await loadUserForNotes();

        // why: cross-org safety for the location IDs is enforced *before* the
        // write: `newLocationId` is hard-validated at the org-scoped findFirst
        // guard above (it throws 404 before connecting), and `currentLocationId`
        // only drives a `disconnect` (value unused by Prisma) plus the
        // org-scoped name lookups below (a foreign id resolves to null, never
        // leaks). The edit is already committed here, so this block must never
        // throw an org check of its own.
        const currentLocation = currentLocationId
          ? await db.location.findFirst({
              where: {
                id: currentLocationId,
                organizationId,
              },
            })
          : null;

        const newLocation = newLocationId
          ? await db.location.findFirst({
              where: {
                id: newLocationId,
                organizationId,
              },
            })
          : null;

        await createLocationChangeNote({
          currentLocation,
          newLocation,
          firstName: user.firstName || "",
          lastName: user.lastName || "",
          displayName: user.displayName,
          assetId: asset.id,
          userId,
          organizationId,
          isRemoving: newLocationId === null,
          // Qty-tracked: name the units placed / moved / removed at this
          // location (sourced from the affected pivot row). INDIVIDUAL keeps
          // the original phrasing via `formatUnitCount`.
          type: asset.type,
          unitOfMeasure: asset.unitOfMeasure,
          quantity: locationChangeQuantity,
        });

        // Activity event for the asset-level location change.
        await recordEvent({
          organizationId,
          actorUserId: userId,
          action: "ASSET_LOCATION_CHANGED",
          entityType: "ASSET",
          entityId: asset.id,
          assetId: asset.id,
          locationId: newLocation?.id ?? undefined,
          field: "locationId",
          fromValue: currentLocation?.id ?? null,
          toValue: newLocation?.id ?? null,
          // Qty-tracked: per-row AssetLocation.quantity affected. No-op for
          // INDIVIDUAL.
          meta: assetQtyMeta(asset, locationChangeQuantity),
        });
      } catch (cause) {
        Logger.error(
          new ShelfError({
            cause,
            message: "Failed to record the location change note and event",
            additionalData: {
              assetId: asset.id,
              newLocationId,
              currentLocationId,
            },
            label,
          })
        );
      }
    }

    if (shouldUpdatePlacement) {
      /**
       * The rewrite collapses every manual placement into at most one, so the
       * location log reads each location's amount before and after, the same
       * way the mobile route does. This covers a move, a cleared location and
       * a new quantity at the same location. The edit is already saved, so a
       * failure here is logged and never fails the request.
       */
      try {
        if (newLocationId && !writtenPlacement) {
          throw new ShelfError({
            cause: null,
            message:
              "A placement was written without its location, so the location activity log was skipped",
            additionalData: { assetId: asset.id, newLocationId },
            label,
          });
        }
        const user = await loadUserForNotes();
        await createAssetLocationMoveNotes({
          moves: placementChangeMoves({
            asset: {
              id: asset.id,
              title: asset.title,
              type: asset.type,
              unitOfMeasure: asset.unitOfMeasure,
            },
            before: manualPlacementsBefore,
            after: writtenPlacement ? [writtenPlacement] : [],
          }),
          actor: { ...user, id: userId },
        });
      } catch (cause) {
        Logger.error(
          cause instanceof ShelfError
            ? cause
            : new ShelfError({
                cause,
                message: "Failed to write the location activity log",
                additionalData: { assetId: asset.id },
                label,
              })
        );
      }
    }

    if (assetBeforeUpdate && trackedFieldUpdates) {
      await Promise.all([
        createAssetNameChangeNote({
          assetId: asset.id,
          organizationId,
          userId,
          previousName: assetBeforeUpdate.title,
          newName: title,
          loadUserForNotes,
        }),
        createAssetDescriptionChangeNote({
          assetId: asset.id,
          organizationId,
          userId,
          previousDescription: assetBeforeUpdate.description,
          newDescription: description,
          loadUserForNotes,
        }),
        createAssetModelChangeNote({
          assetId: asset.id,
          organizationId,
          userId,
          previousModel: assetBeforeUpdate.assetModel,
          newModel: asset.assetModel,
          loadUserForNotes,
        }),
        createAssetCategoryChangeNote({
          assetId: asset.id,
          organizationId,
          userId,
          previousCategory: assetBeforeUpdate.category,
          newCategory: asset.category
            ? {
                id: asset.category.id,
                name: asset.category.name ?? "Unnamed category",
                color: asset.category.color ?? "#575757",
              }
            : null,
          loadUserForNotes,
        }),
        createAssetValuationChangeNote({
          assetId: asset.id,
          organizationId,
          userId,
          previousValuation: assetBeforeUpdate.valuation,
          newValuation: asset.valuation,
          currency: assetBeforeUpdate.organization.currency,
          locale: getLocale(request),
          loadUserForNotes,
        }),
        createAssetQuantityChangeNote({
          assetId: asset.id,
          organizationId,
          userId,
          previousQuantity: assetBeforeUpdate.quantity,
          newQuantity: quantity,
          previousMinQuantity: assetBeforeUpdate.minQuantity,
          newMinQuantity: minQuantity,
          previousConsumptionType: assetBeforeUpdate.consumptionType,
          newConsumptionType: consumptionType,
          previousUnitOfMeasure: assetBeforeUpdate.unitOfMeasure,
          newUnitOfMeasure: unitOfMeasure,
          loadUserForNotes,
        }),
      ]);

      // Activity events — one per logical field that actually changed.
      // See `.claude/rules/record-event-payload-shapes.md`.
      const fieldChangeEvents: Parameters<typeof recordEvents>[0] = [];
      if (
        typeof title !== "undefined" &&
        assetBeforeUpdate.title !== asset.title
      ) {
        fieldChangeEvents.push({
          organizationId,
          actorUserId: userId,
          action: "ASSET_NAME_CHANGED",
          entityType: "ASSET",
          entityId: asset.id,
          assetId: asset.id,
          field: "title",
          fromValue: assetBeforeUpdate.title ?? null,
          toValue: asset.title ?? null,
        });
      }
      if (
        typeof description !== "undefined" &&
        (assetBeforeUpdate.description ?? null) !== (asset.description ?? null)
      ) {
        fieldChangeEvents.push({
          organizationId,
          actorUserId: userId,
          action: "ASSET_DESCRIPTION_CHANGED",
          entityType: "ASSET",
          entityId: asset.id,
          assetId: asset.id,
          field: "description",
          fromValue: assetBeforeUpdate.description ?? null,
          toValue: asset.description ?? null,
        });
      }
      if (
        typeof categoryId !== "undefined" &&
        (assetBeforeUpdate.category?.id ?? null) !==
          (asset.category?.id ?? null)
      ) {
        fieldChangeEvents.push({
          organizationId,
          actorUserId: userId,
          action: "ASSET_CATEGORY_CHANGED",
          entityType: "ASSET",
          entityId: asset.id,
          assetId: asset.id,
          field: "categoryId",
          fromValue: assetBeforeUpdate.category?.id ?? null,
          toValue: asset.category?.id ?? null,
        });
      }
      if (
        typeof assetModelId !== "undefined" &&
        (assetBeforeUpdate.assetModel?.id ?? null) !==
          (asset.assetModelId ?? null)
      ) {
        fieldChangeEvents.push({
          organizationId,
          actorUserId: userId,
          action: "ASSET_MODEL_CHANGED",
          entityType: "ASSET",
          entityId: asset.id,
          assetId: asset.id,
          field: "assetModelId",
          fromValue: assetBeforeUpdate.assetModel?.id ?? null,
          toValue: asset.assetModelId ?? null,
        });
      }
      if (
        typeof valuation !== "undefined" &&
        (assetBeforeUpdate.valuation ?? null) !== (asset.valuation ?? null)
      ) {
        fieldChangeEvents.push({
          organizationId,
          actorUserId: userId,
          action: "ASSET_VALUATION_CHANGED",
          entityType: "ASSET",
          entityId: asset.id,
          assetId: asset.id,
          field: "valuation",
          fromValue: assetBeforeUpdate.valuation ?? null,
          toValue: asset.valuation ?? null,
        });
      }
      // Quantity is stock; minQuantity is the reorder threshold. Each emits
      // its own event so reports can aggregate them independently. The stock
      // ConsumptionLog ADJUSTMENT is written in the tx above; minQuantity is a
      // threshold (not stock), so it never writes a ConsumptionLog.
      if (
        typeof quantity !== "undefined" &&
        (assetBeforeUpdate.quantity ?? null) !== (asset.quantity ?? null)
      ) {
        fieldChangeEvents.push({
          organizationId,
          actorUserId: userId,
          action: "ASSET_QUANTITY_CHANGED",
          entityType: "ASSET",
          entityId: asset.id,
          assetId: asset.id,
          field: "quantity",
          fromValue: assetBeforeUpdate.quantity ?? null,
          toValue: asset.quantity ?? null,
        });
      }
      if (
        typeof minQuantity !== "undefined" &&
        (assetBeforeUpdate.minQuantity ?? null) !== (asset.minQuantity ?? null)
      ) {
        fieldChangeEvents.push({
          organizationId,
          actorUserId: userId,
          action: "ASSET_MIN_QUANTITY_CHANGED",
          entityType: "ASSET",
          entityId: asset.id,
          assetId: asset.id,
          field: "minQuantity",
          fromValue: assetBeforeUpdate.minQuantity ?? null,
          toValue: asset.minQuantity ?? null,
        });
      }
      if (fieldChangeEvents.length > 0) {
        await recordEvents(fieldChangeEvents);
      }
    }

    if (isTagUpdate) {
      await createTagChangeNoteIfNeeded({
        assetId: asset.id,
        organizationId,
        userId,
        previousTags,
        currentTags: asset.tags ?? [],
        loadUserForNotes,
      });

      // Activity event for tag changes — compare the before/after tag-id sets.
      const previousTagIds = new Set(previousTags.map((t) => t.id));
      const currentTagIds = new Set((asset.tags ?? []).map((t) => t.id));
      const setsDiffer =
        previousTagIds.size !== currentTagIds.size ||
        [...previousTagIds].some((t) => !currentTagIds.has(t));
      if (setsDiffer) {
        await recordEvent({
          organizationId,
          actorUserId: userId,
          action: "ASSET_TAGS_CHANGED",
          entityType: "ASSET",
          entityId: asset.id,
          assetId: asset.id,
          field: "tags",
          fromValue: [...previousTagIds],
          toValue: [...currentTagIds],
        });
      }
    }

    /** If custom fields were processed, create notes for any changes */
    if (customFieldsValuesFromForm && customFieldsValuesFromForm.length > 0) {
      // Early detection of potential changes to avoid unnecessary DB queries
      const potentialChanges = detectPotentialChanges(
        currentCustomFieldsValuesWithFields,
        customFieldsValuesFromForm
      );

      if (potentialChanges.length > 0) {
        // Fetch required data in parallel only if we have potential changes
        const [user, customFieldsFromForm] = await Promise.all([
          db.user.findFirst({
            where: { id: userId },
            select: { firstName: true, lastName: true, displayName: true },
          }),
          db.customField.findMany({
            where: {
              id: { in: customFieldsValuesFromForm.map((cf) => cf.id) },
              // Org-scope the lookup so form-supplied custom field ids from
              // another tenant cannot be resolved here (cross-org IDOR guard).
              organizationId,
              active: true,
              deletedAt: null,
            },
            select: { id: true, name: true, type: true },
          }),
        ]);

        // Detect actual changes with robust comparison
        const changes = detectCustomFieldChanges(
          currentCustomFieldsValuesWithFields,
          customFieldsValuesFromForm,
          customFieldsFromForm
        );

        // Batch create all notes in parallel if we have changes
        if (changes.length > 0) {
          const notePromises = changes.map((change: CustomFieldChangeInfo) =>
            createCustomFieldChangeNote({
              customFieldName: change.customFieldName,
              previousValue: change.previousValue,
              newValue: change.newValue,
              firstName: user?.firstName || "",
              lastName: user?.lastName || "",
              displayName: user?.displayName,
              assetId: asset.id,
              userId,
              organizationId,
              isFirstTimeSet: change.isFirstTimeSet,
            })
          );

          await Promise.all(notePromises);

          // Activity events — one per custom field that changed.
          await recordEvents(
            changes.map((change: CustomFieldChangeInfo) => ({
              organizationId,
              actorUserId: userId,
              action: "ASSET_CUSTOM_FIELD_CHANGED",
              entityType: "ASSET",
              entityId: asset.id,
              assetId: asset.id,
              field: change.customFieldName,
              fromValue: (change.previousValue ?? null) as any,
              toValue: (change.newValue ?? null) as any,
              meta: { isFirstTimeSet: change.isFirstTimeSet },
            }))
          );
        }
      }
    }

    /**
     * Low-stock check — on any QUANTITY change OR any MIN-QUANTITY (threshold)
     * change to a QUANTITY_TRACKED asset.
     * - A quantity DROP may cross INTO the low-stock band (fire the alert); a
     *   raise (restock via the edit form / CSV update-import) may cross back OUT
     *   (clear the `lowStockNotifiedAt` marker + send the "back in stock" notice).
     * - A THRESHOLD change must also run — including CLEARING `minQuantity`.
     *   Otherwise removing a threshold while an asset is low leaves the marker
     *   set, and re-adding a threshold later would let that stale marker suppress
     *   the next genuine alert. The notifier only performs its clear/recovery
     *   transition when it is actually called (it clears a stale marker when the
     *   asset has no threshold).
     * Mirrors the adjust-quantity route (unconditional on add/subtract). Runs
     * OUTSIDE the committed transaction (best-effort — a notification failure
     * must never roll back a successful asset edit). The min-quantity branch
     * relies on `asset.type` (not the hoisted `lockedAssetType`, which is only
     * set when a quantity write took the row lock).
     */
    const isQuantityTrackedAsset =
      lockedAssetType === AssetType.QUANTITY_TRACKED ||
      asset.type === AssetType.QUANTITY_TRACKED;
    const quantityChanged =
      quantity != null &&
      quantityBeforeUpdate != null &&
      quantity !== quantityBeforeUpdate;
    const minQuantityChanged =
      typeof minQuantity !== "undefined" &&
      (assetBeforeUpdate?.minQuantity ?? null) !== (asset.minQuantity ?? null);
    if (isQuantityTrackedAsset && (quantityChanged || minQuantityChanged)) {
      try {
        await checkAndNotifyLowStock({ assetId: id, userId, organizationId });
      } catch (lowStockError) {
        Logger.error(
          new ShelfError({
            cause: lowStockError,
            message:
              "Failed to run low-stock check after asset quantity/threshold edit",
            label: "Assets",
            additionalData: { assetId: id, organizationId },
          })
        );
      }
    }

    return asset;
  } catch (cause) {
    // Translate the DB `AssetLocation total ... exceeds Asset.quantity` trigger
    // violation into a friendly 400. updateAsset writes AssetLocation pivot rows
    // in its transaction; a submitted quantity can pass the pre-check yet trip
    // the DEFERRED trigger at COMMIT if a concurrent request lowered
    // Asset.quantity in between. No-ops for every other error. See
    // SHELF-WEBAPP-219 / 21N (race backstop, matching replaceAssetPlacements).
    throwIfAssetQuantityOverAllocation(cause, {
      label: "Assets",
      additionalData: { userId, id, organizationId },
    });

    // A barcode value another item took after the pre-check: name it on the
    // form, now that the transaction has rolled back.
    if (barcodes !== undefined) {
      await explainBarcodeValueConflict(cause, {
        barcodes,
        organizationId,
        assetId: id,
      });
    }

    // If it's already a ShelfError (kit guard, qty validator, org-scope
    // guard, etc.), re-throw as-is so the upstream status / title /
    // message survive. `isLikeShelfError` includes a duck-type fallback
    // so re-mocked / re-imported error classes still match. Only unknown
    // errors get wrapped as a 500-ish unique-constraint guess.
    if (isLikeShelfError(cause)) {
      throw cause;
    }

    const archivedMidWrite = await archivedMidWriteError(
      cause,
      { id, organizationId },
      { userId, id, organizationId }
    );
    if (archivedMidWrite) {
      throw archivedMidWrite;
    }

    throw maybeUniqueConstraintViolation(cause, "Asset", {
      additionalData: { userId, id, organizationId },
    });
  }
}

/**
 * Refuses a single asset delete unless the user typed its title, as the delete
 * dialog asks. An asset that is already gone passes, so the delete itself
 * reports it.
 *
 * @param params.id - The asset to delete
 * @param params.organizationId - The caller's organization
 * @param params.confirmation - What the user typed in the dialog
 * @throws {ShelfError} 400 when the confirmation does not match
 */
export async function assertAssetDeleteConfirmed({
  id,
  organizationId,
  confirmation,
}: {
  id: string;
  organizationId: string;
  confirmation: string | null | undefined;
}) {
  await assertDeleteConfirmedFor({
    confirmation,
    findName: () =>
      db.asset
        .findFirst({
          // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: an archived asset can be deleted too, and needs the same typed confirm
          where: { id, organizationId },
          select: { title: true },
        })
        .then((asset) => asset?.title ?? null),
    label,
  });
}

/**
 * Maps a write that lost its row to an archive into the archived conflict.
 *
 * Single-asset writes carry `archivedAt: null` in their WHERE, so an archive
 * that commits after the caller's pre-check makes the row vanish from the
 * predicate and Prisma raises P2025. A P2025 can also mean something else
 * (a nested relation the write could not find), so the asset is re-read and
 * the conflict reported only when it really is archived now. Shared so every
 * such write tells the user the same thing (issue #382).
 *
 * @param cause - The error the write threw
 * @param asset - The asset the write targeted
 * @param additionalData - Context for logs
 * @returns The archived ShelfError when the asset is archived, or `null` to
 *   let the caller handle `cause` as it would have
 */
async function archivedMidWriteError(
  cause: unknown,
  asset: { id: string; organizationId: string },
  additionalData: AdditionalData
): Promise<ShelfError | null> {
  if (!isNotFoundError(cause)) {
    return null;
  }

  // A read of the archive state itself, so it must reach archived rows.
  const current = await db.asset.findFirst({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: reads the archive state itself, so it must reach archived rows
    where: { id: asset.id, organizationId: asset.organizationId },
    select: { archivedAt: true },
  });
  if (!current?.archivedAt) {
    return null;
  }

  return new ShelfError({
    // why: cause deliberately null — ShelfError and makeShelfError turn any
    // P2025 in the cause chain into a 404, which would report this conflict as
    // "not found" instead of the 400 below.
    cause: null,
    title: "Asset is archived",
    message:
      "This asset was archived while you were editing it. Reinstate it to make changes.",
    additionalData,
    label: "Assets",
    status: 400,
    shouldBeCaptured: false,
  });
}

export async function deleteAsset({
  id,
  organizationId,
  actorUserId,
}: Pick<Asset, "id"> & {
  organizationId: Organization["id"];
  /** Optional — caller-supplied userId for the activity event actor. */
  actorUserId?: string;
}) {
  try {
    // Use transaction to ensure delete and activity event are atomic
    const deletedAsset = await db.$transaction(async (tx) => {
      const deleted = await tx.asset.delete({
        where: { id, organizationId },
        select: {
          reminders: {
            select: {
              alertDateTime: true,
              activeSchedulerReference: true,
              // why: cancelAssetReminderScheduler skips its already-fired
              // early-return for recurring rows (they can hold a queued job
              // while alertDateTime is briefly past)
              recurrenceUnit: true,
              recurrenceInterval: true,
            },
          },
        },
      });

      // Activity event must be inside transaction for atomicity
      await recordEvent(
        {
          organizationId,
          actorUserId: actorUserId ?? null,
          action: "ASSET_DELETED",
          entityType: "ASSET",
          entityId: id,
          assetId: id,
        },
        tx
      );

      return deleted;
    });

    // Not awaited: it reads storage and the workspace's assets, never rejects.
    void removeImageFilesOfDeletedAssets({ assetIds: [id], organizationId });

    // Cancel reminders outside transaction (cleanup operation, not critical for atomicity)
    await Promise.all(deletedAsset.reminders.map(cancelAssetReminderScheduler));
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while deleting asset",
      additionalData: { id, organizationId },
      label,
    });
  }
}

/**
 * The note link naming who archived or reinstated, or "System" without one.
 *
 * Read once, before the archive or reinstate transaction opens, and handed to
 * the note writers: `getUserByID` reads through the global client, so calling
 * it inside the transaction would hold the transaction's connection idle while
 * a second one answers.
 *
 * @param actorUserId - Who did it, when a user did
 * @returns A Markdoc user link, or `**System**`
 */
async function resolveArchiveActorLink(actorUserId?: string): Promise<string> {
  if (!actorUserId) return "**System**";
  const actor = await getUserByID(actorUserId, {
    select: { id: true, ...USER_NAME_SELECT } satisfies Prisma.UserSelect,
  });
  return wrapUserLinkForNote({ ...actor, id: actor.id });
}

/**
 * The Activity-tab note for an archive or a reinstate, one per asset.
 *
 * The ASSET_ARCHIVED / ASSET_UNARCHIVED events feed reports; the note is what a
 * person reads on the asset's Activity tab to learn who archived it and when.
 * Written through the caller's transaction so the note commits with the state
 * change, and is rolled back with it (e.g. by an unconfirmed model shortfall).
 *
 * @param tx - The archive or reinstate transaction
 * @param args.assetIds - The assets this call actually changed
 * @param args.actorUserId - Who did it, stored as the note's author
 * @param args.actorLink - That user's note link, from {@link resolveArchiveActorLink}
 * @param args.verb - "archived" or "reinstated"
 */
async function writeArchiveStateNotes(
  tx: {
    note: {
      createMany: (args: {
        data: Prisma.NoteUncheckedCreateInput[];
      }) => Promise<{ count: number }>;
    };
  },
  {
    assetIds,
    actorUserId,
    actorLink,
    verb,
  }: {
    assetIds: string[];
    actorUserId?: string;
    actorLink: string;
    verb: "archived" | "reinstated";
  }
): Promise<void> {
  if (assetIds.length === 0) return;

  await tx.note.createMany({
    data: assetIds.map((assetId) => ({
      content: `${actorLink} ${verb} the asset.`,
      type: "UPDATE" as const,
      userId: actorUserId ?? null,
      assetId,
    })),
  });
}

/**
 * The draft bookings that hold any of the given assets.
 *
 * Archiving is allowed while an asset sits in a DRAFT booking (a draft has
 * promised nothing), but that draft is then refused at Reserve until the asset
 * is removed or reinstated. The archive success message names them so the
 * archiver knows, instead of the draft's owner finding out at Reserve.
 *
 * Runs inside the archive transaction, so a failed lookup rolls the archive
 * back rather than reporting an error for an archive that committed.
 *
 * @param tx - The archive transaction
 * @param args.assetIds - The assets just archived
 * @param args.organizationId - The caller's workspace
 * @returns Each draft once, by name
 */
async function findDraftBookingsHoldingAssets(
  tx: { booking: Pick<typeof db.booking, "findMany"> },
  {
    assetIds,
    organizationId,
  }: {
    assetIds: string[];
    organizationId: string;
  }
): Promise<Array<{ id: string; name: string }>> {
  if (assetIds.length === 0) return [];
  return tx.booking.findMany({
    where: {
      organizationId,
      status: BookingStatus.DRAFT,
      bookingAssets: { some: { assetId: { in: assetIds } } },
    },
    select: { id: true, name: true },
    orderBy: { createdAt: "asc" },
  });
}

/**
 * Booking states that stop an asset from being archived: the booking has
 * committed to the asset (RESERVED) or the asset is out on it (ONGOING,
 * OVERDUE). The AVAILABLE status check does not cover RESERVED, because an
 * asset in a reserved booking still reads AVAILABLE.
 *
 * DRAFT is not here: a draft has promised nothing yet. An archived asset left
 * in a draft is refused when the draft is reserved or checked out, so the
 * booking cannot take it out of the archive.
 *
 * Used by {@link archiveAsset} / {@link bulkArchiveAssets} (issue #382).
 */
const ARCHIVE_BLOCKING_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.RESERVED,
  BookingStatus.ONGOING,
  BookingStatus.OVERDUE,
];

/**
 * Refuses an archive that would leave a model reservation short, unless the
 * user has confirmed it (issue #382).
 *
 * Runs inside the archive transaction AFTER the archive write, so the pool it
 * measures already excludes the assets being archived; throwing rolls the
 * archive back. The 409 carries the warning text from
 * `formatModelShortfallMessage`, which the UI recognises and turns into an
 * "Archive anyway" prompt rather than a plain failure.
 *
 * @param args.assetModelIds - Models of the assets just archived
 * @param args.organizationId - The caller's workspace
 * @param args.confirmed - The user already chose to archive anyway
 * @param args.tx - The archive transaction
 * @returns The bookings left short once confirmed (empty when none are), so
 *   the caller can tell their owners on the booking itself
 * @throws {ShelfError} 409 naming every booking left short, when unconfirmed
 */
async function assertNoModelShortfallUnlessConfirmed({
  assetModelIds,
  organizationId,
  confirmed,
  tx,
}: {
  assetModelIds: string[];
  organizationId: string;
  confirmed: boolean;
  tx: Parameters<typeof findModelReservationsShortAfterArchive>[0]["tx"];
}): Promise<ModelReservationShortfall[]> {
  if (assetModelIds.length === 0) return [];

  const shortfalls = await findModelReservationsShortAfterArchive({
    assetModelIds,
    organizationId,
    tx,
  });
  if (shortfalls.length === 0 || confirmed) return shortfalls;

  throw new ShelfError({
    cause: null,
    title: "Model reservations affected",
    message: formatModelShortfallMessage(shortfalls),
    additionalData: { organizationId, shortfalls },
    label,
    status: 409,
    shouldBeCaptured: false,
  });
}

/** The rows an archive locked before its asset lock. */
type ArchiveLockSet = {
  /** Bookings an "Archive anyway" may note. Empty for an unconfirmed archive. */
  bookingIds: ReadonlySet<string>;
  /** Models of the assets being archived, as read before the locks. */
  modelIds: ReadonlySet<string>;
};

/**
 * Takes the locks an archive needs before its asset lock, in the lock order
 * of `booking/out-of-service-guard.server.ts`: bookings (tier 1), then the
 * archived assets' models (tier 3). The caller then locks the assets (tier 4).
 *
 * - **Bookings.** Writing a booking note takes a key-share lock on its booking
 *   row (the foreign key check), and a booking start locks its booking and
 *   then its assets. So an "Archive anyway" first locks every booking holding
 *   an open reservation with units still owed on one of the models, the same
 *   reservations {@link findModelReservationsShortAfterArchive} can name. An
 *   unconfirmed archive writes no note, so it locks none.
 * - **Models.** Archiving takes a unit out of its model's pool, and a model
 *   reservation measures that pool under the model lock. Holding the lock
 *   while the shortfall is measured means a reservation either commits first,
 *   and the shortfall sees it, or waits and then measures the pool without
 *   the archived units. Without it both can commit over a pool too small for
 *   them, with no shortfall named. Taken with
 *   {@link lockAssetModelPoolsForShrink}, which skips a model already deleted
 *   and does not block linking an asset to the model.
 *
 * Every read here runs before any lock, on every attempt, so a model changed
 * since an earlier attempt is read afresh. The caller re-reads the models
 * under the asset lock ({@link assertArchiveModelsLocked}) and checks the
 * bookings the shortfall names (`assertBookingsLockedFirst`).
 *
 * @param tx - The archive transaction, before its asset lock
 * @param args.assetIds - The assets being archived
 * @param args.organizationId - The caller's workspace
 * @param args.confirmed - The user chose to archive anyway
 * @returns The bookings and models locked
 */
async function lockArchiveBookingsAndModels(
  tx: Pick<ExtendedPrismaClient, "$queryRaw" | "asset" | "bookingModelRequest">,
  {
    assetIds,
    organizationId,
    confirmed,
  }: { assetIds: string[]; organizationId: string; confirmed: boolean }
): Promise<ArchiveLockSet> {
  if (assetIds.length === 0) {
    return { bookingIds: new Set(), modelIds: new Set() };
  }
  const assets = await tx.asset.findMany({
    where: { id: { in: assetIds }, organizationId, archivedAt: null },
    select: { assetModelId: true },
  });
  const assetModelIds = [
    ...new Set(assets.flatMap((a) => (a.assetModelId ? [a.assetModelId] : []))),
  ];
  if (assetModelIds.length === 0) {
    return { bookingIds: new Set(), modelIds: new Set() };
  }

  const bookingIds = confirmed
    ? await lockBookingsWithOwedReservations(tx, {
        assetModelIds,
        organizationId,
      })
    : new Set<string>();
  // Only the models that still exist: a model deleted since the read leaves
  // its assets with none, as the re-read under the asset lock will show.
  const modelIds = await lockAssetModelPoolsForShrink(
    tx,
    assetModelIds,
    organizationId
  );
  return { bookingIds, modelIds };
}

/**
 * Refuses to measure a shortfall on a model the archive did not lock first:
 * the asset moved to it after the models were read. Locking it now would take
 * a model after the asset lock, so the transaction runs again through
 * `lockOrderedTransaction` and the new read locks it too. Called under the
 * asset lock, before the shortfall is measured; the bookings the shortfall
 * names are checked the same way with `assertBookingsLockedFirst`.
 *
 * @param locks - What {@link lockArchiveBookingsAndModels} locked
 * @param modelIds - The archived assets' models, read under the asset lock
 * @throws {LockSetChangedError} When a model was not locked first
 */
function assertArchiveModelsLocked(
  locks: ArchiveLockSet,
  modelIds: string[]
): void {
  if (modelIds.some((modelId) => !locks.modelIds.has(modelId))) {
    throw new LockSetChangedError();
  }
}

/**
 * Locks every booking holding an open reservation with units still owed on
 * one of `assetModelIds`.
 *
 * @param tx - The archive transaction, before its model and asset locks
 * @param args.assetModelIds - The archived assets' models
 * @param args.organizationId - The caller's workspace
 * @returns The bookings locked
 */
async function lockBookingsWithOwedReservations(
  tx: Pick<ExtendedPrismaClient, "$queryRaw" | "bookingModelRequest">,
  {
    assetModelIds,
    organizationId,
  }: { assetModelIds: string[]; organizationId: string }
): Promise<Set<string>> {
  const requests = await tx.bookingModelRequest.findMany({
    where: {
      assetModelId: { in: assetModelIds },
      fulfilledAt: null,
      booking: {
        organizationId,
        status: { in: [...MODEL_SHORTFALL_BOOKING_STATUSES] },
      },
    },
    select: { bookingId: true, quantity: true, fulfilledQuantity: true },
  });
  const locked = await lockBookingsForUpdate(tx, {
    bookingIds: requests
      .filter((request) => request.quantity - request.fulfilledQuantity > 0)
      .map((request) => request.bookingId),
    organizationId,
  });
  return new Set(locked.keys());
}

/**
 * Tells each booking an "Archive anyway" left short, on the booking itself.
 *
 * The booking's owner is often not the admin who archived, and the booking
 * page only shows the shortfall while someone looks at it. A note in the
 * booking's activity names who archived what and what the booking now lacks.
 * Written through the archive transaction, so it commits with the archive.
 *
 * @param tx - The archive transaction
 * @param args.shortfalls - Bookings left short (from the confirmed archive)
 * @param args.archivedTitles - Titles of the assets this call archived
 * @param args.actorLink - Who archived, from {@link resolveArchiveActorLink}
 * @param args.organizationId - The caller's workspace
 */
async function noteModelShortfallsOnBookings(
  tx: Parameters<typeof createSystemBookingNotes>[1],
  {
    shortfalls,
    archivedTitles,
    actorLink,
    organizationId,
  }: {
    shortfalls: ModelReservationShortfall[];
    archivedTitles: string[];
    actorLink: string;
    organizationId: string;
  }
): Promise<void> {
  if (shortfalls.length === 0) return;

  const what =
    archivedTitles.length === 1
      ? wrapNameForNote(archivedTitles[0])
      : `${archivedTitles.length} assets`;

  await createSystemBookingNotes(
    {
      notes: shortfalls.map((shortfall) => ({
        bookingId: shortfall.bookingId,
        content: `${actorLink} archived ${what}. This booking's reservation of ${wrapNameForNote(
          shortfall.modelName
        )} is now ${shortfall.short} ${
          shortfall.short === 1 ? "unit" : "units"
        } short for its dates. Reduce it to what can be assigned.`,
      })),
      organizationId,
    },
    tx
  );
}

/**
 * Archives a single asset (soft "out of view").
 *
 * Archiving is orthogonal to `status`: it sets `archivedAt` so the asset drops
 * out of default lists and can no longer be booked or assigned custody, while
 * its live `status`, history and SAM-ID stay intact. It is fully reversible via
 * {@link unarchiveAsset}.
 *
 * Guards (mirroring the agreed conditions in issue #382):
 * - 404 if the asset doesn't exist in the caller's workspace.
 * - 409 if it is already archived.
 * - 400 for QUANTITY_TRACKED assets. Their `status` reads AVAILABLE even when
 *   some units are out, so the status guard below can't be trusted for them,
 *   and consumable-archiving semantics (stock across locations, consumption
 *   history) are an open product decision. v1 archives INDIVIDUAL assets only.
 * - 400 if the asset is IN_CUSTODY or CHECKED_OUT (actively held).
 * - 409 when the archive leaves a model reservation short and the user has not
 *   confirmed it ({@link assertNoModelShortfallUnlessConfirmed}).
 *
 * The write is an atomic `updateMany` whose WHERE re-asserts every precondition,
 * so a concurrent checkout/custody-assign cannot race an active asset into the
 * archive.
 *
 * @param args.id - The asset to archive.
 * @param args.organizationId - The caller's workspace (org-scopes the write).
 * @param args.actorUserId - Optional user the ASSET_ARCHIVED event is attributed to.
 * @param args.confirmModelShortfall - The user chose to archive anyway.
 * @returns The archived asset id, the archive timestamp, and the draft
 *   bookings that still hold it (they can't be reserved until it is removed).
 * @throws {ShelfError} On a failed guard or a database error.
 */
export async function archiveAsset({
  id,
  organizationId,
  actorUserId,
  confirmModelShortfall = false,
}: Pick<Asset, "id"> & {
  organizationId: Organization["id"];
  /** Optional — caller-supplied userId for the activity event actor. */
  actorUserId?: string;
  /**
   * The user has seen the model-reservation warning and archives anyway. See
   * {@link assertNoModelShortfallUnlessConfirmed}.
   */
  confirmModelShortfall?: boolean;
}) {
  try {
    const asset = await db.asset.findFirst({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: archive service reads archivedAt to answer 409 already archived
      where: { id, organizationId },
      select: {
        id: true,
        title: true,
        type: true,
        status: true,
        archivedAt: true,
      },
    });

    if (!asset) {
      throw new ShelfError({
        cause: null,
        title: "Asset not found",
        message:
          "This asset does not exist or does not belong to your workspace.",
        status: 404,
        label,
        shouldBeCaptured: false,
      });
    }

    if (asset.archivedAt) {
      throw new ShelfError({
        cause: null,
        title: "Already archived",
        message: "This asset is already archived.",
        status: 409,
        label,
        shouldBeCaptured: false,
      });
    }

    if (asset.type !== AssetType.INDIVIDUAL) {
      throw new ShelfError({
        cause: null,
        title: "Can't archive this asset",
        message:
          "Only individual assets can be archived. Quantity-tracked assets aren't supported yet.",
        status: 400,
        label,
        shouldBeCaptured: false,
      });
    }

    if (asset.status !== AssetStatus.AVAILABLE) {
      throw new ShelfError({
        cause: null,
        title: "Can't archive this asset",
        message:
          "Assets that are checked out or in custody can't be archived. Check the asset back in first, then archive it.",
        status: 400,
        label,
        shouldBeCaptured: false,
      });
    }

    const activeBookingCount = await db.bookingAsset.count({
      where: {
        assetId: id,
        booking: { status: { in: ARCHIVE_BLOCKING_BOOKING_STATUSES } },
      },
    });

    if (activeBookingCount > 0) {
      throw new ShelfError({
        cause: null,
        title: "Can't archive this asset",
        message:
          "This asset is in a reserved or checked-out booking. Remove it from that booking, then archive it.",
        status: 400,
        label,
        shouldBeCaptured: false,
      });
    }

    const archivedAt = new Date();
    const actorLink = await resolveArchiveActorLink(actorUserId);

    const draftBookings = await lockOrderedTransaction(async (tx) => {
      const locks = await lockArchiveBookingsAndModels(tx, {
        assetIds: [id],
        organizationId,
        confirmed: confirmModelShortfall,
      });
      // Serialize against concurrent booking writes. The booking services take
      // this same lock before their archived check, so an archive and a
      // booking-add can no longer both pass their own read and then commit.
      await lockAssetsForArchiveGuard(tx, [id], organizationId);

      // Atomic guard: the WHERE re-asserts every precondition so a concurrent
      // checkout/custody-assign can't slip an active asset into the archive.
      const { count } = await tx.asset.updateMany({
        where: {
          id,
          organizationId,
          type: AssetType.INDIVIDUAL,
          status: AssetStatus.AVAILABLE,
          archivedAt: null,
          // The booking check above is a read, so a booking created between it
          // and this write would slip through. Re-asserting it here makes the
          // WHERE the authoritative guard: a raced booking lands in the
          // count === 0 branch instead of archiving a booked asset.
          bookingAssets: {
            none: {
              booking: { status: { in: ARCHIVE_BLOCKING_BOOKING_STATUSES } },
            },
          },
        },
        data: { archivedAt },
      });

      if (count === 0) {
        throw new ShelfError({
          cause: null,
          title: "Can't archive this asset",
          message:
            "The asset's status changed before it could be archived. Please refresh and try again.",
          status: 409,
          label,
          shouldBeCaptured: false,
        });
      }

      // The model as it stands under the asset lock, which the shortfall
      // measures and the model and booking locks above must cover.
      const archived = await tx.asset.findFirst({
        where: { id, organizationId, archivedAt },
        select: { assetModelId: true },
      });
      const archivedModelIds = archived?.assetModelId
        ? [archived.assetModelId]
        : [];
      assertArchiveModelsLocked(locks, archivedModelIds);
      const shortfalls = await assertNoModelShortfallUnlessConfirmed({
        assetModelIds: archivedModelIds,
        organizationId,
        confirmed: confirmModelShortfall,
        tx,
      });
      assertBookingsLockedFirst(
        shortfalls.map((s) => s.bookingId),
        locks.bookingIds
      );
      await noteModelShortfallsOnBookings(tx, {
        shortfalls,
        archivedTitles: [asset.title],
        actorLink,
        organizationId,
      });

      // Activity event inside the tx for atomicity (wires the dormant action).
      await recordEvent(
        {
          organizationId,
          actorUserId: actorUserId ?? null,
          action: "ASSET_ARCHIVED",
          entityType: "ASSET",
          entityId: id,
          assetId: id,
        },
        tx
      );

      await writeArchiveStateNotes(tx, {
        assetIds: [id],
        actorUserId,
        actorLink,
        verb: "archived",
      });

      return findDraftBookingsHoldingAssets(tx, {
        assetIds: [id],
        organizationId,
      });
    });

    return { id, archivedAt, draftBookings };
  } catch (cause) {
    if (isLikeShelfError(cause)) {
      throw cause;
    }
    throw new ShelfError({
      cause,
      message: "Something went wrong while archiving the asset.",
      additionalData: { id, organizationId },
      label,
    });
  }
}

/**
 * Reinstating is refused while the asset's kit is in use (issue #382).
 *
 * An archived kit member is left out when its kit goes into custody or out on
 * a booking, so it holds no kit custody row and sits on none of the kit's
 * bookings. Reinstating it then would leave an active member that its own
 * in-use kit does not account for. Mirrors `archiveAsset`, which refuses while
 * the asset is in use: release or check in the kit first.
 */
const NOT_IN_AN_IN_USE_KIT = {
  assetKits: { none: { kit: { status: { not: KitStatus.AVAILABLE } } } },
} satisfies Prisma.AssetWhereInput;

/**
 * Reinstates (un-archives) a single asset, clearing `archivedAt`.
 *
 * Because archiving is only allowed from the AVAILABLE state, the asset's
 * `status` is never changed, so reinstating simply makes it visible again
 * with no status restoration needed. It is bookable and custody-able again
 * unless it is out of service, which reinstating leaves as it was.
 *
 * @param args.id - The asset to reinstate.
 * @param args.organizationId - The caller's workspace (org-scopes the write).
 * @param args.actorUserId - Optional user the ASSET_UNARCHIVED event and note are attributed to.
 * @returns The reinstated asset id, whether it is marked available to book,
 *   and `outOfServiceAt` as the reinstate left it: reinstating leaves an
 *   out-of-service asset out of service, and the caller's message says so.
 * @throws {ShelfError} If the asset is missing, not archived, or on a DB error.
 */
export async function unarchiveAsset({
  id,
  organizationId,
  actorUserId,
}: Pick<Asset, "id"> & {
  organizationId: Organization["id"];
  /** Optional — caller-supplied userId for the activity event actor. */
  actorUserId?: string;
}) {
  try {
    const asset = await db.asset.findFirst({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: reinstate service must find archived assets and 409 on active ones
      where: { id, organizationId },
      select: {
        id: true,
        archivedAt: true,
        // Archiving leaves this untouched, so the reinstate message can say
        // whether the asset is bookable again.
        availableToBook: true,
        assetKits: { select: { kit: { select: { status: true } } } },
      },
    });

    if (!asset) {
      throw new ShelfError({
        cause: null,
        title: "Asset not found",
        message:
          "This asset does not exist or does not belong to your workspace.",
        status: 404,
        label,
        shouldBeCaptured: false,
      });
    }

    if (!asset.archivedAt) {
      throw new ShelfError({
        cause: null,
        title: "Not archived",
        message: "This asset is not archived.",
        status: 409,
        label,
        shouldBeCaptured: false,
      });
    }

    if (asset.assetKits.some((ak) => ak.kit.status !== KitStatus.AVAILABLE)) {
      throw new ShelfError({
        cause: null,
        title: "Kit in use",
        message: KIT_IN_USE_REINSTATE_REASON,
        status: 400,
        label,
        shouldBeCaptured: false,
      });
    }

    const actorLink = await resolveArchiveActorLink(actorUserId);

    const reinstated = await db.$transaction(async (tx) => {
      // The kit check above is a read; the WHERE re-asserts it, so a kit that
      // goes into use in between still blocks the reinstate. The row comes
      // back as written, so the message reads the out-of-service state the
      // reinstate left, not the one read before it.
      const [row] = await tx.asset.updateManyAndReturn({
        where: {
          id,
          organizationId,
          archivedAt: { not: null },
          ...NOT_IN_AN_IN_USE_KIT,
        },
        data: { archivedAt: null },
        select: { outOfServiceAt: true },
      });

      if (!row) {
        throw new ShelfError({
          cause: null,
          title: "Not reinstated",
          message:
            "This asset could not be reinstated: it is no longer archived, or its kit went into custody or out on a booking. Refresh and try again.",
          status: 409,
          label,
          shouldBeCaptured: false,
        });
      }

      await recordEvent(
        {
          organizationId,
          actorUserId: actorUserId ?? null,
          action: "ASSET_UNARCHIVED",
          entityType: "ASSET",
          entityId: id,
          assetId: id,
        },
        tx
      );

      await writeArchiveStateNotes(tx, {
        assetIds: [id],
        actorUserId,
        actorLink,
        verb: "reinstated",
      });

      return row;
    });

    return {
      id,
      availableToBook: asset.availableToBook,
      outOfServiceAt: reinstated.outOfServiceAt,
    };
  } catch (cause) {
    if (isLikeShelfError(cause)) {
      throw cause;
    }
    throw new ShelfError({
      cause,
      message: "Something went wrong while reinstating the asset.",
      additionalData: { id, organizationId },
      label,
    });
  }
}

/**
 * Bulk-archives assets (works for both simple and advanced index modes, plus
 * "select all" via {@link resolveAssetIdsForBulkOperation}).
 *
 * Only INDIVIDUAL + AVAILABLE + not-already-archived assets are archived; any
 * checked-out, in-custody, quantity-tracked or already-archived selections are
 * silently skipped and reported via `skippedCount` (the same guard as
 * {@link archiveAsset}). Emits one ASSET_ARCHIVED event per asset actually
 * archived (bulk-event parity).
 *
 * @returns Counts of assets archived and skipped, for the success message.
 * @throws {ShelfError} On a database error.
 */
export async function bulkArchiveAssets({
  organizationId,
  assetIds,
  currentSearchParams,
  settings,
  lastAuditDateAccess,
  bookableScope,
  actorUserId,
  timeZone = "UTC",
  confirmModelShortfall = false,
}: {
  organizationId: Asset["organizationId"];
  assetIds: Asset["id"][];
  currentSearchParams?: string | null;
  settings: AssetIndexSettings;
  /**
   * How the caller may use the last audit date, from `lastAuditDateAccessFor`.
   * A select-all `lastAuditDate` filter without `available` access refuses the
   * whole selection.
   */
  lastAuditDateAccess: LastAuditDateAccess;
  /**
   * The caller's list scope, from `resolveBookableListScope`; `null` for a
   * member who sees every asset. "Select all" expands to the assets the
   * caller's list showed, never past it.
   */
  bookableScope: BookableListScope | null;
  /** Optional — caller-supplied userId for the activity event actor. */
  actorUserId?: string;
  /**
   * Acting user's IANA timezone. Forwarded to the select-all id resolution so
   * built-in date-column filters truncate the day in the user's tz (avoids an
   * off-by-one for non-UTC users). Defaults to "UTC".
   */
  timeZone?: string;
  /**
   * The user has seen the model-reservation warning and archives anyway. See
   * {@link assertNoModelShortfallUnlessConfirmed}.
   */
  confirmModelShortfall?: boolean;
}): Promise<{
  archivedCount: number;
  skippedCount: number;
  /** Draft bookings that still hold an archived asset; see the helper. */
  draftBookings: Array<{ id: string; name: string }>;
}> {
  try {
    const resolvedIds = await resolveAssetIdsForBulkOperation({
      assetIds,
      organizationId,
      currentSearchParams,
      settings,
      // Reachable only with the asset `archive` permission, which BASE and
      // SELF_SERVICE do not hold, so the custodian filter needs no narrowing.
      allowedTeamMemberIds: "all",
      custodySearchScope: "all",
      timeZone,
      // Acts ON archived assets in the view the user selected from; reached
      // only with asset:archive / asset:delete (ADMIN, OWNER). Issue #382.
      honorArchivedView: true,
      lastAuditDateAccess,
      bookableScope,
    });

    // Fetch the eligible subset first so we can emit one event per asset
    // actually archived and report how many were skipped.
    const eligible = await db.asset.findMany({
      where: {
        id: { in: resolvedIds },
        organizationId,
        type: AssetType.INDIVIDUAL,
        status: AssetStatus.AVAILABLE,
        archivedAt: null,
        // Same rule the single-asset path enforces: an asset in a reserved or
        // checked-out booking is spoken for, and AVAILABLE alone does not say
        // so (a RESERVED booking leaves the status untouched).
        // Skipped rather than thrown — bulk reports counts, it doesn't fail
        // the batch on one ineligible row.
        bookingAssets: {
          none: {
            booking: { status: { in: ARCHIVE_BLOCKING_BOOKING_STATUSES } },
          },
        },
      },
      select: { id: true },
    });
    const eligibleIds = eligible.map((a) => a.id);

    if (eligibleIds.length === 0) {
      return {
        archivedCount: 0,
        skippedCount: resolvedIds.length,
        draftBookings: [],
      };
    }

    const archivedAt = new Date();

    /**
     * Ids this call actually wrote. The eligibility query above is a read, so
     * between it and the write an asset can be checked out, taken into custody,
     * booked, or archived by another request. Emitting one event per *eligible*
     * id would then write ASSET_ARCHIVED for assets this call never touched and
     * report them as archived. The WHERE re-asserts every precondition and the
     * ids are read back by this call's own `archivedAt` stamp, so both the
     * events and the counts describe rows that really changed.
     */
    let archivedIds: string[] = [];
    const actorLink = await resolveArchiveActorLink(actorUserId);

    const draftBookings = await lockOrderedTransaction(async (tx) => {
      archivedIds = [];
      const locks = await lockArchiveBookingsAndModels(tx, {
        assetIds: eligibleIds,
        organizationId,
        confirmed: confirmModelShortfall,
      });
      // Same lock the single-asset path and the booking services take, so a
      // booking-add cannot land between this batch's eligibility read and its
      // write. Sorted inside the helper, so overlapping batches can't deadlock.
      await lockAssetsForArchiveGuard(tx, eligibleIds, organizationId);

      await tx.asset.updateMany({
        where: {
          id: { in: eligibleIds },
          organizationId,
          type: AssetType.INDIVIDUAL,
          status: AssetStatus.AVAILABLE,
          archivedAt: null,
          bookingAssets: {
            none: {
              booking: { status: { in: ARCHIVE_BLOCKING_BOOKING_STATUSES } },
            },
          },
        },
        data: { archivedAt },
      });

      const written = await tx.asset.findMany({
        where: { id: { in: eligibleIds }, organizationId, archivedAt },
        select: { id: true, title: true, assetModelId: true },
      });
      archivedIds = written.map((a) => a.id);

      if (archivedIds.length === 0) return [];

      // The models of the rows written under the asset lock, which the
      // shortfall measures and the model and booking locks above must cover.
      const writtenModelIds = [
        ...new Set(
          written.flatMap((a) => (a.assetModelId ? [a.assetModelId] : []))
        ),
      ];
      assertArchiveModelsLocked(locks, writtenModelIds);
      // The whole batch is refused (and rolled back) on an unconfirmed
      // shortfall, so the warning names every booking it would affect at once.
      const shortfalls = await assertNoModelShortfallUnlessConfirmed({
        assetModelIds: writtenModelIds,
        organizationId,
        confirmed: confirmModelShortfall,
        tx,
      });
      assertBookingsLockedFirst(
        shortfalls.map((s) => s.bookingId),
        locks.bookingIds
      );
      await noteModelShortfallsOnBookings(tx, {
        shortfalls,
        archivedTitles: written.map((a) => a.title),
        actorLink,
        organizationId,
      });

      await recordEvents(
        archivedIds.map((assetId) => ({
          organizationId,
          actorUserId: actorUserId ?? null,
          action: "ASSET_ARCHIVED" as const,
          entityType: "ASSET" as const,
          entityId: assetId,
          assetId,
        })),
        tx
      );

      await writeArchiveStateNotes(tx, {
        assetIds: archivedIds,
        actorUserId,
        actorLink,
        verb: "archived",
      });

      return findDraftBookingsHoldingAssets(tx, {
        assetIds: archivedIds,
        organizationId,
      });
    }, BULK_ASSET_TX_OPTIONS);

    return {
      archivedCount: archivedIds.length,
      skippedCount: resolvedIds.length - archivedIds.length,
      draftBookings,
    };
  } catch (cause) {
    // Keep an upstream error's own message (e.g. an invalid advanced filter);
    // wrapping it would replace it with the generic text below.
    if (isLikeShelfError(cause)) {
      throw cause;
    }
    throw new ShelfError({
      cause,
      message: "Something went wrong while archiving the selected assets.",
      additionalData: { organizationId },
      label,
    });
  }
}

/**
 * Bulk-reinstates (un-archives) assets. Mirrors {@link bulkArchiveAssets}:
 * only currently-archived selections are reinstated; the rest are skipped,
 * including members of a kit that is in custody or checked out
 * ({@link NOT_IN_AN_IN_USE_KIT}).
 * Emits one ASSET_UNARCHIVED event per asset actually reinstated.
 *
 * @returns Counts of assets reinstated and skipped, and how many of the
 *   reinstated ones are still out of service (reinstating leaves that state
 *   as it was), for the success message.
 * @throws {ShelfError} On a database error.
 */
export async function bulkUnarchiveAssets({
  organizationId,
  assetIds,
  currentSearchParams,
  settings,
  lastAuditDateAccess,
  bookableScope,
  actorUserId,
  timeZone = "UTC",
}: {
  organizationId: Asset["organizationId"];
  assetIds: Asset["id"][];
  currentSearchParams?: string | null;
  settings: AssetIndexSettings;
  /**
   * How the caller may use the last audit date, from `lastAuditDateAccessFor`.
   * A select-all `lastAuditDate` filter without `available` access refuses the
   * whole selection.
   */
  lastAuditDateAccess: LastAuditDateAccess;
  /**
   * The caller's list scope, from `resolveBookableListScope`; `null` for a
   * member who sees every asset. "Select all" expands to the assets the
   * caller's list showed, never past it.
   */
  bookableScope: BookableListScope | null;
  /** Optional — caller-supplied userId for the activity event actor. */
  actorUserId?: string;
  /**
   * Acting user's IANA timezone. Forwarded to the select-all id resolution so
   * built-in date-column filters truncate the day in the user's tz (avoids an
   * off-by-one for non-UTC users). Defaults to "UTC".
   */
  timeZone?: string;
}): Promise<{
  unarchivedCount: number;
  skippedCount: number;
  stillOutOfServiceCount: number;
}> {
  try {
    const resolvedIds = await resolveAssetIdsForBulkOperation({
      assetIds,
      organizationId,
      currentSearchParams,
      settings,
      // Reachable only with the asset `archive` permission, which BASE and
      // SELF_SERVICE do not hold, so the custodian filter needs no narrowing.
      allowedTeamMemberIds: "all",
      custodySearchScope: "all",
      timeZone,
      // Acts ON archived assets in the view the user selected from; reached
      // only with asset:archive / asset:delete (ADMIN, OWNER). Issue #382.
      honorArchivedView: true,
      lastAuditDateAccess,
      bookableScope,
    });

    const eligible = await db.asset.findMany({
      where: {
        id: { in: resolvedIds },
        organizationId,
        archivedAt: { not: null },
        ...NOT_IN_AN_IN_USE_KIT,
      },
      select: { id: true },
    });
    const eligibleIds = eligible.map((a) => a.id);

    if (eligibleIds.length === 0) {
      return {
        unarchivedCount: 0,
        skippedCount: resolvedIds.length,
        stillOutOfServiceCount: 0,
      };
    }

    /**
     * The ids this call actually reinstates. The read above ran outside the
     * transaction, so a concurrent reinstate may already have cleared some of
     * them; emitting for every eligible id would then record reinstatements
     * this call never made. Unlike archiving, the write leaves no stamp to read
     * back (it sets `archivedAt` to null), so the rows are locked and re-read
     * instead: a reinstate that committed first drops out of the re-read, and
     * one that starts later waits on the lock.
     */
    let unarchivedIds: string[] = [];
    let stillOutOfServiceCount = 0;
    const actorLink = await resolveArchiveActorLink(actorUserId);

    await db.$transaction(async (tx) => {
      // Same lock the archive paths take, sorted inside the helper, so this
      // cannot deadlock against a concurrent bulk archive.
      await lockAssetsForArchiveGuard(tx, eligibleIds, organizationId);

      const stillArchived = await tx.asset.findMany({
        where: {
          id: { in: eligibleIds },
          organizationId,
          archivedAt: { not: null },
          ...NOT_IN_AN_IN_USE_KIT,
        },
        select: { id: true, outOfServiceAt: true },
      });
      unarchivedIds = stillArchived.map((a) => a.id);
      stillOutOfServiceCount = stillArchived.filter(
        (a) => a.outOfServiceAt
      ).length;

      if (unarchivedIds.length === 0) return;

      await tx.asset.updateMany({
        where: {
          id: { in: unarchivedIds },
          organizationId,
          archivedAt: { not: null },
          ...NOT_IN_AN_IN_USE_KIT,
        },
        data: { archivedAt: null },
      });

      await recordEvents(
        unarchivedIds.map((assetId) => ({
          organizationId,
          actorUserId: actorUserId ?? null,
          action: "ASSET_UNARCHIVED" as const,
          entityType: "ASSET" as const,
          entityId: assetId,
          assetId,
        })),
        tx
      );

      await writeArchiveStateNotes(tx, {
        assetIds: unarchivedIds,
        actorUserId,
        actorLink,
        verb: "reinstated",
      });
    }, BULK_ASSET_TX_OPTIONS);

    return {
      unarchivedCount: unarchivedIds.length,
      skippedCount: resolvedIds.length - unarchivedIds.length,
      stillOutOfServiceCount,
    };
  } catch (cause) {
    // Keep an upstream error's own message (e.g. an invalid advanced filter);
    // wrapping it would replace it with the generic text below.
    if (isLikeShelfError(cause)) {
      throw cause;
    }
    throw new ShelfError({
      cause,
      message: "Something went wrong while reinstating the selected assets.",
      additionalData: { organizationId },
      label,
    });
  }
}

/**
 * Replaces an asset's full set of placements atomically.
 *
 * Called by the asset-overview "Manage placements" dialog. Diff'd
 * against current pivot rows so unchanged placements keep their
 * `createdAt` (preserves the primary-pick LATERAL ordering used by
 * the asset-index column rendering). New placements are created;
 * removed placements are deleted; qty edits update the existing row
 * in place.
 *
 * **Validation invariants** (all enforced before the transaction so a
 * bad submission returns a clean 400 instead of a trigger-fired 500):
 *
 *  - INDIVIDUAL assets cap at exactly one placement with `quantity = 1`
 *    — submitted qty is ignored, count > 1 is rejected.
 *  - QUANTITY_TRACKED: `sum(placements[].quantity) <= Asset.quantity`
 *    (the DEFERRED `enforce_asset_location_sum_within_total` trigger
 *    is the underlying guard; the explicit check here gives a
 *    user-friendly message).
 *  - Each `locationId` must belong to the caller's org.
 *  - No duplicate `locationId` entries in the submitted list.
 *  - Assets that belong to a kit can't have placements edited from the
 *    asset side — the kit-location cascade owns it. Mirrors the
 *    kit-guard in `updateAsset`.
 *
 * @see {@link file://./../../routes/_layout+/assets.$assetId.overview.manage-placements.tsx}
 */
export async function replaceAssetPlacements({
  assetId,
  organizationId,
  userId,
  placements,
}: {
  assetId: string;
  organizationId: Asset["organizationId"];
  userId: User["id"];
  /**
   * Full desired placement set. Empty array means "unplace this asset"
   * (all pivot rows removed). The service deduplicates / validates
   * before any DB write.
   */
  placements: Array<{ locationId: string; quantity: number }>;
}) {
  try {
    // 1. Fetch the asset's shape — type, total and the labels the notes need.
    //    The placement rows themselves are NOT read here: the diff is computed
    //    inside the transaction against the row-locked state (step 7), so a
    //    snapshot taken now would only be a stale second copy.
    //
    //    Kit-driven rows never enter any of the checks below. Since
    //    `20260602100000_assetlocation_sum_exclude_kit_driven`,
    //    `enforce_asset_location_sum_within_total` sums manual rows only, and
    //    the kit axis is bounded separately by
    //    `enforce_asset_kit_sum_within_total`. That migration exists precisely
    //    so a fully-placed asset can still be added to a kit — counting both
    //    axes here would refuse placement edits on an asset the database
    //    considers perfectly valid.
    //
    // Archived assets are frozen (issue #382). Only quantity-tracked assets
    // reach this today, and those cannot be archived, so this is a backstop
    // for the day one can.
    await assertAssetsAreNotArchived({
      assetIds: [assetId],
      organizationId,
      actorUserId: userId,
    });

    const asset = await db.asset.findUniqueOrThrow({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: by-id read after assertAssetsAreNotArchived already refused archived assets
      where: { id: assetId, organizationId },
      select: {
        id: true,
        title: true,
        type: true,
        quantity: true,
        // unitOfMeasure labels the qty-tracked unit count in per-row
        // placement notes ("placed 50 boxes at L").
        unitOfMeasure: true,
      },
    });

    // 3. Shape validation — duplicate ids + per-row qty bounds.
    const seenLocationIds = new Set<string>();
    for (const p of placements) {
      if (!p.locationId || typeof p.locationId !== "string") {
        throw new ShelfError({
          cause: null,
          message: "Each placement must reference a location.",
          status: 400,
          label: "Assets",
          additionalData: { assetId, placements },
          shouldBeCaptured: false,
        });
      }
      if (!Number.isInteger(p.quantity) || p.quantity < 1) {
        throw new ShelfError({
          cause: null,
          message: `Each placement quantity must be a positive integer (got ${p.quantity} for ${p.locationId}).`,
          status: 400,
          label: "Assets",
          additionalData: { assetId, placements },
          shouldBeCaptured: false,
        });
      }
      if (seenLocationIds.has(p.locationId)) {
        throw new ShelfError({
          cause: null,
          message:
            "Duplicate location in the submitted placements — each location can appear at most once per asset.",
          status: 400,
          label: "Assets",
          additionalData: { assetId, placements },
          shouldBeCaptured: false,
        });
      }
      seenLocationIds.add(p.locationId);
    }

    // 4. INDIVIDUAL constraint — at most one row, qty forced to 1.
    if (asset.type !== AssetType.QUANTITY_TRACKED) {
      if (placements.length > 1) {
        throw new ShelfError({
          cause: null,
          message:
            "INDIVIDUAL assets can only be placed at one location. Remove the extra rows or change the asset type.",
          status: 400,
          label: "Assets",
          additionalData: { assetId },
          shouldBeCaptured: false,
        });
      }
      // Force qty to 1 — the picker UI shouldn't render a qty input
      // for INDIVIDUAL, but a tampered submission still gets corrected.
      placements = placements.map((p) => ({ ...p, quantity: 1 }));
    }

    // 5. Sum-within-total — explicit pre-check so the user gets a nice
    //    message; the in-transaction re-check against the locked row (step 8)
    //    and the DEFERRED trigger are the real guards. Manual rows only, to
    //    match what the trigger actually bounds.
    if (asset.type === AssetType.QUANTITY_TRACKED) {
      const total = asset.quantity ?? 0;
      const submittedSum = placements.reduce((s, p) => s + p.quantity, 0);
      if (submittedSum > total) {
        throw new ShelfError({
          cause: null,
          title: "Quantity exceeds available pool",
          message: `Submitted placements sum to ${submittedSum} but the asset has only ${total} units total.`,
          status: 400,
          label: "Assets",
          additionalData: {
            assetId,
            submittedSum,
            total,
          },
          shouldBeCaptured: false,
        });
      }
    }

    // 6. Cross-org guard — every locationId must belong to this org.
    //    Use findMany (not count) so we can reuse the (id, name) pairs
    //    when rendering per-row "placed N units at L" notes after the tx.
    //    The dialog only offers org-scoped locations, so tampering is
    //    the only way to land a foreign id here.
    const submittedLocations = new Map<string, { id: string; name: string }>();
    if (placements.length > 0) {
      const orgLocations = await db.location.findMany({
        where: {
          id: { in: placements.map((p) => p.locationId) },
          organizationId,
        },
        select: { id: true, name: true },
      });
      if (orgLocations.length !== placements.length) {
        throw new ShelfError({
          cause: null,
          message: "One or more locations don't belong to your organization.",
          status: 403,
          label: "Assets",
          additionalData: { assetId, organizationId },
          shouldBeCaptured: true,
        });
      }
      for (const l of orgLocations) submittedLocations.set(l.id, l);
    }

    /**
     * 7. The diff, computed INSIDE the transaction below against the locked
     *    state. Declared out here because the per-row notes are emitted after
     *    the commit and describe what actually changed.
     *
     *    Computing it from the pre-transaction read would apply a stale diff:
     *    two saves that both read the same placement set serialize on the lock
     *    but the second one's `toDelete` was built from rows that no longer
     *    describe the asset, so a row the first save created survives a
     *    submission that was meant to replace the whole manual set.
     */
    type ManualRow = {
      locationId: string;
      quantity: number;
      location: { id: string; name: string };
    };
    let toCreate: Array<{ locationId: string; quantity: number }> = [];
    let toUpdate: Array<{ locationId: string; quantity: number }> = [];
    let toDelete: ManualRow[] = [];
    let manualByLocation = new Map<string, ManualRow>();
    /** What happened to custody sources, for the note after the commit. */
    let rehome: Awaited<
      ReturnType<typeof rehomeCustodyForPlacementChange>
    > | null = null;

    // 8. Apply the diff in one tx. The DEFERRED sum-within-total
    //    trigger re-checks at COMMIT — covers any race where another
    //    request modified `Asset.quantity` between our validation and
    //    the write.
    await db.$transaction(async (tx) => {
      /**
       * Take the SAME row lock every stock-lowering path takes
       * (`updateAsset`, `adjustQuantity`, custody release, booking check-in),
       * so a save from THIS dialog and a stock decrease serialize instead of
       * interleaving.
       *
       * The DEFERRED trigger alone only covers one ordering. If this tx
       * commits FIRST, its trigger validates against the pre-decrement
       * `Asset.quantity` and passes; the stock tx then commits a lower total,
       * and no trigger fires on an `Asset` write — so its reconcile has
       * already run against placements that no longer exist. Blocking on the
       * lock removes that window: whichever side goes second reads what the
       * first actually committed.
       *
       * Mirrors `moveAssetLocationUnits` step 2, which locks for the same
       * reason. `updateAsset`'s placement path, the mobile
       * `asset.update-location` route and `updateLocationAssets` lock too
       * (the last one several assets at once, in sorted id order like the
       * booking paths, so they cannot deadlock).
       */
      const locked = await lockAssetForQuantityUpdate(
        tx,
        assetId,
        organizationId
      );

      /**
       * Re-run the sum check against the freshly-locked total. Step 5 read
       * `Asset.quantity` outside any transaction, so it can be stale by now;
       * this turns what would be a raw trigger abort into an explained
       * failure.
       *
       * A 409, deliberately NOT the 400 step 5 returns: the submission was
       * valid when it was made and the asset changed underneath it, so this is
       * a conflict to retry rather than input to correct.
       *
       * Manual rows only — same axis the trigger bounds (see the note at the
       * manual/kit split above).
       */
      if (locked.type === AssetType.QUANTITY_TRACKED) {
        const lockedTotal = locked.quantity ?? 0;
        const submittedSum = placements.reduce((s, p) => s + p.quantity, 0);
        if (submittedSum > lockedTotal) {
          throw new ShelfError({
            cause: null,
            title: "Quantity exceeds available pool",
            message: `The asset's total changed to ${lockedTotal} while you were editing. Submitted placements sum to ${submittedSum}. Reopen the dialog to see the current numbers.`,
            status: 409,
            label: "Assets",
            additionalData: {
              assetId,
              submittedSum,
              lockedTotal,
            },
            shouldBeCaptured: false,
          });
        }
      }

      /**
       * Diff against the MANUAL rows as they exist under the lock, not as
       * they looked when the request started. Kit-driven rows aren't editable
       * from this dialog; they're indexed by `assetKitId` and survive
       * untouched. A submitted entry at the same location as a kit-driven row
       * creates a SECOND row (manual, `assetKitId = null`) — the two coexist.
       */
      const lockedManual = await tx.assetLocation.findMany({
        where: { assetId, assetKitId: null },
        // Oldest first, so the location log pairs moves the same way each time.
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          locationId: true,
          quantity: true,
          location: { select: { id: true, name: true } },
        },
      });

      /** The pool's stock before the diff, for the ledger's MOVE rows. */
      const stockBefore =
        locked.type === AssetType.QUANTITY_TRACKED
          ? await readStockState(tx, { assetId, organizationId })
          : null;

      /** Custody sources before the diff, for the re-home below. */
      const custodyBefore =
        locked.type === AssetType.QUANTITY_TRACKED
          ? await loadCustodySources(tx, {
              assetId,
              total: locked.quantity ?? 0,
            })
          : null;

      const currentByLocation = new Map(
        lockedManual.map((al) => [al.locationId, al])
      );
      manualByLocation = currentByLocation;
      const submittedByLocation = new Map(
        placements.map((p) => [p.locationId, p])
      );

      toCreate = placements.filter((p) => !currentByLocation.has(p.locationId));
      toDelete = lockedManual.filter(
        (al) => !submittedByLocation.has(al.locationId)
      );
      toUpdate = placements.filter((p) => {
        const existing = currentByLocation.get(p.locationId);
        return existing != null && existing.quantity !== p.quantity;
      });

      if (toDelete.length > 0) {
        // Manual-row only delete. Kit-driven rows at the same
        // (assetId, locationId) aren't on the diff set (we never
        // included them) — `assetKitId: null` scopes this to manual
        // rows alongside the `IN locationId` filter.
        await tx.assetLocation.deleteMany({
          where: {
            assetId,
            assetKitId: null,
            locationId: { in: toDelete.map((al) => al.locationId) },
          },
        });
      }
      // Manual-row only updates. The (assetId, locationId) composite
      // isn't unique on its own (a manual + kit-driven row can coexist
      // at the same location), so we use `updateMany` scoped to
      // `assetKitId IS NULL`. The partial unique
      // `AssetLocation_manual_unique` guarantees at most one matching
      // row per (assetId, locationId) for manual placements.
      for (const u of toUpdate) {
        await tx.assetLocation.updateMany({
          where: { assetId, locationId: u.locationId, assetKitId: null },
          data: { quantity: u.quantity },
        });
      }
      if (toCreate.length > 0) {
        await tx.assetLocation.createMany({
          data: toCreate.map((p) => ({
            assetId,
            locationId: p.locationId,
            organizationId,
            quantity: p.quantity,
          })),
        });
      }

      /**
       * The editor never changes the total, so every unit it shifts is a
       * move: between locations, or to and from the unplaced units.
       */
      await recordStockChanges(tx, {
        organizationId,
        userId,
        changes: [{ assetId, before: stockBefore }],
      });

      // Activity events — one ASSET_LOCATION_CHANGED per net add /
      // remove. Qty-only edits don't emit an event today (deliberate
      // gap; the stock ledger above records them). Mirrors the
      // `updateLocationAssets` event pattern.
      // `meta.quantity` carries the per-row placement qty (this is the
      // QUANTITY_TRACKED multi-placement editor, so the count is
      // always meaningful here); `assetQtyMeta` no-ops for INDIVIDUAL.
      const events: Parameters<typeof recordEvents>[0] = [
        ...toCreate.map((p) => ({
          organizationId,
          actorUserId: userId,
          action: "ASSET_LOCATION_CHANGED" as const,
          entityType: "ASSET" as const,
          entityId: assetId,
          assetId,
          locationId: p.locationId,
          field: "locationId",
          fromValue: null,
          toValue: p.locationId,
          meta: assetQtyMeta(asset, p.quantity),
        })),
        ...toDelete.map((al) => ({
          organizationId,
          actorUserId: userId,
          action: "ASSET_LOCATION_CHANGED" as const,
          entityType: "ASSET" as const,
          entityId: assetId,
          assetId,
          field: "locationId",
          fromValue: al.locationId,
          toValue: null,
          meta: assetQtyMeta(asset, al.quantity),
        })),
      ];
      if (events.length > 0) {
        await recordEvents(events, tx);
      }

      /**
       * A location shrunk or removed below what is out from it: booking units
       * out on converted slices follow first, then custody, and the excess
       * becomes unplaced (the editor names no single destination; booking
       * units with no room there go to UNKNOWN). Pending booking holds stay
       * at their sources and may become short. Never refused.
       */
      if (custodyBefore) {
        rehome = await rehomeCustodyForPlacementChange(tx, {
          assetId,
          organizationId,
          total: locked.quantity ?? 0,
          before: custodyBefore,
        });
      }
    });

    if (rehome) {
      await createCustodyRehomeNote({
        result: rehome,
        asset: {
          id: assetId,
          type: asset.type,
          unitOfMeasure: asset.unitOfMeasure,
        },
        userId,
        organizationId,
      });
    }

    // Per-row notes emitted AFTER the tx commits. Following the same
    // pattern as `updateLocationAssets`: notes capture intent and don't
    // need to be atomic with the placement diff — a markdoc hiccup
    // shouldn't roll back the actual placement write. Three shapes:
    //   • toCreate → "placed N units at L"
    //   • toDelete → "removed N units from L"
    //   • toUpdate → "changed quantity at L from X to Y units"
    // (Activity events on the toUpdate path are still the deliberate
    // gap — revisit when ASSET_LOCATION_CHANGED gets a "quantity-only"
    // variant.)
    if (toCreate.length > 0 || toDelete.length > 0 || toUpdate.length > 0) {
      const user = await getUserByID(userId, {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        } satisfies Prisma.UserSelect,
      });
      const firstName = user?.firstName ?? "";
      const lastName = user?.lastName ?? "";

      // Location ids for the toUpdate set resolve against `manualByLocation`,
      // which the transaction populated from the LOCKED rows — so the
      // "from X to Y" note quotes the quantity the update actually replaced,
      // not one a concurrent save had already changed.

      // The qty-change note is inline (not via `createLocationChangeNote`)
      // because the helper handles add / move / remove, not a "same
      // location, different quantity" case. INDIVIDUAL is also
      // structurally never on this path — qty was forced to 1 above,
      // so an INDIVIDUAL "qty change" diff entry can't reach here.
      const qtyChangeNoteCalls = toUpdate.flatMap((p) => {
        const existing = manualByLocation.get(p.locationId);
        const locationMeta = submittedLocations.get(p.locationId);
        if (!existing || !locationMeta) return [];
        const fromCount = formatUnitCount(asset, existing.quantity);
        const toCount = formatUnitCount(asset, p.quantity);
        if (!fromCount || !toCount) return [];
        const actor = wrapUserLinkForNote({ ...user, id: userId });
        const locationLink = wrapLinkForNote(
          `/locations/${locationMeta.id}`,
          locationMeta.name.trim()
        );
        return [
          createNote({
            content: `${actor} changed quantity at ${locationLink} from ${fromCount} to ${toCount}.`,
            type: "UPDATE",
            userId,
            assetId,
            organizationId,
          }),
        ];
      });

      await Promise.all([
        ...toCreate.map((p) => {
          const location = submittedLocations.get(p.locationId);
          if (!location) return Promise.resolve();
          return createLocationChangeNote({
            currentLocation: null,
            newLocation: location,
            firstName,
            lastName,
            displayName: user?.displayName ?? null,
            assetId,
            userId,
            isRemoving: false,
            organizationId,
            type: asset.type,
            unitOfMeasure: asset.unitOfMeasure,
            quantity: p.quantity,
          });
        }),
        ...toDelete.map((al) =>
          createLocationChangeNote({
            currentLocation: al.location,
            newLocation: null,
            firstName,
            lastName,
            displayName: user?.displayName ?? null,
            assetId,
            userId,
            isRemoving: true,
            organizationId,
            type: asset.type,
            unitOfMeasure: asset.unitOfMeasure,
            quantity: al.quantity,
          })
        ),
        ...qtyChangeNoteCalls,
        createAssetLocationMoveNotes({
          // Each location's amount before and after the save, so units that
          // left one location for another read as one move.
          moves: placementChangeMoves({
            asset,
            before: [...manualByLocation.values()],
            after: placements.flatMap((p) => {
              const location = submittedLocations.get(p.locationId);
              return location ? [{ location, quantity: p.quantity }] : [];
            }),
          }),
          actor: { ...user, id: userId },
        }),
      ]);
    }

    return { ok: true as const };
  } catch (cause) {
    // Backstop: the sum-within-total pre-check above (step 5) rejects most
    // over-submissions with a friendly 400, but a concurrent placement / qty
    // edit can still trip the DEFERRED `AssetLocation ... exceeds
    // Asset.quantity` trigger at COMMIT. Translate that race to the same
    // friendly 400 instead of a generic 500. No-ops for every other error.
    throwIfAssetQuantityOverAllocation(cause, {
      label: "Assets",
      additionalData: { assetId, userId, organizationId },
    });

    if (isLikeShelfError(cause)) throw cause;
    throw new ShelfError({
      cause,
      message: "Something went wrong while updating asset placements.",
      additionalData: { assetId, userId, organizationId },
      label: "Assets",
    });
  }
}

/**
 * A main image stored in the `assets` bucket but not yet saved on the asset.
 * The URL fields are ready to pass to `updateAsset`; the paths name the stored
 * files.
 */
export type UploadedAssetMainImage = {
  mainImage: string;
  thumbnailImage: string | null;
  mainImageExpiration: Date;
  /** Storage path of the image, inside the `assets` bucket. */
  path: string;
  /** Storage path of its thumbnail, when one was generated. */
  thumbnailPath: string | null;
};

/**
 * Stores the `mainImage` file of a multipart request in the `assets` bucket
 * (resized, with a thumbnail) and signs its URLs. Writes nothing to the asset:
 * the caller saves the returned fields with `updateAsset`, and only then calls
 * `deleteOtherImages`. A caller whose save is refused discards the files with
 * `discardUnsavedAssetMainImage`.
 *
 * @param params.request - The multipart request holding the `mainImage` file
 * @param params.assetId - The asset the image is for
 * @param params.userId - The uploader, whose folder the file is stored in
 * @param params.organizationId - The asset's workspace
 * @param params.isNewAsset - True when the asset was just created, which skips
 *   the archive check (a new asset cannot be archived)
 * @returns The stored image, or `null` when the request carries no file
 * @throws {ShelfError} When the asset is archived or the upload fails
 */
export async function uploadAssetMainImage({
  request,
  assetId,
  userId,
  organizationId,
  isNewAsset = false,
}: {
  request: Request;
  assetId: string;
  userId: User["id"];
  organizationId: Organization["id"];
  isNewAsset?: boolean;
}): Promise<UploadedAssetMainImage | null> {
  try {
    // Archived assets are frozen (issue #382). Refused before the upload, so
    // no file lands in storage for an asset that cannot take it.
    if (!isNewAsset) {
      await assertAssetsAreNotArchived({
        assetIds: [assetId],
        organizationId,
        actorUserId: userId,
      });
    }

    const fileData = await parseFileFormData({
      request,
      bucketName: "assets",
      newFileName: `${userId}/${assetId}/main-image-${dateTimeInUnix(
        Date.now()
      )}`,
      resizeOptions: {
        width: 1200,
        withoutEnlargement: true,
      },
      generateThumbnail: true,
      thumbnailSize: 108, // Size matches what we use in AssetImage component
      maxFileSize: ASSET_MAX_IMAGE_UPLOAD_SIZE,
    });

    const image = fileData.get("mainImage") as string | null;
    if (!image) {
      return null;
    }

    // The upload returns either a bare path or a JSON object naming the image
    // and its thumbnail.
    let path: string;
    let thumbnailPath: string | null = null;
    try {
      const parsedImage = JSON.parse(image);
      if (parsedImage.originalPath) {
        path = parsedImage.originalPath;
        thumbnailPath = parsedImage.thumbnailPath;
      } else {
        path = image;
      }
    } catch {
      path = image;
    }

    const mainImage = await createSignedUrl({ filename: path });
    const thumbnailImage = thumbnailPath
      ? await createSignedUrl({ filename: thumbnailPath })
      : null;

    return {
      mainImage,
      thumbnailImage,
      mainImageExpiration: threeDaysFromNow(),
      path,
      thumbnailPath,
    };
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);
    throw new ShelfError({
      cause,
      message: isShelfError
        ? cause.message
        : "Something went wrong while updating asset main image",
      additionalData: { assetId, userId, field: "mainImage" },
      label,
    });
  }
}

/**
 * Removes the files of an uploaded main image whose save failed, so they do
 * not sit in storage unreferenced. Leaves them alone when the asset already
 * shows that image: a save can fail after its transaction committed (a later
 * note write, say), and removing the files then would break the saved photo.
 * Best effort, never rejects.
 *
 * @param params.assetId - The asset the image was uploaded for
 * @param params.organizationId - The asset's workspace
 * @param params.upload - The image `uploadAssetMainImage` or
 *   `uploadDuplicateAssetMainImage` returned
 * @returns `true` when the asset shows the image (its files were kept),
 *   `false` otherwise, including when the read or the removal failed
 */
export async function discardUnsavedAssetMainImage({
  assetId,
  organizationId,
  upload,
}: {
  assetId: string;
  organizationId: Organization["id"];
  upload: Pick<UploadedAssetMainImage, "path" | "thumbnailPath">;
}): Promise<boolean> {
  try {
    const asset = await db.asset.findFirst({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: reads which image the asset shows, whatever its archive state
      where: { id: assetId, organizationId },
      select: { mainImage: true },
    });
    const fileName = extractMainImageName(upload.path);
    if (fileName && asset?.mainImage?.includes(fileName)) {
      return true;
    }

    const paths = [upload.path, upload.thumbnailPath].filter(
      (path): path is string => Boolean(path)
    );
    const { error } = await getSupabaseAdmin()
      .storage.from("assets")
      .remove(paths);
    if (error) {
      throw error;
    }
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Could not remove an asset image whose save failed",
        additionalData: { assetId, path: upload.path },
        label,
        shouldBeCaptured: false,
      })
    );
  }
  return false;
}

/**
 * Runs the write that saves an uploaded main image on the asset, and keeps
 * storage in step with its outcome:
 *
 * - the write succeeds: the images the upload replaces are removed;
 * - the write fails: the upload is removed and the error is rethrown, so a
 *   refused edit keeps the old image and its files. When the asset shows the
 *   new image anyway (the write failed after its transaction committed), the
 *   upload is kept and the replaced images are removed instead.
 *
 * `save` must write the upload's `mainImage`, `thumbnailImage` and
 * `mainImageExpiration` together with any other change, in one write.
 *
 * @param params.upload - The image `uploadAssetMainImage` returned, or `null`
 *   when the request carried none (`save` then runs on its own)
 * @param params.assetId - The asset being saved
 * @param params.userId - The uploader, whose folder holds the replaced images
 * @param params.organizationId - The asset's workspace
 * @param params.keepOtherImages - True for a new asset, which has no other
 *   images to remove
 * @param params.save - The write
 * @returns What `save` returned
 * @throws Whatever `save` threw
 */
export async function commitAssetMainImage<T>({
  upload,
  assetId,
  userId,
  organizationId,
  keepOtherImages = false,
  save,
}: {
  upload: UploadedAssetMainImage | null;
  assetId: string;
  userId: User["id"];
  organizationId: Organization["id"];
  keepOtherImages?: boolean;
  save: () => Promise<T>;
}): Promise<T> {
  if (!upload) {
    return save();
  }

  const removeReplacedImages = async () => {
    if (!keepOtherImages) {
      await deleteOtherImages({
        userId,
        assetId,
        organizationId,
        data: { path: upload.path },
      });
    }
  };

  let result: T;
  try {
    result = await save();
  } catch (cause) {
    const savedAnyway = await discardUnsavedAssetMainImage({
      assetId,
      organizationId,
      upload,
    });
    if (savedAnyway) {
      await removeReplacedImages();
    }
    throw cause;
  }

  await removeReplacedImages();
  return result;
}

/**
 * Stores a new main image from a multipart request and saves it on the asset
 * at once, then removes the images it replaces. For flows where the image is
 * the only change. A form that saves other fields too uploads with
 * `uploadAssetMainImage` and saves the image in the same `updateAsset` call
 * through `commitAssetMainImage`, so a refused save keeps the old image.
 *
 * @returns `true` when the request carried an image, `false` when it did not
 * @throws {ShelfError} When the asset is archived, or the upload or save fails
 */
export async function updateAssetMainImage({
  request,
  assetId,
  userId,
  organizationId,
  isNewAsset = false,
}: {
  request: Request;
  assetId: string;
  userId: User["id"];
  organizationId: Organization["id"];
  isNewAsset?: boolean;
}): Promise<boolean> {
  const upload = await uploadAssetMainImage({
    request,
    assetId,
    userId,
    organizationId,
    isNewAsset,
  });
  if (!upload) {
    return false;
  }

  try {
    await commitAssetMainImage({
      upload,
      assetId,
      userId,
      organizationId,
      keepOtherImages: isNewAsset,
      save: () =>
        updateAsset({
          id: assetId,
          mainImage: upload.mainImage,
          thumbnailImage: upload.thumbnailImage,
          mainImageExpiration: upload.mainImageExpiration,
          userId,
          organizationId,
          request,
        }),
    });
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);
    throw new ShelfError({
      cause,
      message: isShelfError
        ? cause.message
        : "Something went wrong while updating asset main image",
      additionalData: { assetId, userId, field: "mainImage" },
      label,
    });
  }

  return true;
}

function extractMainImageName(path: string): string | null {
  const match = path.match(/main-image-[\w-]+\.\w+/);
  if (match) {
    return match[0];
  } else {
    // Handle case without file extension
    const matchNoExt = path.match(/main-image-[\w-]+/);
    return matchNoExt ? matchNoExt[0] : null;
  }
}

/**
 * Removes the images an asset's new photo replaces: every file in the
 * uploader's folder `<userId>/<assetId>/` except the current photo and its
 * thumbnail. A file the asset shows when the cleanup runs is kept too, so a
 * photo another edit saved in the meantime is never removed. Best effort,
 * never rejects.
 *
 * Only for a replaced photo. A deleted asset's files go through
 * {@link removeImageFilesOfDeletedAssets}, which covers every uploader's
 * folder and keeps files another asset of the workspace still shows.
 *
 * @param params.userId - The user who uploaded the current photo, which names
 *   the folder that is cleaned
 * @param params.assetId - The asset whose photo was replaced
 * @param params.organizationId - The asset's workspace
 * @param params.data.path - Storage path of the current photo
 */
export async function deleteOtherImages({
  userId,
  assetId,
  organizationId,
  data,
}: {
  userId: string;
  assetId: string;
  organizationId: Organization["id"];
  data: { path: string };
}): Promise<void> {
  try {
    if (!data?.path) {
      // asset image storage failure. do nothing
      return;
    }

    const currentImage = extractMainImageName(data.path);
    if (!currentImage) {
      // do nothing
      return;
    }

    // Derive thumbnail name from current image
    const currentThumbnail = currentImage.includes(".")
      ? currentImage.replace(/(\.[^.]+)$/, "-thumbnail$1")
      : `${currentImage}-thumbnail`;

    const { data: deletedImagesData, error: deletedImagesError } =
      await getSupabaseAdmin()
        .storage.from("assets")
        .list(`${userId}/${assetId}`);

    if (deletedImagesError) {
      throw new ShelfError({
        cause: deletedImagesError,
        message: "Failed to fetch images",
        additionalData: { userId, assetId, currentImage, data },
        label,
      });
    }

    // Read what the asset shows right before removing, so an image saved
    // by an edit that finished after this one is kept.
    const stored = await db.asset.findFirst({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: reads which image the asset shows, whatever its archive state
      where: { id: assetId, organizationId },
      select: { mainImage: true, thumbnailImage: true },
    });
    const isShownByAsset = (image: string) =>
      [stored?.mainImage, stored?.thumbnailImage].some(
        (url) => url?.includes(`${userId}/${assetId}/${image}`)
      );

    // Keep the given photo, its thumbnail and whatever the asset shows now
    const imagesToDelete = (
      deletedImagesData?.map((image) => image.name) || []
    ).filter(
      (image) =>
        image !== currentImage &&
        image !== currentThumbnail &&
        !isShownByAsset(image)
    );

    // Delete the images
    await Promise.all(
      imagesToDelete.map((image) =>
        getSupabaseAdmin()
          .storage.from("assets")
          .remove([`${userId}/${assetId}/${image}`])
      )
    );
  } catch (cause) {
    // Best effort: the new photo is already stored, so a failed cleanup only
    // leaves a stale file behind. Transient Supabase storage errors (e.g.,
    // 502) should not pollute Sentry.
    Logger.error(
      new ShelfError({
        cause,
        title: "Oops, deletion of other asset images failed",
        message: "Something went wrong while deleting other asset images",
        additionalData: { assetId, userId },
        label,
        shouldBeCaptured: false,
      })
    );
  }
}

/**
 * Copies an asset's main image to a new asset that has no image yet.
 *
 * Nothing in the new asset's folder is cleaned up: there is no older photo to
 * remove, and a file already there is one someone is uploading right now. The
 * copy's own name keeps it from replacing that file: `uploadAssetMainImage`
 * stores a file without an extension as `main-image-<unix>`.
 *
 * @param mainImageUrl - The image to copy, as the source asset stores it
 * @param assetId - The new asset
 * @param userId - The user the copy is stored under
 * @returns The copy's signed URL, which the caller saves on the asset, and its
 *   storage path
 * @throws {ShelfError} When the image cannot be read, recognised or stored
 */
export async function uploadDuplicateAssetMainImage(
  mainImageUrl: string,
  assetId: string,
  userId: string
): Promise<Pick<UploadedAssetMainImage, "mainImage" | "path">> {
  try {
    const originalPath = extractStoragePath(mainImageUrl, "assets");

    if (!originalPath) {
      throw new ShelfError({
        cause: null,
        message: "Failed to extract asset image path for duplication",
        additionalData: { mainImageUrl, assetId, userId },
        label,
        shouldBeCaptured: false,
      });
    }

    const { data: originalFile, error: downloadError } =
      await getSupabaseAdmin().storage.from("assets").download(originalPath);

    if (downloadError) {
      throw new ShelfError({
        cause: downloadError,
        message: "Failed to download asset image for duplication",
        additionalData: { originalPath, assetId, userId },
        label,
      });
    }

    const arrayBuffer = await originalFile.arrayBuffer();
    const imageBuffer = Buffer.from(arrayBuffer);
    const detectedFormat = detectImageFormat(imageBuffer);

    if (!detectedFormat) {
      throw new ShelfError({
        cause: null,
        message: "Unsupported image format for asset duplication",
        additionalData: { originalPath, assetId, userId },
        label,
        shouldBeCaptured: false,
      });
    }

    /** Uploading the Blob to supabase */
    const { data, error } = await getSupabaseAdmin()
      .storage.from("assets")
      .upload(
        `${userId}/${assetId}/main-image-copy-${dateTimeInUnix(Date.now())}`,
        imageBuffer,
        { contentType: detectedFormat, upsert: true }
      );

    if (error) {
      throw error;
    }
    /** Getting the signed url from supabase to we can view image  */
    return {
      mainImage: await createSignedUrl({ filename: data.path }),
      path: data.path,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      title: "Oops, duplicating failed",
      message: "Something went wrong while uploading the image",
      additionalData: { mainImageUrl, assetId, userId },
      label,
    });
  }
}

/**
 * Deletes the copies `duplicateAsset` created before a later copy failed, so a
 * duplicate request never leaves part of its copies behind.
 *
 * Goes through `deleteAsset`, so each removal records `ASSET_DELETED` beside
 * the `ASSET_CREATED` its create recorded. A copy that cannot be deleted is
 * logged with its id and skipped: the original failure is what the caller
 * reports, and a failed cleanup must not replace it.
 *
 * @param params.assetIds - The copies created so far
 * @param params.organizationId - The organization the copies were created in
 * @param params.userId - The acting user, recorded as the deletion's actor
 * @param params.originalAssetId - The source asset, for the log
 */
async function deleteDuplicatesAfterFailure({
  assetIds,
  organizationId,
  userId,
  originalAssetId,
}: {
  assetIds: Asset["id"][];
  organizationId: Organization["id"];
  userId: User["id"];
  originalAssetId: Asset["id"];
}) {
  for (const id of assetIds) {
    try {
      await deleteAsset({ id, organizationId, actorUserId: userId });
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          message:
            "Could not delete a copy after duplicating an asset failed part-way",
          additionalData: { assetId: id, originalAssetId, organizationId },
          label,
        })
      );
    }
  }
}

/**
 * Creates one or more copies of an existing asset within the same organization.
 *
 * Copies the source asset's title, description, category, tags, valuation,
 * booking availability, custom field values, tracking method and (best-effort)
 * main image onto each duplicate. An individual copy also keeps the source's
 * asset model and primary location. A quantity-tracked copy carries the
 * quantity, unit of measure, consumption type and low-stock threshold, and
 * starts unplaced: the source pool can be split across several locations, so
 * its units are placed from the copy's asset page.
 *
 * Every copy is created or none is: if one fails, the copies already created
 * are deleted before the error is rethrown.
 *
 * Titles read "<title> (copy)" for a single duplicate and
 * "<title> (copy 1)", "<title> (copy 2)", ... for several.
 *
 * @param params.asset - The org-scoped source asset (with tags, custody, custom fields)
 * @param params.userId - The acting user's ID
 * @param params.amountOfDuplicates - How many copies to create
 * @param params.organizationId - The caller's validated organization ID; all
 *   duplicates and copied tags are constrained to this org
 * @returns The list of created duplicate assets
 * @throws {ShelfError} 400 for an archived asset, 400 "No units to copy" for a
 *   quantity-tracked asset with no units in stock (see `canDuplicateAsset`),
 *   4xx from `createAsset` as
 *   written, and a wrapped error if duplication otherwise fails
 */
export async function duplicateAsset({
  asset,
  userId,
  amountOfDuplicates,
  organizationId,
}: {
  asset: Prisma.AssetGetPayload<{
    include: {
      custody: { include: { custodian: true } };
      tags: true;
      customFields: true;
      // Needed so the duplicate can copy the primary placement.
      assetLocations: { select: { location: { select: { id: true } } } };
    };
  }>;
  userId: string;
  amountOfDuplicates: number;
  organizationId: string;
}) {
  try {
    const duplicatedAssets: Awaited<ReturnType<typeof createAsset>>[] = [];

    // why: defense-in-depth cross-org guard. The source `asset` is loaded
    // org-scoped by the caller, but we re-validate the tag ids against the
    // target `organizationId` before copying them onto the new assets so a
    // tampered/stale payload can never connect tags from another workspace.
    const copiedTagIds = asset.tags.map((tag) => tag.id);
    await assertTagsBelongToOrg({ tagIds: copiedTagIds, organizationId });

    //irrespective category it has to copy all the custom fields;
    const customFields = await getActiveCustomFields({
      organizationId,
      includeAllCategories: true,
    });

    const isPool = isQuantityTracked(asset);

    // An archived asset is out of service. A copy would put an active twin of
    // it back into circulation, so it is refused like every other change.
    if (asset.archivedAt) {
      throw new ShelfError({
        cause: null,
        title: "Asset is archived",
        message: archivedAssetsRefusal({
          titles: [asset.title],
          fix: "reinstate",
          canReinstate: await userCanReinstateAssets({
            userId,
            organizationId,
          }),
        }),
        additionalData: {
          assetId: asset.id,
          organizationId,
          archivedAssetIds: [asset.id],
          archivedAssetTitles: [asset.title],
        },
        label,
        status: 400,
        shouldBeCaptured: false,
      });
    }

    if (!canDuplicateAsset(asset)) {
      throw new ShelfError({
        cause: null,
        title: "No units to copy",
        message:
          "This asset has no units in stock, and a quantity-tracked asset needs at least 1. Add stock with Adjust quantity, then duplicate it.",
        additionalData: { assetId: asset.id, organizationId },
        label,
        status: 400,
        shouldBeCaptured: false,
      });
    }

    const payload = {
      title: `${asset.title}`,
      organizationId,
      description: asset.description,
      userId,
      categoryId: asset.categoryId,
      // why: `createAsset` places the whole pool at `locationId`, which would
      // collapse a pool split across locations into one. A pool copy starts
      // unplaced instead; an individual copy keeps the primary location.
      locationId: isPool
        ? undefined
        : getPrimaryLocation(asset)?.id ?? undefined,
      tags: { set: copiedTagIds.map((id) => ({ id })) },
      valuation: asset.valuation,
      availableToBook: asset.availableToBook,
      type: asset.type,
      // An asset model groups individual units only; `createAsset` refuses a
      // model link on a quantity-tracked asset.
      assetModelId: isPool ? undefined : asset.assetModelId ?? undefined,
      ...(isPool && {
        quantity: asset.quantity,
        minQuantity: asset.minQuantity,
        consumptionType: asset.consumptionType,
        unitOfMeasure: asset.unitOfMeasure,
      }),
    };

    // A copy carries each active field's stored value exactly as it is.
    // Rebuilding it from `raw` would hold old values to today's rules, so a
    // value saved before its field became a Link field would block the copy.
    const activeFieldIds = new Set(customFields.map((field) => field.id));
    const copiedCustomFieldValues = asset.customFields
      .filter(({ customFieldId }) => activeFieldIds.has(customFieldId))
      .map(
        ({ customFieldId, value }) =>
          ({
            id: customFieldId,
            // Stored values were built by `buildCustomFieldValue`.
            value: value as unknown as ShelfAssetCustomFieldValueType["value"],
          }) as ShelfAssetCustomFieldValueType
      );

    // All copies are created or none are. Each `createAsset` commits its own
    // transaction and retries on a sequential-id collision, which an
    // enclosing transaction could not survive, so a failure part-way through
    // deletes the copies already created instead.
    try {
      for (const i of [...Array(amountOfDuplicates)].keys()) {
        duplicatedAssets.push(
          await createAsset({
            ...payload,
            title: `${asset.title} (copy${
              amountOfDuplicates > 1 ? ` ${i + 1}` : ""
            })`,
            customFieldsValues: copiedCustomFieldValues,
            writeLocationNote: false,
          })
        );
      }
    } catch (cause) {
      await deleteDuplicatesAfterFailure({
        assetIds: duplicatedAssets.map(({ id }) => id),
        organizationId,
        userId,
        originalAssetId: asset.id,
      });
      throw cause;
    }

    // One grouped line on the location's Activity tab, once every copy exists.
    const locationNotes = firstPlacementNotes(duplicatedAssets);
    if (locationNotes) await createAssetLocationMoveNotes(locationNotes);

    // Images are uploaded once every copy exists, so a failed create never
    // leaves an uploaded file behind. An image is best-effort: a copy without
    // one is still a valid copy.
    if (asset.mainImage) {
      for (const duplicatedAsset of duplicatedAssets) {
        try {
          const { mainImage } = await uploadDuplicateAssetMainImage(
            asset.mainImage,
            duplicatedAsset.id,
            userId
          );

          await db.asset.update({
            // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: duplicatedAsset was just created by createAsset({ organizationId }) above; this only writes back its own mainImage
            where: { id: duplicatedAsset.id },
            data: {
              mainImage,
              mainImageExpiration: threeDaysFromNow(),
            },
          });
        } catch (cause) {
          // Logged so an upload problem on our side is visible.
          Logger.error(
            new ShelfError({
              cause,
              message: "Skipping duplicate asset image due to upload failure",
              additionalData: {
                assetId: duplicatedAsset.id,
                originalAssetId: asset.id,
                userId,
              },
              label,
              shouldBeCaptured: false,
            })
          );
        }
      }
    }

    return duplicatedAssets;
  } catch (cause) {
    rethrowIfClientError(cause);
    throw new ShelfError({
      cause,
      message: "Something went wrong while duplicating the asset",
      additionalData: { asset, userId, amountOfDuplicates, organizationId },
      label,
    });
  }
}

export async function getAllEntriesForCreateAndEdit({
  organizationId,
  request,
  defaults,
  tagUseFor,
}: {
  organizationId: Organization["id"];
  request: LoaderFunctionArgs["request"];
  defaults?: {
    category?: string | string[] | null;
    tag?: string | null;
    location?: string | null;
  };
  tagUseFor?: TagUseFor;
}) {
  const searchParams = getCurrentSearchParams(request);
  const categorySelected =
    searchParams.get("category") ?? defaults?.category ?? "";
  const locationSelected =
    searchParams.get("location") ?? defaults?.location ?? "";
  const getAllEntries = searchParams.getAll("getAll") as AllowedModelNames[];

  try {
    const [
      { categories, totalCategories },
      tags,
      { locations, totalLocations },
    ] = await Promise.all([
      getCategoriesForCreateAndEdit({
        request,
        organizationId,
        defaultCategory: defaults?.category,
      }),

      /** Get the tags */
      db.tag.findMany({
        where: {
          organizationId,
          OR: [
            { useFor: { isEmpty: true } },
            ...(tagUseFor ? [{ useFor: { has: tagUseFor } }] : []),
          ],
        },
      }),

      /** Get the locations */
      getLocationsForCreateAndEdit({
        organizationId,
        request,
        defaultLocation: defaults?.location,
      }),
    ]);

    return {
      categories,
      totalCategories,
      tags: sortByName(tags),
      locations,
      totalLocations,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Fail to get all entries for create and edit",
      additionalData: {
        categorySelected,
        locationSelected,
        defaults,
        organizationId,
        getAllEntries,
      },
      label,
    });
  }
}

/**
 * One page of assets for a simple-mode list, plus the data its filter
 * dropdowns need.
 *
 * Reads the filters from `filters` when given, otherwise from the request
 * URL. `locationIdsOverride` replaces only the location ids the asset query
 * matches; the dropdown seeds keep reading the URL.
 *
 * @returns The page of assets, paging info, and the category, tag, location
 *   and asset model seeds for the filter dropdowns
 */
export async function getPaginatedAndFilterableAssets({
  request,
  organizationId,
  extraInclude,
  excludeCategoriesQuery = false,
  excludeTagsQuery = false,
  excludeLocationQuery = false,
  filters = "",
  bookableScope,
  canSeeAllCustody,
  userId,
  custodySearchScope,
  locationIdsOverride,
  honorArchivedView = false,
  honorLowStockFilter = false,
  honorIdFilter = false,
}: {
  request: LoaderFunctionArgs["request"];
  organizationId: Organization["id"];
  // `AssetKit` pivot. Callers still pass a plain `kitId` string here
  // for filtering; the where-builder will map it onto `assetKits.some`.
  kitId?: string | null;
  /**
   * Location ids the ASSET QUERY matches, in place of the URL's `location`
   * values. Omitted, the URL's own values are matched exactly.
   *
   * The Locations filter seed still reads the URL, so widening what the list
   * matches (ticked locations plus their child locations) never changes which
   * options read as ticked.
   *
   * @see {@link file://./../location/child-locations-filter.server.ts}
   */
  locationIdsOverride?: Location["id"][];
  extraInclude?: Prisma.AssetInclude;
  excludeCategoriesQuery?: boolean;
  excludeTagsQuery?: boolean;
  excludeLocationQuery?: boolean;
  filters?: string;

  /** The caller's list scope (see `resolveBookableListScope`); `null` or omitted lists every asset. */
  bookableScope?: BookableListScope | null;
  /**
   * Resolved custody read-visibility, from `requirePermission`. Required so
   * the custodian filter seed is scoped by the custody rule for every
   * restricted role, never by a role check.
   */
  canSeeAllCustody: boolean;
  userId?: string;
  /**
   * Whose custody the search may match by custodian name, from
   * `custodySearchScopeFor` with the viewer's real custody visibility.
   * Separate from `canSeeAllCustody`, which pickers set to `false` only to
   * skip the custodian roster they never render.
   */
  custodySearchScope: CustodySearchScope;
  /**
   * Honour the `?archived=` view param (issue #382). Off by default, so every
   * list shows active assets unless its caller opts in: the asset index and
   * export pass it for members holding `asset: archive`. A picker, or a
   * member without the grant, gets active assets whatever the URL says.
   */
  honorArchivedView?: boolean;
  /**
   * Honour the `?lowStockOnly=true` param. Off by default: only the asset
   * index renders the toggle that clears it, so a picker or another list
   * never narrows to low-stock items on a param it cannot show.
   */
  honorLowStockFilter?: boolean;
  /**
   * Honour the `?id=matchesAny:` filter (see `id-filter.ts`). Off by default:
   * only the asset index offers "Clear all filters" for it, so a picker or
   * another list never narrows to ids on a param it cannot clear.
   */
  honorIdFilter?: boolean;
}) {
  const currentFilterParams = new URLSearchParams(filters || "");
  const searchParams = filters
    ? currentFilterParams
    : getCurrentSearchParams(request);

  const paramsValues = getParamsValues(searchParams);
  const getAllEntries = searchParams.getAll("getAll") as AllowedModelNames[];
  // Paging, ordering and the dropdown seeds only. The filters the asset query
  // applies come from resolveAssetListFilters below.
  const {
    page,
    perPageParam,
    orderBy,
    orderDirection,
    search,
    categoriesIds,
    tagsIds,
    locationIds,
    teamMemberIds,
  } = paramsValues;

  const cookie = await updateCookieWithPerPage(request, perPageParam);
  const { perPage } = cookie;

  /**
   * `?teamMember=` is raw request input. Redacting the custodian from the
   * response is not enough on its own — filtering by a colleague's id and
   * reading which rows come back still reveals what they hold. Narrow the ids
   * to the caller's own before they reach any custody clause, and refuse the
   * filter outright when that leaves nothing (see the helper's JSDoc for why an
   * empty list cannot express a refusal here).
   */
  const scopedTeamMemberIds = await scopeCustodianFilterIds({
    teamMemberIds,
    canSeeAllCustody,
    userId: userId ?? "",
    organizationId,
  });

  try {
    /**
     * These three queries are independent (no data flows between them),
     * so we run them in parallel to reduce total loader latency.
     */
    const [
      {
        tags,
        totalTags,
        categories,
        totalCategories,
        locations,
        totalLocations,
        assetModels,
        totalAssetModels,
      },
      teamMembersData,
      { assets, totalAssets },
    ] = await Promise.all([
      getEntitiesWithSelectedValues({
        organizationId,
        allSelectedEntries: getAllEntries,
        selectedCategoryIds: categoriesIds,
        selectedTagIds: tagsIds,
        selectedLocationIds: locationIds,
      }),
      getTeamMemberForCustodianFilter({
        organizationId,
        // Narrowed too: the seed renders the filter's current selection, and an
        // unscoped id here would fetch that person's row back.
        selectedTeamMembers: scopedTeamMemberIds,
        getAll: getAllEntries.includes("teamMember"),
        // A read FILTER, so the resolved custody rule governs, never the role:
        // a member who may not see others' custody gets only their own row.
        // Same shape as the /scanner seed.
        filterByUserId: !canSeeAllCustody,
        userId,
      }),
      getAssets({
        ...resolveAssetListFilters({
          organizationId,
          searchParams,
          teamMemberIds: scopedTeamMemberIds,
          custodySearchScope,
          bookableScope,
          locationIdsOverride,
          honorArchivedView,
          honorLowStockFilter,
          honorIdFilter,
        }),
        page,
        perPage,
        orderBy,
        orderDirection,
        extraInclude,
      }),
    ]);

    const totalPages = Math.ceil(totalAssets / perPage);

    return {
      page,
      perPage,
      search,
      totalAssets,
      totalCategories,
      totalTags,
      categories: excludeCategoriesQuery ? [] : categories,
      tags: excludeTagsQuery ? [] : tags,
      assets,
      totalPages,
      cookie,
      locations: excludeLocationQuery ? [] : locations,
      totalLocations,
      /**
       * `getEntitiesWithSelectedValues` already queries these on every simple
       * mode load and the results were being dropped at the destructure above.
       * Forwarding them costs no extra query and is what seeds the asset model
       * picker in the bulk "Update asset model" dialog — without it the picker
       * opens blank for every simple mode workspace.
       */
      assetModels,
      totalAssetModels,
      ...teamMembersData,
    };
  } catch (cause) {
    // Preserve deliberate client errors (e.g. the search-id ceiling 400 from
    // getAssets) so the actionable message survives this second wrapper — the
    // web /assets index and admin org-assets route both come through here. See
    // getAssets' catch for the rationale.
    rethrowIfClientError(cause);
    throw new ShelfError({
      cause,
      message: "Fail to fetch paginated and filterable assets",
      additionalData: {
        organizationId,
        excludeCategoriesQuery,
        excludeTagsQuery,
        paramsValues,
        getAllEntries,
      },
      label,
    });
  }
}

/**
 * Creates a system note recording a change to a custom field value on an asset.
 *
 * @param params.assetId - The asset the note is attached to
 * @param params.userId - The acting user's ID
 * @param params.organizationId - The asset's organization ID; scopes the note
 *   write so it cannot be attached cross-org
 * @returns void (no note is created when the change produces an empty message)
 * @throws {ShelfError} If the note creation fails
 */
export async function createCustomFieldChangeNote({
  customFieldName,
  previousValue,
  newValue,
  firstName,
  lastName,
  displayName,
  assetId,
  userId,
  organizationId,
  isFirstTimeSet,
}: {
  customFieldName: string;
  previousValue?: string | null;
  newValue?: string | null;
  firstName: string;
  lastName: string;
  /**
   * Acting user's `User.displayName`. It wins over first+last in the note's
   * user link, so a caller holding the full user row must pass it or the note
   * names the person differently from every other surface.
   */
  displayName?: string | null;
  assetId: Asset["id"];
  userId: User["id"];
  organizationId: Organization["id"];
  isFirstTimeSet: boolean;
}) {
  try {
    const message = getCustomFieldUpdateNoteContent({
      customFieldName,
      previousValue,
      newValue,
      userId,
      firstName,
      lastName,
      displayName,
      isFirstTimeSet,
    });

    if (!message) {
      return; // No note to create if message is empty
    }

    await createNote({
      content: message,
      type: "UPDATE",
      userId,
      assetId,
      organizationId,
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while creating a custom field change note. Please try again or contact support",
      additionalData: { userId, assetId, customFieldName },
      label,
    });
  }
}

/**
 * Parsed shape of the quantity-tracked + AssetModel columns for a single
 * CSV import row. All fields are optional: a row with none of these
 * columns falls back to `type=INDIVIDUAL, quantity=1` at the createAsset
 * boundary.
 *
 * @see {@link parseQtyTrackedCsvRow}
 */
type ParsedQtyTrackedCsvRow = {
  type: AssetType | undefined;
  quantity: number | undefined;
  minQuantity: number | undefined;
  unitOfMeasure: string | undefined;
  consumptionType: ConsumptionType | undefined;
};

/**
 * Parses + validates the quantity-tracked columns
 * (`type`, `quantity`, `minQuantity`, `unitOfMeasure`, `consumptionType`)
 * from a single CSV import row, on the create path.
 *
 * Thin adapter over the shared `validateQtyTrackedFields` validator so
 * the update path (`parseQtyTrackedUpdateRow`) and the create path
 * share a single source of truth for per-field error messages and
 * validation rules. The function's public signature + return shape is
 * preserved verbatim so the existing `createAssetsFromContentImport`
 * call site keeps working without changes.
 *
 * @param asset - The parsed CSV row (raw string values + injected `key`)
 * @returns Typed object ready to spread into the createAsset payload
 * @throws {ShelfError} 400 on any column-format failure
 */
function parseQtyTrackedCsvRow(
  asset: CreateAssetFromContentImportPayload
): ParsedQtyTrackedCsvRow {
  return validateQtyTrackedFields(
    {
      type: asset.type,
      quantity: asset.quantity,
      minQuantity: asset.minQuantity,
      unitOfMeasure: asset.unitOfMeasure,
      consumptionType: asset.consumptionType,
    },
    { kind: "create" },
    {
      rowLabel: `asset "${asset.title}"`,
      additionalData: { assetKey: asset.key },
    }
  );
}

/**
 * Creates assets from imported content, handling image URLs if provided
 * Pre-generates IDs for consistent asset and image file naming
 */
export async function createAssetsFromContentImport({
  data,
  userId,
  organizationId,
  canUseBarcodes,
}: {
  data: CreateAssetFromContentImportPayload[];
  userId: User["id"];
  organizationId: Organization["id"];
  canUseBarcodes?: boolean;
}) {
  try {
    /**
     * Nothing below this point may run against a file with invalid rows. The
     * taxonomy helpers and the row loop each write as they go, outside any
     * transaction, so a row rejected part way through would leave everything
     * before it committed — and a retry would create those rows a second time.
     */
    // Mirrors `upsertCustomField`'s own lookup, which matches on name and
    // `deletedAt` and ignores `active` — filtering on active here would miss a
    // conflict it goes on to reject.
    const existingCustomFields = await db.customField.findMany({
      where: { organizationId, deletedAt: null },
      select: { name: true, type: true, format: true },
    });

    const { errors: rowErrors, totalErrors } = validateContentImportRows({
      data,
      existingCustomFields,
    });

    if (rowErrors.length > 0) {
      throw new ShelfError({
        cause: null,
        title: "Import file has errors",
        message: `Found ${totalErrors} problem${
          totalErrors === 1 ? "" : "s"
        } in your file. Nothing was imported. Fix the rows below and upload again.`,
        additionalData: {
          userId,
          organizationId,
          rowErrors,
          totalErrors,
        },
        label: "Assets",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    // Create cache instance for this import operation
    const imageCache = new LRUCache<string, CachedImage>({
      maxSize: importImageCacheServer.MAX_CACHE_SIZE,
      sizeCalculation: (value) => {
        // Ensure size is always a positive integer to prevent LRU cache errors
        const size = value?.size || 0;
        return typeof size === "number" && size > 0 ? size : 1;
      },
    });

    const qrCodesPerAsset = await parseQrCodesFromImportData({
      data,
      organizationId,
      userId,
    });

    // Check if any assets have barcode data (any of the five barcode columns)
    // and if barcodes are enabled. Uses the shared column list so every type
    // the parser handles is also counted here — otherwise a file carrying only
    // ExternalQR/EAN13 would pass this guard and have those barcodes silently
    // dropped below when barcodes are disabled.
    const hasBarcodesData = importDataHasBarcodes(data);

    if (hasBarcodesData && !canUseBarcodes) {
      throw new ShelfError({
        cause: null,
        message:
          "Your workspace doesn't have barcodes enabled. Please contact sales to learn more about barcodes.",
        additionalData: { userId, organizationId },
        label: "Assets",
        status: 403,
        shouldBeCaptured: false,
      });
    }

    // Parse barcode data if barcodes are enabled
    const barcodesPerAsset = canUseBarcodes
      ? await parseBarcodesFromImportData({
          data,
          organizationId,
          userId,
        })
      : [];

    // Validate kit-custody conflicts before any database operations
    await validateKitCustodyConflicts({
      data,
      organizationId,
    });

    // Create all required related entities
    const [
      kits,
      categories,
      locations,
      teamMembers,
      tags,
      { customFields },
      assetModels,
    ] = await Promise.all([
      createKitsIfNotExists({
        data,
        userId,
        organizationId,
      }),
      createCategoriesIfNotExists({
        data,
        userId,
        organizationId,
      }),
      createLocationsIfNotExists({
        data,
        userId,
        organizationId,
      }),
      createTeamMemberIfNotExists({
        data,
        organizationId,
      }),
      createTagsIfNotExists({
        data,
        userId,
        organizationId,
      }),
      createCustomFieldsIfNotExists({
        data,
        organizationId,
        userId,
      }),
      createAssetModelsIfNotExists({
        data,
        userId,
        organizationId,
      }),
    ]);

    /**
     * Defaults of every model the file names, read once. A row joining a
     * model gets them in its empty cells, the same rule as every other way an
     * asset joins a model.
     */
    const modelDefaults = await getAssetModelsDefaults({
      assetModelIds: [...new Set(Object.values(assetModels ?? {}))],
      organizationId,
    });

    // Process assets sequentially to handle image uploads
    for (const asset of data) {
      // Generate asset ID upfront
      const assetId = id(LEGACY_CUID_LENGTH); // This generates our standard CUID format. We use legacy length(25 chars) so it fits with the length of IDS generated by prisma

      const customFieldsValues: ShelfAssetCustomFieldValueType[] =
        Object.entries(asset).reduce((res, [key, val]) => {
          if (!key.startsWith("cf:")) {
            return res;
          }

          if (
            val === undefined ||
            val === null ||
            (typeof val === "string" && val.trim() === "")
          ) {
            return res;
          }

          const { name } = getDefinitionFromCsvHeader(key);
          const definition = customFields[name];

          if (!definition?.id) {
            return res;
          }

          try {
            const value = buildCustomFieldValue(
              { raw: asset[key] },
              definition
            );

            if (value) {
              res.push({
                id: definition.id,
                value,
              } as ShelfAssetCustomFieldValueType);
            }
          } catch (error) {
            const isNumericField =
              definition.type === "AMOUNT" || definition.type === "NUMBER";

            if (isNumericField) {
              // If the error is already a ShelfError with a specific message from sanitizeNumericInput,
              // enhance it with asset context. Otherwise, create a generic message.
              let message: string;

              if (isLikeShelfError(error)) {
                // Check if asset context has already been added by checking additionalData
                const hasAssetContext =
                  error.additionalData && "assetKey" in error.additionalData;

                if (hasAssetContext) {
                  message = error.message;
                } else {
                  // Add asset context after the field name using regex to be precise
                  message = error.message.replace(
                    /^(Custom field '[^']+')(:)/,
                    `$1 (asset: '${asset.title}')$2`
                  );
                }
              } else {
                message = formatInvalidNumericCustomFieldMessage(
                  definition.name,
                  asset[key],
                  { assetTitle: asset.title }
                );
              }

              throw new ShelfError({
                cause: error,
                label,
                message,
                additionalData: {
                  assetKey: asset.key,
                  customFieldId: definition.id,
                  customFieldType: definition.type,
                  rawValue: asset[key],
                  ...(isLikeShelfError(error) && error.additionalData),
                },
                shouldBeCaptured: false,
              });
            }

            throw error;
          }

          return res;
        }, [] as ShelfAssetCustomFieldValueType[]);

      // Handle image URL if provided
      let mainImage: string | undefined;
      let mainImageExpiration: Date | undefined;

      if (asset.imageUrl) {
        try {
          if (!isValidImageUrl(asset.imageUrl)) {
            throw new ShelfError({
              cause: null,
              message:
                "Image URL must be a valid http(s) URL, including the https:// prefix.",
              additionalData: { url: asset.imageUrl },
              label: "Assets",
              shouldBeCaptured: false,
            });
          }
          const filename = `${userId}/${assetId}/main-image-${dateTimeInUnix(
            Date.now()
          )}`;

          const path = await uploadImageFromUrl(
            asset.imageUrl,
            {
              filename,
              contentType: "image/jpeg",
              bucketName: "assets",
              resizeOptions: {
                width: 1200,
                withoutEnlargement: true,
              },
            },
            imageCache
          );

          if (path) {
            mainImage = await createSignedUrl({ filename: path });
            mainImageExpiration = threeDaysFromNow();
          }
        } catch (cause) {
          // This catch block should rarely be reached now since uploadImageFromUrl returns null instead of throwing
          // But we keep it for any unexpected errors in createSignedUrl or other operations
          const isShelfError = isLikeShelfError(cause);

          Logger.error(
            new ShelfError({
              cause,
              message: isShelfError
                ? `${cause?.message} for asset: ${asset.title}`
                : `Unexpected error during image processing for asset ${asset.title}`,
              additionalData: { imageUrl: asset.imageUrl, assetId },
              label: "Assets",
            })
          );

          // Continue with asset creation without the image
          mainImage = undefined;
          mainImageExpiration = undefined;
        }
      }

      // Get barcodes for this asset if any
      const assetBarcodes =
        barcodesPerAsset.find((item) => item.key === asset.key)?.barcodes || [];

      // Resolve kit/custodian IDs from normalized CSV values to avoid undefined lookups.
      const kitKey = asset.kit?.trim();
      const kitId = kitKey ? kits?.[kitKey]?.id : undefined;
      // Surface a clear import error instead of a TypeError when a kit value can't be resolved.
      if (kitKey && !kitId) {
        throw new ShelfError({
          cause: null,
          message: `Kit "${kitKey}" could not be resolved for asset "${asset.title}". Please verify the kit column values in your CSV.`,
          additionalData: {
            assetKey: asset.key,
            assetTitle: asset.title,
            kit: kitKey,
          },
          label: "Assets",
          shouldBeCaptured: false,
          status: 400,
        });
      }

      const custodianKey = asset.custodian?.trim();
      const custodianId = custodianKey
        ? teamMembers?.[custodianKey]?.id
        : undefined;
      // Surface a clear import error instead of a TypeError when a custodian value can't be resolved.
      if (custodianKey && !custodianId) {
        throw new ShelfError({
          cause: null,
          message: `Custodian "${custodianKey}" could not be resolved for asset "${asset.title}". Please verify the custodian column values in your CSV.`,
          additionalData: {
            assetKey: asset.key,
            assetTitle: asset.title,
            custodian: custodianKey,
          },
          label: "Assets",
          shouldBeCaptured: false,
          status: 400,
        });
      }

      // ── AssetModel column → resolved model id ──────────────────────
      // The pre-resolve keys its result by the original cell, so the lookup goes
      // through the shared resolver rather than trimming first.
      const { name: modelKey, id: assetModelId } = resolveImportedAssetModel({
        cell: asset.assetModel,
        models: assetModels,
      });
      if (modelKey && !assetModelId) {
        // The createAssetModelsIfNotExists pre-resolve should have
        // populated every non-empty key. If we land here, something
        // went wrong upstream (e.g. an upsert failed silently).
        throw new ShelfError({
          cause: null,
          message: `Asset model "${modelKey}" could not be resolved for asset "${asset.title}". Please verify the assetModel column values in your CSV.`,
          additionalData: {
            assetKey: asset.key,
            assetTitle: asset.title,
            assetModel: modelKey,
          },
          label: "Assets",
          shouldBeCaptured: false,
          status: 400,
        });
      }

      // ── Quantity-tracked columns → typed + validated ───────────────
      const { type, quantity, minQuantity, unitOfMeasure, consumptionType } =
        parseQtyTrackedCsvRow(asset);

      // AssetModel is INDIVIDUAL-only, and the qty-tracked columns must parse:
      // both are settled by `validateContentImportRows` before this loop starts,
      // so neither can fail here. `createAsset` keeps its own guards for the
      // callers that do not come through the importer.

      let categoryId = asset.category ? categories?.[asset.category] : null;
      let valuation: number | null = asset.valuation ? +asset.valuation : null;
      const joinedModel = assetModelId
        ? modelDefaults.get(assetModelId)
        : undefined;
      if (joinedModel) {
        const fill = planModelDefaultFill({
          model: joinedModel,
          current: {
            categoryId: categoryId ?? null,
            valuation,
            customFieldIdsWithValue: new Set(
              customFieldsValues.map((value) => value.id)
            ),
          },
        });
        categoryId = fill.categoryId ?? categoryId;
        valuation = fill.valuation ?? valuation;
        for (const fieldDefault of fill.customFields) {
          customFieldsValues.push({
            id: fieldDefault.customFieldId,
            value: fieldDefault.value,
          } as ShelfAssetCustomFieldValueType);
        }
      }

      await createAsset({
        id: assetId, // Pass the pre-generated ID
        qrId: qrCodesPerAsset.find((item) => item?.key === asset.key)?.qrId,
        organizationId,
        title: asset.title,
        description: asset.description || "",
        userId,
        kitId,
        categoryId,
        locationId: asset.location ? locations?.[asset.location] : undefined,
        // Kit rows: custody belongs to the kit (assigned + inherited to members
        // in setKitCustodyAfterAssetImport). Don't also create a direct operator
        // custody on the asset, or it'd be IN_CUSTODY before the kit assignment
        // (double-holding + tripping bulkAssignKitCustody's availability guard).
        custodian: kitId ? undefined : custodianId,
        tags:
          asset?.tags && asset.tags.length > 0
            ? {
                set: asset.tags
                  .filter((t) => tags[t])
                  .map((t) => ({ id: tags[t] })),
              }
            : undefined,
        valuation,
        customFieldsValues,
        availableToBook: asset?.bookable !== "no",
        mainImage: mainImage || null,
        mainImageExpiration: mainImageExpiration || null,
        // Add barcodes if present
        barcodes: assetBarcodes.length > 0 ? assetBarcodes : undefined,
        // AssetModel + qty-tracked fields (default INDIVIDUAL, quantity=1
        // when columns are absent or empty).
        assetModelId,
        type,
        quantity,
        minQuantity,
        unitOfMeasure,
        consumptionType,
      });
    }

    // Set kit custody for imported assets after all assets have been created
    await setKitCustodyAfterAssetImport({
      data,
      kits,
      teamMembers,
      userId,
      organizationId,
    });

    return true;
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);
    const rawConstraintMessage = (() => {
      if (isShelfError && cause.cause instanceof Error) {
        return cause.cause.message;
      }

      if (cause instanceof Error) {
        return cause.message;
      }

      return undefined;
    })();

    if (
      rawConstraintMessage &&
      rawConstraintMessage.includes("AssetCustomFieldValue") &&
      rawConstraintMessage.includes("ensure_value_structure_and_types")
    ) {
      throw new ShelfError({
        cause,
        label,
        message:
          "We were unable to save numeric custom field values. Please ensure AMOUNT and NUMBER fields use plain numbers without currency symbols or letters (e.g., 600.00).",
        additionalData: {
          userId,
          organizationId,
          ...(isShelfError && cause.additionalData),
        },
        shouldBeCaptured: false,
        status: 400,
      });
    }

    throw new ShelfError({
      cause,
      message: isShelfError
        ? cause?.message
        : "Something went wrong while creating assets from content import",
      additionalData: {
        userId,
        organizationId,
        ...(isShelfError && cause.additionalData),
      },
      label,
    });
  }
}

/**
 * The `ASSET_AVAILABLE_TO_BOOK_CHANGED` event for one asset, shared by the
 * single and bulk writers so both leave the same trail.
 *
 * The switch is a boolean and callers emit only for assets whose value really
 * changes, so the previous value is always the opposite of the new one.
 *
 * @param args.organizationId - The workspace the asset belongs to
 * @param args.userId - The acting user
 * @param args.assetId - The asset whose switch changed
 * @param args.availableToBook - The value the switch was set to
 * @returns The event input for `recordEvent` / `recordEvents`
 */
function buildAvailableToBookChangeEvent({
  organizationId,
  userId,
  assetId,
  availableToBook,
}: {
  organizationId: Asset["organizationId"];
  userId: User["id"];
  assetId: Asset["id"];
  availableToBook: boolean;
}): FieldChangeEventInput {
  return {
    organizationId,
    actorUserId: userId,
    action: "ASSET_AVAILABLE_TO_BOOK_CHANGED",
    entityType: "ASSET",
    entityId: assetId,
    assetId,
    field: "availableToBook",
    fromValue: !availableToBook,
    toValue: availableToBook,
  };
}

/**
 * Turns an asset's "Available for bookings" switch on or off.
 *
 * When the value actually changes, the write, an UPDATE note on the asset and
 * one `ASSET_AVAILABLE_TO_BOOK_CHANGED` event commit together. Setting the
 * value the asset already has writes no note and no event, so re-submitting
 * the switch does not fill the activity log.
 *
 * @param params.id - The asset to change
 * @param params.availableToBook - The value to set
 * @param params.organizationId - The caller's validated workspace
 * @param params.userId - The acting user, named in the note and the event
 * @returns The updated asset
 * @throws {ShelfError} 400 when the asset is archived, including one archived
 *   while this write was in flight
 */
export async function updateAssetBookingAvailability({
  id,
  availableToBook,
  organizationId,
  userId,
}: Pick<Asset, "id" | "availableToBook" | "organizationId"> & {
  userId: User["id"];
}) {
  try {
    // Archived assets are frozen (issue #382): availability can't be toggled.
    // The pre-check gives the clear error; `archivedAt: null` in the WHERE
    // closes the window where an archive commits between it and the write.
    await assertAssetsAreNotArchived({ assetIds: [id], organizationId });

    // Resolved before the transaction: it reads the user table, not the asset.
    const userLink = await resolveUserLink({
      userId,
      loadUserForNotes: createLoadUserForNotes(userId),
    });

    return await db.$transaction(async (tx) => {
      // The row lock makes the before-read and the write one step, so two
      // toggles racing each other cannot both record the same change.
      await lockAssetsForArchiveGuard(tx, [id], organizationId);
      const before = await tx.asset.findUnique({
        where: { id, organizationId, archivedAt: null },
        select: { availableToBook: true },
      });

      const asset = await tx.asset.update({
        where: { id, organizationId, archivedAt: null },
        data: { availableToBook },
      });

      if (before && before.availableToBook !== availableToBook) {
        await createNote(
          {
            content: buildAvailableToBookChangeNote({
              userLink,
              availableToBook,
            }),
            type: "UPDATE",
            userId,
            assetId: id,
            organizationId,
          },
          tx
        );
        await recordEvent(
          buildAvailableToBookChangeEvent({
            organizationId,
            userId,
            assetId: id,
            availableToBook,
          }),
          tx
        );
      }

      return asset;
    });
  } catch (cause) {
    if (isLikeShelfError(cause)) {
      throw cause;
    }

    const archivedMidWrite = await archivedMidWriteError(
      cause,
      { id, organizationId },
      { id, organizationId }
    );
    if (archivedMidWrite) {
      throw archivedMidWrite;
    }

    throw maybeUniqueConstraintViolation(cause, "Asset", {
      additionalData: { id },
    });
  }
}

/**
 * Enriches CHECKED_OUT assets with booking custodian info as a synthetic `custody` property.
 *
 * Previously this made a separate DB query (N+1 pattern). Now the booking custodian
 * data is included in the initial asset query via `assetIndexFields`, so this function
 * just reads the active booking from `asset.bookings` directly — no DB call needed.
 *
 * @param assets - Assets with `bookingAssets` already included from the initial query
 * @returns The same assets array with `custody.custodian` added for checked-out assets
 */
export function updateAssetsWithBookingCustodians<
  T extends Asset & {
    bookingAssets?: Array<{
      booking?: {
        id: string;
        status?: string;
        custodianTeamMember?: { name: string } | null;
        custodianUser?: {
          firstName: string | null;
          lastName: string | null;
          displayName: string | null;
          profilePicture: string | null;
        } | null;
        [key: string]: unknown;
      };
      [key: string]: unknown;
    }>;
  },
>(assets: T[]) {
  const checkedOutAssetIds = new Set(
    assets.filter((a) => a.status === "CHECKED_OUT").map((a) => a.id)
  );

  if (checkedOutAssetIds.size === 0) {
    return assets;
  }

  /**
   * Map over assets and use the already-included bookingAssets data
   * to build the same custody shape the UI expects.
   */
  return assets.map((a) => {
    if (!checkedOutAssetIds.has(a.id)) {
      return a;
    }

    // When the availability view is active, bookingAssets may include RESERVED
    // entries alongside ONGOING/OVERDUE. Pick the active checkout explicitly.
    const bookingAsset =
      a.bookingAssets?.find(
        (ba) =>
          "booking" in ba &&
          ba.booking &&
          "status" in ba.booking &&
          (ba.booking.status === "ONGOING" || ba.booking.status === "OVERDUE")
      ) ?? a.bookingAssets?.[0];
    const booking = bookingAsset?.booking;
    const custodianUser = booking?.custodianUser;
    const custodianTeamMember = booking?.custodianTeamMember;

    /** If there is a custodian user, use its data to display the name */
    if (custodianUser) {
      return {
        ...a,
        custody: {
          custodian: {
            // Prioritizes displayName, falls back to firstName + lastName
            name: resolveUserDisplayName(custodianUser),
            user: {
              firstName: custodianUser.firstName || "",
              lastName: custodianUser.lastName || "",
              profilePicture: custodianUser.profilePicture || null,
            },
          },
        },
      };
    }

    /** If there is a custodian teamMember, use its name */
    if (custodianTeamMember) {
      return {
        ...a,
        custody: {
          custodian: {
            name: custodianTeamMember.name,
          },
        },
      };
    }

    /** Data integrity edge case: asset is CHECKED_OUT but booking has no custodian assigned */
    Logger.warn(
      new ShelfError({
        cause: null,
        message: "Couldn't find custodian for asset",
        additionalData: { assetId: a.id, status: a.status },
        label,
      })
    );

    return a;
  });
}

/**
 * Checks if an error indicates the storage object was not found.
 * Walks both additionalData and the cause chain to handle
 * Supabase StorageApiError wrapped by ShelfError.
 */
export function isStorageObjectNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;

  if (
    "additionalData" in error &&
    error.additionalData &&
    typeof error.additionalData === "object" &&
    "errorMessage" in error.additionalData &&
    typeof error.additionalData.errorMessage === "string" &&
    error.additionalData.errorMessage.toLowerCase().includes("object not found")
  ) {
    return true;
  }

  if ("cause" in error && error.cause) {
    if (
      error.cause instanceof Error &&
      error.cause.message.toLowerCase().includes("object not found")
    ) {
      return true;
    }
    return isStorageObjectNotFound(error.cause);
  }

  return false;
}

/**
 * Bounds for one {@link refreshExpiredAssetImages} call on a read path.
 *
 * Signing runs on the request path, one storage call per image, and
 * `createSignedUrl` retries with backoff when storage is slow or rate-limited.
 * A list without pagination (a booking, a kit, an audit) can hold hundreds of
 * lapsed photos, so an unbounded pass could outlast a client's request timeout.
 * With these bounds a call re-signs at most `maxRefreshes` rows and starts no
 * new batch once `timeBudgetMs` has passed, so the worst case is one batch past
 * the budget. Rows it does not reach keep their stored URL for that response;
 * the rows it re-signs are written back, so each later load repairs the next
 * slice.
 */
export const ASSET_IMAGE_RESIGN_LIMITS = {
  maxRefreshes: 100,
  timeBudgetMs: 2_500,
} as const;

/** The image columns a row needs for its lapsed photo to be re-signed. */
type ResignableAssetImageRow = {
  id: string;
  mainImage: string | null;
  mainImageExpiration: Date | null;
  thumbnailImage?: string | null;
};

/** Optional bounds for one re-sign pass; see {@link ASSET_IMAGE_RESIGN_LIMITS}. */
type AssetImageResignBounds = {
  /** Re-sign at most this many lapsed rows, taken in input order. */
  maxRefreshes?: number;
  /** Start no new batch once this many milliseconds have passed. */
  timeBudgetMs?: number;
};

/**
 * Re-signs lapsed asset photo URLs server-side.
 *
 * `Asset.mainImage` and `Asset.thumbnailImage` are signed storage URLs that stop
 * loading once `mainImageExpiration` passes. The web can repair one from the
 * browser, but the companion app draws the URL it receives and has no repair
 * flow, so every read path that sends asset photos to it re-signs them here
 * first. On web lists it also saves N+1 calls to /api/asset/refresh-main-image.
 *
 * Only existing thumbnail URLs are re-signed. A missing thumbnail is not
 * generated, which would mean downloading and re-uploading the image.
 *
 * Each re-signed URL is written back to its asset in a deferred `updateMany`,
 * guarded on the URL that was read. That write also bumps `Asset.updatedAt`, so
 * opening a large booking, kit or audit refreshes "updated at" on every asset it
 * re-signs.
 *
 * The write-back is scoped to a workspace: a row that carries `organizationId`
 * uses its own, and rows selected without it take `options.organizationId`,
 * which the overloads require in that case.
 *
 * @param assets - Rows carrying the image columns.
 * @param options - The owning workspace for rows without one, and the bounds
 *   from {@link ASSET_IMAGE_RESIGN_LIMITS}. Unbounded when omitted.
 * @returns The rows in input order, index for index, with re-signed URLs merged
 *   in. A row that was not re-signed is returned as it came in.
 */
export async function refreshExpiredAssetImages<
  T extends ResignableAssetImageRow & { organizationId: string },
>(
  assets: T[],
  options?: AssetImageResignBounds & { organizationId?: string }
): Promise<T[]>;
export async function refreshExpiredAssetImages<
  T extends ResignableAssetImageRow,
>(
  assets: T[],
  options: AssetImageResignBounds & { organizationId: string }
): Promise<T[]>;
export async function refreshExpiredAssetImages(
  assets: Array<ResignableAssetImageRow & { organizationId?: string }>,
  options: AssetImageResignBounds & { organizationId?: string } = {}
): Promise<Array<ResignableAssetImageRow & { organizationId?: string }>> {
  const now = new Date();
  // A repeated id is the same asset: it is signed once, and that result applies
  // to every row carrying the id.
  const seenIds = new Set<string>();
  const expiredAssets = assets
    .filter(
      (a) =>
        a.mainImage &&
        a.mainImageExpiration &&
        new Date(a.mainImageExpiration) < now
    )
    .filter((a) => {
      if (seenIds.has(a.id)) return false;
      seenIds.add(a.id);
      return true;
    })
    .slice(0, options.maxRefreshes)
    .flatMap((a) => {
      const ownerOrganizationId = a.organizationId ?? options.organizationId;
      // The overloads guarantee a workspace; a row without one is never signed,
      // so a write-back can never run unscoped.
      return ownerOrganizationId ? [{ ...a, ownerOrganizationId }] : [];
    });

  if (expiredAssets.length === 0) return assets;

  const BATCH_SIZE = 10;
  /** Short backoff to prevent retry storms when refresh fails */
  const BACKOFF_SECONDS = 30;

  /**
   * DB persist payloads collected while re-signing. Every write this function
   * would previously `await` inline (the re-signed URLs AND the retry-storm
   * backoff bumps) is buffered here and flushed OFF the awaited path in a
   * single background batch after the response value is built — the concurrent
   * `db.asset.update` burst on this read path was part of what exhausted the
   * Prisma pool (P2024). The response already carries the fresh URLs, so a
   * failed background write is harmless: the next load simply re-signs
   * (idempotent). Each entry is an `updateMany` guarded on the original
   * `mainImage`, so a deferred write can never overwrite an image that changed
   * between the read and the flush.
   */
  const pendingWrites: Array<{
    assetId: string;
    args: Prisma.AssetUpdateManyArgs;
  }> = [];

  // Buffer a backoff bump instead of writing it inline. Synchronous now (no DB
  // round-trip on the critical path); the actual write happens in the flush.
  // Guarded on the original `mainImage` (optimistic concurrency) so a stale
  // backoff can't land on an image that was replaced between read and flush.
  const applyBackoff = (asset: (typeof expiredAssets)[number]) => {
    const backoffExpiration = new Date(Date.now() + BACKOFF_SECONDS * 1000);
    pendingWrites.push({
      assetId: asset.id,
      args: {
        where: {
          id: asset.id,
          organizationId: asset.ownerOrganizationId,
          mainImage: asset.mainImage,
        },
        data: { mainImageExpiration: backoffExpiration },
      },
    });
  };

  const refreshAsset = async (asset: (typeof expiredAssets)[number]) => {
    try {
      const mainImagePath = extractStoragePath(asset.mainImage!, "assets");
      if (!mainImagePath) {
        // Can't extract path — apply backoff to avoid retrying every load
        applyBackoff(asset);
        return null;
      }

      // Refresh main image and thumbnail in parallel — they're independent
      // Supabase signed URL calls. This halves latency for assets with thumbnails.
      const thumbnailPath = asset.thumbnailImage
        ? extractStoragePath(asset.thumbnailImage, "assets")
        : null;

      const [newMainImageUrl, newThumbnailUrl] = await Promise.all([
        createSignedUrl({
          filename: mainImagePath,
          bucketName: "assets",
        }),
        thumbnailPath
          ? createSignedUrl({
              filename: thumbnailPath,
              bucketName: "assets",
            }).catch(() => {
              Logger.info(
                `Failed to refresh thumbnail for asset ${asset.id}, proceeding with mainImage only`
              );
              return null;
            })
          : Promise.resolve(null),
      ]);

      // 72h expiration reduces how often users hit the refresh path,
      // which blocks the loader while it generates new signed URLs.
      const newExpiration = threeDaysFromNow();

      const updateData: {
        mainImage: string;
        mainImageExpiration: Date;
        thumbnailImage?: string;
      } = {
        mainImage: newMainImageUrl,
        mainImageExpiration: newExpiration,
      };

      if (newThumbnailUrl) {
        updateData.thumbnailImage = newThumbnailUrl;
      }

      // Defer the persist off the awaited path — buffer the payload and let the
      // single background flush below write it. The response value returned here
      // is independent of whether/when this write lands, so the fresh URLs are
      // served immediately even if the write later fails. The guard makes the
      // write optimistic: if the image was replaced (e.g. by
      // updateAssetMainImage) between this read and the flush, the guard no
      // longer matches and the stale re-signed URL is silently skipped instead
      // of clobbering the newer image. We guard on thumbnailImage too, but only
      // when this write actually sets one — otherwise a mainImage-only refresh
      // (thumbnail re-sign failed) would be needlessly skipped by a thumbnail
      // that changed independently.
      pendingWrites.push({
        assetId: asset.id,
        args: {
          where: {
            id: asset.id,
            organizationId: asset.ownerOrganizationId,
            mainImage: asset.mainImage,
            ...(updateData.thumbnailImage !== undefined
              ? { thumbnailImage: asset.thumbnailImage }
              : {}),
          },
          data: updateData,
        },
      });

      return {
        id: asset.id,
        mainImage: newMainImageUrl,
        mainImageExpiration: newExpiration,
        ...(newThumbnailUrl ? { thumbnailImage: newThumbnailUrl } : {}),
      };
    } catch (error) {
      // This block only wraps extractStoragePath + createSignedUrl now — the DB
      // persist was deferred to the background flush — so no Prisma P2025 can
      // surface here; the flush's guarded updateMany handles deleted/changed
      // rows (count 0, no throw).

      // File deleted from storage — expected, not a bug
      if (isStorageObjectNotFound(error)) {
        Logger.info(
          `Image file not found in storage for asset ${asset.id}, applying backoff`
        );
        applyBackoff(asset);
        return null;
      }

      // Preserve shouldBeCaptured from original error if present
      const shouldCapture =
        error &&
        typeof error === "object" &&
        "shouldBeCaptured" in error &&
        typeof error.shouldBeCaptured === "boolean"
          ? error.shouldBeCaptured
          : true;

      Logger.error(
        new ShelfError({
          cause: error,
          message: `Failed to refresh expired image URLs for asset ${asset.id}`,
          additionalData: { assetId: asset.id },
          label: "Assets",
          shouldBeCaptured: shouldCapture,
        })
      );

      applyBackoff(asset);
      throw error;
    }
  };

  const refreshResults: PromiseSettledResult<{
    id: string;
    mainImage: string;
    mainImageExpiration: Date;
    thumbnailImage?: string;
  } | null>[] = [];

  const startedAt = Date.now();
  for (let i = 0; i < expiredAssets.length; i += BATCH_SIZE) {
    // Start no new batch once the time budget is spent. Rows not reached keep
    // their stored URL and get no backoff, so the next load picks them up.
    if (
      i > 0 &&
      options.timeBudgetMs !== undefined &&
      Date.now() - startedAt >= options.timeBudgetMs
    ) {
      break;
    }
    const batch = expiredAssets.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.allSettled(
      batch.map((asset) => refreshAsset(asset))
    );
    refreshResults.push(...batchResults);
  }

  const refreshedMap = new Map<
    string,
    {
      mainImage: string;
      mainImageExpiration: Date;
      thumbnailImage?: string;
    }
  >();
  for (const result of refreshResults) {
    if (result.status === "fulfilled" && result.value) {
      const entry: {
        mainImage: string;
        mainImageExpiration: Date;
        thumbnailImage?: string;
      } = {
        mainImage: result.value.mainImage,
        mainImageExpiration: result.value.mainImageExpiration,
      };
      if (result.value.thumbnailImage) {
        entry.thumbnailImage = result.value.thumbnailImage;
      }
      refreshedMap.set(result.value.id, entry);
    }
  }

  // Flush all buffered writes (re-signed URLs + backoff bumps) OFF the awaited
  // path in a fire-and-forget background task. Each write goes through the
  // shared, process-wide background-write limiter (withBackgroundWriteSlot), so
  // no matter how many /assets index loads run concurrently — or how many other
  // features defer background writes — the aggregate can never exceed
  // MAX_CONCURRENT_BACKGROUND_WRITES connections at once and starve the reads
  // this deferral protects (P2024). Running on a long-lived Node server (Fly),
  // the writes still complete after the response is sent — which is the intent.
  // Every failure is swallowed and logged (never rethrown): the fresh URL is
  // already served and the next load simply re-signs, so the write is
  // idempotent and non-critical.
  if (pendingWrites.length > 0) {
    void Promise.all(
      pendingWrites.map(({ assetId, args }) =>
        // updateMany (not update) applies the guard in args.where: count 0 means
        // the row was deleted OR its image changed since the read, so there is
        // nothing safe to persist. Both are expected no-ops, and updateMany
        // returns count 0 rather than throwing P2025, so those cases need no
        // per-write error handling.
        withBackgroundWriteSlot(() => db.asset.updateMany(args)).catch(
          (error: unknown) => {
            // why: URL already served; log as a warning so a persist failure
            // never becomes an unhandled rejection or a Sentry error.
            Logger.warn(
              new ShelfError({
                cause: error,
                message:
                  "Background persist of refreshed asset image URLs failed",
                additionalData: { assetId },
                label: "Assets",
                shouldBeCaptured: false,
              })
            );
          }
        )
      )
    ).catch(() => {
      // Extra guard: per-write errors are already swallowed above, but keep the
      // outer background promise from ever surfacing as an unhandled rejection.
    });
  }

  return assets.map((a) => {
    const refreshed = refreshedMap.get(a.id);
    if (refreshed) {
      return { ...a, ...refreshed };
    }
    return a;
  });
}

export async function bulkDeleteAssets({
  assetIds,
  organizationId,
  userId,
  currentSearchParams,
  settings,
  lastAuditDateAccess,
  bookableScope,
  confirmation,
  timeZone = "UTC",
}: {
  assetIds: Asset["id"][];
  organizationId: Asset["organizationId"];
  userId: User["id"];
  currentSearchParams?: string | null;
  settings: AssetIndexSettings;
  /**
   * How the caller may use the last audit date, from `lastAuditDateAccessFor`.
   * A select-all `lastAuditDate` filter without `available` access refuses the
   * whole selection.
   */
  lastAuditDateAccess: LastAuditDateAccess;
  /**
   * The caller's list scope, from `resolveBookableListScope`; `null` for a
   * member who sees every asset. "Select all" expands to the assets the
   * caller's list showed, never past it.
   */
  bookableScope: BookableListScope | null;
  /**
   * The number the user typed in the delete dialog. Must equal the number of
   * assets this call removes, see {@link assertBulkDeleteConfirmed}.
   */
  confirmation: string | null | undefined;
  /**
   * Acting user's IANA timezone. Forwarded to the select-all id resolution so
   * built-in date-column filters truncate the day in the user's tz (avoids an
   * off-by-one for non-UTC users). Defaults to "UTC".
   */
  timeZone?: string;
}) {
  try {
    // Resolve IDs (works for both simple and advanced mode)
    const resolvedIds = await resolveAssetIdsForBulkOperation({
      assetIds,
      organizationId,
      currentSearchParams,
      settings,
      // Reachable only with an asset write permission, which BASE and
      // SELF_SERVICE do not hold, so the custodian filter needs no narrowing.
      allowedTeamMemberIds: "all",
      custodySearchScope: "all",
      timeZone,
      // Acts ON archived assets in the view the user selected from; reached
      // only with asset:archive / asset:delete (ADMIN, OWNER). Issue #382.
      honorArchivedView: true,
      lastAuditDateAccess,
      bookableScope,
    });

    /**
     * Read before the delete: the ids also feed the image file cleanup that
     * runs once the rows are gone. `title` is also selected so we can attach
     * it as `meta.title` on the `ASSET_DELETED` activity events emitted
     * post-delete (useful for activity feeds where the asset row no longer
     * exists to JOIN against).
     */
    const assets = await db.asset.findMany({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: permanent delete is allowed on archived assets, and their images must be cleaned up
      where: {
        id: { in: resolvedIds },
        organizationId,
      },
      select: { id: true, title: true },
    });

    // Before any write: the typed count must be the number about to go.
    assertBulkDeleteConfirmed({
      selectedIds: assetIds,
      confirmation,
      matchedCount: assets.length,
      noun: { one: "asset", many: "assets" },
      label,
    });

    try {
      // Defense-in-depth: a bulk delete cascades across every asset relation
      // (notes, custody, codes, custom-field values, booking joins …), so a
      // large selection can creep past Prisma's 5s interactive-tx default and
      // abort with P2028 (Sentry SHELF-WEBAPP-1MJ). Bump the ceiling to 15s,
      // matching the booking-checkout precedent.
      await db.$transaction(
        async (tx) => {
          // Activity events — one ASSET_DELETED per asset, emitted in the
          // same tx as the deleteMany so a rollback nukes both. Emitted
          // BEFORE the delete so the rows still exist for cross-ref checks
          // (mirrors singular `deleteAsset`); `meta.title` survives the
          // row delete so activity feeds can render the name later.
          if (assets.length > 0) {
            await recordEvents(
              assets.map((asset) => ({
                organizationId,
                actorUserId: userId,
                action: "ASSET_DELETED" as const,
                entityType: "ASSET" as const,
                entityId: asset.id,
                assetId: asset.id,
                meta: { title: asset.title },
              })),
              tx
            );
          }

          await tx.asset.deleteMany({
            // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `assets` was fetched on lines 3659-3665 with where { id in resolvedIds, organizationId }; every id here is already org-proven
            where: { id: { in: assets.map((asset) => asset.id) } },
          });
        },
        { timeout: 15000 }
      );

      // Not awaited: it reads storage and the workspace's assets, never rejects.
      void removeImageFilesOfDeletedAssets({
        assetIds: assets.map((asset) => asset.id),
        organizationId,
      });
    } catch (cause) {
      throw new ShelfError({
        cause,
        message:
          "Something went wrong while deleting assets. The transaction was failed.",
        label: "Assets",
      });
    }
  } catch (cause) {
    // A refused confirmation carries the count to type in its additionalData.
    rethrowIfClientError(cause);

    const message =
      cause instanceof ShelfError
        ? cause.message
        : "Something went wrong while bulk deleting assets";

    throw new ShelfError({
      cause,
      message,
      additionalData: { assetIds, organizationId },
      label,
    });
  }
}

/**
 * Refuses a custody assignment when any of its assets stopped being AVAILABLE.
 *
 * Call it inside the assignment's transaction, after the asset rows are
 * locked (`lockAssetsForArchiveGuard`), so the statuses it reads cannot change
 * before the custody write. The message names each asset and what took it:
 * the new custodian when the caller may see everyone's custody or holds it
 * themselves, "another team member" otherwise.
 *
 * @param tx - The assignment's transaction client, holding the row locks
 * @param args.assetIds - Individually tracked assets about to be assigned
 * @param args.organizationId - The caller's organization
 * @param args.userId - The caller, to name their own custody to them
 * @param args.custodySearchScope - Whose custody the caller may see
 * @throws {ShelfError} 409 naming the assets that were taken, with
 *   `additionalData.assetIds` listing them
 */
async function assertStillAvailableForCustody(
  tx: Omit<ExtendedPrismaClient, ITXClientDenyList>,
  {
    assetIds,
    organizationId,
    userId,
    custodySearchScope,
  }: {
    assetIds: Asset["id"][];
    organizationId: Asset["organizationId"];
    userId: User["id"];
    custodySearchScope: CustodySearchScope;
  }
) {
  const taken = await tx.asset.findMany({
    where: {
      id: { in: assetIds },
      organizationId,
      archivedAt: null,
      status: { not: AssetStatus.AVAILABLE },
    },
    select: {
      id: true,
      title: true,
      status: true,
      custody: {
        select: {
          custodian: {
            select: {
              name: true,
              user: { select: { id: true, ...USER_NAME_SELECT } },
            },
          },
        },
      },
    },
    orderBy: { title: "asc" },
  });
  if (taken.length === 0) return;

  const whatTook = (asset: (typeof taken)[number]) => {
    if (asset.status === AssetStatus.CHECKED_OUT) {
      return `"${asset.title}" was checked out on a booking`;
    }
    return `"${asset.title}" was assigned to ${holderNameForViewer({
      custodian: asset.custody[0]?.custodian,
      viewerUserId: userId,
      canSeeAllCustody: custodySearchScope === "all",
    })}`;
  };

  throw new ShelfError({
    cause: null,
    title: "Asset no longer available",
    message: `${taken
      .map(whatTook)
      .join(
        "; "
      )} while this action was in progress. No custody was assigned. Remove ${
      taken.length === 1 ? "it" : "them"
    } from the list and try again.`,
    additionalData: { userId, assetIds: taken.map((asset) => asset.id) },
    label: "Assets",
    status: 409,
    shouldBeCaptured: false,
  });
}

/**
 * Assigns custody of multiple assets to a team member.
 *
 * Sets each asset's status to IN_CUSTODY, creates custody records linking
 * them to the custodian, and logs activity notes. Only AVAILABLE assets
 * can be assigned, and never an individually tracked kit member (custody of
 * that comes from its kit). Throws if any selected asset is either.
 *
 * Supports both explicit asset IDs and the ALL_SELECTED filter pattern
 * (via `currentSearchParams` + `settings`).
 *
 * @param params.custodianId - Team member ID from request input; validated
 *   against `organizationId` (cross-org IDOR guard) before any custody row
 *   is written
 * @param params.organizationId - The caller's validated organization ID
 * @throws {ShelfError} If the custodian does not belong to `organizationId`,
 *   if any selected asset is not AVAILABLE, or 400 if any selected
 *   individually tracked asset belongs to a kit, is archived or is out of
 *   service (`additionalData.reason` "out-of-service", naming the assets)
 * @throws {ShelfError} 409 when an asset stopped being AVAILABLE between the
 *   status read and the row lock (another assignment or a checkout committed
 *   first). Nothing is written; `additionalData.assetIds` names those assets.
 */
export async function bulkCheckOutAssets({
  userId,
  custodyAssign,
  assetIds,
  custodianId,
  custodianName,
  organizationId,
  currentSearchParams,
  settings,
  lastAuditDateAccess,
  bookableScope,
  timeZone = "UTC",
  allowedTeamMemberIds,
  custodySearchScope,
}: {
  userId: User["id"];
  /**
   * The caller's custody-assignment scope (`access.custody.assign`). With
   * `"self"` the service refuses to touch custody of anyone but the caller,
   * for every caller (web and mobile).
   */
  custodyAssign: RoleAccess["custody"]["assign"];
  assetIds: Asset["id"][];
  custodianId: TeamMember["id"];
  custodianName: TeamMember["name"];
  organizationId: Asset["organizationId"];
  currentSearchParams?: string | null;
  settings: AssetIndexSettings;
  /**
   * How the caller may use the last audit date, from `lastAuditDateAccessFor`.
   * A select-all `lastAuditDate` filter without `available` access refuses the
   * whole selection.
   */
  lastAuditDateAccess: LastAuditDateAccess;
  /**
   * The caller's list scope, from `resolveBookableListScope`; `null` for a
   * member who sees every asset. "Select all" expands to the assets the
   * caller's list showed, never past it.
   */
  bookableScope: BookableListScope | null;
  /**
   * Acting user's IANA timezone. Forwarded to the select-all id resolution so
   * built-in date-column filters truncate the day in the user's tz (avoids an
   * off-by-one for non-UTC users). Defaults to "UTC".
   */
  timeZone?: string;
  /**
   * Custodian ids the caller may filter a "select all" by. Required because
   * `asset: custody` is a SELF_SERVICE permission — without narrowing, a
   * self-service user could select-all filtered by a colleague's id and act on
   * exactly that person's assets.
   */
  allowedTeamMemberIds: AllowedCustodianFilterIds;
  /**
   * Whose custody a "select all" search matches by custodian name, from
   * `custodySearchScopeFor`. Required for the same reason as
   * `allowedTeamMemberIds`.
   */
  custodySearchScope: CustodySearchScope;
}) {
  try {
    // Resolve IDs (works for both simple and advanced mode)
    const resolvedIds = await resolveAssetIdsForBulkOperation({
      assetIds,
      organizationId,
      currentSearchParams,
      settings,
      allowedTeamMemberIds,
      custodySearchScope,
      timeZone,
      lastAuditDateAccess,
      bookableScope,
    });

    /**
     * In order to make notes for the assets we have to make this query to get info about assets
     */
    const [allAssets, user, custodianTeamMember] = await Promise.all([
      db.asset.findMany({
        where: {
          id: { in: resolvedIds },
          organizationId,
          archivedAt: null,
        },
        select: { id: true, title: true, status: true, type: true },
      }),
      getUserByID(userId, {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        } satisfies Prisma.UserSelect,
      }),
      // why: cross-org guard. `custodianId` comes from request input, so the
      // team-member lookup is org-scoped — a foreign-org team member resolves
      // to null here (and is hard-rejected by the assert inside the tx below)
      // so custody can never be granted to a custodian from another workspace.
      db.teamMember.findFirst({
        where: { id: custodianId, organizationId },
        select: {
          name: true,
          user: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              displayName: true,
            },
          },
        },
      }),
    ]);

    /**
     * A caller whose scope is `self` may assign only to themselves. Enforced
     * here so every caller, web and mobile, gets it.
     */
    if (custodyAssign === "self" && custodianTeamMember?.user?.id !== userId) {
      throw new ShelfError({
        cause: null,
        title: "Action not allowed",
        message: "Self user can only assign custody to themselves only.",
        additionalData: { userId, assetIds, custodianId },
        label: "Assets",
        status: 403,
        shouldBeCaptured: false,
      });
    }

    // Archived assets are out of service and take no custody. Checked after
    // the scope rule, so a caller who may not make this assignment at all is
    // told that, rather than to remove a row and be refused again.
    await assertAssetsAreNotArchived({
      assetIds: resolvedIds,
      organizationId,
      actorUserId: userId,
    });
    // Nothing new starts on an out-of-service asset. One in the selection
    // refuses the whole of it, naming each one so it can be deselected.
    await assertAssetsAreInService({
      assetIds: resolvedIds,
      organizationId,
      action: "custody",
      actorUserId: userId,
    });

    /**
     * Filter out QUANTITY_TRACKED assets — they require per-asset
     * quantity input and cannot participate in bulk custody operations.
     */
    const assets = allAssets.filter((a) => a.type !== "QUANTITY_TRACKED");
    const skippedQuantityTracked = allAssets.length - assets.length;

    if (assets.length === 0 && skippedQuantityTracked > 0) {
      throw new ShelfError({
        cause: null,
        message:
          "All selected assets are quantity-tracked. Quantity-tracked assets must be assigned custody individually with a specific quantity.",
        label: "Assets",
        shouldBeCaptured: false,
        status: 400,
      });
    }

    const assetsNotAvailable = assets.some(
      (asset) => asset.status !== "AVAILABLE"
    );

    if (assetsNotAvailable) {
      throw new ShelfError({
        cause: null,
        message:
          "There are some unavailable assets. Please make sure you are selecting only available assets.",
        label: "Assets",
        shouldBeCaptured: false,
        status: 400,
      });
    }

    /**
     * The ids this call will take custody of. Unique by construction —
     * `allAssets` comes from a `findMany`, so one row per asset — which is what
     * lets the guarded status write below compare its updated-row count against
     * this length to detect a raced checkout.
     */
    const assetIdsToCustody = assets.map((asset) => asset.id);

    /**
     * updateMany does not allow to create nested relationship rows
     * so we have to make two queries to bulk assign custody of assets
     * 1. Create custodies for all assets
     * 2. Update status of all assets to IN_CUSTODY
     */
    await db.$transaction(async (tx) => {
      // The archived check above is a read; an archive committing before this
      // write would still be modified. Re-checked under the row lock the
      // archive paths take, so the two serialize (issue #382).
      await lockAssetsForArchiveGuard(tx, resolvedIds, organizationId);
      await assertAssetsAreNotArchived(
        { assetIds: resolvedIds, organizationId, actorUserId: userId },
        tx
      );
      // Re-read under the same lock: taking an asset out of service updates
      // its row, so it cannot commit between this check and the custody write.
      await assertAssetsAreInService(
        {
          assetIds: resolvedIds,
          organizationId,
          action: "custody",
          actorUserId: userId,
        },
        tx
      );
      // why: hard cross-org guard inside the tx. Mirrors the org-scoped
      // validation pattern used by `updateBookingAssets`. This throws before
      // any custody row is written if `custodianId` belongs to another
      // organization, preventing a cross-tenant IDOR via the bulk endpoint.
      await assertTeamMemberBelongsToOrg(
        { teamMemberId: custodianId, organizationId },
        tx
      );

      // Custody of an individually tracked kit member comes from its kit.
      // This one call covers every caller: the web assets index bulk action,
      // the mobile bulk route and the mobile single-asset route.
      await assertNotKitMembers(tx, assetIdsToCustody, organizationId);

      // The `assetsNotAvailable` check above read the statuses before this
      // transaction took the row locks, so another assignment or a checkout
      // may have committed since. Re-read under the locks; the stale-custody
      // cleanup below must only ever see an asset that is still AVAILABLE,
      // or it would delete the custody row another request just granted.
      await assertStillAvailableForCustody(tx, {
        assetIds: assetIdsToCustody,
        organizationId,
        userId,
        custodySearchScope,
      });

      /** Clean up any stale custody records that may exist despite AVAILABLE status.
       * This prevents P2002 unique constraint violations when a previous
       * release/checkin updated status but failed to delete the custody row.
       *
       * `kitCustodyId: null` — only operator-assigned rows are stale here. The
       * `assetsNotAvailable` pre-check rejects an IN_CUSTODY asset, so a
       * kit-derived row reaching this point means status and custody have
       * already drifted apart; deleting it would orphan the KitCustody and
       * make the drift permanent. Scoping the delete keeps it for the assert
       * below, which refuses the assignment instead. */
      await tx.custody.deleteMany({
        where: { assetId: { in: assetIdsToCustody }, kitCustodyId: null },
      });

      await assertNoKitDerivedCustody(tx, assetIdsToCustody, organizationId);

      /**
       * Updating status of assets to IN_CUSTODY, before the custody rows.
       *
       * Routed through the shared guard so it cannot disturb `CHECKED_OUT`,
       * like every custody-driven status write. The under-lock re-check above
       * has already refused any asset that is no longer AVAILABLE, so the
       * count below is a backstop: if it ever falls short, writing the custody
       * row, note and CUSTODY_ASSIGNED event anyway would record a grant over
       * an asset that is out on a booking, so the whole batch rolls back.
       *
       * @see {@link file://./custody-status.server.ts}
       */
      const statusUpdatedCount = await setCustodyDrivenAssetStatus(
        tx,
        assetIdsToCustody,
        organizationId,
        AssetStatus.IN_CUSTODY
      );

      // Backstop for the guard above. 409 rather than the ShelfError default
      // of 500: the world moved under a valid request, which is the client's
      // cue to refresh, not a server fault worth capturing.
      if (statusUpdatedCount !== assetIdsToCustody.length) {
        throw new ShelfError({
          cause: null,
          title: "Asset is checked out",
          message:
            "Some of the selected assets were checked out while this action was in progress. No custody was assigned. Please refresh and try again.",
          additionalData: { userId, custodianId, assetIds: assetIdsToCustody },
          label: "Assets",
          status: 409,
          shouldBeCaptured: false,
        });
      }

      /** Creating custodies over assets */
      await tx.custody.createMany({
        data: assets.map((asset) => ({
          assetId: asset.id,
          teamMemberId: custodianId,
        })),
      });

      /** Creating notes for the assets */
      const actor = wrapUserLinkForNote({ ...user, id: userId });

      const custodianDisplay = custodianTeamMember
        ? wrapCustodianForNote({ teamMember: custodianTeamMember })
        : // Free-form fallback name, inside a `name` tag like every typed value.
          wrapNameForNote(custodianName);

      // why: `assets` is individual-only — QUANTITY_TRACKED were filtered out
      // above (they have no Custody.quantity in this path), so no unit count
      // is surfaced here. Qty-tracked grants go through `checkOutQuantity`.
      await tx.note.createMany({
        data: assets.map((asset) => ({
          content: `${actor} granted ${custodianDisplay} custody.`,
          type: "UPDATE",
          userId,
          assetId: asset.id,
        })),
      });

      // Activity events — one CUSTODY_ASSIGNED per asset, inside the tx.
      // why: individual-only (qty-tracked filtered out above), so no
      // meta.quantity — the qty-tracked path is `checkOutQuantity`.
      await recordEvents(
        assets.map((asset) => ({
          organizationId,
          actorUserId: userId,
          action: "CUSTODY_ASSIGNED",
          entityType: "ASSET",
          entityId: asset.id,
          assetId: asset.id,
          teamMemberId: custodianId,
          targetUserId: custodianTeamMember?.user?.id ?? undefined,
        })),
        tx
      );
    }, BULK_ASSET_TX_OPTIONS);

    return { success: true, skippedQuantityTracked };
  } catch (cause) {
    // A refusal of the selection (4xx) reaches the caller as thrown, so its
    // `additionalData` (for a 409, the assets that were taken) survives.
    rethrowIfClientError(cause);

    const message =
      cause instanceof ShelfError
        ? cause.message
        : "Something went wrong while bulk checking out assets.";

    throw new ShelfError({
      cause,
      message,
      additionalData: { assetIds, custodianId },
      label,
    });
  }
}

/**
 * Releases custody of multiple assets, returning them to AVAILABLE status.
 *
 * Deletes custody records, sets each asset's status to AVAILABLE, and logs
 * activity notes. Only assets that currently have custody can be released —
 * throws if any selected asset has no custody.
 *
 * Supports both explicit asset IDs and the ALL_SELECTED filter pattern
 * (via `currentSearchParams` + `settings`).
 *
 * @returns How many quantity-tracked assets were skipped, and the ids of the
 *   assets whose custody was released
 */
export async function bulkCheckInAssets({
  userId,
  custodyAssign,
  assetIds,
  organizationId,
  currentSearchParams,
  settings,
  lastAuditDateAccess,
  bookableScope,
  timeZone = "UTC",
  allowedTeamMemberIds,
  custodySearchScope,
}: {
  userId: User["id"];
  /**
   * The caller's custody-assignment scope (`access.custody.assign`). With
   * `"self"` the service refuses to touch custody of anyone but the caller,
   * for every caller (web and mobile).
   */
  custodyAssign: RoleAccess["custody"]["assign"];
  assetIds: Asset["id"][];
  organizationId: Asset["organizationId"];
  currentSearchParams?: string | null;
  settings: AssetIndexSettings;
  /**
   * How the caller may use the last audit date, from `lastAuditDateAccessFor`.
   * A select-all `lastAuditDate` filter without `available` access refuses the
   * whole selection.
   */
  lastAuditDateAccess: LastAuditDateAccess;
  /**
   * The caller's list scope, from `resolveBookableListScope`; `null` for a
   * member who sees every asset. "Select all" expands to the assets the
   * caller's list showed, never past it.
   */
  bookableScope: BookableListScope | null;
  /**
   * Acting user's IANA timezone. Forwarded to the select-all id resolution so
   * built-in date-column filters truncate the day in the user's tz (avoids an
   * off-by-one for non-UTC users). Defaults to "UTC".
   */
  timeZone?: string;
  /**
   * Custodian ids the caller may filter a "select all" by. Required for the
   * same reason as on `bulkCheckOutAssets` — releasing custody is reachable
   * with the SELF_SERVICE `asset: custody` permission.
   */
  allowedTeamMemberIds: AllowedCustodianFilterIds;
  /**
   * Whose custody a "select all" search matches by custodian name, from
   * `custodySearchScopeFor`. Required for the same reason as
   * `allowedTeamMemberIds`.
   */
  custodySearchScope: CustodySearchScope;
}) {
  try {
    // Resolve IDs (works for both simple and advanced mode)
    const resolvedIds = await resolveAssetIdsForBulkOperation({
      assetIds,
      organizationId,
      currentSearchParams,
      settings,
      allowedTeamMemberIds,
      custodySearchScope,
      timeZone,
      lastAuditDateAccess,
      bookableScope,
    });

    /**
     * In order to make notes for the assets we have to make this query to get info about assets
     */
    const [allAssets, user] = await Promise.all([
      db.asset.findMany({
        // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: unchanged behaviour; archived assets never hold custody, so they hit the existing without-custody error rather than being silently dropped
        where: {
          id: { in: resolvedIds },
          organizationId,
        },
        select: {
          id: true,
          title: true,
          type: true,
          custody: {
            // Ordered so `getPrimaryCustody` picks the same row every time:
            // the custodian it returns is written into the release note and
            // the CUSTODY_RELEASED event, so an arbitrary pick puts the wrong
            // name in the audit trail.
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            select: { id: true, custodian: { include: { user: true } } },
          },
        },
      }),
      getUserByID(userId, {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        } satisfies Prisma.UserSelect,
      }),
    ]);

    /**
     * Filter out QUANTITY_TRACKED assets — they require per-asset
     * quantity input and cannot participate in bulk custody operations.
     */
    const assets = allAssets.filter((a) => a.type !== "QUANTITY_TRACKED");
    const skippedQuantityTracked = allAssets.length - assets.length;

    if (assets.length === 0 && skippedQuantityTracked > 0) {
      throw new ShelfError({
        cause: null,
        message:
          "All selected assets are quantity-tracked. Quantity-tracked assets must have custody released individually.",
        label: "Assets",
        shouldBeCaptured: false,
        status: 400,
      });
    }

    const hasAssetsWithoutCustody = assets.some(
      (asset) => !hasCustody(asset.custody)
    );

    if (hasAssetsWithoutCustody) {
      throw new ShelfError({
        cause: null,
        message:
          "There are some assets without custody. Please make sure you are selecting assets with custody.",
        label: "Assets",
        shouldBeCaptured: false,
        status: 400,
      });
    }

    // A caller whose scope is `self` may release only custody assigned to
    // them. `Asset.custody` is a `Custody[]` (several custodians for
    // QUANTITY_TRACKED); the check rejects if ANY row belongs to someone else,
    // though quantity-tracked assets are filtered out above.
    if (
      custodyAssign === "self" &&
      assets.some((asset) =>
        (asset.custody ?? []).some((c) => c.custodian?.userId !== userId)
      )
    ) {
      throw new ShelfError({
        cause: null,
        title: "Action not allowed",
        message:
          "Self service user can only release custody of assets assigned to their user.",
        additionalData: { userId, assetIds },
        label: "Assets",
        status: 403,
        shouldBeCaptured: false,
      });
    }

    /**
     * updateMany does not allow to update nested relationship rows
     * so we have to make two queries to bulk release custody of assets
     * 1. Delete all custodies for all assets
     * 2. Update status of all assets to AVAILABLE
     */
    await db.$transaction(async (tx) => {
      /** Deleting custodies over assets. `kitCustodyId: null` — this release
       * owns only operator-assigned rows; kit-derived custody is the kit's to
       * remove, so it is scoped out of the delete and left for the assert
       * below to reject.
       * @see {@link assertNoKitDerivedCustody} for what that ordering does and
       * does not guarantee. */
      await tx.custody.deleteMany({
        where: {
          assetId: { in: assets.map((asset) => asset.id) },
          kitCustodyId: null,
        },
      });

      await assertNoKitDerivedCustody(
        tx,
        assets.map((asset) => asset.id),
        organizationId
      );

      /**
       * Updating status of assets to AVAILABLE.
       *
       * `status: { not: CHECKED_OUT }` — releasing custody must never put an
       * asset that is still out on a booking back onto the shelf. `Asset.status`
       * is a single column, so without the guard this bulk release advertised
       * physically-absent assets as free on every picker, index and
       * availability sum. Precedence
       * (`CHECKED_OUT` > `IN_CUSTODY` > `AVAILABLE`) matches
       * `reconcileAssetStatusForBookingExit`; the booking flows own the exit
       * from `CHECKED_OUT`.
       */
      await tx.asset.updateMany({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `assets` was fetched on lines 3948-3952 with where { id in resolvedIds, organizationId }; every id is already org-proven
        where: {
          id: { in: assets.map((asset) => asset.id) },
          status: { not: AssetStatus.CHECKED_OUT },
        },
        data: { status: AssetStatus.AVAILABLE },
      });

      /** Creating notes for the assets */
      // why: `assets` is individual-only — QUANTITY_TRACKED were filtered out
      // above (they have no Custody.quantity in this path), so no unit count
      // is surfaced here. Qty-tracked releases go through the per-unit path.
      const actor = wrapUserLinkForNote({ ...user, id: userId });
      await tx.note.createMany({
        data: assets.map((asset) => {
          const custodian = getPrimaryCustody(asset.custody)?.custodian;
          // The team member's own name stands in when the account has none.
          const custodianName = resolveTeamMemberName(custodian).trim();
          const custodianDisplay = custodian?.user
            ? wrapUserLinkForNote({
                ...custodian.user,
                displayName: custodianName,
              })
            : custodianName
            ? wrapNameForNote(custodianName)
            : "**Unknown Custodian**";
          // The note is on the asset's own page, so its title is not a link.
          return {
            content: `${actor} has released ${custodianDisplay}'s custody over ${wrapNameForNote(
              asset.title
            )}`,
            type: "UPDATE",
            userId,
            assetId: asset.id,
          };
        }),
      });

      // Activity events — one CUSTODY_RELEASED per asset, inside the tx.
      // Phase 2 turned `Asset.custody` into a `Custody[]` array, so we
      // use the same `getPrimaryCustody` helper as the note above to pick
      // a representative custodian for the event.
      // why: individual-only (qty-tracked filtered out above), so no
      // meta.quantity — the qty-tracked release path is per-unit.
      await recordEvents(
        assets.map((asset) => {
          const primaryCustody = getPrimaryCustody(asset.custody);
          return {
            organizationId,
            actorUserId: userId,
            action: "CUSTODY_RELEASED",
            entityType: "ASSET",
            entityId: asset.id,
            assetId: asset.id,
            teamMemberId: primaryCustody?.custodian?.id,
          };
        }),
        tx
      );
    });

    return {
      success: true,
      skippedQuantityTracked,
      releasedAssetIds: assets.map((asset) => asset.id),
    };
  } catch (cause) {
    const message =
      cause instanceof ShelfError
        ? cause.message
        : "Something went wrong while bulk checking in assSets.";

    throw new ShelfError({
      cause,
      message,
      additionalData: { assetIds, userId },
      label,
    });
  }
}

export async function bulkUpdateAssetLocation({
  userId,
  assetIds,
  organizationId,
  newLocationId,
  currentSearchParams,
  settings,
  lastAuditDateAccess,
  bookableScope,
  timeZone = "UTC",
  quantityTracked = "skip",
}: {
  userId: User["id"];
  assetIds: Asset["id"][];
  organizationId: Asset["organizationId"];
  newLocationId?: Location["id"] | null;
  /**
   * What to do with QUANTITY_TRACKED assets in the selection, which this path
   * cannot place (a placement needs a unit count per location):
   * - `"skip"` (default): move the rest and leave them where they are. For a
   *   caller that has told the user up front, as the asset index dialog does.
   * - `"refuse"`: move no assets and name the ones in the way. For a caller that
   *   submits an explicit list and reports one result for it, such as a
   *   scanner, where a skipped row would read as moved.
   */
  quantityTracked?: "skip" | "refuse";
  currentSearchParams?: string | null;
  settings: AssetIndexSettings;
  /**
   * How the caller may use the last audit date, from `lastAuditDateAccessFor`.
   * A select-all `lastAuditDate` filter without `available` access refuses the
   * whole selection.
   */
  lastAuditDateAccess: LastAuditDateAccess;
  /**
   * The caller's list scope, from `resolveBookableListScope`; `null` for a
   * member who sees every asset. "Select all" expands to the assets the
   * caller's list showed, never past it.
   */
  bookableScope: BookableListScope | null;
  /**
   * Acting user's IANA timezone. Forwarded to the select-all id resolution so
   * built-in date-column filters truncate the day in the user's tz (avoids an
   * off-by-one for non-UTC users). Defaults to "UTC".
   */
  timeZone?: string;
}) {
  try {
    // Resolve IDs (works for both simple and advanced mode)
    const resolvedIds = await resolveAssetIdsForBulkOperation({
      assetIds,
      organizationId,
      currentSearchParams,
      settings,
      // Reachable only with an asset write permission, which BASE and
      // SELF_SERVICE do not hold, so the custodian filter needs no narrowing.
      allowedTeamMemberIds: "all",
      custodySearchScope: "all",
      timeZone,
      lastAuditDateAccess,
      bookableScope,
    });

    // Archived assets are frozen (issue #382): can't be edited in bulk either.
    await assertAssetsAreNotArchived({
      assetIds: resolvedIds,
      organizationId,
      actorUserId: userId,
    });

    /** We have to create notes for all the assets so we have make this query */
    const [assets, user] = await Promise.all([
      db.asset.findMany({
        where: {
          id: { in: resolvedIds },
          organizationId,
          archivedAt: null,
        },
        select: {
          id: true,
          title: true,
          type: true,
          quantity: true,
          // We only care about the primary placement here (the bulk
          // location update sets a single new location per asset).
          assetLocations: {
            select: {
              locationId: true,
              location: { select: { id: true, name: true } },
            },
          },
          assetKits: { select: { kit: { select: { id: true, name: true } } } },
        },
      }),
      getUserByID(userId, {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        } satisfies Prisma.UserSelect,
      }),
    ]);

    /**
     * Filter out QUANTITY_TRACKED assets FIRST: this path never places them
     * (there is no unit count per asset here), so they must not be counted
     * against the kit-guard below. A qty-tracked asset that happens to be in
     * a kit would otherwise trip the kit-guard error although it is not being
     * moved. Same shape as the bulk-custody path (`bulkCheckOutAssets`).
     *
     * A selection that is ALL qty-tracked always throws. A mixed one follows
     * `quantityTracked`: skipped for a caller that warned the user up front
     * (the asset index dialog shows a `WarningBox`), refused for one that
     * reports a single result for an explicit list.
     */
    const nonQtyTracked = assets.filter(
      (a) => a.type !== AssetType.QUANTITY_TRACKED
    );
    const skippedQuantityTracked = assets.length - nonQtyTracked.length;
    if (quantityTracked === "refuse" && skippedQuantityTracked > 0) {
      // The titles are named because a caller may show this message as its
      // only feedback, with no way to mark the rows: the operator has to be
      // able to find them. Only the first few, so a long list stays readable.
      // "No assets were moved" and not "nothing": a caller can move kits
      // through a separate request that this refusal says nothing about.
      const NAMED_TITLES = 5;
      const skippedTitles = assets
        .filter((a) => a.type === AssetType.QUANTITY_TRACKED)
        .map((a) => a.title);
      const named = skippedTitles.slice(0, NAMED_TITLES).join(", ");
      const unnamed = skippedTitles.length - NAMED_TITLES;
      const one = skippedQuantityTracked === 1;
      throw new ShelfError({
        cause: null,
        message: `${skippedQuantityTracked} quantity-tracked ${
          one ? "asset" : "assets"
        } can't be moved this way, so no assets were moved: ${named}${
          unnamed > 0 ? ` and ${unnamed} more` : ""
        }. Remove ${one ? "it" : "them"} from the list, then set ${
          one ? "its" : "their"
        } placements, with a quantity per location, on the asset page.`,
        additionalData: {
          userId,
          organizationId,
          skippedQuantityTracked,
        },
        label: "Assets",
        status: 400,
        shouldBeCaptured: false,
      });
    }
    if (nonQtyTracked.length === 0 && skippedQuantityTracked > 0) {
      throw new ShelfError({
        cause: null,
        message:
          "All selected assets are quantity-tracked. Quantity-tracked assets must have their placements managed individually with a per-location quantity.",
        additionalData: {
          userId,
          organizationId,
          skippedQuantityTracked,
        },
        label: "Assets",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    // Kit-guard applies only to INDIVIDUAL assets that survive the
    // qty-tracked filter above. INDIVIDUAL in a kit really IS a
    // conflict — the kit owns its location and the BEFORE trigger
    // caps an INDIVIDUAL at one AssetLocation row, so we can't
    // additively place it elsewhere via this bulk path.
    const assetsInKits = nonQtyTracked.filter(
      (asset) => asset.assetKits?.[0]?.kit
    );
    if (assetsInKits.length > 0) {
      const kitNames = Array.from(
        new Set(assetsInKits.map((asset) => asset.assetKits?.[0]?.kit?.name))
      ).join(", ");
      throw new ShelfError({
        cause: null,
        message: `Cannot update location for assets that belong to kits: ${kitNames}. Update the kit locations instead.`,
        additionalData: {
          assetIds: assetsInKits.map((asset) => asset.id),
          kitNames,
          userId,
          organizationId,
        },
        label: "Assets",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    // why: parity with the singular `updateAsset` path. When a location is
    // provided it MUST belong to the caller's org — hard-reject a foreign/
    // invalid id instead of silently coercing it to "remove location"
    // (which previously returned success while clearing the asset's location).
    // An empty/absent `newLocationId` is a legitimate "remove location" op.
    let newLocation: Awaited<ReturnType<typeof db.location.findFirst>> = null;
    if (newLocationId) {
      await assertLocationBelongsToOrg({
        locationId: newLocationId,
        organizationId,
      });
      newLocation = await db.location.findFirst({
        where: { id: newLocationId, organizationId },
      });
    }

    // Filter out assets already at the target location (qty-tracked
    // already filtered above; only INDIVIDUAL reach this point).
    const assetsToUpdate = nonQtyTracked.filter(
      (a) => getPrimaryLocation(a)?.id !== newLocation?.id
    );

    await db.$transaction(async (tx) => {
      // The archived check above is a read; an archive committing before this
      // write would still be modified. Re-checked under the row lock the
      // archive paths take, so the two serialize (issue #382). Only the rows
      // this call writes need the lock: an asset already at the target
      // location is not written, so an archive racing it changes nothing.
      const idsToUpdate = assetsToUpdate.map((asset) => asset.id);
      await lockAssetsForArchiveGuard(tx, idsToUpdate, organizationId);
      await assertAssetsAreNotArchived(
        { assetIds: idsToUpdate, organizationId, actorUserId: userId },
        tx
      );
      if (assetsToUpdate.length > 0) {
        // Per-asset MANUAL pivot replace. Drop the asset's existing
        // manual rows (kit-driven rows survive — they're owned by the
        // kit's flow), then create the new one (skipped when
        // clearing). The DEFERRED sum-within-total trigger re-checks
        // at COMMIT. INDIVIDUAL-only at this point — qty-tracked were
        // filtered out above.
        await tx.assetLocation.deleteMany({
          where: {
            assetId: { in: assetsToUpdate.map((a) => a.id) },
            assetKitId: null,
          },
        });
        if (newLocation) {
          await tx.assetLocation.createMany({
            data: assetsToUpdate.map((asset) => ({
              assetId: asset.id,
              locationId: newLocation.id,
              organizationId,
              quantity:
                asset.type === AssetType.QUANTITY_TRACKED && asset.quantity
                  ? asset.quantity
                  : 1,
            })),
          });
        }

        /**
         * Creating notes for the assets.
         *
         * why: `assetsToUpdate` is derived from `nonQtyTracked` — this bulk
         * path filters out QUANTITY_TRACKED assets entirely (see the
         * `nonQtyTracked` filter above; they must manage placements per-row
         * with a quantity). So these notes/events are INDIVIDUAL-only and
         * intentionally carry no unit count.
         */
        await tx.note.createMany({
          data: assetsToUpdate.map((asset) => {
            const isRemoving = !newLocationId;

            const content = getLocationUpdateNoteContent({
              currentLocation: getPrimaryLocation(asset),
              newLocation,
              userId,
              firstName: user?.firstName ?? "",
              lastName: user?.lastName ?? "",
              displayName: user?.displayName,
              isRemoving,
            });

            return {
              content,
              type: "UPDATE",
              userId,
              assetId: asset.id,
            };
          }),
        });

        // Activity events — one ASSET_LOCATION_CHANGED per asset, inside the
        // tx. INDIVIDUAL-only (qty-tracked filtered out above), so no
        // `meta.quantity`.
        await recordEvents(
          assetsToUpdate.map((asset) => ({
            organizationId,
            actorUserId: userId,
            action: "ASSET_LOCATION_CHANGED",
            entityType: "ASSET",
            entityId: asset.id,
            assetId: asset.id,
            locationId: newLocation?.id ?? undefined,
            field: "locationId",
            fromValue: getPrimaryLocation(asset)?.id ?? null,
            toValue: newLocation?.id ?? null,
          })),
          tx
        );

        /**
         * The location's Activity tab commits with the move, like the asset
         * notes and events above: a line lost after the commit could never
         * be recreated, because a retry finds the assets already at the
         * target. Quantity-tracked assets are filtered out of this path, and
         * an asset already at the target moves nowhere.
         */
        await createAssetLocationMoveNotes(
          {
            moves: assetsToUpdate.map((asset) => ({
              asset,
              from: getPrimaryLocation(asset),
              to: newLocation,
            })),
            actor: { ...user, id: userId },
          },
          tx
        );
      }
    }, BULK_ASSET_TX_OPTIONS);

    // The count of quantity-tracked assets left where they were, so a caller
    // that let them be skipped can tell the user how many.
    return { success: true, skippedQuantityTracked };
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);

    throw new ShelfError({
      cause,
      message: isShelfError
        ? cause.message
        : "Something went wrong while bulk updating location.",
      additionalData: { userId, assetIds, newLocationId },
      label,
    });
  }
}

/**
 * Sets (or clears) the low-stock reorder point on many assets at once.
 *
 * Exists because `minQuantity` is the input the whole Stock status column
 * depends on, and almost nobody has set it: measured on a live workspace, 2 of
 * 12 quantity assets had one, and 0 of 10 in dev. Nothing in the product ever
 * asks for it, it is optional in the create form and in the CSV importer. A
 * column that tells a customer "no reorder point" on most of their catalogue,
 * with only a one-at-a-time cure, diagnoses a problem it cannot treat.
 *
 * INDIVIDUAL assets are skipped, not rejected. `minQuantity` is meaningless for
 * a single tracked object, and a mixed selection is the normal case in a
 * workspace that has both kinds, failing the whole batch because a camera came
 * along for the ride would make the action unusable on exactly the lists people
 * select from.
 *
 * @param args.assetIds - Selected ids, or the sentinel for "all matching".
 * @param args.minQuantity - The new reorder point, or `null` to clear it.
 * @param args.currentSearchParams - Live filters, used to resolve "select all".
 * @returns How many assets actually changed. The caller needs this to report
 *   honestly: a selection can be entirely individually-tracked assets, or
 *   already hold the threshold being applied, in which case nothing happened and
 *   saying "reorder point set" would be a lie.
 * @throws {ShelfError} If the write fails.
 */
export async function bulkUpdateAssetMinQuantity({
  userId,
  assetIds,
  organizationId,
  minQuantity,
  currentSearchParams,
  settings,
  lastAuditDateAccess,
  bookableScope,
  timeZone = "UTC",
}: {
  userId: string;
  assetIds: Asset["id"][];
  organizationId: Asset["organizationId"];
  minQuantity: number | null;
  currentSearchParams?: string | null;
  settings: AssetIndexSettings;
  /**
   * How the caller may use the last audit date, from `lastAuditDateAccessFor`.
   * Select-all drops a last audit date filter the caller may not query.
   */
  lastAuditDateAccess: LastAuditDateAccess;
  /**
   * The caller's list scope, from `resolveBookableListScope`; `null` for a
   * member who sees every asset. "Select all" expands to the assets the
   * caller's list showed, never past it.
   */
  bookableScope: BookableListScope | null;
  /** Acting user's IANA timezone, for select-all date-filter truncation. */
  timeZone?: string;
}) {
  try {
    const resolvedIds = await resolveAssetIdsForBulkOperation({
      assetIds,
      organizationId,
      currentSearchParams,
      settings,
      // Reachable only with an asset write permission, which BASE and
      // SELF_SERVICE do not hold, so the custodian filter needs no narrowing.
      allowedTeamMemberIds: "all",
      custodySearchScope: "all",
      lastAuditDateAccess,
      bookableScope,
      timeZone,
    });

    if (resolvedIds.length === 0) {
      return 0;
    }

    // Archived assets are frozen (issue #382): can't change their min quantity.
    await assertAssetsAreNotArchived({
      assetIds: resolvedIds,
      organizationId,
      actorUserId: userId,
    });

    // Org-scoped read, so every id below is already proven to belong here.
    // Quantity assets only, see the note on skipping INDIVIDUAL above.
    const assetsBeforeUpdate = await db.asset.findMany({
      where: {
        id: { in: resolvedIds },
        organizationId,
        archivedAt: null,
        type: AssetType.QUANTITY_TRACKED,
      },
      select: { id: true, minQuantity: true },
    });

    // Only rows that actually change, so the activity feed does not fill with
    // no-op entries when someone re-applies the same threshold.
    const assetsThatChange = assetsBeforeUpdate.filter(
      (asset) => (asset.minQuantity ?? null) !== minQuantity
    );

    if (assetsThatChange.length === 0) {
      return 0;
    }

    await db.$transaction(async (tx) => {
      await tx.asset.updateMany({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: assetsThatChange derives from assetsBeforeUpdate, fetched above with where { id in resolvedIds, organizationId }
        where: { id: { in: assetsThatChange.map((a) => a.id) } },
        data: { minQuantity },
      });

      // One event per asset that changed. ASSET_MIN_QUANTITY_CHANGED already
      // exists and is what the singular edit path emits, so the bulk action
      // keeps reporting parity with it.
      await recordEvents(
        assetsThatChange.map((asset) => ({
          organizationId,
          actorUserId: userId,
          action: "ASSET_MIN_QUANTITY_CHANGED" as const,
          entityType: "ASSET" as const,
          entityId: asset.id,
          assetId: asset.id,
          field: "minQuantity",
          fromValue: asset.minQuantity ?? null,
          toValue: minQuantity,
        })),
        tx
      );
    });

    // Changing a threshold moves assets into or out of the low-stock band, so
    // the `lowStockNotifiedAt` marker has to be brought up to date or the very
    // next stock movement fires an alert for an episode that is already known.
    // Silent and in one pass: the user just made this change deliberately and
    // can see the result, so no asset is worth an email. Best-effort, never
    // fails the committed threshold write.
    await syncLowStockMarkers({
      assetIds: assetsThatChange.map((asset) => asset.id),
      organizationId,
    });

    return assetsThatChange.length;
  } catch (cause) {
    // Keep a deliberate refusal's status and message (archived assets in the
    // selection, a last audit date filter the caller may not use).
    if (isLikeShelfError(cause)) throw cause;
    throw new ShelfError({
      cause,
      message: "Something went wrong while bulk updating the min quantity.",
      additionalData: { userId, assetIds, organizationId },
      label,
    });
  }
}

export async function bulkUpdateAssetCategory({
  userId,
  assetIds,
  organizationId,
  categoryId,
  currentSearchParams,
  settings,
  lastAuditDateAccess,
  bookableScope,
  timeZone = "UTC",
}: {
  userId: string;
  assetIds: Asset["id"][];
  organizationId: Asset["organizationId"];
  categoryId: Asset["categoryId"];
  currentSearchParams?: string | null;
  settings: AssetIndexSettings;
  /**
   * How the caller may use the last audit date, from `lastAuditDateAccessFor`.
   * A select-all `lastAuditDate` filter without `available` access refuses the
   * whole selection.
   */
  lastAuditDateAccess: LastAuditDateAccess;
  /**
   * The caller's list scope, from `resolveBookableListScope`; `null` for a
   * member who sees every asset. "Select all" expands to the assets the
   * caller's list showed, never past it.
   */
  bookableScope: BookableListScope | null;
  /**
   * Acting user's IANA timezone. Forwarded to the select-all id resolution so
   * built-in date-column filters truncate the day in the user's tz (avoids an
   * off-by-one for non-UTC users). Defaults to "UTC".
   */
  timeZone?: string;
}) {
  try {
    // Resolve IDs (works for both simple and advanced mode)
    const resolvedIds = await resolveAssetIdsForBulkOperation({
      assetIds,
      organizationId,
      currentSearchParams,
      settings,
      // Reachable only with an asset write permission, which BASE and
      // SELF_SERVICE do not hold, so the custodian filter needs no narrowing.
      allowedTeamMemberIds: "all",
      custodySearchScope: "all",
      timeZone,
      lastAuditDateAccess,
      bookableScope,
    });

    if (resolvedIds.length === 0) {
      return true;
    }

    // Archived assets are frozen (issue #382): can't change their category.
    await assertAssetsAreNotArchived({
      assetIds: resolvedIds,
      organizationId,
      actorUserId: userId,
    });

    // Fetch before-state so we can emit per-asset events and notes only for
    // assets whose category actually changes.
    const newCategoryId = categoryId || null;
    const assetsBeforeUpdate = await db.asset.findMany({
      where: {
        id: { in: resolvedIds },
        organizationId,
        archivedAt: null,
      },
      select: {
        id: true,
        category: { select: { id: true, name: true, color: true } },
      },
    });

    const assetsThatChange = assetsBeforeUpdate.filter(
      (asset) => (asset.category?.id ?? null) !== newCategoryId
    );

    if (assetsThatChange.length === 0) {
      return true;
    }

    // Fetch the new category once for note formatting AND to verify it
    // belongs to this organization. Without this check, a crafted
    // foreign-org `categoryId` would be written verbatim by `updateMany`.
    const newCategory = newCategoryId
      ? await db.category.findFirst({
          where: { id: newCategoryId, organizationId },
          select: { id: true, name: true, color: true },
        })
      : null;

    if (newCategoryId && !newCategory) {
      throw new ShelfError({
        cause: null,
        title: "Category not found",
        message:
          "The category you are trying to use does not exist or you do not have permission to access it.",
        additionalData: { categoryId: newCategoryId, organizationId, userId },
        label,
        status: 404,
        shouldBeCaptured: false,
      });
    }

    const changedIds = assetsThatChange.map((asset) => asset.id);

    // Built before the transaction so the user lookup does not run inside it.
    const userLink = await resolveUserLink({
      userId,
      loadUserForNotes: createLoadUserForNotes(userId),
    });
    const notes = assetsThatChange.flatMap((asset) => {
      const content = buildCategoryChangeNote({
        userLink,
        previous: asset.category,
        next: newCategory,
      });
      return content ? [{ assetId: asset.id, content }] : [];
    });

    await db.$transaction(
      async (tx) => {
        // The archived check above is a read; an archive committing before
        // this write would still be modified. Re-checked under the row lock
        // the archive paths take, so the two serialize (issue #382). Only the
        // rows this call writes need the lock: an asset already in the target
        // category is not written, so an archive racing it changes nothing.
        await lockAssetsForArchiveGuard(tx, changedIds, organizationId);
        await assertAssetsAreNotArchived(
          { assetIds: changedIds, organizationId, actorUserId: userId },
          tx
        );
        await tx.asset.updateMany({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: changedIds come from assetsBeforeUpdate, read with where { id in resolvedIds, organizationId }; every id is already org-proven
          where: { id: { in: changedIds } },
          data: { categoryId: newCategoryId },
        });

        // Activity events, one ASSET_CATEGORY_CHANGED per asset that changed.
        await recordEvents(
          assetsThatChange.map((asset) => ({
            organizationId,
            actorUserId: userId,
            action: "ASSET_CATEGORY_CHANGED" as const,
            entityType: "ASSET" as const,
            entityId: asset.id,
            assetId: asset.id,
            field: "categoryId",
            fromValue: asset.category?.id ?? null,
            toValue: newCategoryId,
          })),
          tx
        );

        // Notes commit with the change: a note lost after the commit could
        // never be recreated, because a retry finds nothing left to change.
        // One insert for the whole batch keeps this to a fixed number of
        // statements whatever the selection size.
        await createNotesPerAsset(
          { notes, type: "UPDATE", userId, organizationId },
          tx
        );
      },
      // Writing `categoryId` (an indexed column) rewrites every index entry
      // of each changed row, so this transaction grows with the selection.
      BULK_ASSET_TX_OPTIONS
    );

    return true;
  } catch (cause) {
    rethrowIfClientError(cause);
    throw new ShelfError({
      cause,
      message: "Something went wrong while bulk updating category.",
      additionalData: { userId, assetIds, organizationId, categoryId },
      label,
    });
  }
}

/** Outcome of a bulk asset model update, used to build an honest toast. */
export type BulkUpdateAssetModelResult = {
  /**
   * Whether the action linked assets to a model (`true`) or removed the link
   * (`false`). The caller must branch on this rather than on `modelName`,
   * which is only a label and can be blank.
   */
  linked: boolean;
  /**
   * How many assets the selection resolved to. Distinguishes "your filters
   * matched nothing" from "nothing needed changing", which read identically
   * from `updated: 0`.
   */
  resolved: number;
  /** Assets whose `assetModelId` actually changed. */
  updated: number;
  /** Of `updated`, how many were moved off a different model rather than grouped for the first time. */
  moved: number;
  /** Selected assets left untouched because models are individually-tracked only. */
  skippedQuantityTracked: number;
  /** Name of the target model, or `null` when the action removed the link. */
  modelName: string | null;
  /** Of `updated`, how many had empty fields the model's defaults filled. */
  filled: number;
};

/**
 * Links (or unlinks) many assets to a single AssetModel in one action.
 *
 * This is the bulk counterpart of the Asset Model picker on the asset edit
 * form. It exists so an existing library can be grouped into models without
 * editing assets one at a time or round-tripping through a CSV re-import.
 *
 * Behaviour worth knowing before you change it:
 * - QUANTITY_TRACKED assets are **skipped**, not rejected. An asset model
 *   describes N distinguishable units of one template, while a qty-tracked
 *   asset is a stock pool, so `createAsset`/`updateAsset` both refuse that
 *   link. A mixed selection is normal in a real library, so the batch applies
 *   to the individually-tracked assets and reports the skip. Only a selection
 *   with nothing eligible in it is an error.
 * - The model's defaults (category, valuation, custom field values) fill
 *   the EMPTY fields of the assets that join it, in the same transaction, and
 *   never overwrite a value an asset already has. See
 *   `applyAssetModelDefaultsToAssets`.
 * - One `ASSET_MODEL_CHANGED` event and one note per asset that actually
 *   changed, matching what the singular `updateAsset` path emits, as
 *   `.claude/rules/bulk-event-parity.md` requires. Both are written inside the
 *   transaction that makes the change: a note written after the commit can
 *   fail while the change is already durable, and the retry finds the asset on
 *   the target model and skips it, so that note could never be recreated. The
 *   notes are grouped by the model being left, since that is the only part of
 *   the sentence that varies, which keeps a large batch to a handful of
 *   statements.
 * - The rows are re-read inside the transaction and the events, notes and
 *   returned counts all come from that read, not from the read taken before
 *   it opened. Eligibility is re-checked there too, so an asset converted to
 *   quantity-tracked in between is not linked past the guard meant to stop it.
 *
 * @param params.assetIds - Selected asset ids, possibly `[ALL_SELECTED_KEY]`
 * @param params.assetModelId - Target model, or `null`/`""` to remove the link
 * @param params.currentSearchParams - Active index filters, used to resolve a
 *   cross-page "select all" into real ids
 * @param params.settings - Asset index settings; decides simple vs advanced
 *   filter resolution for that select-all
 * @returns Counts describing what actually happened, for the caller's toast
 * @throws {ShelfError} 404 when the model is not in this organization, 400
 *   when every selected asset is quantity-tracked
 */
export async function bulkUpdateAssetModel({
  userId,
  assetIds,
  organizationId,
  assetModelId,
  currentSearchParams,
  settings,
  lastAuditDateAccess,
  locale,
  currency,
  bookableScope,
}: {
  userId: string;
  assetIds: Asset["id"][];
  organizationId: Asset["organizationId"];
  assetModelId: Asset["assetModelId"];
  /** Request locale, for the valuation in the defaults-fill notes. */
  locale: string;
  /** Organization currency, for the valuation in the defaults-fill notes. */
  currency: Currency;
  currentSearchParams?: string | null;
  settings: AssetIndexSettings;
  /**
   * How the caller may use the last audit date, from `lastAuditDateAccessFor`.
   * A select-all `lastAuditDate` filter without `available` access refuses the
   * whole selection.
   */
  lastAuditDateAccess: LastAuditDateAccess;
  /**
   * The caller's list scope, from `resolveBookableListScope`; `null` for a
   * member who sees every asset. "Select all" expands to the assets the
   * caller's list showed, never past it.
   */
  bookableScope: BookableListScope | null;
}): Promise<BulkUpdateAssetModelResult> {
  try {
    // Resolve IDs (works for both simple and advanced mode)
    const resolvedIds = await resolveAssetIdsForBulkOperation({
      assetIds,
      organizationId,
      currentSearchParams,
      settings,
      // Reachable only with an asset write permission, which BASE and
      // SELF_SERVICE do not hold, so the custodian filter needs no narrowing.
      allowedTeamMemberIds: "all",
      custodySearchScope: "all",
      lastAuditDateAccess,
      bookableScope,
    });

    // Archived assets are frozen (issue #382): can't be edited in bulk either.
    await assertAssetsAreNotArchived({
      assetIds: resolvedIds,
      organizationId,
      actorUserId: userId,
    });

    /** An empty `assetModelId` is the "remove from asset model" request. */
    const newAssetModelId = assetModelId || null;
    const linked = newAssetModelId !== null;

    if (resolvedIds.length === 0) {
      return {
        linked,
        resolved: 0,
        updated: 0,
        moved: 0,
        skippedQuantityTracked: 0,
        modelName: null,
        filled: 0,
      };
    }

    // why: `connect`-style writes are not org-scoped by Prisma, so a crafted
    // foreign-org model id would otherwise be written verbatim onto this
    // org's assets. Shared guard per .claude/rules/org-scope-user-supplied-ids.
    let modelName: string | null = null;
    if (newAssetModelId) {
      // The guard returns the row it already had to read, so the toast label
      // costs no extra query.
      const model = await assertAssetModelBelongsToOrg({
        assetModelId: newAssetModelId,
        organizationId,
      });
      modelName = model.name;
    }

    /**
     * Before-state, org-scoped. This read is also the ownership proof for the
     * asset ids: `resolveAssetIdsForBulkOperation` returns a caller-supplied
     * list verbatim when it is not a select-all, so nothing upstream has
     * checked them against this organization yet.
     */
    const assetsBeforeUpdate = await db.asset.findMany({
      where: { id: { in: resolvedIds }, organizationId, archivedAt: null },
      select: {
        id: true,
        type: true,
        assetModelId: true,
        // The note names the model an asset is leaving, not just the one it
        // joins, so a reader can see what the change actually replaced.
        assetModel: { select: { id: true, name: true } },
      },
    });

    const individuals = assetsBeforeUpdate.filter(
      (asset) => asset.type !== AssetType.QUANTITY_TRACKED
    );
    const skippedQuantityTracked =
      assetsBeforeUpdate.length - individuals.length;

    /**
     * Only the LINK direction errors here. Removing a link from a set of
     * quantity-tracked assets is a legitimate no-op (they can never have had a
     * model), so failing it would teach a rule the user did not break.
     */
    if (linked && individuals.length === 0 && skippedQuantityTracked > 0) {
      throw new ShelfError({
        cause: null,
        title: "Asset model not allowed",
        message:
          "All selected assets are quantity-tracked. Asset models can only be linked to individually tracked assets.",
        additionalData: { organizationId, userId, assetModelId },
        label,
        status: 400,
        shouldBeCaptured: false,
      });
    }

    /** Skip rows that already point at the target so the counts stay honest. */
    const assetsThatChange = individuals.filter(
      (asset) => asset.assetModelId !== newAssetModelId
    );

    /**
     * Assets taken off another model rather than grouped for the first time.
     * Surfaced in the toast because it is the only signal that the previous
     * model's book-by-model availability pool just shrank.
     */
    let moved = newAssetModelId
      ? assetsThatChange.filter((asset) => asset.assetModelId !== null).length
      : 0;

    /**
     * Reported to the user, so it counts the rows the transaction actually
     * wrote rather than the rows this request first read.
     */
    let updated = assetsThatChange.length;

    /** Assets whose empty fields the target model's defaults filled. */
    let filled = 0;

    if (assetsThatChange.length > 0) {
      // Resolved once, outside the transaction: it can hit the user table, and
      // every note in this batch is written by the same person.
      const loadUserForNotes = createLoadUserForNotes(userId);
      const userLink = await resolveUserLink({ userId, loadUserForNotes });
      const newModel = newAssetModelId
        ? // Keyed on the id, never the name: a model saved with a
          // whitespace-only name trims to "", and branching on that would
          // report a real link as a removal.
          { id: newAssetModelId, name: modelName ?? "" }
        : null;

      // Defense-in-depth: the write, its events and its notes all run in here,
      // over a selection `resolveAssetIdsForBulkOperation` does not cap, so a
      // large one can exhaust Prisma's 5s default and abort with P2028 —
      // costing the user the model change itself, not just its history. Bump
      // the ceiling to 15s, matching `bulkAssignAssetTags` and
      // `bulkDeleteAssets`.
      await db.$transaction(
        async (tx) => {
          // The archived check above is a read; an archive committing before this
          // write would still be modified. Re-checked under the row lock the
          // archive paths take, so the two serialize (issue #382).
          await lockAssetsForArchiveGuard(tx, resolvedIds, organizationId);
          await assertAssetsAreNotArchived(
            { assetIds: resolvedIds, organizationId, actorUserId: userId },
            tx
          );
          /**
           * Re-read under the transaction. The rows above were read before it
           * opened, so a concurrent change would be overwritten here while the
           * event and note still named the model this request happened to see.
           * The trail has to describe the write that actually happened.
           */
          const current = await tx.asset.findMany({
            where: {
              id: { in: assetsThatChange.map((asset) => asset.id) },
              organizationId,
              archivedAt: null,
            },
            select: {
              id: true,
              type: true,
              assetModelId: true,
              assetModel: { select: { id: true, name: true } },
            },
          });
          // Eligibility is re-checked too, not just the current model: an asset
          // converted to quantity-tracked since the read above must not be
          // linked, and the check that rejected it ran on the stale row.
          const changing = current.filter(
            (asset) =>
              asset.type !== AssetType.QUANTITY_TRACKED &&
              asset.assetModelId !== newAssetModelId
          );
          updated = changing.length;
          moved = newAssetModelId
            ? changing.filter((asset) => asset.assetModelId !== null).length
            : 0;
          if (changing.length === 0) {
            return;
          }

          await tx.asset.updateMany({
            where: {
              id: { in: changing.map((asset) => asset.id) },
              organizationId,
            },
            data: { assetModelId: newAssetModelId },
          });

          // One event per asset that actually changed. A bulk model change has to
          // leave the same trail its singular counterpart does, or the activity
          // log reports a different history depending on which button was pressed.
          await recordEvents(
            changing.map((asset) => ({
              organizationId,
              actorUserId: userId,
              action: "ASSET_MODEL_CHANGED" as const,
              entityType: "ASSET" as const,
              entityId: asset.id,
              assetId: asset.id,
              field: "assetModelId",
              fromValue: asset.assetModelId ?? null,
              toValue: newAssetModelId,
            })),
            tx
          );

          /**
           * Notes commit with the write. A note written afterwards can fail once
           * the model change is already durable, and the retry is a no-op because
           * the asset now points at the target — so the note could never be
           * recreated.
           *
           * Grouped by the model being left, because that is the only part of the
           * sentence that varies: each group is one `createMany`, so a large
           * batch costs a handful of statements rather than one per asset.
           */
          const byPreviousModel = new Map<string, typeof changing>();
          for (const asset of changing) {
            const key = asset.assetModel?.id ?? "";
            const group = byPreviousModel.get(key);
            if (group) {
              group.push(asset);
            } else {
              byPreviousModel.set(key, [asset]);
            }
          }
          for (const group of byPreviousModel.values()) {
            const content = buildAssetModelChangeNote({
              userLink,
              previous: group[0].assetModel,
              next: newModel,
            });
            if (!content) continue;
            await createNotes(
              {
                content,
                type: "UPDATE",
                userId,
                assetIds: group.map((asset) => asset.id),
                organizationId,
              },
              tx
            );
          }

          // Joining a model fills the assets' empty fields from its defaults,
          // read in this transaction so the fill uses the defaults as they
          // are when the assets join.
          const modelDefaults = newAssetModelId
            ? await getAssetModelDefaults(
                { assetModelId: newAssetModelId, organizationId },
                tx
              )
            : null;
          if (modelDefaults) {
            ({ assetsFilled: filled } = await applyAssetModelDefaultsToAssets(
              tx,
              {
                organizationId,
                userId,
                userLink,
                model: modelDefaults,
                assetIds: changing.map((asset) => asset.id),
                currency,
                locale,
              }
            ));
          }
        },
        { timeout: 15000 }
      );
    }

    return {
      linked,
      /**
       * The org-verified count, not `resolvedIds.length`. A caller-supplied id
       * list comes back from the resolver verbatim, so counting it would report
       * "already in this asset model" for ids that simply are not in this
       * organization, when "matched no assets" is the truth.
       */
      resolved: assetsBeforeUpdate.length,
      updated,
      moved,
      /**
       * Only meaningful when linking. On the unlink path a quantity-tracked
       * asset was never going to change, so reporting it as "skipped" would
       * invent a failure.
       */
      skippedQuantityTracked: linked ? skippedQuantityTracked : 0,
      modelName,
      filled,
    };
  } catch (cause) {
    // why: the eligibility 400 and the cross-org 404 are the two errors the
    // user is meant to read. The generic wrapper keeps the status but replaces
    // the message, so re-throw our own errors untouched.
    if (isLikeShelfError(cause)) {
      throw cause;
    }

    throw new ShelfError({
      cause,
      message: "Something went wrong while bulk updating the asset model.",
      additionalData: { userId, assetIds, organizationId, assetModelId },
      label,
    });
  }
}

export async function bulkAssignAssetTags({
  userId,
  assetIds,
  organizationId,
  tagsIds,
  currentSearchParams,
  remove,
  settings,
  lastAuditDateAccess,
  bookableScope,
  timeZone = "UTC",
}: {
  userId: string;
  assetIds: Asset["id"][];
  organizationId: Asset["organizationId"];
  tagsIds: string[];
  currentSearchParams?: string | null;
  remove: boolean;
  settings: AssetIndexSettings;
  /**
   * How the caller may use the last audit date, from `lastAuditDateAccessFor`.
   * A select-all `lastAuditDate` filter without `available` access refuses the
   * whole selection.
   */
  lastAuditDateAccess: LastAuditDateAccess;
  /**
   * The caller's list scope, from `resolveBookableListScope`; `null` for a
   * member who sees every asset. "Select all" expands to the assets the
   * caller's list showed, never past it.
   */
  bookableScope: BookableListScope | null;
  /**
   * Acting user's IANA timezone. Forwarded to the select-all id resolution so
   * built-in date-column filters truncate the day in the user's tz (avoids an
   * off-by-one for non-UTC users). Defaults to "UTC".
   */
  timeZone?: string;
}) {
  try {
    // Resolve IDs (works for both simple and advanced mode)
    const resolvedIds = await resolveAssetIdsForBulkOperation({
      assetIds,
      organizationId,
      currentSearchParams,
      settings,
      // Reachable only with an asset write permission, which BASE and
      // SELF_SERVICE do not hold, so the custodian filter needs no narrowing.
      allowedTeamMemberIds: "all",
      custodySearchScope: "all",
      timeZone,
      lastAuditDateAccess,
      bookableScope,
    });

    if (resolvedIds.length === 0) {
      return true;
    }

    // Archived assets are frozen (issue #382): can't add/remove their tags.
    await assertAssetsAreNotArchived({
      assetIds: resolvedIds,
      organizationId,
      actorUserId: userId,
    });

    // Validate that every tag id belongs to this organization before
    // wiring it into the `connect`/`disconnect` payload. Prisma's nested
    // `connect: { id }` operation has no org scoping on its own, so a
    // crafted foreign-org tag id would otherwise be attached/detached.
    if (tagsIds.length > 0) {
      const orgTags = await db.tag.findMany({
        where: { id: { in: tagsIds }, organizationId },
        select: { id: true },
      });
      if (orgTags.length !== new Set(tagsIds).size) {
        throw new ShelfError({
          cause: null,
          title: "Tag not found",
          message:
            "One or more selected tags do not exist or you do not have permission to access them.",
          additionalData: { tagsIds, organizationId, userId },
          label,
          status: 404,
          shouldBeCaptured: false,
        });
      }
    }

    const loadUserForNotes = createLoadUserForNotes(userId);

    const previousTagsByAssetId = await db.asset
      .findMany({
        where: {
          id: { in: resolvedIds },
          organizationId,
          archivedAt: null,
        },
        select: {
          id: true,
          tags: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      })
      .then((assets) =>
        assets.reduce<Map<string, TagSummary[]>>((acc, asset) => {
          acc.set(asset.id, asset.tags);
          return acc;
        }, new Map())
      );

    // Defense-in-depth: this issues one `asset.update` per selected asset
    // inside the interactive tx (needed to diff each asset's tag set), so a
    // large selection serially exhausts Prisma's 5s default and aborts with
    // P2028 (Sentry SHELF-WEBAPP-1MH). Bump the ceiling to 15s.
    const updatedAssets = await db.$transaction(
      async (tx) => {
        // The archived check above is a read; an archive committing before this
        // write would still be modified. Re-checked under the row lock the
        // archive paths take, so the two serialize (issue #382).
        await lockAssetsForArchiveGuard(tx, resolvedIds, organizationId);
        await assertAssetsAreNotArchived(
          { assetIds: resolvedIds, organizationId, actorUserId: userId },
          tx
        );
        const results = await Promise.all(
          resolvedIds.map((id) =>
            tx.asset.update({
              where: { id, organizationId },
              data: {
                tags: {
                  [remove ? "disconnect" : "connect"]: tagsIds.map((tagId) => ({
                    id: tagId,
                  })),
                },
              },
              include: {
                tags: { select: { id: true, name: true } },
              },
            })
          )
        );

        // Activity events — one ASSET_TAGS_CHANGED per asset whose tag set
        // actually changed. Same shape as the singular `updateAsset` flow.
        const tagChangeEvents: Parameters<typeof recordEvents>[0] = [];
        for (const asset of results) {
          const previousTags = previousTagsByAssetId.get(asset.id) ?? [];
          const previousTagIds = new Set(previousTags.map((t) => t.id));
          const currentTagIds = new Set(asset.tags.map((t) => t.id));
          const setsDiffer =
            previousTagIds.size !== currentTagIds.size ||
            [...previousTagIds].some((t) => !currentTagIds.has(t));
          if (setsDiffer) {
            tagChangeEvents.push({
              organizationId,
              actorUserId: userId,
              action: "ASSET_TAGS_CHANGED",
              entityType: "ASSET",
              entityId: asset.id,
              assetId: asset.id,
              field: "tags",
              fromValue: [...previousTagIds],
              toValue: [...currentTagIds],
            });
          }
        }
        if (tagChangeEvents.length > 0) {
          await recordEvents(tagChangeEvents, tx);
        }

        return results;
      },
      { timeout: 15000 }
    );

    await Promise.all(
      updatedAssets.map((asset) =>
        createTagChangeNoteIfNeeded({
          assetId: asset.id,
          organizationId,
          userId,
          previousTags: previousTagsByAssetId.get(asset.id) ?? [],
          currentTags: asset.tags,
          loadUserForNotes,
        })
      )
    );

    // ASSET_TAGS_CHANGED events are emitted inside the $transaction above
    // (per the use-record-event rule — the tx-wrapped emission is the
    // authoritative one). Pre-merge HEAD had a second post-tx emission for
    // the same events; that was a duplicate left over from before PR
    // #2495 wrapped the tag updates in a transaction. Dropped here.
    return true;
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);

    throw new ShelfError({
      cause,
      message: isShelfError
        ? cause.message
        : "Something went wrong while bulk updating tags.",
      additionalData: { userId, assetIds, organizationId, tagsIds },
      label,
    });
  }
}

/**
 * Turns the "Available for bookings" switch on or off for many assets,
 * including a cross-page "select all".
 *
 * Leaves the same trail as {@link updateAssetBookingAvailability}: one UPDATE
 * note and one `ASSET_AVAILABLE_TO_BOOK_CHANGED` event per asset whose value
 * actually changes, written in the transaction that makes the change. Assets
 * already at the target value are skipped, as are assets archived after the
 * archived check.
 *
 * @param params.userId - The acting user, named in every note and event
 * @param params.type - The value to set
 * @returns `true` once the change is committed
 * @throws {ShelfError} 400 when the selection holds an archived asset, or a
 *   select-all filter the caller may not use
 */
export async function bulkMarkAvailability({
  userId,
  organizationId,
  assetIds,
  type,
  currentSearchParams,
  settings,
  lastAuditDateAccess,
  bookableScope,
  timeZone = "UTC",
}: {
  userId: User["id"];
  organizationId: Asset["organizationId"];
  assetIds: Asset["id"][];
  type: "available" | "unavailable";
  currentSearchParams?: string | null;
  settings: AssetIndexSettings;
  /**
   * How the caller may use the last audit date, from `lastAuditDateAccessFor`.
   * A select-all `lastAuditDate` filter without `available` access refuses the
   * whole selection.
   */
  lastAuditDateAccess: LastAuditDateAccess;
  /**
   * The caller's list scope, from `resolveBookableListScope`; `null` for a
   * member who sees every asset. "Select all" expands to the assets the
   * caller's list showed, never past it.
   */
  bookableScope: BookableListScope | null;
  /**
   * Acting user's IANA timezone. Forwarded to the select-all id resolution so
   * built-in date-column filters truncate the day in the user's tz (avoids an
   * off-by-one for non-UTC users). Defaults to "UTC".
   */
  timeZone?: string;
}) {
  try {
    // Resolve IDs (works for both simple and advanced mode)
    const resolvedIds = await resolveAssetIdsForBulkOperation({
      assetIds,
      organizationId,
      currentSearchParams,
      settings,
      // Reachable only with an asset write permission, which BASE and
      // SELF_SERVICE do not hold, so the custodian filter needs no narrowing.
      allowedTeamMemberIds: "all",
      custodySearchScope: "all",
      timeZone,
      lastAuditDateAccess,
      bookableScope,
    });

    // Archived assets are frozen (issue #382): can't change availability.
    await assertAssetsAreNotArchived({ assetIds: resolvedIds, organizationId });

    if (resolvedIds.length === 0) {
      return true;
    }

    const availableToBook = type === "available";

    // Resolved once, outside the transaction: it reads the user table, and
    // every note in this batch is written by the same person.
    const userLink = await resolveUserLink({
      userId,
      loadUserForNotes: createLoadUserForNotes(userId),
    });

    // The write, its events and its notes run in here over a selection that
    // "select all" can make large, so the ceiling matches the other bulk
    // writers rather than Prisma's 5s default.
    await db.$transaction(
      async (tx) => {
        // The row lock makes the before-read and the write one step, so a
        // concurrent toggle cannot slip between them and be recorded twice.
        await lockAssetsForArchiveGuard(tx, resolvedIds, organizationId);

        // Org-scoped, so every id below is proven to belong here. An asset
        // archived after the check above drops out and stays frozen.
        const assetsBeforeUpdate = await tx.asset.findMany({
          where: { id: { in: resolvedIds }, organizationId, archivedAt: null },
          select: { id: true, availableToBook: true },
        });

        // Only rows that actually change, so the activity log does not fill
        // with no-op entries when the selection already holds the value.
        const changingIds = assetsBeforeUpdate
          .filter((asset) => asset.availableToBook !== availableToBook)
          .map((asset) => asset.id);

        if (changingIds.length === 0) {
          return;
        }

        await tx.asset.updateMany({
          where: { id: { in: changingIds }, organizationId, archivedAt: null },
          data: { availableToBook },
        });

        await recordEvents(
          changingIds.map((assetId) =>
            buildAvailableToBookChangeEvent({
              organizationId,
              userId,
              assetId,
              availableToBook,
            })
          ),
          tx
        );

        // Every changed asset gets the same sentence, so one `createMany`.
        await createNotes(
          {
            content: buildAvailableToBookChangeNote({
              userLink,
              availableToBook,
            }),
            type: "UPDATE",
            userId,
            assetIds: changingIds,
            organizationId,
          },
          tx
        );
      },
      { timeout: 15000 }
    );

    return true;
  } catch (cause) {
    rethrowIfClientError(cause);
    throw new ShelfError({
      cause,
      message: "Something went wrong while marking assets as available.",
      additionalData: { userId, assetIds, organizationId },
      label,
    });
  }
}

/**
 * Relinks an asset to a different QR code, unlinking any previous code.
 * Throws if the QR belongs to another org, asset, or kit.
 */
export async function relinkAssetQrCode({
  qrId,
  assetId,
  organizationId,
  userId,
}: {
  qrId: Qr["id"];
  userId: User["id"];
  assetId: Asset["id"];
  organizationId: Organization["id"];
}) {
  // Archived assets are frozen (issue #382). Guarded here, at the one service
  // every relink goes through (the asset page, the QR "link" page and the
  // companion), rather than on each route. Org-scoped, so an asset that is
  // not the caller's passes through to the 404 below.
  await assertAssetsAreNotArchived({
    assetIds: [assetId],
    organizationId,
    actorUserId: userId,
  });

  const [qr, user, asset] = await Promise.all([
    getQr({ id: qrId }),
    getUserByID(userId, {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    }),
    db.asset.findFirst({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: by-id read after assertAssetsAreNotArchived already refused archived assets
      where: { id: assetId, organizationId },
      select: { qrCodes: { select: { id: true } } },
    }),
  ]);

  /**
   * why: `asset` is scoped to the caller's org, so null means "missing or not
   * yours". Without this the null falls through to `tx.asset.update` and
   * surfaces as a generic "The requested resource could not be found." from
   * makeShelfError's P2025 branch, which tells the user nothing.
   *
   * `status: 404` is explicit and load-bearing: `cause: null` is not a P2025,
   * so the ShelfError constructor would otherwise resolve this to 500 (see
   * `status || 500` in utils/error.ts). The `relinkKitQrCode` sibling omits it
   * and returns 500 for exactly this reason — fixed there in the same commit.
   */
  if (!asset) {
    throw new ShelfError({
      cause: null,
      title: "Asset not found.",
      message:
        "The asset you are trying to link this code to does not exist in your workspace. Please reload and try again.",
      additionalData: { assetId, organizationId, qrId },
      label: "QR",
      status: 404,
      shouldBeCaptured: false,
    });
  }

  /** User cannot link qr code of other organization */
  if (qr.organizationId && qr.organizationId !== organizationId) {
    throw new ShelfError({
      cause: null,
      title: "QR not valid.",
      message: "This QR code does not belong to your organization",
      label: "QR",
      status: 403,
      shouldBeCaptured: false,
    });
  }

  if (qr.kitId) {
    throw new ShelfError({
      cause: null,
      title: "QR already linked.",
      message:
        "You cannot link to this code because its already linked to another kit. Delete the other kit to free up the code and try again.",
      label: "QR",
      status: 403,
      shouldBeCaptured: false,
    });
  }

  if (qr.assetId && qr.assetId !== assetId) {
    throw new ShelfError({
      cause: null,
      title: "QR already linked.",
      message:
        "You cannot link to this code because its already linked to another asset. Delete the other asset to free up the code and try again.",
      label: "QR",
      status: 403,
      shouldBeCaptured: false,
    });
  }

  const oldQrCode = asset.qrCodes[0];

  /**
   * why: the guards above read `qr` once and then act on it, so they are
   * check-then-act. Two callers can pass them concurrently for the same code —
   * including two ADMINs in DIFFERENT orgs racing on the same UNCLAIMED label,
   * since a null `organizationId` satisfies the org guard for everyone.
   *
   * The QR write therefore re-asserts the exact state the guards observed. A
   * competing writer that changed it makes this update match zero rows (P2025)
   * and that caller loses, mirroring `claimQrCode`'s atomic claim. Running it
   * first, inside a transaction, is what stops a loser from still clearing the
   * asset's existing code (`set: []`) or writing a "changed QR code" note for a
   * link that never persisted.
   */
  await db.$transaction(async (tx) => {
    try {
      await tx.qr.update({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: the guards above reject any qr whose organizationId differs from the caller's; an unclaimed qr (null org) is being claimed here, which is why this write sets organizationId. The WHERE additionally pins that observed state so a concurrent claim cannot interleave.
        where: {
          id: qr.id,
          organizationId: qr.organizationId,
          kitId: null,
          assetId: qr.assetId,
        },
        data: { organizationId, userId },
      });
    } catch (updateCause) {
      if (isNotFoundError(updateCause)) {
        throw new ShelfError({
          // why: cause deliberately null — makeShelfError collapses any P2025
          // anywhere in the cause chain to a 404, which would misreport this
          // lost race as not-found.
          cause: null,
          title: "QR already linked.",
          message:
            "This QR code was claimed or linked by someone else while you were linking it. Refresh and try again.",
          additionalData: { qrId, assetId, organizationId },
          label: "QR",
          status: 403,
          shouldBeCaptured: false,
        });
      }
      throw updateCause;
    }

    await tx.asset.update({
      where: { id: assetId, organizationId },
      data: {
        qrCodes: {
          set: [],
          connect: { id: qr.id },
        },
      },
    });

    await createNote(
      {
        assetId,
        userId,
        organizationId,
        type: "UPDATE",
        content: `${wrapUserLinkForNote({
          ...user,
          id: userId,
        })} changed QR code ${
          oldQrCode ? `from **${oldQrCode.id}**` : ""
        } to **${qrId}**.`,
      },
      tx
    );
  });
}

/**
 * Payload for the two user Assets tabs (`/me/assets` and a team member's
 * profile), which list the assets a given user holds.
 *
 * Takes TWO identities on purpose, because they are not the same person on
 * every route: `/me/assets` views itself, while the profile tab views someone
 * else. The helper injects `teamMember=<subject>` into the filter string, and
 * that filter is narrowed against the CALLER's own custody — so collapsing the
 * two is wrong in both directions. Omitting the viewer refuses the injected
 * filter and renders an empty tab; passing the SUBJECT as the viewer would make
 * the narrowing treat the requested custodian as the principal, letting any
 * caller list any user's custody.
 *
 * @param args.userId - SUBJECT: whose assets to list.
 * @param args.viewerId - CALLER: the principal the custody narrowing measures
 *   against.
 * @param args.canSeeAllCustody - Resolved by `requirePermission` on the calling
 *   route. Required rather than assumed, so the profile tab (ADMIN/OWNER only,
 *   who resolve `true`) still lists the subject's assets.
 */
export async function getUserAssetsTabLoaderData({
  userId,
  viewerId,
  canSeeAllCustody,
  request,
  organizationId,
}: {
  userId: User["id"];
  viewerId: User["id"];
  canSeeAllCustody: boolean;
  request: Request;
  organizationId: Organization["id"];
}) {
  try {
    const { filters } = await getFiltersFromRequest(
      request,
      organizationId,
      { name: "assetFilter_v2", path: "/" } // Use root path for RR7 single fetch
    );

    const filtersSearchParams = new URLSearchParams(filters);
    filtersSearchParams.set("teamMember", userId);

    const {
      search,
      totalAssets,
      perPage,
      page,
      categories,
      tags,
      assets,
      totalPages,
      cookie,
      totalCategories,
      totalTags,
      locations,
      totalLocations,
    } = await getPaginatedAndFilterableAssets({
      request,
      organizationId,
      // This route injects its OWN `teamMember` filter above, so these two must
      // be the caller's real values. Hardcoding `false` with no `userId` (the
      // original shape) narrowed the injected filter against an empty
      // principal, refused it, and rendered both tabs empty for every role.
      canSeeAllCustody,
      userId: viewerId,
      custodySearchScope: custodySearchScopeFor({
        canSeeAllCustody,
        userId: viewerId,
      }),
      filters: filtersSearchParams.toString(),
    });

    await attachUnitsOutOnHolderBookings(db, {
      assets,
      organizationId,
      holderUserId: userId,
    });

    const modelName = {
      singular: "asset",
      plural: "assets",
    };

    const userPrefsCookie = await userPrefs.serialize(cookie);
    const headers = [setCookie(userPrefsCookie)];

    return {
      search,
      totalItems: totalAssets,
      perPage,
      page,
      categories,
      tags,
      items: assets,
      totalPages,
      cookie,
      totalCategories,
      totalTags,
      locations,
      totalLocations,
      modelName,
      headers,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: "Something went wrong while fetching assets",
    });
  }
}

/**
 * This function returns the categories, tags and locations
 * including already selected items
 *
 * e.g if `id1` is selected for tag then it will return `[id1, ...other tags]` for tags
 *
 * Categories and tags are A to Z within both groups, and the unselected ones
 * are the first 12 A to Z unless `allSelectedEntries` asks for all of them.
 */
export async function getEntitiesWithSelectedValues({
  organizationId,
  allSelectedEntries,
  selectedTagIds = [],
  selectedCategoryIds = [],
  selectedLocationIds = [],
  selectedAssetModelIds = [],
}: {
  organizationId: Organization["id"];
  allSelectedEntries: AllowedModelNames[];
  selectedTagIds: Array<Tag["id"]>;
  selectedCategoryIds: Array<Category["id"]>;
  selectedLocationIds: Array<Location["id"]>;
  selectedAssetModelIds?: string[];
}) {
  /** Tags an asset may carry. */
  const assetTagsWhere = {
    organizationId,
    OR: [{ useFor: { isEmpty: true } }, { useFor: { has: TagUseFor.ASSET } }],
  } satisfies Prisma.TagWhereInput;

  const [
    // Categories
    categoryExcludedSelected,
    selectedCategories,
    totalCategories,

    // Tags
    tagsExcludedSelected,
    selectedTags,
    totalTags,

    // Locations
    locationExcludedSelected,
    selectedLocations,
    totalLocations,

    // Asset Models
    assetModelExcludedSelected,
    selectedAssetModels,
    totalAssetModels,
  ] = await Promise.all([
    /** Categories start */
    findNameSortedPage({
      readNames: () =>
        db.category.findMany({
          where: { organizationId, id: { notIn: selectedCategoryIds } },
          select: { id: true, name: true },
        }),
      readRows: (ids) =>
        db.category.findMany({ where: { organizationId, id: { in: ids } } }),
      take: allSelectedEntries.includes("category") ? undefined : 12,
    }),
    selectedCategoryIds.length > 0
      ? db.category.findMany({
          where: { organizationId, id: { in: selectedCategoryIds } },
        })
      : Promise.resolve([]),
    db.category.count({ where: { organizationId } }),
    /** Categories end */

    /** Tags start */
    findNameSortedPage({
      readNames: () =>
        db.tag.findMany({
          where: { ...assetTagsWhere, id: { notIn: selectedTagIds } },
          select: { id: true, name: true },
        }),
      readRows: (ids) =>
        db.tag.findMany({ where: { ...assetTagsWhere, id: { in: ids } } }),
      take: allSelectedEntries.includes("tag") ? undefined : 12,
    }),
    selectedTagIds.length > 0
      ? db.tag.findMany({
          where: { ...assetTagsWhere, id: { in: selectedTagIds } },
        })
      : Promise.resolve([]),
    db.tag.count({ where: assetTagsWhere }),
    /** Tags end */

    /** Location start */
    db.location.findMany({
      where: { organizationId, id: { notIn: selectedLocationIds } },
      take: allSelectedEntries.includes("location") ? undefined : 12,
    }),
    selectedLocationIds.length > 0
      ? db.location.findMany({
          where: { organizationId, id: { in: selectedLocationIds } },
        })
      : Promise.resolve([]),
    db.location.count({ where: { organizationId } }),
    /** Location end */

    /** Asset Models start */
    db.assetModel.findMany({
      where: { organizationId, id: { notIn: selectedAssetModelIds } },
      take: allSelectedEntries.includes("assetModel") ? undefined : 12,
      orderBy: { updatedAt: "desc" },
    }),
    db.assetModel.findMany({
      where: { organizationId, id: { in: selectedAssetModelIds } },
    }),
    db.assetModel.count({ where: { organizationId } }),
    /** Asset Models end */
  ]);

  return {
    categories: [
      ...sortByName(selectedCategories),
      ...categoryExcludedSelected,
    ],
    totalCategories,
    tags: [...sortByName(selectedTags), ...tagsExcludedSelected],
    totalTags,
    locations: [...selectedLocations, ...locationExcludedSelected],
    totalLocations,
    assetModels: [...selectedAssetModels, ...assetModelExcludedSelected],
    totalAssetModels,
  };
}

/**
 * Parses a raw valuation string from a form input into a finite number, or
 * null when the field was left blank. Throws a 400 ShelfError for any input
 * that cannot be coerced to a finite number.
 *
 * Used by the asset overview's inline-edit action so that browser-side
 * `type="text" inputMode="decimal"` inputs surface a clear server error
 * instead of a Prisma type error.
 *
 * @param raw - The raw string value from `formData.get("fieldValue")`
 * @returns A finite number, or null when the input is blank
 * @throws {ShelfError} 400 when the input is non-empty but not a finite number
 */
export function parseAssetValuation(raw: string | null): number | null {
  if (!raw || raw.trim() === "") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new ShelfError({
      cause: null,
      message: "Value must be a valid number",
      label: "Assets",
      shouldBeCaptured: false,
      status: 400,
    });
  }
  return parsed;
}

/**
 * Returns the active custom field definitions scoped to the given asset's
 * category. Throws a 404 ShelfError when the asset does not exist in the
 * given organization — this is the source of truth for the cross-org IDOR
 * guard used by the asset overview inline-edit action.
 *
 * @param params.id - Asset id
 * @param params.organizationId - Organization id (asset must belong to it)
 * @returns The array of active custom-field definitions for the asset's category
 * @throws {ShelfError} 404 when the asset is not found in the organization
 */
export async function getActiveCustomFieldsForAsset({
  id,
  organizationId,
}: {
  id: string;
  organizationId: string;
}) {
  const asset = await db.asset.findUnique({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: org-ownership lookup for the asset overview, which archived assets keep
    where: { id, organizationId },
    select: { categoryId: true },
  });

  if (!asset) {
    throw new ShelfError({
      cause: null,
      message: "Asset not found",
      label: "Assets",
      status: 404,
      shouldBeCaptured: false,
      additionalData: { id, organizationId },
    });
  }

  return getActiveCustomFields({
    organizationId,
    category: asset.categoryId,
  });
}

/**
 * Lists the categories a form offers: the selected ones first, then the first
 * 12 others A to Z, or all of them when the URL has `getAll=category`. Both
 * groups are A to Z.
 *
 * @param params.request - Read for the `category` and `getAll` params
 * @param params.organizationId - Caller's organization
 * @param params.defaultCategory - The selection when the URL names none
 * @returns The categories, and how many the organization has
 * @throws {ShelfError} If a query fails
 */
export async function getCategoriesForCreateAndEdit({
  organizationId,
  request,
  defaultCategory,
}: {
  organizationId: Organization["id"];
  request: Request;
  defaultCategory?: string | string[] | null;
}) {
  const searchParams = getCurrentSearchParams(request);
  const categorySelected =
    searchParams.get("category") ?? defaultCategory ?? "";
  const getAllEntries = searchParams.getAll("getAll") as AllowedModelNames[];

  try {
    const [categoryExcludedSelected, selectedCategories, totalCategories] =
      await Promise.all([
        findNameSortedPage({
          readNames: () =>
            db.category.findMany({
              where: {
                organizationId,
                id: Array.isArray(categorySelected)
                  ? { notIn: categorySelected }
                  : { not: categorySelected },
              },
              select: { id: true, name: true },
            }),
          readRows: (ids) =>
            db.category.findMany({
              where: { organizationId, id: { in: ids } },
            }),
          take: getAllEntries.includes("category") ? undefined : 12,
        }),
        db.category.findMany({
          where: {
            organizationId,
            id: Array.isArray(categorySelected)
              ? { in: categorySelected }
              : categorySelected,
          },
        }),
        db.category.count({ where: { organizationId } }),
      ]);

    return {
      categories: [
        ...sortByName(selectedCategories),
        ...categoryExcludedSelected,
      ],
      totalCategories,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while fetching categories",
      additionalData: { organizationId, categorySelected },
      label,
    });
  }
}

export async function getLocationsForCreateAndEdit({
  organizationId,
  request,
  defaultLocation,
}: {
  organizationId: Organization["id"];
  request: Request;
  defaultLocation?: string | null;
}) {
  try {
    const searchParams = getCurrentSearchParams(request);
    const locationSelected =
      searchParams.get("location") ?? defaultLocation ?? "";
    const getAllEntries = searchParams.getAll("getAll") as AllowedModelNames[];

    const [locationExcludedSelected, selectedLocation, totalLocations] =
      await Promise.all([
        db.location.findMany({
          where: { organizationId, id: { not: locationSelected } },
          take: getAllEntries.includes("location") ? undefined : 12,
        }),
        db.location.findMany({
          where: { organizationId, id: locationSelected },
        }),
        db.location.count({ where: { organizationId } }),
      ]);

    return {
      locations: [...selectedLocation, ...locationExcludedSelected],
      totalLocations,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while fetching tags",
      additionalData: { organizationId, defaultLocation },
      label,
    });
  }
}

/* -------------------------------------------------------------------------- */
/*                       Quantity-Aware Custody Operations                     */
/* -------------------------------------------------------------------------- */

/** Arguments for checking out a quantity of a QUANTITY_TRACKED asset to a custodian. */
type CheckOutQuantityArgs = {
  /** The asset to check out from */
  assetId: string;
  /** The team member receiving custody */
  teamMemberId: string;
  /** Number of units to check out (must be positive integer) */
  quantity: number;
  /** The user performing the checkout */
  userId: string;
  /** The organization owning the asset (used for validation) */
  organizationId: string;
  /**
   * The caller's custody-assignment scope (`access.custody.assign`). With
   * `"self"` the caller may only assign custody to themselves.
   *
   * Required, not optional: a missing scope would silently fall open, so the
   * compiler makes every call site consider it.
   */
  custodyAssign: RoleAccess["custody"]["assign"];
  /** Optional note explaining the checkout */
  note?: string;
  /**
   * Where the units come from. A location id names one of the asset's manual
   * placements; `null`, `""` or `"unplaced"` names the unplaced units (see
   * `isUnplacedSource`). Leave it undefined
   * when the caller did not ask (an older phone app): the service fills in
   * the only placement of a pool at one location and otherwise records no
   * source. See `resolveCustodySource`.
   */
  locationId?: string | null;
};

/** Where an assignment's units were recorded as coming from. */
export type CustodySourceOutcome = {
  /** The recorded source, NULL for the unplaced units or none recorded. */
  locationId: string | null;
  /**
   * Whether the caller named the source. A NULL source the caller did not
   * name (an older phone app on a pool with several sources) is "not
   * recorded", not "unplaced".
   */
  explicit: boolean;
  /** Name of that location, for the audit note. */
  locationName: string | null;
  /**
   * Whether the pool was placed at two or more locations. Notes only mention the source
   * then, so a pool at one location reads exactly as it always has.
   */
  multiSource: boolean;
};

/**
 * Checks out a quantity of units from a QUANTITY_TRACKED asset to a custodian.
 *
 * Runs inside an interactive transaction with a row-level lock to prevent
 * concurrent modifications. Validates that the asset is QUANTITY_TRACKED,
 * belongs to the given organization, and that enough units are available.
 *
 * Records where the units come from on the custody row (`locationId`), see
 * {@link CheckOutQuantityArgs.locationId}. A named source must be a manual
 * placement of this asset in this workspace (or the unplaced units, when
 * there are any), and the quantity is capped by what that source has left:
 * placed there minus already in custody from there. The pool-level cap
 * applies too. Custody never changes a placement's count.
 *
 * Creates or increments the operator Custody row for the
 * (asset, team member, source) triple and logs an immutable CHECKOUT
 * consumption log entry.
 *
 * @param args - The checkout details
 * @returns The updated Asset record and the recorded source
 * @throws {ShelfError} If the asset is not QUANTITY_TRACKED, does not belong
 *   to the organization, the source is not one of its placements, or there
 *   are insufficient available units (pool-wide or at the source)
 */
export async function checkOutQuantity({
  assetId,
  teamMemberId,
  quantity,
  userId,
  organizationId,
  custodyAssign,
  note,
  locationId,
}: CheckOutQuantityArgs): Promise<{
  asset: Asset;
  source: CustodySourceOutcome;
}> {
  try {
    if (quantity <= 0) {
      throw new ShelfError({
        cause: null,
        message: "Quantity must be greater than zero.",
        label,
        status: 400,
      });
    }

    const result = await db.$transaction(async (tx) => {
      /** Step 1: Acquire row-level lock to prevent concurrent modifications */
      const asset = await lockAssetForQuantityUpdate(
        tx,
        assetId,
        organizationId
      );

      /** Step 2: Validate asset belongs to the organization */
      if (asset.organizationId !== organizationId) {
        throw new ShelfError({
          cause: null,
          message: "Asset does not belong to this organization.",
          label,
          status: 403,
          additionalData: { assetId, organizationId },
        });
      }

      /** Step 3: Validate the asset is quantity-tracked */
      if (asset.type !== "QUANTITY_TRACKED") {
        throw new ShelfError({
          cause: null,
          message:
            "Only quantity-tracked assets support quantity custody operations.",
          label,
          status: 400,
          additionalData: { assetId, assetType: asset.type },
        });
      }

      /**
       * Step 4: Resolve the custodian, and refuse a self-service caller
       * handing units to anyone but themselves.
       *
       * `teamMemberId` is request input, so the lookup is org-scoped: a team
       * member from another workspace resolves to nothing and is refused here
       * rather than being written into a custody row.
       *
       * The check lives in this primitive rather than at its routes so that
       * every caller inherits it: the web bulk, web single-asset and mobile
       * quantity-custody routes all reach custody through this one function,
       * and a guard at any one of them leaves the others to remember. The row
       * is resolved before any write so a refusal commits nothing, and reused
       * for the activity event below rather than read twice.
       */
      const custodianTeamMember = await tx.teamMember.findFirst({
        where: { id: teamMemberId, organizationId },
        select: { user: { select: { id: true } } },
      });

      if (!custodianTeamMember) {
        throw new ShelfError({
          cause: null,
          message: "The selected custodian does not belong to this workspace.",
          label,
          status: 403,
          additionalData: { teamMemberId, organizationId },
          shouldBeCaptured: false,
        });
      }

      if (custodyAssign === "self" && custodianTeamMember.user?.id !== userId) {
        throw new ShelfError({
          cause: null,
          title: "Action not allowed",
          message: "Self service users can only assign custody to themselves.",
          label,
          status: 403,
          additionalData: { userId, teamMemberId },
          shouldBeCaptured: false,
        });
      }

      /**
       * Step 5: Compute available quantity within the transaction.
       *
       * `available = total − inCustody − checkedOutViaBooking`
       *
       * Units currently checked out via an ONGOING/OVERDUE booking are
       * semantically held by that booking's custodian (even if no
       * `Custody` row exists for them — qty-tracked bookings track the
       * commitment on the `BookingAsset` pivot, not via `Custody`). They
       * must be subtracted so we never double-allocate the same physical
       * unit to a direct custody assignment AND an active booking.
       *
       * Reservations (RESERVED bookings) are NOT subtracted — those
       * units are still physically present until their booking is
       * checked out, so they're valid targets for custody assignment
       * right now. The booking will re-validate availability at its own
       * checkout time.
       */
      const totalQuantity = asset.quantity ?? 0;
      const { inCustody, inKits, checkedOut, available } =
        await computeCustodyAvailability(tx, {
          assetId,
          organizationId,
          totalQuantity,
        });

      /** Step 6: Validate sufficient availability */
      if (quantity > available) {
        throw new ShelfError({
          cause: null,
          message: `Cannot check out ${quantity} units. Only ${available} units are available (${inCustody} in custody, ${inKits} allocated to kits, ${checkedOut} checked out on active bookings).`,
          label,
          status: 400,
          additionalData: {
            assetId,
            quantity,
            available,
            inCustody,
            inKits,
            checkedOut,
          },
        });
      }

      /**
       * Step 6a: Decide where the units come from, read under the lock.
       *
       * A named source is validated here, inside the locked transaction:
       * a location must be a MANUAL placement of this asset in this
       * workspace (the org-scoped lookup doubles as the cross-org guard),
       * and "unplaced" only exists while the pool has unplaced units.
       *
       * The per-source cap (placed there minus already in custody from
       * there) applies to a named source only. A caller that names nothing
       * is an older client that cannot ask, and it must never be refused for
       * that: the pool-level check above still bounds it.
       */
      const sources = await loadCustodySources(tx, {
        assetId,
        total: totalQuantity,
      });
      const source = resolveCustodySource({
        submitted: locationId,
        state: sources.state,
      });
      const multiSource = hasMultipleSources(sources.state);
      let sourceName: string | null = null;

      if (source.locationId !== null) {
        const placement = await tx.assetLocation.findFirst({
          where: {
            assetId,
            locationId: source.locationId,
            assetKitId: null,
            organizationId,
          },
          select: { location: { select: { name: true } } },
        });

        if (!placement) {
          throw new ShelfError({
            cause: null,
            title: "Location not found",
            message:
              "The selected location has no units of this asset. Choose one of the locations it is placed at.",
            label,
            status: 400,
            additionalData: { assetId, locationId: source.locationId },
            shouldBeCaptured: false,
          });
        }

        sourceName = placement.location.name;
      } else if (source.explicit && unplacedUnits(sources.state) <= 0) {
        throw new ShelfError({
          cause: null,
          message:
            "This asset has no unplaced units. Choose one of the locations it is placed at.",
          label,
          status: 400,
          additionalData: { assetId },
          shouldBeCaptured: false,
        });
      }

      if (source.explicit) {
        const left = unitsLeftAtSource(sources.state, source.locationId);
        if (quantity > left) {
          const placedCount =
            formatUnitCount(
              asset,
              placedAtSource(sources.state, source.locationId)
            ) ?? "0 units";
          throw new ShelfError({
            cause: null,
            ...sourceShortfall({
              sourceName,
              placedCount,
              inCustody: custodyFromSource(sources.state, source.locationId),
              onBooking: bookedOutFromSource(sources.state, source.locationId),
            }),
            label,
            status: 400,
            additionalData: {
              assetId,
              locationId: source.locationId,
              quantity,
              left,
            },
            shouldBeCaptured: false,
          });
        }
      }

      /**
       * Step 7: Upsert the OPERATOR-allocated custody row (kitCustodyId
       * IS NULL) for this (asset, team member, source). Find-then-branch
       * instead of `prisma.upsert` because the uniqueness is a partial
       * index in raw SQL, which Prisma cannot target.
       * `Custody_operator_unique` (NULLS NOT DISTINCT) still guarantees at
       * most one matching row, NULL source included, so the find +
       * create/update sequence is safe inside this tx.
       */
      const existingOperatorCustody = await tx.custody.findFirst({
        where: {
          assetId,
          teamMemberId,
          kitCustodyId: null,
          locationId: source.locationId,
          sourceUnknown: source.sourceUnknown,
        },
        select: { id: true },
      });
      if (existingOperatorCustody) {
        await tx.custody.update({
          where: { id: existingOperatorCustody.id },
          data: { quantity: { increment: quantity } },
        });
      } else {
        await tx.custody.create({
          data: {
            assetId,
            teamMemberId,
            quantity,
            locationId: source.locationId,
            sourceUnknown: source.sourceUnknown,
          },
        });
      }

      /**
       * Step 6b: Flip `Asset.status` to `IN_CUSTODY`. Symmetric counterpart
       * to the conditional flip-to-`AVAILABLE` in `releaseQuantity` (Step
       * 6b there). Without this the row-level status drifts away from the
       * actual Custody table state — every kit-assign / picker filter /
       * UI badge that gates on `Asset.status === "AVAILABLE"` then sees
       * the asset as available even though it has units in custody, which
       * (e.g.) lets the kit-assign route bypass its
       * `someUnavailableAsset` guard.
       *
       * `CHECKED_OUT` WINS. A quantity-tracked asset can hold custody units
       * and booking units at the same time, but `Asset.status` is a single
       * column — so whoever writes last used to win, and assigning custody
       * to an asset with units already out on an ONGOING booking silently
       * erased `CHECKED_OUT`. That is not cosmetic: every reader of the
       * "is this asset off the shelf" signal keys on this column, so the
       * checked-out units stopped being counted and `Available` overstated
       * free stock by exactly the booked quantity.
       *
       * The precedence is the one already documented on
       * `reconcileAssetStatusForBookingExit` (`booking/service.server.ts`):
       * `CHECKED_OUT` > `IN_CUSTODY` > `AVAILABLE`. Constraining the UPDATE
       * itself keeps the read-and-write atomic under the row lock rather
       * than racing a concurrent checkout between a read and a write. The
       * booking flows restore the correct terminal status on check-in /
       * cancel, at which point the custody row (untouched here) takes over.
       */
      await tx.asset.updateMany({
        where: {
          id: assetId,
          organizationId,
          status: { not: AssetStatus.CHECKED_OUT },
        },
        data: { status: AssetStatus.IN_CUSTODY },
      });

      /** Step 8: Create an immutable audit log entry */
      await createConsumptionLog({
        assetId,
        category: "CHECKOUT",
        quantity,
        userId,
        custodianId: teamMemberId,
        locationId: source.locationId,
        note,
        tx,
      });

      /**
       * Step 9: Activity event. Emit `CUSTODY_ASSIGNED` inside the tx so
       * it commits atomically with the custody upsert. The `viaQuantity`
       * meta flag distinguishes qty-tracked custody slices from
       * INDIVIDUAL-asset custody assignments; `locationId` is the source.
       */
      await recordEvent(
        {
          organizationId,
          actorUserId: userId,
          action: "CUSTODY_ASSIGNED",
          entityType: "ASSET",
          entityId: assetId,
          assetId,
          teamMemberId,
          targetUserId: custodianTeamMember.user?.id ?? undefined,
          locationId: source.locationId ?? undefined,
          meta: { quantity, viaQuantity: true },
        },
        tx
      );

      /** Step 10: Return the refreshed asset and the recorded source */
      const refreshed = await tx.asset.findUniqueOrThrow({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries, local-rules/require-archived-at-check-on-asset-queries -- idor-safe: `assetId` org-verified earlier via lockAssetForQuantityUpdate + the organizationId guard in this function; why: re-read of the row this transaction just updated
        where: { id: assetId },
      });

      return {
        asset: refreshed,
        source: {
          locationId: source.locationId,
          explicit: source.explicit,
          locationName: sourceName,
          multiSource,
        },
      };
    });

    /**
     * Step 11: The source location's timeline says units went out from it,
     * for pools placed at two or more locations only. Written after the commit
     * (the location-note helper uses the global client), like the move
     * notes. The holder's name stays out of it.
     */
    if (result.source.multiSource && result.source.locationId) {
      await createCustodySourceLocationNote({
        userId,
        asset: result.asset,
        locationId: result.source.locationId,
        locationName: result.source.locationName,
        quantity,
        verb: "assigned",
      });
    }

    return result;
  } catch (cause) {
    if (cause instanceof ShelfError) {
      throw cause;
    }

    throw new ShelfError({
      cause,
      message:
        "Something went wrong while checking out quantity. Please try again or contact support.",
      additionalData: { assetId, teamMemberId, quantity, organizationId },
      label,
    });
  }
}

/** One source line of an explicit per-location release. */
export type ReleaseSourceLine = {
  /**
   * The custody row's source: a location id, null or `UNPLACED_SOURCE` for
   * the unplaced units, or `UNRECORDED_SOURCE` for a source never recorded.
   */
  locationId: string | null;
  /** Units leaving the holder from this source. */
  quantity: number;
  /**
   * How many of those were used up. Omit to derive it from the asset's
   * `consumptionType`, like the single-line form.
   */
  consumed?: number;
};

/** Arguments for ending a custodian's hold on N units of a QT asset. */
type ReleaseQuantityArgs = {
  /** The asset to release units for */
  assetId: string;
  /** The team member releasing custody */
  teamMemberId: string;
  /**
   * Number of units to release (must be positive integer). With `sources`,
   * it must equal the sum of the lines.
   */
  quantity: number;
  /** The user performing the release */
  userId: string;
  /** The organization owning the asset (used for validation) */
  organizationId: string;
  /**
   * The caller's custody-assignment scope (`access.custody.assign`). With
   * `"self"` the caller may only release custody they hold themselves.
   *
   * Required, not optional: a missing scope would silently fall open. The
   * bulk route deliberately does NOT judge quantity-tracked rows in its own
   * guard: they are released per asset, so refusing the whole selection over
   * one would reject work nobody asked for, which leaves this the only place
   * the restriction can be applied to them.
   */
  custodyAssign: RoleAccess["custody"]["assign"];
  /** Optional note explaining the release */
  note?: string;
  /**
   * How many of the released units were used up rather than handed back.
   * Omit to let the server derive it from the asset's `consumptionType`
   * (consume everything for a one-way consumable, nothing for a returnable).
   * Only a consumable accepts a non-zero value. Ignored when `sources` is
   * given (each line carries its own).
   */
  consumed?: number;
  /**
   * Release only the units taken from this source: a location id, the
   * unplaced units (`isUnplacedSource`), or `UNRECORDED_SOURCE`. Undefined
   * when the caller does not say (an older phone app, the bulk scanner): the
   * holder's rows are then drawn in `orderRowsForDrain` order.
   */
  locationId?: string | null;
  /**
   * One line per source when the holder took units from several locations
   * and the operator released them per location.
   */
  sources?: ReleaseSourceLine[];
};

/** One source line of a release, as applied. */
export type AppliedReleaseLine = {
  locationId: string | null;
  /** Location name for the audit note; null for the unplaced units. */
  locationName: string | null;
  quantity: number;
  consumed: number;
  returned: number;
};

/**
 * Ends a custodian's hold on N units of a QUANTITY_TRACKED asset.
 *
 * Runs inside an interactive transaction with a row-level lock to prevent
 * concurrent modifications. The holder's operator custody may sit in several
 * rows, one per source location; which rows are drawn from is decided by
 * `sources`, `locationId`, or (when neither is given) the drain order.
 * Each row is deleted when fully released and decremented otherwise.
 *
 * **What happens to the units depends on `Asset.consumptionType`, and on an
 * optional explicit split:**
 *
 * - `TWO_WAY` / legacy `null`: the units return to the available pool. A
 *   `RETURN` consumption log is written and `Asset.quantity` is untouched.
 *   These assets reject a non-zero `consumed`. Placements never change: the
 *   units were never taken off their location.
 * - `ONE_WAY`: the units default to consumed and are gone for good: a
 *   `CONSUME` log is written and `Asset.quantity` decremented, matching what
 *   booking check-in already does for a consumable. An explicit `consumed`
 *   splits the release, so unused units can still be handed back. Consumed
 *   units come off the row's recorded source location; units with no
 *   recorded source are absorbed by the unplaced remainder first.
 *
 * The default is taken here rather than in a sibling `consumeQuantity` service
 * so it is always derived from the asset row itself: both the web and mobile
 * release endpoints hit this one function, and neither can silently pick the
 * wrong outcome for a consumable.
 *
 * @param args - The release details
 * @returns The updated Asset record, the `consumed` / `returned` split, the
 *   per-source lines and whether the pool is placed at two or more locations
 * @throws {ShelfError} If no custody record exists (for that source), the
 *   release quantity exceeds what is held, `consumed` is out of range, or a
 *   returnable asset was asked to consume
 */
export async function releaseQuantity({
  assetId,
  teamMemberId,
  quantity,
  userId,
  organizationId,
  custodyAssign,
  note,
  consumed,
  locationId,
  sources: sourceLines,
}: ReleaseQuantityArgs) {
  try {
    if (quantity <= 0) {
      throw new ShelfError({
        cause: null,
        message: "Quantity must be greater than zero.",
        label,
        status: 400,
      });
    }

    const result = await db.$transaction(async (tx) => {
      /** Step 1: Acquire row-level lock to prevent concurrent modifications */
      const asset = await lockAssetForQuantityUpdate(
        tx,
        assetId,
        organizationId
      );

      /** Step 2: Validate asset belongs to the organization */
      if (asset.organizationId !== organizationId) {
        throw new ShelfError({
          cause: null,
          message: "Asset does not belong to this organization.",
          label,
          status: 403,
          additionalData: { assetId, organizationId },
        });
      }

      /** Step 3: Validate the asset is quantity-tracked */
      if (asset.type !== "QUANTITY_TRACKED") {
        throw new ShelfError({
          cause: null,
          message:
            "Only quantity-tracked assets support quantity custody operations.",
          label,
          status: 400,
          additionalData: { assetId, assetType: asset.type },
        });
      }

      /**
       * Step 3a: Refuse a self-service caller releasing someone else's hold.
       *
       * `teamMemberId` is resolved by the caller from the asset's custody
       * rows, so it names whoever currently holds the units, which for a
       * self-service user is exactly what must be checked before those units
       * are taken off them. The lookup is org-scoped, so a team member from
       * another workspace is refused here rather than written into a log.
       */
      if (custodyAssign === "self") {
        const holder = await tx.teamMember.findFirst({
          where: { id: teamMemberId, organizationId },
          select: { user: { select: { id: true } } },
        });

        if (holder?.user?.id !== userId) {
          throw new ShelfError({
            cause: null,
            title: "Action not allowed",
            message:
              "Self service users can only release custody they hold themselves.",
            label,
            status: 403,
            additionalData: { userId, teamMemberId, assetId },
            shouldBeCaptured: false,
          });
        }
      }

      /**
       * Step 3b: The default split comes from the LOCKED asset row, never
       * from the caller alone, so a stale client can't return a
       * consumable's units to the pool. `lockAssetForQuantityUpdate` does
       * `SELECT *`, so `consumptionType` is already on hand.
       *
       * An explicit `consumed` lets an operator record a partial use: 40
       * gloves come back, 10 of them actually used. It can only ever narrow
       * a consumable's outcome; a returnable asset rejects it below.
       */
      const canConsume = releaseCategory(asset.consumptionType) === "CONSUME";

      const assertConsumedInRange = (lineConsumed: number, lineQty: number) => {
        if (
          !Number.isInteger(lineConsumed) ||
          lineConsumed < 0 ||
          lineConsumed > lineQty
        ) {
          throw new ShelfError({
            cause: null,
            message: `Cannot mark ${lineConsumed} of ${lineQty} unit(s) as consumed. The consumed amount must be a whole number between 0 and the quantity being released.`,
            label,
            status: 400,
            shouldBeCaptured: false,
            additionalData: { assetId, teamMemberId, quantity, consumed },
          });
        }
        if (lineConsumed > 0 && !canConsume) {
          throw new ShelfError({
            cause: null,
            message:
              "Only consumable (one-way) assets can be marked as consumed. This asset's units return to the available pool when released.",
            label,
            status: 400,
            shouldBeCaptured: false,
            additionalData: {
              assetId,
              consumptionType: asset.consumptionType,
            },
          });
        }
      };

      /**
       * Step 4: The holder's OPERATOR-allocated rows (`kitCustodyId` NULL),
       * one per source location. Kit-allocated rows are released by
       * releasing the kit's custody, which cascade-deletes them.
       */
      const sourceState = await loadCustodySources(tx, {
        assetId,
        total: asset.quantity ?? 0,
      });
      const holderRows = sourceState.rows.filter(
        (row) => row.teamMemberId === teamMemberId
      );

      if (holderRows.length === 0) {
        throw new ShelfError({
          cause: null,
          message: "No custody record found for this team member and asset.",
          label,
          status: 404,
          additionalData: { assetId, teamMemberId },
        });
      }

      const heldTotal = holderRows.reduce((sum, row) => sum + row.quantity, 0);
      /**
       * The holder's row for a submitted source: a location id, the unplaced
       * units (`isUnplacedSource`), or `UNRECORDED_SOURCE`. Rows are keyed by
       * `custodySourceKey`, so the unplaced row and the never-recorded row of
       * one holder stay apart although both have a NULL location.
       */
      const rowForSource = (submitted: string | null) => {
        const sourceId = isUnplacedSource(submitted)
          ? UNPLACED_SOURCE
          : submitted;
        const row = holderRows.find((r) => custodySourceKey(r) === sourceId);
        if (!row) {
          throw new ShelfError({
            cause: null,
            message:
              "This person holds no units of this asset from the selected location.",
            label,
            status: 404,
            additionalData: { assetId, teamMemberId, locationId: sourceId },
            shouldBeCaptured: false,
          });
        }
        return row;
      };
      const refuseOverRelease = (held: number) => {
        throw new ShelfError({
          cause: null,
          message: `Cannot release ${quantity} units. The custodian only holds ${held} units.`,
          label,
          status: 400,
          additionalData: {
            assetId,
            teamMemberId,
            quantity,
            custodied: held,
          },
        });
      };

      /** Step 5: Decide which rows lose how many units. */
      let lines: ReleaseLine[];

      if (sourceLines && sourceLines.length > 0) {
        const seen = new Set<string>();
        lines = sourceLines
          .filter((line) => line.quantity > 0)
          .map((line) => {
            const sourceId = isUnplacedSource(line.locationId)
              ? UNPLACED_SOURCE
              : line.locationId;
            if (seen.has(sourceId)) {
              throw new ShelfError({
                cause: null,
                message: "Each location can appear only once in a release.",
                label,
                status: 400,
                additionalData: { assetId, teamMemberId },
                shouldBeCaptured: false,
              });
            }
            seen.add(sourceId);
            const row = rowForSource(sourceId);
            if (
              !Number.isInteger(line.quantity) ||
              line.quantity > row.quantity
            ) {
              refuseOverRelease(row.quantity);
            }
            const lineConsumed =
              line.consumed ?? (canConsume ? line.quantity : 0);
            assertConsumedInRange(lineConsumed, line.quantity);
            return {
              rowId: row.id,
              locationId: row.locationId,
              quantity: line.quantity,
              consumed: lineConsumed,
            };
          });

        const linesTotal = lines.reduce((sum, line) => sum + line.quantity, 0);
        if (linesTotal !== quantity) {
          throw new ShelfError({
            cause: null,
            message:
              "The quantities per location do not add up to the quantity being released.",
            label,
            status: 400,
            additionalData: { assetId, teamMemberId, quantity, linesTotal },
            shouldBeCaptured: false,
          });
        }
      } else {
        const consumedUnits = consumed ?? (canConsume ? quantity : 0);
        assertConsumedInRange(consumedUnits, quantity);

        if (locationId !== undefined) {
          const row = rowForSource(locationId);
          if (quantity > row.quantity) refuseOverRelease(row.quantity);
          lines = [
            {
              rowId: row.id,
              locationId: row.locationId,
              quantity,
              consumed: consumedUnits,
            },
          ];
        } else {
          if (quantity > heldTotal) refuseOverRelease(heldTotal);
          lines = planDrainRelease({
            rows: holderRows,
            quantity,
            consumed: consumedUnits,
          });
        }
      }

      const consumedTotal = lines.reduce((sum, line) => sum + line.consumed, 0);
      const returnedTotal = quantity - consumedTotal;

      /** The pool's stock before any write, for the CONSUME ledger rows. */
      const stockBefore =
        consumedTotal > 0
          ? await readStockState(tx, { assetId, organizationId })
          : null;

      /**
       * Step 6: Delete each drawn row when fully released, else decrement.
       * Targets by `Custody.id`: the rows were read above under the lock.
       */
      for (const line of lines) {
        const row = holderRows.find((r) => r.id === line.rowId);
        if (row && line.quantity === row.quantity) {
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `line.rowId` is one of the holder's operator rows read above for this org-verified, locked asset
          await tx.custody.delete({ where: { id: line.rowId } });
        } else {
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: same provenance as the delete above
          await tx.custody.update({
            where: { id: line.rowId },
            data: { quantity: { decrement: line.quantity } },
          });
        }
      }

      /**
       * Step 6b: If this release removed the last Custody row on the asset,
       * flip Asset.status back to AVAILABLE. Without this, the asset stays
       * stuck at IN_CUSTODY even after every unit has been returned,
       * matching the conditional-flip pattern used by the kit-custody
       * flows (`releaseCustody` / `bulkRemoveAssetsFromKits` /
       * `updateKitAssets` removal). We only flip when zero rows remain so
       * an asset that still has other operator or kit-allocated custody
       * keeps its IN_CUSTODY status.
       *
       * `CHECKED_OUT` WINS here too, and this direction is the more
       * dangerous of the pair: releasing the last custody row while units
       * are still out on an ONGOING booking would advertise the asset as
       * `AVAILABLE` on every picker and index while it is physically gone.
       * Same precedence as the sibling guard in `checkOutQuantity` Step 6b
       * and as `reconcileAssetStatusForBookingExit`; the booking flows own
       * the transition out of `CHECKED_OUT`.
       */
      const remainingCustodyCount = await tx.custody.count({
        where: { assetId },
      });
      if (remainingCustodyCount === 0) {
        await tx.asset.updateMany({
          where: {
            id: assetId,
            organizationId,
            status: { not: AssetStatus.CHECKED_OUT },
          },
          data: { status: AssetStatus.AVAILABLE },
        });
      }

      /**
       * Step 6c: Consumed units did not come back: they were used up.
       * Permanently remove exactly those from stock, mirroring the `CONSUME`
       * branch in booking check-in. Returned units are untouched here: they
       * are already back in the pool the moment custody dropped.
       *
       * No pool-drain guard is needed (unlike booking check-in, which
       * decrements the pool WITHOUT touching custody). With
       * `available = Asset.quantity - SUM(Custody.quantity)`, this step
       * changes the total by `-consumedTotal` while step 6 changed custody by
       * `-quantity`, so available moves by exactly `returnedTotal` and never
       * goes negative.
       *
       * Lowering the total can push the location axis out of bounds, so the
       * placement sum is reconciled below: nothing else catches it.
       * `asset_location_sum_within_total` is `AFTER INSERT OR UPDATE OR
       * DELETE ON "AssetLocation"`, so it never fires on an `Asset` write.
       */
      if (consumedTotal > 0) {
        const beforeQuantity = asset.quantity ?? 0;
        await tx.asset.update({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `assetId` org-verified earlier via lockAssetForQuantityUpdate + the organizationId guard in this function
          where: { id: assetId },
          data: { quantity: { decrement: consumedTotal } },
        });

        /**
         * Audit the stock drop as its own event. Consuming changes TWO
         * things (who holds the units, CUSTODY_RELEASED below, and how many
         * exist, this one) and per the one-event-per-field rule each gets
         * its own row so reports can aggregate stock movement without
         * parsing custody meta.
         */
        await recordEvent(
          {
            organizationId,
            actorUserId: userId,
            action: "ASSET_QUANTITY_CHANGED",
            entityType: "ASSET",
            entityId: assetId,
            assetId,
            field: "quantity",
            fromValue: beforeQuantity,
            toValue: beforeQuantity - consumedTotal,
          },
          tx
        );

        /**
         * Restore the location-axis invariant (`SUM(AssetLocation.quantity
         * WHERE assetKitId IS NULL) <= Asset.quantity`). Consumed units come
         * off the location their custody row recorded; units with no
         * recorded source fall to the generic rules (unplaced remainder
         * first, then a single placement). Runs inside this tx so the
         * reconcile commits with the decrement it corrects.
         */
        const reconcile = await reconcileManualPlacementsForStockDecrease({
          assetId,
          newTotal: beforeQuantity - consumedTotal,
          tx,
          sources: lines
            .filter(
              (line): line is ReleaseLine & { locationId: string } =>
                line.locationId !== null && line.consumed > 0
            )
            .map((line) => ({
              locationId: line.locationId,
              quantity: line.consumed,
            })),
        });

        /**
         * Surface an unresolvable case rather than fabricating provenance:
         * units with no recorded source on a pool whose placements already
         * exceed its total.
         */
        reportAmbiguousPlacementReconcile({
          result: reconcile,
          context: "Consumed stock",
          additionalData: { assetId, organizationId },
        });
      }

      /**
       * Step 7: Immutable audit log, one entry per non-zero leg per source.
       * `CONSUME` records units that were used up, at the place the
       * reconcile above actually took them from (the ledger diffs the stock
       * before and after); `RETURN` records units that went back into the
       * available pool, with the custody's source. Same category
       * discriminator booking check-in uses, so consumption reporting sees
       * every path identically.
       *
       * `createConsumptionLog` rejects a non-positive quantity, hence the
       * guard. A split attaches the operator's note to both rows: it
       * explains the single action the operator took.
       */
      await recordStockChanges(tx, {
        organizationId,
        userId,
        changes: [
          {
            assetId,
            before: stockBefore,
            events: lines
              .filter((line) => line.consumed > 0)
              .map((line) => ({
                category: "CONSUME" as const,
                change: -line.consumed,
                locationId: line.locationId,
                custodianId: teamMemberId,
                note,
              })),
          },
        ],
      });
      for (const line of lines) {
        const lineReturned = line.quantity - line.consumed;
        if (lineReturned > 0) {
          await createConsumptionLog({
            assetId,
            category: "RETURN",
            quantity: lineReturned,
            userId,
            custodianId: teamMemberId,
            locationId: line.locationId,
            note,
            tx,
          });
        }
      }

      /**
       * Step 8: Activity event: one `CUSTODY_RELEASED` per source line,
       * inside the tx so it commits atomically with the custody change.
       * The `viaQuantity` meta flag distinguishes qty-tracked releases from
       * INDIVIDUAL-asset custody releases; `meta.consumed` /
       * `meta.returned` record the split and `locationId` the source.
       */
      const custodianTeamMember = await tx.teamMember.findFirst({
        // org-scoped: teamMemberId is request input, so scope the lookup to
        // the caller's org (cross-org IDOR guard).
        where: { id: teamMemberId, organizationId },
        select: { user: { select: { id: true } } },
      });
      for (const line of lines) {
        await recordEvent(
          {
            organizationId,
            actorUserId: userId,
            action: "CUSTODY_RELEASED",
            entityType: "ASSET",
            entityId: assetId,
            assetId,
            teamMemberId,
            targetUserId: custodianTeamMember?.user?.id ?? undefined,
            locationId: line.locationId ?? undefined,
            meta: {
              quantity: line.quantity,
              viaQuantity: true,
              consumed: line.consumed,
              returned: line.quantity - line.consumed,
            },
          },
          tx
        );
      }

      /** Location names for the audit note, org-scoped. */
      const lineLocationIds = lines
        .map((line) => line.locationId)
        .filter((id): id is string => id !== null);
      const lineLocations = lineLocationIds.length
        ? await tx.location.findMany({
            where: { id: { in: lineLocationIds }, organizationId },
            select: { id: true, name: true },
          })
        : [];
      const nameById = new Map(lineLocations.map((l) => [l.id, l.name]));

      /** Step 9: Return the refreshed asset plus the split that was applied */
      const updatedAsset = await tx.asset.findUniqueOrThrow({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries, local-rules/require-archived-at-check-on-asset-queries -- idor-safe: `assetId` org-verified earlier via lockAssetForQuantityUpdate + the organizationId guard in this function; why: re-read of the row this transaction just updated
        where: { id: assetId },
      });

      const appliedLines: AppliedReleaseLine[] = lines.map((line) => ({
        locationId: line.locationId,
        locationName: line.locationId
          ? nameById.get(line.locationId) ?? null
          : null,
        quantity: line.quantity,
        consumed: line.consumed,
        returned: line.quantity - line.consumed,
      }));

      return {
        asset: updatedAsset,
        consumed: consumedTotal,
        returned: returnedTotal,
        lines: appliedLines,
        multiSource: hasMultipleSources(sourceState.state),
      };
    });

    /**
     * Step 10: Used-up units taken off a location are written on that
     * location's timeline, for pools placed at two or more locations only.
     */
    if (result.multiSource) {
      for (const line of result.lines) {
        if (line.locationId && line.consumed > 0) {
          await createCustodySourceLocationNote({
            userId,
            asset: result.asset,
            locationId: line.locationId,
            locationName: line.locationName,
            quantity: line.consumed,
            verb: "consumed",
          });
        }
      }
    }

    return result;
  } catch (cause) {
    if (cause instanceof ShelfError) {
      throw cause;
    }

    throw new ShelfError({
      cause,
      message:
        "Something went wrong while releasing quantity. Please try again or contact support.",
      additionalData: { assetId, teamMemberId, quantity, organizationId },
      label,
    });
  }
}

/* -------------------------------------------------------------------------- */
/*                       Quantity-Aware Location Moves                         */
/* -------------------------------------------------------------------------- */

/**
 * Moves N units of a QUANTITY_TRACKED asset between two manual
 * `AssetLocation` pivot rows (rows where `assetKitId IS NULL`).
 *
 * Runs inside an interactive transaction with a row-level lock on the
 * asset (matching `checkOutQuantity` / `releaseQuantity`) so concurrent
 * placement edits can't race the source/destination quantities. Source
 * row is decremented (or deleted when fully drained); destination row is
 * upserted. Only the location axis is touched — kit, custody, and
 * booking pivots are intentionally untouched (orthogonal-axes design).
 *
 * Emits two paired `ASSET_LOCATION_CHANGED` activity events (one
 * `from`-side, one `to`-side) sharing a `moveCorrelationId` UUID so
 * reports can re-pair them. Writes a single asset-side "moved N units
 * from L1 to L2" note via `createLocationChangeNote`, plus two
 * location-timeline notes (one per location), mirroring the existing
 * single-location-update note pattern.
 *
 * @see modules/asset/move-units.types.ts for the contract
 *
 * @param args - Move arguments (see `MoveAssetLocationUnitsArgs`)
 * @returns The post-tx pivot quantities + correlation id
 * @throws {ShelfError} 400 if the asset is INDIVIDUAL, source/dest are
 *   the same, quantity is non-positive, the asset is not placed at the
 *   source location, or the move would over-draw the source row
 * @throws {ShelfError} 404 if either location is not in the org
 */
export async function moveAssetLocationUnits(
  args: MoveAssetLocationUnitsArgs
): Promise<MoveUnitsResult> {
  const {
    assetId,
    organizationId,
    userId,
    fromLocationId,
    toLocationId,
    quantity,
  } = args;

  try {
    /**
     * Reject obviously-invalid request shapes BEFORE opening a tx so we
     * don't waste a connection on input we'd reject anyway. The asset
     * existence / type / org / placement checks all need the tx (they
     * touch the locked row), so they live inside the `$transaction`.
     */
    if (quantity <= 0) {
      throw new ShelfError({
        cause: null,
        message: "Quantity must be a positive integer.",
        label,
        status: 400,
        additionalData: { assetId, quantity },
      });
    }

    if (fromLocationId === toLocationId) {
      throw new ShelfError({
        cause: null,
        message: "Source and destination must be different.",
        label,
        status: 400,
        additionalData: { assetId, fromLocationId, toLocationId },
      });
    }

    /** UUID pairing the two halves of the move (from-side + to-side). */
    const moveCorrelationId = crypto.randomUUID();

    const txResult = await db.$transaction(async (tx) => {
      /**
       * Step 1: Cross-org IDOR guard for the asset id. Belt-and-braces:
       * the row-level lock below ALSO surfaces the asset's
       * `organizationId`, but running the shared helper first matches
       * `.claude/rules/org-scope-user-supplied-ids.md` and gives a
       * uniform 400 message instead of the 403 thrown by the post-lock
       * org check.
       */
      await assertAssetsBelongToOrg(
        { assetIds: [assetId], organizationId },
        tx
      );

      /** Step 2: Lock the asset row so concurrent placement edits serialize. */
      const asset = await lockAssetForQuantityUpdate(
        tx,
        assetId,
        organizationId
      );

      /**
       * Step 3: Defense-in-depth org check. Both `assertAssetsBelongToOrg`
       * above AND the org-scoped `lockAssetForQuantityUpdate` (which now
       * filters `FOR UPDATE` on `organizationId`) already guarantee the row
       * belongs to this org — a foreign-org id would have 404'd at the lock.
       * We keep this re-check as belt-and-braces to make absolutely sure we're
       * not mutating another tenant's data.
       */
      if (asset.organizationId !== organizationId) {
        throw new ShelfError({
          cause: null,
          message: "Asset does not belong to this organization.",
          label,
          status: 403,
          additionalData: { assetId, organizationId },
        });
      }

      /**
       * Step 4: Refuse INDIVIDUAL. Split/merge is a QUANTITY_TRACKED-only
       * concept — INDIVIDUAL assets live at exactly one location and
       * have no per-row `quantity` semantics.
       */
      if (asset.type !== AssetType.QUANTITY_TRACKED) {
        throw new ShelfError({
          cause: null,
          message: "Split/merge is only available for quantity-tracked assets.",
          label,
          status: 400,
          additionalData: { assetId, assetType: asset.type },
        });
      }

      /** Step 5: Org-scope the two location ids (request input). */
      await assertLocationBelongsToOrg(
        { locationId: fromLocationId, organizationId },
        tx
      );
      await assertLocationBelongsToOrg(
        { locationId: toLocationId, organizationId },
        tx
      );

      /**
       * Step 6: Load the manual source row (`assetKitId IS NULL`). Kit-
       * driven rows are moved by editing the kit's `locationId`, not
       * this endpoint — they're deliberately invisible to this query.
       */
      const source = await tx.assetLocation.findFirst({
        where: { assetId, locationId: fromLocationId, assetKitId: null },
        select: { id: true, quantity: true },
      });

      if (!source) {
        throw new ShelfError({
          cause: null,
          message: "Asset is not placed at the source location.",
          label,
          status: 400,
          additionalData: { assetId, fromLocationId },
        });
      }

      /**
       * Step 7: Refuse over-move. Use `formatUnitCount` so the error
       * surfaces the asset's `unitOfMeasure` ("Only 12 boxes available
       * at Storage A") rather than a bare integer.
       */
      if (quantity > source.quantity) {
        const sourceLocation = await tx.location.findFirst({
          where: { id: fromLocationId, organizationId },
          select: { name: true },
        });
        const available =
          formatUnitCount(asset, source.quantity) ?? `${source.quantity} units`;
        const sourceLocationName = sourceLocation?.name ?? "the source";
        throw new ShelfError({
          cause: null,
          message: `Only ${available} available at ${sourceLocationName}.`,
          label,
          status: 400,
          additionalData: {
            assetId,
            fromLocationId,
            requested: quantity,
            available: source.quantity,
          },
        });
      }

      /** Custody sources as they stand before the move, for the re-home. */
      const custodyBefore = await loadCustodySources(tx, {
        assetId,
        total: asset.quantity ?? 0,
      });
      /** The pool's stock before the move, for the ledger's MOVE rows. */
      const stockBefore = await readStockState(tx, { assetId, organizationId });

      /**
       * Step 8: Decrement (or delete) the source manual row. Deleting
       * at zero keeps the manual-placement reads clean: an empty
       * `AssetLocation` row would otherwise show up in placement lists
       * as "0 units here", which the existing UI doesn't expect.
       */
      const sourceRowDeleted = quantity === source.quantity;
      if (sourceRowDeleted) {
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: source.id came from the org+asset-scoped findFirst in step 6 above, inside this same tx
        await tx.assetLocation.delete({ where: { id: source.id } });
      } else {
        await tx.assetLocation.update({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: source.id came from the org+asset-scoped findFirst in step 6 above, inside this same tx
          where: { id: source.id },
          data: { quantity: source.quantity - quantity },
        });
      }

      /**
       * Step 9: Upsert the manual destination row. Manual + kit-driven
       * rows can coexist at the same `(assetId, locationId)` (different
       * `assetKitId`s), so `findFirst` filtered to `assetKitId: null`
       * is the only way to surface the right one. The
       * `AssetLocation_manual_unique` partial unique guarantees at most
       * one match.
       */
      const existingDest = await tx.assetLocation.findFirst({
        where: { assetId, locationId: toLocationId, assetKitId: null },
        select: { id: true, quantity: true },
      });

      let destNewQuantity: number;
      if (existingDest) {
        destNewQuantity = existingDest.quantity + quantity;
        await tx.assetLocation.update({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: existingDest.id came from the org+asset-scoped findFirst above, inside this same tx
          where: { id: existingDest.id },
          data: { quantity: destNewQuantity },
        });
      } else {
        destNewQuantity = quantity;
        await tx.assetLocation.create({
          data: {
            assetId,
            locationId: toLocationId,
            organizationId,
            quantity,
            // assetKitId left null → manual placement.
          },
        });
      }

      /** Step 9b: Ledger rows, one MOVE out of the source, one into the destination. */
      await recordStockChanges(tx, {
        organizationId,
        userId,
        changes: [{ assetId, before: stockBefore }],
      });

      /**
       * Step 10: Emit two paired `ASSET_LOCATION_CHANGED` events
       * (one per side) sharing a `moveCorrelationId`. Reports re-pair
       * them via `meta.moveCorrelationId`; the `side` discriminator
       * makes the from/to direction explicit without a `fromValue`
       * lookup. Using `recordEvents` (plural) keeps both writes on one
       * DB round-trip inside the tx.
       */
      await recordEvents(
        [
          {
            organizationId,
            actorUserId: userId,
            action: "ASSET_LOCATION_CHANGED",
            entityType: "ASSET",
            entityId: assetId,
            assetId,
            locationId: fromLocationId,
            field: "locationId",
            fromValue: fromLocationId,
            toValue: null,
            meta: {
              quantity,
              moveCorrelationId,
              side: "from",
              locationId: fromLocationId,
            },
          },
          {
            organizationId,
            actorUserId: userId,
            action: "ASSET_LOCATION_CHANGED",
            entityType: "ASSET",
            entityId: assetId,
            assetId,
            locationId: toLocationId,
            field: "locationId",
            fromValue: null,
            toValue: toLocationId,
            meta: {
              quantity,
              moveCorrelationId,
              side: "to",
              locationId: toLocationId,
            },
          },
        ],
        tx
      );

      /**
       * Step 10b: Booking units out on converted slices follow the units
       * first, then custody. Units neither out nor in custody leave the
       * source first; only when the source ends up holding fewer units than
       * are out from it does that excess move to the destination. Pending
       * booking holds stay at their sources and may become short. Never
       * refused.
       */
      const rehome = await rehomeCustodyForPlacementChange(tx, {
        assetId,
        organizationId,
        total: asset.quantity ?? 0,
        before: custodyBefore,
        destinationLocationId: toLocationId,
      });

      /** Returned to the caller so we can write notes outside the tx. */
      return {
        fromQuantity: sourceRowDeleted ? 0 : source.quantity - quantity,
        toQuantity: destNewQuantity,
        sourceRowDeleted,
        rehome,
        assetSnapshot: {
          type: asset.type,
          unitOfMeasure: asset.unitOfMeasure,
          title: asset.title,
        },
      };
    });

    /**
     * Step 11: Notes. Written OUTSIDE the tx — `createNote` /
     * `createLocationChangeNote` / `createSystemLocationNote` all use
     * the global `db` client; nesting them inside an interactive tx
     * wouldn't make them rollback-atomic anyway, and the existing
     * `updateAssetMainImage` / placement-editor flows already use the
     * "tx commits placement, then notes" sequence. A note write
     * failure does NOT roll back the placement move — same trade-off
     * as the existing flows.
     *
     * Three notes mirror the existing single-location-update pattern:
     *   1. One asset-side note via `createLocationChangeNote` with
     *      BOTH `currentLocation` and `newLocation` set, which renders
     *      "{user} moved 50 units from L1 to L2." via
     *      `getLocationUpdateNoteContent`.
     *   2. A "removed N units from L1. Moved to L2." note on L1's
     *      timeline.
     *   3. An "added N units to L2. Moved from L1." note on L2's
     *      timeline.
     */
    const [user, fromLocation, toLocation] = await Promise.all([
      getUserByID(userId, {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        } satisfies Prisma.UserSelect,
      }),
      db.location.findFirst({
        where: { id: fromLocationId, organizationId },
        select: { id: true, name: true },
      }),
      db.location.findFirst({
        where: { id: toLocationId, organizationId },
        select: { id: true, name: true },
      }),
    ]);

    if (user && fromLocation && toLocation) {
      const firstName = user.firstName ?? "";
      const lastName = user.lastName ?? "";
      const displayName = user.displayName;

      // Asset-side bidirectional note. The helper recognises the
      // "current + new both set" shape and emits the "moved …" phrasing.
      await createLocationChangeNote({
        currentLocation: fromLocation,
        newLocation: toLocation,
        firstName,
        lastName,
        displayName,
        assetId,
        userId,
        isRemoving: false,
        organizationId,
        type: txResult.assetSnapshot.type,
        unitOfMeasure: txResult.assetSnapshot.unitOfMeasure,
        quantity,
      });

      await createAssetLocationMoveNotes({
        moves: [
          {
            asset: { id: assetId, ...txResult.assetSnapshot },
            from: fromLocation,
            to: toLocation,
            quantity,
          },
        ],
        actor: { ...user, id: userId },
      });
    }

    await createCustodyRehomeNote({
      result: txResult.rehome,
      asset: {
        id: assetId,
        type: txResult.assetSnapshot.type,
        unitOfMeasure: txResult.assetSnapshot.unitOfMeasure,
      },
      userId,
      organizationId,
    });

    return {
      fromQuantity: txResult.fromQuantity,
      toQuantity: txResult.toQuantity,
      sourceRowDeleted: txResult.sourceRowDeleted,
      moveCorrelationId,
    };
  } catch (cause) {
    if (isLikeShelfError(cause)) {
      throw cause;
    }

    throw new ShelfError({
      cause,
      message:
        "Something went wrong while moving asset units between locations. Please try again or contact support.",
      additionalData: {
        assetId,
        organizationId,
        userId,
        fromLocationId,
        toLocationId,
        quantity,
      },
      label,
    });
  }
}

/**
 * Places N unplaced units of a QUANTITY_TRACKED asset at a destination
 * location. One-sided variant of `moveAssetLocationUnits` — there is no
 * source row to decrement; this just fills the gap between
 * `Asset.quantity` and `sum(AssetLocation.quantity WHERE assetKitId IS NULL)`.
 *
 * Reuses the same lock + org-guard + INDIVIDUAL-refusal stack. Emits one
 * `ASSET_LOCATION_CHANGED` event (to-side only) with a
 * `meta.moveCorrelationId` so reports can still pair it conceptually with
 * future moves out of the same destination. Writes one asset-side
 * "placed N units at L" note + one location-timeline "added N units"
 * note, matching the Phase 4e wording fix at
 * `getLocationUpdateNoteContent`.
 *
 * @see modules/asset/move-units.types.ts for the contract
 *
 * @param args - Arguments (see `PlaceUnplacedUnitsArgs`)
 * @returns Post-tx destination quantity + correlation id
 * @throws {ShelfError} 400 if the asset is INDIVIDUAL, quantity is
 *   non-positive, or `quantity` exceeds the asset's unplaced pool
 * @throws {ShelfError} 403 if the asset belongs to another org
 * @throws {ShelfError} 404 if the destination location is not in the org
 */
export async function placeUnplacedUnits(
  args: PlaceUnplacedUnitsArgs
): Promise<PlaceUnplacedUnitsResult> {
  const { assetId, organizationId, userId, toLocationId, quantity } = args;

  try {
    if (quantity <= 0) {
      throw new ShelfError({
        cause: null,
        message: "Quantity must be a positive integer.",
        label,
        status: 400,
        additionalData: { assetId, quantity },
      });
    }

    const moveCorrelationId = crypto.randomUUID();

    const txResult = await db.$transaction(async (tx) => {
      await assertAssetsBelongToOrg(
        { assetIds: [assetId], organizationId },
        tx
      );

      const asset = await lockAssetForQuantityUpdate(
        tx,
        assetId,
        organizationId
      );

      if (asset.organizationId !== organizationId) {
        throw new ShelfError({
          cause: null,
          message: "Asset does not belong to this organization.",
          label,
          status: 403,
          additionalData: { assetId, organizationId },
        });
      }

      if (asset.type !== AssetType.QUANTITY_TRACKED) {
        throw new ShelfError({
          cause: null,
          message:
            "Placing unplaced units is only available for quantity-tracked assets.",
          label,
          status: 400,
          additionalData: { assetId, assetType: asset.type },
        });
      }

      await assertLocationBelongsToOrg(
        { locationId: toLocationId, organizationId },
        tx
      );

      /**
       * Compute the current unplaced pool from manual rows only. Kit-
       * driven rows (`assetKitId IS NOT NULL`) live on the orthogonal
       * AssetKit axis and don't count toward the location-axis sum (per
       * the trigger realignment in migration
       * `20260602100000_assetlocation_sum_exclude_kit_driven`).
       */
      const manualPlacements = await tx.assetLocation.aggregate({
        where: { assetId, assetKitId: null },
        _sum: { quantity: true },
      });
      const placed = manualPlacements._sum.quantity ?? 0;
      /**
       * `Asset.quantity` is nullable in the schema (legacy from before
       * QUANTITY_TRACKED was an explicit type). For a QUANTITY_TRACKED
       * asset it should always be set — but if it isn't, `null - placed`
       * silently evaluates to `NaN`, which would let the `quantity > unplaced`
       * check below pass and write the row. Coerce to 0 explicitly so a
       * misconfigured asset rejects the request with a clear 400 instead.
       */
      const totalQuantity = asset.quantity ?? 0;
      const unplaced = totalQuantity - placed;

      if (quantity > unplaced) {
        const available =
          formatUnitCount(asset, unplaced) ?? `${unplaced} units`;
        throw new ShelfError({
          cause: null,
          message: `Only ${available} unplaced.`,
          label,
          status: 400,
          additionalData: {
            assetId,
            requested: quantity,
            available: unplaced,
          },
        });
      }

      /** Custody sources as they stand before placing, for the re-home. */
      const custodyBefore = await loadCustodySources(tx, {
        assetId,
        total: totalQuantity,
      });
      /** The pool's stock before placing, for the ledger's MOVE rows. */
      const stockBefore = await readStockState(tx, { assetId, organizationId });

      /**
       * Upsert the manual destination row, scoped by the
       * `assetKitId IS NULL` partial-unique. A kit-driven row may coexist
       * at the same `(assetId, locationId)`, so we must not collide with it.
       */
      const existingDest = await tx.assetLocation.findFirst({
        where: { assetId, locationId: toLocationId, assetKitId: null },
        select: { id: true, quantity: true },
      });

      let destNewQuantity: number;
      if (existingDest) {
        destNewQuantity = existingDest.quantity + quantity;
        await tx.assetLocation.update({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: existingDest.id came from the org+asset-scoped findFirst above, inside this same tx
          where: { id: existingDest.id },
          data: { quantity: destNewQuantity },
        });
      } else {
        destNewQuantity = quantity;
        await tx.assetLocation.create({
          data: {
            assetId,
            locationId: toLocationId,
            organizationId,
            quantity,
            // assetKitId left null → manual placement.
          },
        });
      }

      /** Ledger rows: a MOVE out of the unplaced units and into the location. */
      await recordStockChanges(tx, {
        organizationId,
        userId,
        changes: [{ assetId, before: stockBefore }],
      });

      /**
       * One `ASSET_LOCATION_CHANGED` event for the to-side. We still
       * stamp `meta.moveCorrelationId` so the activity feed can render
       * this as a deliberate placement; `placeUnplaced: true` lets
       * reports distinguish the one-sided variant from a paired move.
       */
      await recordEvents(
        [
          {
            organizationId,
            actorUserId: userId,
            action: "ASSET_LOCATION_CHANGED",
            entityType: "ASSET",
            entityId: assetId,
            assetId,
            locationId: toLocationId,
            field: "locationId",
            fromValue: null,
            toValue: toLocationId,
            meta: {
              quantity,
              moveCorrelationId,
              side: "to",
              locationId: toLocationId,
              placeUnplaced: true,
            },
          },
        ],
        tx
      );

      /**
       * Unplaced units neither out nor in custody are placed first. Once the
       * unplaced pile holds fewer units than are out from it, that excess
       * (booking units out on converted slices first, then custody) belongs
       * at the destination: it is the only place the unplaced units went.
       * Pending booking holds stay at their sources and may become short.
       * Never refused.
       */
      const rehome = await rehomeCustodyForPlacementChange(tx, {
        assetId,
        organizationId,
        total: totalQuantity,
        before: custodyBefore,
        destinationLocationId: toLocationId,
      });

      return {
        toQuantity: destNewQuantity,
        rehome,
        assetSnapshot: {
          type: asset.type,
          unitOfMeasure: asset.unitOfMeasure,
          title: asset.title,
        },
      };
    });

    const [user, toLocation] = await Promise.all([
      getUserByID(userId, {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        } satisfies Prisma.UserSelect,
      }),
      db.location.findFirst({
        where: { id: toLocationId, organizationId },
        select: { id: true, name: true },
      }),
    ]);

    if (user && toLocation) {
      const firstName = user.firstName ?? "";
      const lastName = user.lastName ?? "";
      const displayName = user.displayName;

      await createLocationChangeNote({
        currentLocation: null,
        newLocation: toLocation,
        firstName,
        lastName,
        displayName,
        assetId,
        userId,
        isRemoving: false,
        organizationId,
        type: txResult.assetSnapshot.type,
        unitOfMeasure: txResult.assetSnapshot.unitOfMeasure,
        quantity,
      });

      const userLink = wrapUserLinkForNote({
        id: userId,
        displayName,
        firstName,
        lastName,
      });
      const assetForCount = {
        id: assetId,
        title: txResult.assetSnapshot.title,
        type: txResult.assetSnapshot.type,
        unitOfMeasure: txResult.assetSnapshot.unitOfMeasure,
      };
      const assetMarkup = wrapAssetWithCountForNote(assetForCount, quantity);
      const toLink = wrapLinkForNote(
        `/locations/${toLocation.id}`,
        toLocation.name
      );

      await createSystemLocationNote({
        locationId: toLocation.id,
        content: `${userLink} placed ${assetMarkup} at ${toLink}.`,
        userId,
      });
    }

    await createCustodyRehomeNote({
      result: txResult.rehome,
      asset: {
        id: assetId,
        type: txResult.assetSnapshot.type,
        unitOfMeasure: txResult.assetSnapshot.unitOfMeasure,
      },
      userId,
      organizationId,
    });

    return {
      toQuantity: txResult.toQuantity,
      moveCorrelationId,
    };
  } catch (cause) {
    // Backstop: the `quantity > unplaced` pre-check above rejects most
    // over-submissions with a friendly 400, but two concurrent place-units
    // requests can each pass their own check and still trip the DEFERRED
    // `AssetLocation ... exceeds Asset.quantity` trigger at COMMIT. Translate
    // that race to the same friendly 400. No-ops for every other error.
    throwIfAssetQuantityOverAllocation(cause, {
      label,
      additionalData: {
        assetId,
        organizationId,
        userId,
        toLocationId,
        quantity,
      },
    });

    if (isLikeShelfError(cause)) {
      throw cause;
    }

    throw new ShelfError({
      cause,
      message:
        "Something went wrong while placing unplaced asset units. Please try again or contact support.",
      additionalData: {
        assetId,
        organizationId,
        userId,
        toLocationId,
        quantity,
      },
      label,
    });
  }
}
