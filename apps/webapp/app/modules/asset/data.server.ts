/** In this file you can find the different ways of fetching data for the asset index. They are either for the simple or advanced mode */

import type {
  AssetIndexSettings,
  Kit,
  OrganizationRoles,
} from "@prisma/client";
import type { LinkTitles } from "@shelf/links";
import { data, redirect } from "react-router";
import type { Filter } from "~/components/assets/assets-index/advanced-filters/schema";
import type { HeaderData } from "~/components/layout/header/types";
import { db } from "~/database/db.server";
import { hasGetAllValue } from "~/hooks/use-model-filters";
import type { AllowedModelNames } from "~/routes/api+/model-filters";
import { redactTopBookingForViewer } from "~/utils/booking-visibility.server";
import { bookingCustodianIsSelf } from "~/utils/bookings";
import { getClientHint } from "~/utils/client-hints";
import {
  getAdvancedFiltersFromRequest,
  getFiltersFromRequest,
  setCookie,
  updateCookieWithPerPage,
  userPrefs,
} from "~/utils/cookies.server";
import type { RowWithCustody } from "~/utils/custody-visibility.server";
import { redactCustodianForViewer } from "~/utils/custody-visibility.server";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { ShelfError } from "~/utils/error";
import { computeHasActiveFilters } from "~/utils/filter-params";
import { payload, getCurrentSearchParams } from "~/utils/http.server";
import { getParamsValues } from "~/utils/list";
import { Logger } from "~/utils/logger";
import { parseMarkdownToReact } from "~/utils/md";
import { isPersonalOrg } from "~/utils/organization";
import type { RoleAccess } from "~/utils/permissions/role-access";
import { resolveCanImportAssets } from "~/utils/subscription.server";
import type { UserNameFields } from "~/utils/user";
import { resolveUserDisplayName } from "~/utils/user";
import {
  type LastAuditDateAccess,
  LAST_AUDIT_DATE_COLUMN,
  canQueryLastAuditDate,
  isLastAuditDateParam,
  stripHiddenAuditColumns,
} from "./last-audit-date-access";
import { lastAuditDateAccessFor } from "./last-audit-date-access.server";
import { resolveBookableListScope } from "./list-scope.server";
import type { BookableListScope } from "./list-scope.server";
import { getStillOutBookingRowsByAsset } from "./quantity-breakdown.server";
import { parseFiltersWithHierarchy } from "./query.server";
import { custodySearchScopeFor } from "./search-union.server";
import type { CustodySearchScope } from "./search-union.server";
import {
  getAdvancedPaginatedAndFilterableAssets,
  getEntitiesWithSelectedValues,
  getPaginatedAndFilterableAssets,
  refreshExpiredAssetImages,
  updateAssetsWithBookingCustodians,
} from "./service.server";
import type { ArchivedFilter } from "./utils.server";
import {
  getAllSelectedValuesFromFilters,
  getArchivedFilterFromParams,
} from "./utils.server";
import { MAX_SAVED_FILTER_PRESETS } from "../asset-filter-presets/constants";
import { listPresetsForUser } from "../asset-filter-presets/service.server";
import type { Column } from "../asset-index-settings/helpers";
import type {
  AssetModelRollupRow,
  AssetModelRollupSortKey,
} from "../asset-model/rollup.server";
import {
  ASSET_MODEL_ROLLUP_SORT_KEYS,
  getAssetModelRollup,
} from "../asset-model/rollup.server";
import { getActiveCustomFields } from "../custom-field/service.server";
import { getLinkTitles } from "../link-preview/service.server";
import type { OrganizationFromUser } from "../organization/service.server";
import { TAG_WITH_COLOR_SELECT } from "../tag/constants";
import { getTagsForBookingTagsFilter } from "../tag/service.server";
import {
  getTeamMemberForCustodianFilter,
  getTeamMemberForForm,
  getTeamMembersForNotify,
} from "../team-member/service.server";

interface Props {
  request: Request;
  userId: string;
  organizationId: string;
  organizations: OrganizationFromUser[];
  role: OrganizationRoles;
  currentOrganization: OrganizationFromUser;
  /** The viewer, for the personal-workspace header. */
  user: UserNameFields;
  settings: AssetIndexSettings;
  /**
   * Resolved custody read-visibility, from `requirePermission`. Required, not
   * optional: the custodian filter seed must always be scoped, and an optional
   * field would let a caller skip that silently.
   */
  canSeeAllCustody: boolean;
  /**
   * The caller's resolved access: the booking form's custodian seed and the
   * custody scope that decides the self-assign team member.
   */
  access: RoleAccess;
}

const searchFieldTooltipText = `
Search assets based on asset fields. Separate your keywords by a comma(,) to search with OR condition. Supported fields are: 
- Asset ID
- Name
- Description
- Category
- Location
- Tags
- Custodian names (first or last name)
- QR code value
- Custom field values
- Barcodes values
`;

/** Minimal structural shape of one BookingAsset pivot row returned under the
 * availability `extraInclude`. Only the fields this helper reads/writes. */
type MutableBookingAssetSlice = {
  assetKitId: string | null;
  kitId?: string | null;
  kitName?: string | null;
};

/**
 * Gives each quantity-tracked asset on an index page the booking rows its
 * status badge counts, as `stillOutBookingAssets`: one row per active booking
 * with the units still off the shelf there (see
 * `getStillOutBookingRowsByAsset`). `getQuantityData` reads them in place of
 * `bookingAssets`, which stays raw because the calendar and the booking
 * custodian read it per slice.
 *
 * Badge data is supplementary, so a failed read is logged and the page still
 * renders.
 *
 * @param args.assets - The page's asset rows, mutated in place.
 * @param args.organizationId - Caller's organization. Scopes every read.
 */
async function attachStillOutBookingAssets({
  assets,
  organizationId,
}: {
  assets: Parameters<typeof getStillOutBookingRowsByAsset>[1]["assets"];
  organizationId: string;
}) {
  try {
    const stillOutByAsset = await getStillOutBookingRowsByAsset(db, {
      assets,
      organizationId,
    });
    for (const asset of assets) {
      const rows = stillOutByAsset.get(asset.id);
      if (rows) Object.assign(asset, { stillOutBookingAssets: rows });
    }
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to compute checked-out units for the asset index",
        label: "Assets",
        additionalData: { organizationId, assetCount: assets.length },
        shouldBeCaptured: true,
      })
    );
  }
}

/**
 * Attaches the kit name (and kit id) onto every kit-driven BookingAsset slice.
 *
 * `BookingAsset.assetKitId` is a bare FK with no Prisma relation accessor, so
 * the kit name cannot be nested-selected. This resolves all names in ONE
 * org-scoped read and mutates the slices in place. Standalone slices
 * (assetKitId === null) are left untouched. Availability view only.
 *
 * Kit names are supplementary UI data, so the availability loader wraps this
 * call and degrades gracefully (logs + continues) if the read fails — the raw
 * Prisma error propagates here and is handled at the call site rather than
 * being rethrown as a ShelfError.
 *
 * @param args.assets - Loaded assets, each optionally carrying `bookingAssets`.
 * @param args.organizationId - Active org; scopes the AssetKit read (defense in
 *   depth per org-scope-user-supplied-ids).
 */
export async function attachKitNamesToBookingAssets({
  assets,
  organizationId,
}: {
  assets: Array<{ bookingAssets?: MutableBookingAssetSlice[] }>;
  organizationId: string;
}): Promise<void> {
  const assetKitIds = Array.from(
    new Set(
      assets.flatMap((a) =>
        (a.bookingAssets ?? [])
          .map((ba) => ba.assetKitId)
          .filter((id): id is string => id !== null)
      )
    )
  );
  if (assetKitIds.length === 0) return;

  const assetKits = await db.assetKit.findMany({
    where: { id: { in: assetKitIds }, organizationId },
    select: { id: true, kit: { select: { id: true, name: true } } },
  });
  const byId = new Map(assetKits.map((ak) => [ak.id, ak.kit]));

  for (const a of assets) {
    for (const ba of a.bookingAssets ?? []) {
      if (ba.assetKitId) {
        const kit = byId.get(ba.assetKitId);
        ba.kitId = kit?.id ?? null;
        ba.kitName = kit?.name ?? null;
      }
    }
  }
}

export async function simpleModeLoader({
  request,
  userId,
  organizationId,
  organizations,
  role,
  currentOrganization,
  user,
  settings,
  canSeeAllCustody,
  access,
}: Props) {
  // `canSeeAllCustody` is threaded into the asset query so the custodian
  // FILTER seed is scoped for every restricted role, BASE included. See
  // `getPaginatedAndFilterableAssets`.
  const { locale, timeZone } = getClientHint(request);
  const assignsSelfOnly = access.custody.assign === "self";
  const honorArchivedView = canViewArchivedAssets(access);

  // Check if URL contains advanced filter syntax (from browser back button or old bookmark)
  // URLSearchParams.toString() encodes colons as %3A, so we must check the decoded values
  const urlSearchParams = getCurrentSearchParams(request);
  let hasAdvancedSyntax = false;

  for (const value of urlSearchParams.values()) {
    if (/(is|contains|gt|lt|gte|lte|eq|ne|startsWith|endsWith):/.test(value)) {
      hasAdvancedSyntax = true;
      break;
    }
  }

  if (hasAdvancedSyntax) {
    // URL has advanced syntax but we're in simple mode - redirect to clean URL
    // This handles browser back button after mode switch
    return redirect("/assets");
  }

  /** Parse filters */
  const {
    filters,
    serializedCookie: filtersCookie,
    redirectNeeded,
  } = await getFiltersFromRequest(request, organizationId, {
    name: "assetFilter_v2",
    path: "/", // Use root path so cookie is sent with RR7 single fetch .data requests
  });

  if (filters && redirectNeeded) {
    const cookieParams = new URLSearchParams(filters);
    return redirect(`/assets?${cookieParams.toString()}`);
  }

  const searchParams = getCurrentSearchParams(request);
  const hasActiveFilters = computeHasActiveFilters(searchParams);
  const view = searchParams.get("view") ?? "table";

  /** Query the import gate, assets, presets, permissions and more, in parallel */
  let [
    canImport,
    {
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
      assetModels,
      totalAssetModels,
      teamMembers,
      totalTeamMembers,
    },
    tagsData,
    teamMembersForFormData,
    notifyData,
    savedFilterPresets,
  ] = await Promise.all([
    resolveCanImportAssets({ organizationId, organizations, userId, role }),
    getPaginatedAndFilterableAssets({
      request,
      organizationId,
      // This route renders the custodian filter, so its seed is scoped by the
      // custody rule for every restricted role.
      canSeeAllCustody,
      custodySearchScope: custodySearchScopeFor({ canSeeAllCustody, userId }),
      honorArchivedView,
      // The simple index renders the "Low stock only" toggle.
      honorLowStockFilter: true,
      // The simple index clears it with "Clear all filters".
      honorIdFilter: true,
      filters,
      extraInclude:
        view === "availability"
          ? {
              bookingAssets: {
                where: {
                  booking: {
                    status: { in: ["RESERVED", "ONGOING", "OVERDUE"] },
                  },
                },
                include: {
                  booking: {
                    select: {
                      id: true,
                      name: true,
                      status: true,
                      from: true,
                      to: true,
                      description: true,
                      // Narrowed from `true` on both: that shipped the whole
                      // TeamMember row and the ENTIRE User row — email,
                      // Stripe `customerId`, billing flags — to render a name
                      // and an avatar. `userId` stays so the redaction can
                      // tell the viewer's own booking from a colleague's.
                      custodianTeamMember: {
                        select: { id: true, name: true, userId: true },
                      },
                      custodianUser: {
                        select: {
                          id: true,
                          firstName: true,
                          lastName: true,
                          displayName: true,
                          profilePicture: true,
                        },
                      },
                      tags: TAG_WITH_COLOR_SELECT,
                      creator: {
                        select: {
                          id: true,
                          firstName: true,
                          lastName: true,
                          displayName: true,
                          profilePicture: true,
                        },
                      },
                    },
                  },
                },
              },
            }
          : undefined,
      bookableScope: resolveBookableListScope({ access, userId }),
      userId,
    }),
    getTagsForBookingTagsFilter({
      organizationId,
    }),
    // Team members for the booking form: a member whose booking custodian is
    // fixed to themself always gets their own team member.
    bookingCustodianIsSelf(access)
      ? getTeamMemberForForm({
          organizationId,
          userId,
          access,
          getAll:
            searchParams.has("getAll") &&
            hasGetAllValue(searchParams, "teamMember"),
        })
      : Promise.resolve(null),
    getTeamMembersForNotify({ organizationId }),
    // Saved filter presets — only depends on organizationId + userId
    listPresetsForUser({
      organizationId,
      ownerId: userId,
    }),
  ]);

  const currentUserTeamMember = assignsSelfOnly
    ? teamMembers.find((tm) => tm.userId === userId) ?? null
    : null;

  // Synchronous — no DB call. Booking custodian data is already included
  // in the initial asset query (via assetIndexFields), so this just reshapes
  // it into the `custody.custodian` structure the UI expects.
  assets = updateAssetsWithBookingCustodians(assets);

  // Refresh expired signed URLs before returning so users never see broken images.
  // Runs after the main query completes but is awaited to ensure fresh URLs.
  // With 72h expiration, this path is hit infrequently.
  try {
    assets = await refreshExpiredAssetImages(assets);
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to batch refresh expired asset images",
        label: "Assets",
        additionalData: { assetCount: assets.length },
        shouldBeCaptured: true,
      })
    );
  }

  // List view only: the calendar's badge never takes the quantity path.
  if (view !== "availability") {
    await attachStillOutBookingAssets({ assets, organizationId });
  }

  // Availability view only: resolve kit names for kit-driven booking slices so
  // the calendar can show per-slice attribution. `assetKitId`/`quantity` are
  // already present (BookingAsset scalars via the include). One `as unknown as`
  // structural cast — `bookingAssets` is an availability-only extraInclude not
  // in the base asset type (same pattern the availability hook uses).
  if (view === "availability") {
    // Kit-name attribution is supplementary UI data — mirror the graceful
    // degradation of the image-refresh above so a transient AssetKit read
    // failure logs and continues instead of 500-ing the whole availability
    // page. The calendar simply falls back to "via a kit" without the name.
    try {
      await attachKitNamesToBookingAssets({
        assets: assets as unknown as Array<{
          bookingAssets?: MutableBookingAssetSlice[];
        }>,
        organizationId,
      });
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          message: "Failed to attach kit names to booking assets",
          label: "Assets",
          additionalData: { organizationId, assetCount: assets.length },
          shouldBeCaptured: true,
        })
      );
    }
  }

  const userName = resolveUserDisplayName(user);
  const header: HeaderData = {
    title: isPersonalOrg(currentOrganization)
      ? userName
        ? `${userName}'s inventory`
        : `Your inventory`
      : currentOrganization?.name
      ? `${currentOrganization?.name}'s inventory`
      : "Your inventory",
  };

  const modelName = {
    singular: "asset",
    plural: "assets",
  };

  const userPrefsCookie = await userPrefs.serialize(cookie);
  const headers = [
    setCookie(userPrefsCookie),
    ...(filtersCookie ? [setCookie(filtersCookie)] : []),
  ];

  return data(
    payload({
      header,
      // Simple mode never shows the last audit date column; the field keeps
      // the loader union uniform for the shared column renderer.
      lastAuditDateAccess: "hidden" as LastAuditDateAccess,
      /**
       * `TeamMemberBadge` only decides whether to DRAW the custodian; the name
       * and `user.email` shipped in this payload regardless, so a restricted
       * viewer read them out of `/assets.data` while the column said "private".
       *
       * The cast is load-bearing, not cosmetic. `getAssets` builds its include
       * dynamically from `assetIndexFields()`, which nests `custodian` — but
       * the DECLARED return type resolves `custody` to the raw Prisma model,
       * with no `custodian` at all. Trusting the type here means skipping the
       * redaction entirely; the browser payload proves the custodian is
       * present at runtime.
       */
      items: redactCustodianForViewer(
        assets as unknown as Array<(typeof assets)[number] & RowWithCustody>,
        { canSeeAllCustody, userId }
      ),
      /* The model view is advanced-only, but both loaders must offer the same
       * keys: the index components read one union-typed loader payload, and a
       * key present on only one branch is unreadable without narrowing at
       * every call site. */
      modelRollup: null,
      totalRollupAssets: 0,
      totalModels: 0,
      // The rollup's default ordering, so the model view's sortable headers can
      // read the active sort off one union-typed payload.
      modelSortBy: "name" as const,
      modelSortDirection: "asc" as const,
      // Simple mode shows no custom field columns, so no link chips.
      linkTitles: {} as LinkTitles,
      categories,
      tags,
      search,
      page,
      totalItems: totalAssets,
      perPage,
      totalPages,
      modelName,
      hasActiveFilters,
      canImportAssets: canImport,
      searchFieldLabel: "Search assets",
      searchFieldTooltip: {
        title: "Search your asset database",
        text: parseMarkdownToReact(searchFieldTooltipText),
      },
      totalCategories,
      totalTags,
      locations,
      totalLocations,
      /**
       * Seeds the asset model picker in the bulk "Update asset model" dialog.
       * Advanced mode already returned these; simple mode was querying them and
       * throwing them away, so this adds no database work.
       */
      assetModels,
      totalAssetModels,
      teamMembers,
      totalTeamMembers,
      currentUserTeamMember,
      teamMembersForForm: teamMembersForFormData?.teamMembers ?? teamMembers,
      ...notifyData,
      filters,
      organizationId,
      locale,
      timeZone,
      currentOrganization,
      settings,
      /**
       * We return an empty array in simple mode for easier to manage types
       * Those are fields we need in advanced mode and this helps us prevent type issues.
       * */
      customFields: [],
      kits: [] as Kit[],
      totalKits: 0,
      bookings: [] as { id: string; name: string }[],
      totalBookings: 0,
      // Those tags are used for the tags autocomplete on the booking form
      tagsData,
      // Saved filter presets
      savedFilterPresets,
      savedFilterPresetLimit: MAX_SAVED_FILTER_PRESETS,
    }),
    {
      headers,
    }
  );
}

/**
 * Whether a member may open the Archived and All views (issue #382).
 *
 * Read from the role policy (`assets.seeArchived`), not from `asset: archive`:
 * a Manager sees archived assets so it can tell why one is out of service, but
 * cannot archive or reinstate. Everyone else gets active assets, whatever
 * `?archived=` says.
 *
 * @param access - The member's resolved access, from `requirePermission`
 * @returns `true` when the member's role may see archived assets
 */
export function canViewArchivedAssets(access: RoleAccess): boolean {
  return access.policy.assets.seeArchived;
}

/**
 * The Active / Archived / All view an asset list shows this member.
 *
 * What `?archived=` asks for when the member may open the archived views (see
 * {@link canViewArchivedAssets}), and Active otherwise. Every list that offers
 * the view menu resolves it here, so the menu and the rows it governs follow
 * the same grant on every page.
 *
 * @param args.access - The member's resolved access, from `requirePermission`
 * @param args.searchParams - The request's search params
 * @returns The view to filter the list by
 */
export function resolveArchivedViewForMember({
  access,
  searchParams,
}: {
  access: RoleAccess;
  searchParams: URLSearchParams;
}): ArchivedFilter {
  return canViewArchivedAssets(access)
    ? getArchivedFilterFromParams(searchParams)
    : "active";
}

/**
 * Adapts {@link getAssetModelRollup} to the shape `advancedModeLoader`
 * destructures from the asset query, so the two branches stay interchangeable.
 *
 * `assets` is empty and `totalAssets` is 0 on this branch: the model view has
 * no asset rows of its own. Paging counts describe MODELS, because models are
 * what the list renders.
 */
async function getAssetModelRollupPage({
  request,
  organizationId,
  timeZone,
  filters,
  parsedFilters,
  bookableScope,
  custodySearchScope,
  honorArchivedView,
  sortBy,
  sortDirection,
}: {
  request: Request;
  organizationId: string;
  timeZone: string;
  filters: string | undefined;
  parsedFilters: Filter[];
  /** The caller's list scope; `null` lists every asset. */
  bookableScope: BookableListScope | null;
  /** Whose custody the search may match by custodian name. */
  custodySearchScope: CustodySearchScope;
  /** Honour `?archived=` (issue #382); see `canViewArchivedAssets`. */
  honorArchivedView: boolean;
  sortBy: AssetModelRollupSortKey;
  sortDirection: "asc" | "desc";
}) {
  const searchParams = filters
    ? new URLSearchParams(filters)
    : getCurrentSearchParams(request);
  const { page, perPageParam, search } = getParamsValues(searchParams);
  // The Active / Archived / All toggle applies to the model view too, so the
  // rollup counts the same assets the list would show (issue #382).
  const archivedFilter = honorArchivedView
    ? getArchivedFilterFromParams(searchParams)
    : "active";
  const cookie = await updateCookieWithPerPage(request, perPageParam);
  // The rollup caps its own LIMIT at 100, so the reported size must never
  // exceed it or rows past the first hundred would be stranded. The cookie only
  // holds sizes the per-page menu offers (all within 100); this clamp keeps the
  // rollup safe if that list ever grows. Written back so the loader serializes
  // the same value it reports.
  const perPage = Math.min(Math.max(cookie.perPage, 1), 100);
  cookie.perPage = perPage;

  const { rows, totalModels, totalGroups, totalRollupAssets } =
    await getAssetModelRollup({
      organizationId,
      search,
      custodySearchScope,
      filters: parsedFilters,
      timeZone,
      page,
      perPage,
      bookableScope,
      archivedFilter,
      sortBy,
      sortDirection,
    });

  return {
    search,
    page,
    perPage,
    cookie,
    assets: [] as never[],
    totalAssets: 0,
    // Paginate over the rows the list renders, which includes the no-model
    // bucket. `totalModels` answers the header's "N models" instead, and using
    // it here strands the bucket on an unreachable page whenever the real
    // model count is an exact multiple of `perPage`.
    totalPages: Math.ceil(totalGroups / Math.max(perPage, 1)),
    modelRows: rows,
    totalModels,
    totalGroups,
    totalRollupAssets,
  };
}

export async function advancedModeLoader({
  request,
  userId,
  organizationId,
  organizations,
  role,
  currentOrganization,
  user,
  settings: loadedSettings,
  canSeeAllCustody,
  access,
}: Props) {
  const { locale, timeZone } = getClientHint(request);

  // The last audit date follows audit visibility and availability. Strip the
  // column before anything parses filters or renders columns from the settings.
  const lastAuditDateAccess = lastAuditDateAccessFor(
    access,
    currentOrganization
  );
  const settings: AssetIndexSettings = {
    ...loadedSettings,
    columns: stripHiddenAuditColumns(
      loadedSettings.columns as Column[],
      lastAuditDateAccess
    ),
  };

  const assignsSelfOnly = access.custody.assign === "self";
  const honorArchivedView = canViewArchivedAssets(access);

  /** Parse filters */
  const {
    filters,
    serializedCookie: filtersCookie,
    redirectNeeded,
  } = await getAdvancedFiltersFromRequest(
    request,
    organizationId,
    settings,
    // A caller who may not query the last audit date has no chip or sort to
    // clear a stale one with, so it is stripped from the URL and the cookie.
    canQueryLastAuditDate(lastAuditDateAccess)
      ? undefined
      : isLastAuditDateParam
  );

  const currentFilterParams = new URLSearchParams(filters || "");
  const searchParams = filters
    ? currentFilterParams
    : getCurrentSearchParams(request);
  const hasActiveFilters = computeHasActiveFilters(searchParams);
  const allSelectedEntries = searchParams.getAll(
    "getAll"
  ) as AllowedModelNames[];
  const view = searchParams.get("view") ?? "table";

  /** The model view rolls the SAME filtered asset set up by model, so it
   * replaces the asset query rather than running alongside it. */
  const isModelView = view === "models";

  const requestedModelSort = searchParams.get("modelSortBy");
  const modelSortBy: AssetModelRollupSortKey =
    ASSET_MODEL_ROLLUP_SORT_KEYS.find((key) => key === requestedModelSort) ??
    "name";
  const modelSortDirection =
    searchParams.get("modelSortDirection") === "desc" ? "desc" : "asc";

  const paramsValues = getParamsValues(searchParams);
  const { teamMemberIds } = paramsValues;

  if (redirectNeeded) {
    const cookieParams = new URLSearchParams(filters);
    return redirect(`/assets?${cookieParams.toString()}`, {
      headers: filtersCookie ? [setCookie(filtersCookie)] : undefined,
    });
  }

  // Parse and expand location hierarchy filters ONCE — this avoids redundant
  // DB calls that were previously happening in both getAllSelectedValuesFromFilters
  // and getAdvancedPaginatedAndFilterableAssets independently.
  const allParsedFilters = await parseFiltersWithHierarchy(
    filters ?? "",
    settings.columns as Column[],
    organizationId
  );
  // A locked column keeps its header but must never be queried, so its filter
  // is dropped here for every consumer (asset query and model rollup).
  const parsedFilters = canQueryLastAuditDate(lastAuditDateAccess)
    ? allParsedFilters
    : allParsedFilters.filter((f) => f.name !== LAST_AUDIT_DATE_COLUMN);

  const {
    selectedTags,
    selectedCategory,
    selectedLocation,
    selectedAssetModel,
  } = await getAllSelectedValuesFromFilters(
    filters,
    settings.columns as Column[],
    organizationId,
    parsedFilters
  );

  // Off-by-one fix: date filters on built-in timestamptz columns
  // (createdAt/updatedAt) must compare the calendar DAY in the acting user's
  // resolved timezone preference — the same zone the list is displayed in — not
  // the DB session zone (UTC). Resolve it once and thread it into the fetch.
  const { timeZone: prefTimeZone } = await resolveUserFormatPrefsById(
    userId,
    getClientHint(request)
  );

  // getEntitiesWithSelectedValues fetches filter dropdown options (tags,
  // categories, locations, asset models). Its output is only used in the final
  // response payload — no other query depends on it. Running it inside
  // Promise.all lets it overlap with the asset query instead of blocking it.
  /** Query entities, the import gate, assets and more, in parallel */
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
    advCanImport,
    assetsOrRollup,
    customFields,
    teamMembersData,
    kits,
    totalKits,
    tagsData,
    teamMembersForFormData,
    bookings,
    totalBookings,
    advNotifyData,
    advSavedFilterPresets,
  ] = await Promise.all([
    getEntitiesWithSelectedValues({
      organizationId,
      allSelectedEntries,
      selectedTagIds: selectedTags,
      selectedCategoryIds: selectedCategory,
      selectedLocationIds: selectedLocation,
      selectedAssetModelIds: selectedAssetModel,
    }),
    resolveCanImportAssets({ organizationId, organizations, userId, role }),
    isModelView
      ? getAssetModelRollupPage({
          request,
          organizationId,
          timeZone: prefTimeZone,
          filters,
          parsedFilters,
          // Same scoping the asset query three lines below applies, so a
          // restricted role's model counts describe the assets it can actually
          // see rather than the whole workspace.
          bookableScope: resolveBookableListScope({ access, userId }),
          custodySearchScope: custodySearchScopeFor({
            canSeeAllCustody: access.custody.seeAll,
            userId,
          }),
          honorArchivedView,
          sortBy: modelSortBy,
          sortDirection: modelSortDirection,
        })
      : getAdvancedPaginatedAndFilterableAssets({
          request,
          organizationId,
          timeZone: prefTimeZone,
          filters,
          settings,
          getBookings: view === "availability",
          custodySearchScope: custodySearchScopeFor({
            canSeeAllCustody: access.custody.seeAll,
            userId,
          }),
          canUseBarcodes: currentOrganization.barcodesEnabled ?? false,
          bookableScope: resolveBookableListScope({ access, userId }),
          preParsedFilters: parsedFilters,
          honorArchivedView,
          lastAuditDateAccess,
          // Both arms carry the same keys so the caller reads them directly.
          // Discriminating a union by `in` here degrades to `unknown` at this
          // file's type complexity, and the failure lands on unrelated
          // consumers of the loader payload rather than on the narrowing.
        }).then((result) => ({
          ...result,
          modelRows: null,
          totalModels: 0,
          totalGroups: 0,
          totalRollupAssets: 0,
        })),
    // We need the custom fields so we can create the options for filtering
    getActiveCustomFields({
      organizationId,
      includeAllCategories: true,
    }),

    // team members/custodian for filters
    getTeamMemberForCustodianFilter({
      organizationId,
      selectedTeamMembers: teamMemberIds,
      getAll:
        searchParams.has("getAll") &&
        hasGetAllValue(searchParams, "teamMember"),
      userId,
      // A FILTER: scoped by the custody rule, like the search endpoint.
      filterByUserId: !canSeeAllCustody,
    }),

    // Kits
    db.kit.findMany({
      where: { organizationId },
      take:
        searchParams.has("getAll") && hasGetAllValue(searchParams, "kit")
          ? undefined
          : 12,
    }),
    db.kit.count({ where: { organizationId } }),
    // Tags for booking form
    getTagsForBookingTagsFilter({
      organizationId,
    }),
    // Team members for the booking form: a member whose booking custodian is
    // fixed to themself always gets their own team member.
    bookingCustodianIsSelf(access)
      ? getTeamMemberForForm({
          organizationId,
          userId,
          access,
          getAll:
            searchParams.has("getAll") &&
            hasGetAllValue(searchParams, "teamMember"),
        })
      : Promise.resolve(null),

    // Bookings for filter dropdown (upcoming bookings only)
    db.booking.findMany({
      where: {
        organizationId,
        status: { in: ["RESERVED", "ONGOING", "OVERDUE"] },
      },
      select: { id: true, name: true },
      take:
        searchParams.has("getAll") && hasGetAllValue(searchParams, "booking")
          ? undefined
          : 12,
      orderBy: { from: "asc" },
    }),
    db.booking.count({
      where: {
        organizationId,
        status: { in: ["RESERVED", "ONGOING", "OVERDUE"] },
      },
    }),
    getTeamMembersForNotify({ organizationId }),
    // Saved filter presets — only depends on organizationId + userId
    listPresetsForUser({
      organizationId,
      ownerId: userId,
    }),
  ]);

  const { search, totalAssets, perPage, page, assets, totalPages, cookie } =
    assetsOrRollup;

  /** Populated only on the model-view branch; `null` on the asset branch. */
  const modelRollup: AssetModelRollupRow[] | null = assetsOrRollup.modelRows;
  const totalRollupAssets = assetsOrRollup.totalRollupAssets;

  const currentUserTeamMember = assignsSelfOnly
    ? teamMembersData.teamMembers.find((tm) => tm.userId === userId) ?? null
    : null;

  /**
   * Titles for the links in the page's text field values, read while the
   * images and booking rows below load: it needs only the values, and never
   * throws.
   */
  const linkTitlesRead = getLinkTitles({
    organizationId,
    values: assets.flatMap((asset) => asset.customFields),
  });

  // Refresh expired signed URLs before returning so users never see broken images.
  // With 72h expiration, this path is hit infrequently.
  let refreshedAssets = assets;
  try {
    refreshedAssets = await refreshExpiredAssetImages(assets);
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to batch refresh expired asset images",
        label: "Assets",
        additionalData: { assetCount: refreshedAssets.length },
        shouldBeCaptured: true,
      })
    );
  }

  // The advanced index ships no booking slices, so without these rows the
  // status badge of a quantity-tracked asset would count no checked-out units
  // at all. The calendar's badge never takes the quantity path.
  if (view !== "availability") {
    await attachStillOutBookingAssets({
      assets: refreshedAssets,
      organizationId,
    });
  }

  const userName = resolveUserDisplayName(user);
  const header: HeaderData = {
    title: isPersonalOrg(currentOrganization)
      ? userName
        ? `${userName}'s inventory`
        : `Your inventory`
      : currentOrganization?.name
      ? `${currentOrganization?.name}'s inventory`
      : "Your inventory",
  };

  const modelName = isModelView
    ? { singular: "asset model", plural: "asset models" }
    : { singular: "asset", plural: "assets" };

  const userPrefsCookie = await userPrefs.serialize(cookie);
  const headers = [
    setCookie(userPrefsCookie),
    ...(filtersCookie ? [setCookie(filtersCookie)] : []),
  ];
  const linkTitles = await linkTitlesRead;

  /** Paging counts describe whatever the list renders — models here, assets
   * otherwise — so the shared pagination component needs no branch. The model
   * view renders one row per group, which includes the no-model bucket. */
  const totalGroupsForPayload = assetsOrRollup.totalGroups;

  /** The header's "N models" count, which the no-model bucket is excluded from
   * because it is not a model. Deliberately NOT the paging total above. */
  const totalModelsForPayload = assetsOrRollup.totalModels;

  return data(
    payload({
      header,
      // Same redaction as simple mode. ADVANCED is ADMIN/OWNER-only today
      // (`assets._index.tsx` refuses it to restricted roles), so this is a
      // no-op in practice — applied so the rule lives with the payload rather
      // than depending on a gate two files away.
      // The biggest upcoming booking a row names for its stock verdict is
      // redacted by the same reasoning, for a viewer limited to their own
      // bookings.
      items: redactTopBookingForViewer(
        redactCustodianForViewer(refreshedAssets, {
          canSeeAllCustody,
          userId,
        }),
        { canSeeAllBookings: access.bookings.seeAll }
      ),
      search,
      page,
      totalItems: isModelView ? totalGroupsForPayload : totalAssets,
      totalModels: totalModelsForPayload,
      perPage,
      totalPages,
      modelName,
      hasActiveFilters,
      canImportAssets: advCanImport,
      searchFieldLabel: "Search assets",
      searchFieldTooltip: {
        title: "Search your asset database",
        text: parseMarkdownToReact(searchFieldTooltipText),
      },
      filters,
      organizationId,
      locale,
      timeZone,
      currentOrganization,
      settings,
      lastAuditDateAccess,
      modelRollup,
      totalRollupAssets,
      modelSortBy,
      modelSortDirection,
      linkTitles,

      customFields,
      ...teamMembersData,
      currentUserTeamMember,
      teamMembersForForm:
        teamMembersForFormData?.teamMembers ?? teamMembersData.teamMembers,
      ...advNotifyData,
      categories,
      totalCategories,
      locations,
      totalLocations,
      kits,
      totalKits,
      tags,
      totalTags,
      tagsData,
      bookings,
      totalBookings,
      assetModels,
      totalAssetModels,
      // Saved filter presets
      savedFilterPresets: advSavedFilterPresets,
      savedFilterPresetLimit: MAX_SAVED_FILTER_PRESETS,
    }),
    {
      headers,
    }
  );
}
