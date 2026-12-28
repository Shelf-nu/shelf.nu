import { TriangleAlertIcon } from "lucide-react";
import { ASSET_STATUS_FILTER_LABELS } from "~/components/assets/asset-status-badge";
import { StatusFilter } from "~/components/booking/status-filter";
import DynamicDropdown from "~/components/dynamic-dropdown/dynamic-dropdown";
import { ChevronRight } from "~/components/icons/library";
import ImageWithPreview from "~/components/image-with-preview/image-with-preview";
import { Filters } from "~/components/list/filters";
import { SortBy } from "~/components/list/filters/sort-by";
import { Button } from "~/components/shared/button";
import When from "~/components/when/when";
import {
  useClearValueFromParams,
  useSearchParamHasValue,
  useSearchParams,
} from "~/hooks/search-params";
import { useAssetIndexViewState } from "~/hooks/use-asset-index-view-state";
import { useCurrentOrganization } from "~/hooks/use-current-organization";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { ASSET_SORTING_OPTIONS } from "~/modules/asset/sort-options";
import { ASSET_STATUS_FILTER_ITEMS } from "~/modules/asset/status-filter";
import { userHasCustodyViewPermission } from "~/utils/permissions/custody-and-bookings-permissions.validator.client";
import type { OrganizationPermissionSettings } from "~/utils/permissions/custody-and-bookings-permissions.validator.client";
import { tw } from "~/utils/tw";
import { resolveTeamMemberName } from "~/utils/user";
import { AdvancedFilteringAndSorting } from "./advanced-asset-index-filters-and-sorting";
import { ConfigureColumnsDropdown } from "./configure-columns-dropdown";
import { isLowStockFilterOn, toggleLowStockParam } from "./low-stock-param";
import { SavedFilterPresetsControls } from "./saved-filter-presets";
import { AvailabilityViewToggle } from "./view-toggle";

export function AssetIndexFilters({
  disableTeamMemberFilter,
}: {
  disableTeamMemberFilter?: boolean;
}) {
  /** Used for filtering based on user type */
  // `id` is the filter a "View in asset index" link arrives with (see
  // `modules/asset/id-filter.ts`). It has no control of its own in simple
  // mode, so "Clear all filters" is what removes it.
  const filterParams = ["category", "tag", "location", "lowStockOnly", "id"];
  if (!disableTeamMemberFilter) {
    filterParams.push("teamMember");
  }
  const hasFiltersToClear = useSearchParamHasValue(...filterParams);
  const clearFilters = useClearValueFromParams(...filterParams);
  const roles = useOrganizationRoles();

  const { modeIsSimple, modeIsAdvanced } = useAssetIndexViewState();
  const [searchParams, setSearchParams] = useSearchParams();
  const lowStockActive = isLowStockFilterOn(searchParams);

  const organization = useCurrentOrganization();
  const canSeeAllCustody = userHasCustodyViewPermission({
    roles,
    organization: organization as OrganizationPermissionSettings, // Here we can be sure as TeamMemberBadge is only used in the context of an organization/logged in route
  });

  if (modeIsSimple) {
    return (
      <Filters
        slots={{
          "left-of-search": (
            <div className="flex items-center gap-2">
              <StatusFilter
                statusItems={ASSET_STATUS_FILTER_ITEMS}
                labels={ASSET_STATUS_FILTER_LABELS}
              />
            </div>
          ),
          "right-of-search": (
            <div className="flex items-center gap-2">
              <SortBy
                sortingOptions={ASSET_SORTING_OPTIONS}
                defaultSortingBy="createdAt"
                className="flex-1"
              />
              {/* Icon with the label only on wide screens: the toolbar shares
                  one row with the search box, which must keep its width on a
                  laptop. The aria-label carries the name while the text is hidden.
                  `self-stretch` takes the row height from the sort and view
                  controls beside it, and `font-normal` matches their type, so
                  the button reads as one of them. On, it keeps the outline
                  style with an orange border and orange text. */}
              <Button
                type="button"
                variant="secondary"
                aria-pressed={lowStockActive}
                aria-label="Low stock only"
                title="Low stock only"
                className={tw(
                  "shrink-0 self-stretch whitespace-nowrap font-normal",
                  lowStockActive
                    ? "border-primary-500 text-primary-600"
                    : "text-gray-600"
                )}
                onClick={() => setSearchParams(toggleLowStockParam)}
              >
                <span className="flex items-center gap-1.5">
                  {/* strokeWidth 1.5 brings lucide's 2px stroke close to the
                      hairline Radix icons of the view toggle beside it. */}
                  <TriangleAlertIcon
                    className="size-5"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <span className="hidden 2xl:inline">Low stock only</span>
                </span>
              </Button>

              <AvailabilityViewToggle />
            </div>
          ),
        }}
      >
        {/* Below `md` the clear control takes its own row above the dropdowns:
            it is the only way to lift a filter that has no dropdown (`id`). */}
        <div className="flex w-full flex-col items-center md:w-auto md:flex-row md:justify-end md:gap-6">
          {hasFiltersToClear ? (
            <div className="flex gap-6 pt-3 md:pt-0">
              <Button
                as="button"
                onClick={clearFilters}
                variant="link"
                className="block min-w-28 max-w-none font-normal text-gray-600 hover:text-gray-700"
                type="button"
              >
                Clear all filters
              </Button>
              <div className="hidden text-gray-600 md:block"> | </div>
            </div>
          ) : null}
          <div className="flex w-full items-center justify-around gap-2 p-3 md:w-auto md:justify-end md:p-0 lg:gap-4">
            <DynamicDropdown
              trigger={
                <div className="flex cursor-pointer items-center gap-2">
                  Categories{" "}
                  <ChevronRight className="hidden rotate-90 md:inline" />
                </div>
              }
              model={{ name: "category", queryKey: "name" }}
              label="Filter by category"
              placeholder="Search categories"
              initialDataKey="categories"
              countKey="totalCategories"
              withoutValueItem={{
                id: "uncategorized",
                name: "Uncategorized",
              }}
            />
            <DynamicDropdown
              trigger={
                <div className="flex cursor-pointer items-center gap-2">
                  Tags <ChevronRight className="hidden rotate-90 md:inline" />
                </div>
              }
              model={{ name: "tag", queryKey: "name" }}
              label="Filter by tag"
              initialDataKey="tags"
              countKey="totalTags"
              withoutValueItem={{
                id: "untagged",
                name: "Without tag",
              }}
            />
            <DynamicDropdown
              trigger={
                <div className="flex cursor-pointer items-center gap-2">
                  Locations{" "}
                  <ChevronRight className="hidden rotate-90 md:inline" />
                </div>
              }
              model={{ name: "location", queryKey: "name" }}
              label="Filter by location"
              initialDataKey="locations"
              countKey="totalLocations"
              withoutValueItem={{
                id: "without-location",
                name: "Without location",
              }}
              renderItem={({ metadata }) => (
                <div className="flex items-center gap-2">
                  <ImageWithPreview
                    thumbnailUrl={metadata.thumbnailUrl}
                    alt={metadata.name}
                    className="size-6 rounded-[2px]"
                  />
                  <div>{metadata.name}</div>
                </div>
              )}
            />
            <When truthy={canSeeAllCustody && !disableTeamMemberFilter}>
              <DynamicDropdown
                trigger={
                  <div className="flex cursor-pointer items-center gap-2">
                    Custodian{" "}
                    <ChevronRight className="hidden rotate-90 md:inline" />
                  </div>
                }
                model={{
                  name: "teamMember",
                  queryKey: "name",
                  deletedAt: null,
                  // A read FILTER — the workspace custody override governs.
                  custodyPurpose: "custody-filter",
                }}
                renderItem={(item) => resolveTeamMemberName(item, true)}
                label="Filter by custodian"
                placeholder="Search team members"
                initialDataKey="teamMembers"
                countKey="totalTeamMembers"
                withoutValueItem={{
                  id: "without-custody",
                  name: "Without custody",
                }}
              />
            </When>
          </div>
        </div>
      </Filters>
    );
  }

  if (modeIsAdvanced) {
    return <AdvancedAssetIndexFilters />;
  }
}

function AdvancedAssetIndexFilters() {
  return (
    <Filters
      slots={{
        "left-of-search": <AdvancedFilteringAndSorting />,
        "right-of-search": (
          <div className="flex items-center gap-2">
            <AvailabilityViewToggle modeIsSimple={false} />
          </div>
        ),
      }}
      searchClassName="leading-5"
    >
      <div className="flex w-full items-center justify-around gap-2 md:w-auto md:justify-end">
        <SavedFilterPresetsControls />
        <ConfigureColumnsDropdown />
      </div>
    </Filters>
  );
}
