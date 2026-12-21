/**
 * Location Assets
 *
 * The asset list on a location's detail page: every asset with a placement at
 * this location, with the per-location quantity, whether that placement came
 * from a kit, and who holds the asset.
 *
 * Rows come from `getLocation`, which has no `Location.assets` relation to
 * follow and instead runs a pivot-filtered query and returns the assets
 * alongside the location. The row type here is written by hand and must be
 * kept in step with that query's projection.
 *
 * @see {@link file://./../../modules/location/service.server.ts} getLocation
 * @see {@link file://./locations.$locationId.overview.tsx}
 */

import { useState } from "react";
import type {
  Asset,
  BarcodeType,
  Category,
  Location,
  Tag,
} from "@prisma/client";
import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
  MetaFunction,
} from "react-router";
import { data, useLoaderData, useParams } from "react-router";
import z from "zod";
import { archivedHiddenEmptyState } from "~/components/assets/archived-hidden-empty-state";
import {
  ArchivedViewMenu,
  useArchivedView,
} from "~/components/assets/archived-view-menu";
import { AssetCodeBadge } from "~/components/assets/asset-code-badge";
import { AssetImage } from "~/components/assets/asset-image";
import {
  AssetStatusBadge,
  outOfServiceFieldsOf,
} from "~/components/assets/asset-status-badge";
import { ListItemTagsColumn } from "~/components/assets/assets-index/list-item-tags-column";
import { CategoryBadge } from "~/components/assets/category-badge";
import DynamicDropdown from "~/components/dynamic-dropdown/dynamic-dropdown";
import { ChevronRight } from "~/components/icons/library";
import ContextualModal from "~/components/layout/contextual-modal";
import ContextualSidebar from "~/components/layout/contextual-sidebar";
import type { HeaderData } from "~/components/layout/header/types";
import { List } from "~/components/list";
import { Filters } from "~/components/list/filters";
import { SortBy } from "~/components/list/filters/sort-by";
import AssetRowActionsDropdown from "~/components/location/asset-row-actions-dropdown";
import ListBulkActionsDropdown from "~/components/location/list-bulk-actions-dropdown";
import { Button } from "~/components/shared/button";
import { EmptyTableValue } from "~/components/shared/empty-table-value";
import { GrayBadge } from "~/components/shared/gray-badge";
import { InfoTooltip } from "~/components/shared/info-tooltip";
import TextualDivider from "~/components/shared/textual-divider";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "~/components/shared/tooltip";
import { Td, Th } from "~/components/table";
import { TeamMemberBadge } from "~/components/user/team-member-badge";
import When from "~/components/when/when";
import { db } from "~/database/db.server";
import { useCanViewArchivedAssets } from "~/hooks/use-can-view-archived-assets";
import { useCurrentOrganization } from "~/hooks/use-current-organization";
import { hasGetAllValue } from "~/hooks/use-model-filters";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { getCustodyFromLocationByPool } from "~/modules/asset/custody-source.server";
import {
  canViewArchivedAssets,
  resolveArchivedViewForMember,
} from "~/modules/asset/data.server";
import { ASSET_SORTING_OPTIONS } from "~/modules/asset/sort-options";
import { isQuantityTracked } from "~/modules/asset/utils";
import { CurrentSearchParamsSchema } from "~/modules/asset/utils.server";
import { resolveDisplayCode } from "~/modules/barcode/display";
import { loadMultiPlacedPoolIds } from "~/modules/booking/checkout-source-location.server";
import { formatLocationPoolLine } from "~/modules/booking/sources/location-holds";
import {
  loadOperatorCustodyByPool,
  loadReservedNextAtLocation,
} from "~/modules/booking/sources/location-holds.server";
import { countUnitsOnBookingsFromLocation } from "~/modules/booking/units-out-by-source.server";
import { getPrimaryCustody } from "~/modules/custody/utils";
import { resolveLocationAssetIds } from "~/modules/location/bulk-select.server";
import {
  getLocation,
  getPoolUnitsAtLocationByAsset,
  updateLocationAssets,
} from "~/modules/location/service.server";
import { getPlacementBreakdownAtLocation } from "~/modules/location/utils";
import {
  getTeamMemberForCustodianFilter,
  scopeCustodianFilterIdsWithoutCustodyKept,
} from "~/modules/team-member/service.server";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import {
  setCookie,
  updateCookieWithPerPage,
  userPrefs,
} from "~/utils/cookies.server";
import {
  redactCustodianForViewer,
  type RowWithCustody,
} from "~/utils/custody-visibility.server";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { makeShelfError } from "~/utils/error";
import {
  payload,
  error,
  getCurrentSearchParams,
  getParams,
  parseData,
} from "~/utils/http.server";
import { getParamsValues } from "~/utils/list";
import type { OrganizationPermissionSettings } from "~/utils/permissions/custody-and-bookings-permissions.validator.client";
import { userHasCustodyViewPermission } from "~/utils/permissions/custody-and-bookings-permissions.validator.client";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { requirePermission } from "~/utils/roles.server";
import { resolveTeamMemberName } from "~/utils/user";
import { MAX_LIST_ITEMS } from "~/utils/zod";

const paramsSchema = z.object({ locationId: z.string() });

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? appendToMetaTitle(data.header.title) : "" },
];

export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const { userId } = context.getSession();
  const { locationId } = getParams(params, paramsSchema);

  try {
    const { organizationId, userOrganizations, access } =
      await requirePermission({
        request,
        userId,
        entity: PermissionEntity.location,
        action: PermissionAction.read,
      });

    const searchParams = getCurrentSearchParams(request);
    const {
      page,
      perPageParam,
      search,
      orderBy,
      orderDirection,
      teamMemberIds,
    } = getParamsValues(searchParams);
    const cookie = await updateCookieWithPerPage(request, perPageParam);
    const { perPage } = cookie;

    /**
     * `?teamMember=` is raw request input. A member who may not see other
     * people's custody could otherwise filter by a colleague's id and read
     * which assets that person holds, so person ids are narrowed to the
     * caller's own.
     */
    const custodianFilterIds = await scopeCustodianFilterIdsWithoutCustodyKept({
      teamMemberIds,
      canSeeAllCustody: access.custody.seeAll,
      userId,
      organizationId,
    });

    /**
     * The Active view's "archived assets are hidden" empty state explains an
     * empty location. Under a search or custodian filter the list can be empty
     * for that reason instead, so the count is only taken when neither is set.
     */
    const isFiltered = !!search || custodianFilterIds.length > 0;

    const [
      // `assets` is returned alongside `location` — there is no direct
      // Location.assets relation; getLocation runs a separate pivot-filtered
      // findMany and synthesizes the array here.
      { location, totalAssetsWithinLocation, assets },
      { teamMembers, totalTeamMembers },
      archivedAssetCount,
    ] = await Promise.all([
      getLocation({
        organizationId,
        id: locationId,
        page,
        perPage,
        search,
        orderBy,
        orderDirection,
        userOrganizations,
        request,
        teamMemberIds: custodianFilterIds,
        archivedFilter: resolveArchivedViewForMember({ access, searchParams }),
      }),
      getTeamMemberForCustodianFilter({
        organizationId,
        selectedTeamMembers: teamMemberIds,
        getAll:
          searchParams.has("getAll") &&
          hasGetAllValue(searchParams, "teamMember"),
        // When the user cannot see all custody, only return their own team member
        filterByUserId: !access.custody.seeAll,
        userId,
      }),
      // Archived assets the Active view hides, so its empty state can say
      // where they went.
      isFiltered
        ? 0
        : db.asset.count({
            where: {
              organizationId,
              archivedAt: { not: null },
              assetLocations: { some: { locationId } },
            },
          }),
    ]);

    const modelName = {
      singular: "asset",
      plural: "assets",
    };

    const totalItems = totalAssetsWithinLocation;
    const totalPages = Math.ceil(totalAssetsWithinLocation / perPage);

    /**
     * The now-figures and the reservation behind each pool's line ("8 here ·
     * 2 out on bookings · 1 in custody · 3 reserved next"). The line is
     * decomposed only for a pool whose units out and in custody from here are
     * measured, so it never shows a figure nobody counted:
     *  - a pool placed at two or more locations: custody and booked units
     *    record the place they left from;
     *  - a converted pool at one placement: its units out are its LOCATION
     *    source rows here, and its units in custody are the custody rows
     *    recorded as taken from here (custody from the unplaced units or
     *    with no recorded source is left out).
     * Every other pool keeps "N units at this location". "Reserved next" is
     * the peak of units still to leave here over the next booking window.
     * Counts only, never a name, and none changes the placed count. While
     * every group is LEGACY the booking side costs one probe.
     */
    const pools = assets.filter((asset) => isQuantityTracked(asset));
    const poolIds = pools.map((asset) => asset.id);
    const [unitsAtLocation, custodyFromHere, sourceFigures] = await Promise.all(
      [
        getPoolUnitsAtLocationByAsset({ pools, locationId, organizationId }),
        getCustodyFromLocationByPool({
          locationId,
          organizationId,
          pools: pools.map((asset) => ({
            id: asset.id,
            total: asset.quantity ?? 0,
          })),
        }),
        Promise.all([
          loadMultiPlacedPoolIds({ organizationId, assetIds: poolIds }),
          loadReservedNextAtLocation({
            organizationId,
            locationId,
            assetIds: poolIds,
          }),
        ]).then(async ([multiPlaced, holds]) => {
          const singlePlacedConverted = [...holds.convertedAssetIds].filter(
            (assetId) => !multiPlaced.has(assetId)
          );
          const measured = new Set([...multiPlaced, ...singlePlacedConverted]);
          // Nothing measured, nothing to read.
          const [onBooking, singlePlacedCustody] = await Promise.all([
            measured.size === 0
              ? new Map<string, number>()
              : countUnitsOnBookingsFromLocation({
                  organizationId,
                  locationId,
                  assetIds: [...measured],
                }),
            singlePlacedConverted.length === 0
              ? new Map<string, number>()
              : loadOperatorCustodyByPool({
                  organizationId,
                  locationId,
                  assetIds: singlePlacedConverted,
                }),
          ]);
          return {
            measured,
            onBooking,
            singlePlacedCustody,
            reservedNext: holds.reservedNext,
          };
        }),
      ]
    );
    // Rows carry each custodian's name and email whether or not the UI draws
    // them, so a viewer without custody visibility could read them out of the
    // route's data payload. Redact here, not in the component.
    // `getLocation` types its page as plain assets, but the query selects each
    // row's `custody` (see `ListAssetContent`'s item type), which is what the
    // redaction reads.
    const items = redactCustodianForViewer(
      assets as Array<(typeof assets)[number] & RowWithCustody>,
      {
        canSeeAllCustody: access.custody.seeAll,
        userId,
      }
    ).map((asset) => ({
      ...asset,
      inCustodyHere:
        custodyFromHere[asset.id] ??
        sourceFigures.singlePlacedCustody.get(asset.id) ??
        0,
      onBookingFromHere: sourceFigures.onBooking.get(asset.id) ?? 0,
      reservedNextHere: sourceFigures.reservedNext.get(asset.id) ?? 0,
      sourceFiguresMeasured: sourceFigures.measured.has(asset.id),
      unitsAtLocation: unitsAtLocation.get(asset.id),
    }));

    const header: HeaderData = {
      title: `${location.name} - Assets`,
      subHeading: location.id,
    };

    // The page-size picker writes `?per_page=`; storing it here keeps the
    // choice once the query parameter is gone.
    return data(
      payload({
        location,
        archivedAssetCount,
        header,
        modelName,
        items,
        page,
        totalItems,
        perPage,
        totalPages,
        teamMembers,
        totalTeamMembers,
      }),
      { headers: [setCookie(await userPrefs.serialize(cookie))] }
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, locationId });
    throw data(error(reason), { status: reason.status });
  }
}

export async function action({ context, request, params }: ActionFunctionArgs) {
  const { userId } = context.getSession();
  const { locationId } = getParams(params, paramsSchema);

  try {
    const { organizationId, access } = await requirePermission({
      request,
      userId,
      entity: PermissionEntity.location,
      action: PermissionAction.manageAssets,
    });

    const formData = await request.formData();
    const intent = formData.get("intent") as string;

    switch (intent) {
      case "removeAsset": {
        const { assetId } = parseData(
          formData,
          z.object({ assetId: z.string() })
        );

        await updateLocationAssets({
          organizationId,
          locationId,
          userId,
          request,
          assetIds: [],
          removedAssetIds: [assetId],
        });

        sendNotification({
          title: "Asset removed",
          message: "Asset has been removed from this location",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return payload({ success: true });
      }

      case "bulk-remove-assets": {
        // `currentSearchParams` comes from the submitted form, not `request.url`
        // — the dialog posts to a bare action URL, so the request carries no
        // query string and "select all" would match every asset here.
        const { assetIds, currentSearchParams } = parseData(
          formData,
          z
            .object({
              assetIds: z.array(z.string()).max(MAX_LIST_ITEMS).min(1),
            })
            .and(CurrentSearchParamsSchema)
        );

        const resolvedAssetIds = await resolveLocationAssetIds({
          ids: assetIds,
          organizationId,
          locationId,
          currentSearchParams,
          // Select all covers the view the list showed (Active by default).
          honorArchivedView: canViewArchivedAssets(access),
        });

        if (resolvedAssetIds.length === 0) {
          return payload({
            success: true,
            message: "No assets matched the current selection",
          });
        }

        await updateLocationAssets({
          organizationId,
          locationId,
          userId,
          request,
          assetIds: [],
          removedAssetIds: resolvedAssetIds,
        });

        sendNotification({
          title: "Assets removed",
          message: `${resolvedAssetIds.length} asset(s) removed from this location`,
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return payload({ success: true });
      }

      default:
        throw new Error(`Unsupported intent: ${intent}`);
    }
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, locationId });
    return data(error(reason), { status: reason.status });
  }
}

export default function LocationAssets() {
  const roles = useOrganizationRoles();
  const canViewArchivedAssets = useCanViewArchivedAssets();
  const archivedView = useArchivedView(canViewArchivedAssets);
  const { location, archivedAssetCount } = useLoaderData<typeof loader>();
  /** Set only on the Active view of a location whose assets are all archived. */
  const archivedHiddenState =
    archivedView === "active"
      ? archivedHiddenEmptyState({
          archivedCount: archivedAssetCount,
          canViewArchivedAssets,
          place: "location",
        })
      : null;
  const userRoleCanManageAssets = userHasPermission({
    roles,
    entity: PermissionEntity.location,
    action: PermissionAction.manageAssets,
  });

  const organization = useCurrentOrganization();
  const canReadCustody = userHasCustodyViewPermission({
    roles,
    organization: organization as OrganizationPermissionSettings, // Here we can be sure as TeamMemberBadge is only used in the context of an organization/logged in route
  });

  return (
    <>
      <ContextualSidebar />
      <ContextualModal />

      <TextualDivider text="Assets" className="mb-4 lg:hidden" />
      <div className="flex flex-col md:gap-2">
        <Filters
          className="responsive-filters mb-2 lg:mb-0"
          slots={{
            "right-of-search": (
              <div className="flex flex-col items-stretch gap-2 md:flex-row md:items-center">
                <SortBy
                  sortingOptions={ASSET_SORTING_OPTIONS}
                  defaultSortingBy="createdAt"
                />
                <When truthy={canReadCustody}>
                  <DynamicDropdown
                    trigger={
                      <div className="flex items-center gap-2">
                        Custodian
                        <ChevronRight className="rotate-90" />
                      </div>
                    }
                    triggerWrapperClassName="h-[42px] w-full whitespace-nowrap rounded border border-gray-300 px-[14px] text-[14px] text-gray-500 hover:cursor-pointer md:w-auto"
                    model={{
                      name: "teamMember",
                      queryKey: "name",
                      deletedAt: null,
                      // A read FILTER — the workspace custody override governs.
                      custodyPurpose: "custody-filter",
                    }}
                    label="Filter by custodian"
                    placeholder="Search team members"
                    initialDataKey="teamMembers"
                    countKey="totalTeamMembers"
                    withoutValueItem={{
                      id: "without-custody",
                      name: "Without custody",
                    }}
                    renderItem={(item) => resolveTeamMemberName(item, true)}
                  />
                </When>
              </div>
            ),
          }}
        >
          <div className="mt-2 flex w-full items-center gap-2 md:mt-0">
            <When truthy={userRoleCanManageAssets}>
              <Button
                icon="scan"
                variant="secondary"
                to={`/locations/${location.id}/scan-assets-kits`}
                width="full"
              >
                Scan
              </Button>
              <Button
                to="manage-assets"
                variant="primary"
                width="full"
                className="whitespace-nowrap"
              >
                Add assets
              </Button>
            </When>
          </div>
        </Filters>
        <List
          className=""
          ItemComponent={ListAssetContent}
          extraItemComponentProps={{
            canReadCustody,
            userRoleCanManageAssets,
          }}
          bulkActions={
            userRoleCanManageAssets ? <ListBulkActionsDropdown /> : undefined
          }
          headerChildren={
            <>
              <Th>Category</Th>
              <Th>Tags</Th>
              <Th className="flex items-center gap-1 whitespace-nowrap md:border-b-0">
                Custodian{" "}
                <InfoTooltip
                  iconClassName="size-4"
                  content={
                    <>
                      <h6>Asset custody</h6>
                      <p>
                        This column shows if a user has custody of the asset
                        either via direct assignment or via a booking. If you
                        see <GrayBadge>private</GrayBadge> that means you don't
                        have the permissions to see who has custody of the
                        asset.
                      </p>
                    </>
                  }
                />
              </Th>
              <When truthy={userRoleCanManageAssets}>
                <Th />
              </When>
            </>
          }
          titleContent={
            canViewArchivedAssets ? (
              <ArchivedViewMenu plural="assets" />
            ) : undefined
          }
          customEmptyStateContent={
            archivedView === "archived"
              ? { title: "No archived assets at this location", text: "" }
              : userRoleCanManageAssets
              ? {
                  title:
                    archivedHiddenState?.title ??
                    "There are currently no assets at the location",
                  text:
                    archivedHiddenState?.text ?? "Add assets in this location",
                  newButtonRoute: "manage-assets",
                  newButtonContent: "Add asset",
                }
              : {
                  title:
                    archivedHiddenState?.title ??
                    "There are currently no assets at the location",
                  text:
                    archivedHiddenState?.text ??
                    "Assets placed at this location will appear here.",
                }
          }
        />
      </div>
    </>
  );
}

const ListAssetContent = ({
  item,
  extraProps,
}: {
  item: Asset & {
    /** Cover image of the asset's model, rendered when the asset has no
     * image of its own. See `~/modules/asset/image-resolution`. */
    assetModel: { image: string | null; thumbnailImage: string | null } | null;
    category: Pick<Category, "id" | "name" | "color"> | null;
    tags?: Tag[];
    location?: Location;
    /**
     * This asset's placement rows at the current location, from
     * `getLocation`'s `assetLocations: { where: { locationId: id } }` filter:
     * at most one manual row, plus one kit-driven row per kit slice placed
     * here.
     */
    assetLocations: Array<{
      locationId: string;
      quantity: number;
      // Manual-vs-kit-driven discriminator + kit info for the "via kit" badge.
      assetKitId: string | null;
      assetKit: { id: string; kit: { id: string; name: string } } | null;
    }>;
    qrCodes: { id: string }[];
    barcodes: { id: string; type: BarcodeType; value: string }[];
    /**
     * Units of this pool out on an ONGOING or OVERDUE booking that left from
     * this location (see `countUnitsOnBookingsFromLocation`). 0 for
     * individual assets and for pools with nothing out from here.
     */
    onBookingFromHere?: number;
    /**
     * Custody rows for this asset, one per holder — quantity-tracked stock can
     * be held by several people at once. The list column shows one badge, so
     * it renders the primary holder via `getPrimaryCustody`.
     *
     * Optionality mirrors the schema: a `TeamMember` need not be linked to a
     * `User` (non-registered members exist), and a linked user's name fields
     * and avatar are all optional. This projection is written by hand, so the
     * compiler checks it against nothing — keep it in step with the `custody`
     * select in `getLocation`.
     */
    /**
     * Units in custody taken from THIS location, for pools with two or more
     * sources; 0 otherwise. Set by the loader.
     */
    inCustodyHere?: number;
    /**
     * Peak of this pool's units still to leave THIS location for bookings,
     * over the next booking window (see `loadReservedNextAtLocation`); 0
     * otherwise. Set by the loader. Never read by the status badge, which
     * shows now-figures only.
     */
    reservedNextHere?: number;
    /**
     * True when this pool's units out and in custody from THIS location are
     * measured (placed at two or more locations, or converted at one
     * placement); only then does the row decompose its count. Set by the
     * loader.
     */
    sourceFiguresMeasured?: boolean;
    /**
     * Units of this pool at this location, with units a hand placement and
     * a kit share counted once (see `getPoolUnitsAtLocationByAsset`). Unset
     * for individual assets.
     */
    unitsAtLocation?: number;
    custody: Array<{
      quantity: number;
      custodian: {
        id: string;
        name: string;
        user: {
          id: string;
          firstName: string | null;
          lastName: string | null;
          displayName: string | null;
          profilePicture: string | null;
          email: string;
        } | null;
      };
    }>;
  };
  extraProps: { canReadCustody: boolean; userRoleCanManageAssets: boolean };
}) => {
  const { category, tags, custody } = item;
  // The units breakdown is a hover tooltip, and a tap does not hover: the
  // count's click opens it too, so it is reachable on a touch screen. It
  // closes the way any tooltip does (tap elsewhere, Escape, pointer leaving).
  const [isBreakdownOpen, setIsBreakdownOpen] = useState(false);
  // The list column shows one badge, so it shows the primary holder — the
  // same choice `getPrimaryCustody` makes everywhere else custody is
  // summarised in a single slot.
  const primaryCustody = getPrimaryCustody(custody);
  // The location whose detail page we're on — used to pick this asset's
  // pivot row out of `item.assetLocations`. Mirrors the kit-page
  // `useParams<{ kitId }>` pattern at `kits.$kitId.assets.tsx:179`.
  const { locationId } = useParams<{ locationId: string }>();
  const currentOrganization = useCurrentOrganization();
  const displayCode = currentOrganization
    ? resolveDisplayCode({
        entity: item,
        organization: currentOrganization,
        entityKind: "asset",
      })
    : null;
  return (
    <>
      <Td className="w-full whitespace-normal p-0 md:p-0">
        <div className="flex justify-between gap-3 p-4  md:justify-normal md:px-6">
          <div className="flex items-center gap-3">
            <div className="relative flex size-14 shrink-0 items-center justify-center">
              <AssetImage
                asset={{
                  id: item.id,
                  mainImage: item.mainImage,
                  thumbnailImage: item.thumbnailImage,
                  mainImageExpiration: item.mainImageExpiration,
                  assetModel: item.assetModel ?? null,
                }}
                alt={`Image of ${item.title}`}
                className="size-full rounded-[4px] border object-cover"
                withPreview
              />
            </div>
            <div className="min-w-[180px]">
              <span className="word-break mb-1 block font-medium">
                <Button
                  to={`/assets/${item.id}`}
                  variant="link"
                  className="text-left text-gray-900 hover:text-gray-700"
                  target="_blank"
                  onlyNewTabIconOnHover={true}
                >
                  {item.title}
                </Button>
                {isQuantityTracked(item)
                  ? (() => {
                      /**
                       * Render `· N units at this location` for qty-
                       * tracked rows: the location-specific count only,
                       * the asset's total is not this page's subject.
                       * Mirrors `kits.$kitId.assets.tsx`'s
                       * `· N units in kit`.
                       *
                       * An asset can have both a manual row and one or
                       * more kit-driven rows at the same location. They
                       * can describe the same physical units, so the
                       * loader counts shared units once
                       * (`getPoolUnitsAtLocationByAsset`). It is the
                       * figure the location's value is built on.
                       *
                       * When a kit put units here, the count is underlined
                       * with dots and opens the breakdown: the units
                       * placed by hand, then each kit's units.
                       */
                      const unit = item.unitOfMeasure || "units";
                      const {
                        total: atLocation,
                        placedByHand,
                        kits: kitEntries,
                        countsSharedUnitsOnce,
                      } = getPlacementBreakdownAtLocation({
                        unitsAtLocation: item.unitsAtLocation ?? 0,
                        assetLocations: item.assetLocations,
                        locationId,
                      });
                      const countText = `${atLocation} ${unit} at this location`;
                      // A manual placement here reads as the pool line when
                      // its figures are measured. Otherwise, and for units
                      // here only through kits, the plain count shows (the
                      // kit badge explains kit units). A placement reduced to
                      // 0 still has its row, so the line still renders.
                      const manualRows = item.assetLocations.filter(
                        (al) =>
                          al.locationId === locationId && al.assetKitId === null
                      );
                      const poolLine =
                        manualRows.length > 0 && item.sourceFiguresMeasured
                          ? formatLocationPoolLine({
                              placed: manualRows.reduce(
                                (sum, al) => sum + (al.quantity ?? 0),
                                0
                              ),
                              outOnBookings: item.onBookingFromHere ?? 0,
                              inCustody: item.inCustodyHere ?? 0,
                              reservedNext: item.reservedNextHere ?? 0,
                            })
                          : null;
                      const label = poolLine ?? countText;
                      return (
                        <span className="ml-2 inline-flex items-center gap-2 text-xs font-normal text-gray-500">
                          {/* The dot and the count stay side by side when
                              the count wraps in a narrow column. */}
                          <span className="inline-flex gap-1">
                            <span aria-hidden="true">·</span>
                            {kitEntries.length > 0 ? (
                              <TooltipProvider delayDuration={150}>
                                <Tooltip
                                  open={isBreakdownOpen}
                                  onOpenChange={setIsBreakdownOpen}
                                >
                                  <TooltipTrigger asChild>
                                    <button
                                      type="button"
                                      onClick={() => setIsBreakdownOpen(true)}
                                      className="cursor-help text-left underline decoration-gray-400 decoration-dotted underline-offset-2 hover:text-gray-700 hover:decoration-gray-600"
                                    >
                                      {label}
                                    </button>
                                  </TooltipTrigger>
                                  <TooltipContent
                                    side="top"
                                    className="max-w-xs"
                                  >
                                    <p className="text-xs font-semibold text-gray-700">
                                      {countText}
                                    </p>
                                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-gray-500">
                                      {placedByHand > 0 ? (
                                        <li>
                                          Placed here
                                          <span className="ml-1 tabular-nums">
                                            ({placedByHand} {unit})
                                          </span>
                                        </li>
                                      ) : null}
                                      {kitEntries.map((e) => (
                                        <li key={e.kit.id}>
                                          In kit {e.kit.name}
                                          <span className="ml-1 tabular-nums">
                                            ({e.quantity} {unit})
                                          </span>
                                        </li>
                                      ))}
                                    </ul>
                                    <p className="mt-1 text-xs text-gray-500">
                                      Kit units are here because the kit is at
                                      this location. Change the kit&apos;s
                                      location to move them.
                                    </p>
                                    {countsSharedUnitsOnce ? (
                                      <p className="mt-1 text-xs text-gray-500">
                                        Some kit units are among the ones placed
                                        here, so they are counted once.
                                      </p>
                                    ) : null}
                                  </TooltipContent>
                                </Tooltip>
                              </TooltipProvider>
                            ) : (
                              <span>{label}</span>
                            )}
                          </span>
                          {kitEntries.length === 1 ? (
                            <Button
                              to={`/kits/${kitEntries[0].kit.id}`}
                              variant="link"
                              target="_blank"
                              className="shrink-0 rounded-full bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700 no-underline hover:bg-blue-100 hover:text-blue-800"
                            >
                              via kit
                            </Button>
                          ) : kitEntries.length > 1 ? (
                            <span className="shrink-0 rounded-full bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700">
                              via {kitEntries.length} kits
                            </span>
                          ) : null}
                        </span>
                      );
                    })()
                  : null}
              </span>
              {/*
                Single metadata line: status first (glanceable color cue),
                code chip second. flex-wrap keeps narrow viewports safe.
              */}
              <div className="flex flex-wrap items-center gap-2">
                <AssetStatusBadge
                  id={item.id}
                  status={item.status}
                  availableToBook={item.availableToBook}
                  isArchived={!!item.archivedAt}
                  outOfService={outOfServiceFieldsOf(item)}
                  asset={item}
                />
                {displayCode ? <AssetCodeBadge {...displayCode} /> : null}
              </div>
            </div>
          </div>
        </div>
      </Td>

      <Td>
        <CategoryBadge category={category} linkToAssets />
      </Td>
      <Td className="text-left">
        <ListItemTagsColumn tags={tags} linkToAssets />
      </Td>
      {/* Custodian */}
      <When truthy={extraProps.canReadCustody}>
        <Td>
          {primaryCustody?.custodian ? (
            <TeamMemberBadge teamMember={primaryCustody.custodian} />
          ) : (
            <EmptyTableValue />
          )}
        </Td>
      </When>
      <When truthy={extraProps.userRoleCanManageAssets}>
        <Td>
          <AssetRowActionsDropdown asset={item} />
        </Td>
      </When>
    </>
  );
};
