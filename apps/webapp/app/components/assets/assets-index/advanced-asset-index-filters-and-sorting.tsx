import type {
  ChangeEvent,
  KeyboardEvent,
  Dispatch,
  SetStateAction,
} from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Popover,
  PopoverTrigger,
  PopoverPortal,
  PopoverContent,
} from "@radix-ui/react-popover";
import { Reorder, useDragControls } from "framer-motion";
import { Search } from "lucide-react";
import { useLoaderData } from "react-router";
import { FakeCheckbox } from "~/components/forms/fake-checkbox";
import { Switch } from "~/components/forms/switch";
import { ChevronRight, PlusIcon } from "~/components/icons/library";
import { Button } from "~/components/shared/button";
import {
  ReorderHandle,
  ReorderHint,
  reorderItemProps,
} from "~/components/shared/reorder-handle";
import { useSearchParams } from "~/hooks/search-params";
import { useAssetIndexView } from "~/hooks/use-asset-index-view";
import { useDisabled } from "~/hooks/use-disabled";
import { useFormatPrefs } from "~/hooks/use-format-prefs";
import { useKeyboardReorder } from "~/hooks/use-keyboard-reorder";
import { filterQueryableColumns } from "~/modules/asset/last-audit-date-access";
import { splitSortParam } from "~/modules/asset/sort-param";
import {
  parseColumnName,
  type Column,
} from "~/modules/asset-index-settings/helpers";
import {
  findModelViewInapplicableParams,
  stripModelViewInapplicableParams,
} from "~/modules/asset-model/view-params";
import type { AssetIndexLoaderData } from "~/routes/_layout+/assets._index";
import { handleActivationKeyPress } from "~/utils/keyboard";
import { tw } from "~/utils/tw";
import { FieldSelector } from "./advanced-filters/field-selector";
import {
  getAvailableColumns,
  getDefaultValueForFieldType,
  getUIFieldType,
  useInitialFilters,
  valueForOperatorChange,
} from "./advanced-filters/helpers";
import {
  operatorsPerType,
  OperatorSelector,
} from "./advanced-filters/operator-selector";
import type { Filter, FilterFieldType } from "./advanced-filters/schema";
import { ValueField } from "./advanced-filters/value-field";
import { useFilterFormValidation } from "./advanced-filters/value.client.validator";
import { isLowStockFilterOn, toggleLowStockParam } from "./low-stock-param";
import { SaveFilterButton } from "./saved-filter-presets";
import When from "../../when/when";

export interface Sort {
  name: string;
  direction: "asc" | "desc";
  // Only relevant for custom fields
  cfType?: string;
}

/**
 * The advanced index's Filter and Sort controls.
 *
 * Sort is unmounted on the model view. Its options are asset columns and it
 * writes `sortBy`, which orders a list of assets; the model view renders a
 * rollup ordered by `modelSortBy`, so every option in that popover would apply
 * and change nothing. The model view sorts from its column headers instead.
 *
 * Filter stays: the rollup is built from the same filtered asset set as the
 * list, so every filter applies to it unchanged, bar the quick filters this
 * view hides the toggles for, which Filter strips from the URL via
 * {@link stripModelViewInapplicableParams}.
 *
 * @see {@link file://./asset-model-sort-header.tsx}
 */
export function AdvancedFilteringAndSorting() {
  const { isModelView } = useAssetIndexView();

  return (
    <>
      <AdvancedFilter /> {isModelView ? null : <AdvancedSorting />}
    </>
  );
}

const getTriggerClasses = (
  open: boolean,
  activeItems: number,
  className?: string
) =>
  tw(
    "font-normal text-gray-500",
    open ? "bg-gray-50" : "",
    activeItems > 0
      ? "whitespace-nowrap border-primary bg-primary-25 text-primary"
      : "",
    className
  );

// react-doctor:no-giant-component — deferred for follow-up refactor
function AdvancedFilter() {
  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
  const { settings, customFields, lastAuditDateAccess } =
    useLoaderData<AssetIndexLoaderData>();

  const columns = settings.columns as Column[];
  // Filtering by the last audit date needs queryable audits; a locked workspace
  // sees the column but is not offered a filter on it, nor a restored chip.
  const filterableColumns = filterQueryableColumns(
    columns,
    lastAuditDateAccess ?? "hidden"
  );
  // Acting user's resolved pref timezone — seeds new date filters with the
  // user's local "today" rather than the server/UTC day (avoids off-by-one).
  const { timeZone } = useFormatPrefs();
  const { isModelView } = useAssetIndexView();
  const disabled = useDisabled();
  const [searchParams, setSearchParams] = useSearchParams();

  const [filters, setFilters] = useState<Filter[]>([]);
  const initialFilters = useInitialFilters(filterableColumns);
  const [hasUnappliedChanges, setHasUnappliedChanges] = useState(false);

  // Track if we're applying filters internally to avoid resetting state
  const isApplyingInternally = useRef(false);

  const availableColumns = getAvailableColumns(
    filterableColumns,
    filters,
    "filter"
  );

  // "Low stock" quick filter: a standalone `lowStockOnly` URL param
  // (QUANTITY_TRACKED assets at/below their reorder threshold). Surfaced INSIDE
  // this Filter popover rather than as a separate top-bar button. It's
  // independent of the column-filter apply model (toggles immediately) and
  // counts toward the trigger's active badge so it's visible when collapsed.
  // Reads as inactive on the model view, which renders no toggle for it, so the
  // badge, the empty-state copy and the clear control describe the controls
  // actually on screen for the render before the strip below lands.
  const lowStockActive = !isModelView && isLowStockFilterOn(searchParams);
  const activeFilterCount = initialFilters.length + (lowStockActive ? 1 : 0);

  function toggleLowStock() {
    // Preserve any in-progress (unapplied) column-filter edits: skip the
    // URL-sync effect's reset, exactly as `applyFilters` / `clearAllFilters` do.
    isApplyingInternally.current = true;
    setSearchParams(toggleLowStockParam);
  }

  // Create a stable string from search params excluding getAll parameter
  // This prevents filter resets when dropdown "show all" actions modify the URL
  const relevantSearchParamsString = useMemo(() => {
    const params = new URLSearchParams(searchParams);
    params.delete("getAll"); // Remove getAll parameter as it's for dropdown pagination, not filtering
    return params.toString();
  }, [searchParams]);

  // Set the intial filters
  useEffect(() => {
    // Only sync from URL if we're not applying internally
    if (isApplyingInternally.current) {
      isApplyingInternally.current = false;
      return;
    }
    setFilters(initialFilters);
    setHasUnappliedChanges(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relevantSearchParamsString]);

  /**
   * Which params the model view cannot express are sitting in the URL.
   *
   * A bookmark, a shared link or the restored filter cookie can put one there
   * without the user ever choosing it on this view. Joined into a string so the
   * effect below depends on WHICH params are present rather than on a fresh
   * array identity every render.
   */
  const staleModelViewParams =
    findModelViewInapplicableParams(searchParams).join(",");

  /**
   * Strips those params while the model view is the one on screen.
   *
   * This view hides the controls that set them, so a param left in the URL is
   * state with no way back off: it counts as an active filter, and it takes
   * effect again the moment the user returns to the list. Declared after the
   * URL-sync effect above so that effect still seeds the column filters from
   * the URL on the render this one navigates away from.
   */
  useEffect(() => {
    if (!isModelView || !staleModelViewParams) {
      return;
    }

    // Preserve any in-progress (unapplied) column-filter edits, exactly as
    // `toggleLowStock` / `applyFilters` / `clearAllFilters` do.
    isApplyingInternally.current = true;
    // Replaces rather than pushes: this rewrites a URL the user never typed, so
    // a history entry for it would send Back to a URL this effect strips again,
    // leaving Back with nothing to do. `page` stays put because the rollup
    // ignores these params, so no row moved.
    setSearchParams(
      (prev) => {
        stripModelViewInapplicableParams(prev);
        return prev;
      },
      { replace: true }
    );
  }, [isModelView, staleModelViewParams, setSearchParams]);

  function clearAllFilters() {
    setFilters([]);
    /** Clear the column filter params AND the low-stock quick filter. */
    if (filters.length > 0 || lowStockActive) {
      isApplyingInternally.current = true;
      setSearchParams((prev) => {
        // Clear existing filter params
        columns.forEach((column) => {
          if (prev.has(column.name)) {
            prev.delete(column.name);
          }
        });
        // The low-stock quick filter is not a column param — clear it too.
        prev.delete("lowStockOnly");
        return prev;
      });
    }
  }

  function applyFilters() {
    // Dont do anything if there are validation errors
    if (!validation.canApplyFilters) return;

    // This form never submits, so ask the date fields: one whose text names no
    // date still holds the date typed before it. Their own complaint only: a
    // number input calls a decimal invalid by its default step.
    const unreadableDate = Array.from(
      zo.form?.querySelectorAll("input") ?? []
    ).find((input) => input.validity.customError);
    if (unreadableDate) {
      unreadableDate.reportValidity();
      return;
    }

    isApplyingInternally.current = true;
    setSearchParams((prev) => {
      // Clear existing filter params
      columns.forEach((column) => {
        if (prev.has(column.name)) {
          prev.delete(column.name);
        }
      });

      // Add new filter params
      filters.forEach((filter) => {
        prev.set(filter.name, `${filter.operator}:${filter.value}`);
      });

      // Reset page when applying filters
      prev.delete("page");
      return prev;
    });

    // Mark changes as applied
    setHasUnappliedChanges(false);
  }

  function addFilter() {
    setFilters((prev) => {
      const newCols = [...prev];
      const firstColumn = availableColumns[0];
      const fieldType = getUIFieldType({
        column: firstColumn,
      }) as FilterFieldType;

      newCols.push({
        name: firstColumn.name, // Keep the name for proper UI rendering
        operator: operatorsPerType[fieldType][0],
        value: getDefaultValueForFieldType(firstColumn, customFields, timeZone),
        type: fieldType,
        isNew: true, // Mark as new/unselected
      });
      return newCols;
    });
    setHasUnappliedChanges(true);
  }

  const { zo, getValidationState, getFieldName, getError } =
    useFilterFormValidation(filters, initialFilters);

  const validation = getValidationState();

  return (
    <>
      {/* 
      [IMPORTANT] The `modal={false}` prop is set on this Popover to allow interaction with elements outside the popover while it is open.
      This is necessary for SaveFilterButton dialogs to work properly (e.g., for dialogs that open from within the popover).
      However, this can affect user experience: users can interact with background elements while the filter popover is open,
      and may open multiple popovers (such as SavedFilterPresetsControls) simultaneously, leading to confusing or inconsistent UI states.
      If you modify this component or add new popovers/dialogs, ensure that simultaneous popover interactions are handled gracefully.
      Consider restricting popover opening logic or adding UI safeguards if needed.
      */}
      <Popover
        open={isPopoverOpen}
        onOpenChange={setIsPopoverOpen}
        modal={false}
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="secondary"
            className={getTriggerClasses(isPopoverOpen, activeFilterCount)}
            icon="filter"
          >
            {/* Count = server-active column filters + the low-stock quick filter */}
            {activeFilterCount > 0
              ? `Filtered by ${activeFilterCount}`
              : "Filter"}
          </Button>
        </PopoverTrigger>
        <PopoverPortal>
          <PopoverContent
            align="start"
            className={tw(
              "z-[9999]  mt-2 min-w-[580px] rounded-md border border-gray-200 bg-white"
            )}
          >
            <div className="border-b p-4 pb-5">
              {filters.length === 0 && !lowStockActive ? (
                <div>
                  <h5>No filters applied to this view</h5>
                  <p>Add a column below to filter the view</p>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <form
                    ref={zo.ref}
                    onKeyDown={(e) => {
                      /**
                       * Prevent default behavior of the Enter key on input fields.
                       * The form element is only needed for validations, so we don't want it to submit on Enter.
                       * However, we allow Enter on buttons to support proper keyboard navigation for popovers.
                       */
                      if (
                        e.key === "Enter" &&
                        e.target instanceof HTMLElement &&
                        e.target.tagName !== "BUTTON"
                      ) {
                        e.preventDefault();
                      }
                    }}
                    className="flex flex-col gap-2"
                  >
                    {filters.map((filter, index) => (
                      <div
                        className="flex w-full items-start gap-1"
                        key={filter.name + index}
                      >
                        <div className="w-[150px] shrink-0">
                          <FieldSelector
                            filter={filter}
                            filters={filters}
                            setFilter={(name) => {
                              setFilters((prev) => {
                                const column = availableColumns.find(
                                  (c) => c.name === name
                                ) as Column;

                                // Only proceed with type/operator/value setup if a valid column is selected
                                if (column) {
                                  const fieldType = getUIFieldType({
                                    column,
                                  }) as FilterFieldType;

                                  const newFilters = [...prev];
                                  newFilters[index] = {
                                    ...newFilters[index],
                                    name,
                                    type: fieldType,
                                    operator: operatorsPerType[fieldType][0],
                                    value: getDefaultValueForFieldType(
                                      column,
                                      customFields,
                                      timeZone
                                    ),
                                    isNew: false,
                                  };
                                  return newFilters;
                                }
                                return prev;
                              });
                              setHasUnappliedChanges(true);
                            }}
                          />
                        </div>

                        {filter.name && (
                          <>
                            <div className="w-[62px] shrink-0">
                              <OperatorSelector
                                filter={filter}
                                setFilter={(operator) => {
                                  setFilters((prev) => {
                                    const newFilters = [...prev];
                                    const previous = newFilters[index];
                                    newFilters[index] = {
                                      ...previous,
                                      operator,
                                      value: valueForOperatorChange({
                                        filter: previous,
                                        operator,
                                        columns: filterableColumns,
                                        customFields,
                                        timeZone,
                                      }),
                                    };
                                    return newFilters;
                                  });
                                  setHasUnappliedChanges(true);
                                }}
                                disabled={
                                  filter.isNew
                                    ? { reason: "Please select a column" }
                                    : false
                                }
                              />
                            </div>
                            <div className="min-w-0 grow">
                              <ValueField
                                filter={filter}
                                setFilter={(value) => {
                                  setFilters((prev) => {
                                    const newFilters = [...prev];
                                    newFilters[index].value = value;
                                    return newFilters;
                                  });
                                  setHasUnappliedChanges(true);
                                }}
                                applyFilters={applyFilters}
                                fieldName={getFieldName(index)}
                                zormError={getError(index)}
                                disabled={filter.isNew}
                              />
                            </div>
                          </>
                        )}

                        <Button
                          type="button"
                          variant="block-link-gray"
                          className="mt-[5px] shrink-0 text-[10px] font-normal text-gray-600"
                          icon="x"
                          onClick={() => {
                            setFilters((prev) =>
                              prev.filter((_, i) => i !== index)
                            );
                            setHasUnappliedChanges(true);
                          }}
                        />
                      </div>
                    ))}
                  </form>
                </div>
              )}
            </div>

            {/* Low-stock quick filter — deliberately small and de-emphasized so
                it does not compete with the column filters above. Toggles the
                `lowStockOnly` param immediately (independent of the Apply flow).

                Hidden in the model view: low stock selects QUANTITY_TRACKED
                assets at or below their min quantity, and asset models are
                an INDIVIDUAL-only concept, so the two predicates can never both
                hold. Offering it there is a control that can only ever empty the
                list. */}
            <When truthy={!isModelView}>
              <button
                type="button"
                onClick={toggleLowStock}
                aria-pressed={lowStockActive}
                className="flex w-full items-center gap-2 border-b px-4 py-2 text-left text-[12px] font-normal text-gray-500 hover:bg-gray-50"
              >
                <FakeCheckbox
                  checked={lowStockActive}
                  className={tw(
                    "size-[14px]",
                    lowStockActive ? "text-primary" : "text-white"
                  )}
                />
                {/* Deliberately NOT "Low stock". The Stock status column emits a
                    badge literally reading "Running low", and filtering on that
                    badge is a NARROWER question: it excludes items that have run
                    out entirely, because "None free" outranks "Running low" on
                    the verdict ladder. Two controls both called low stock,
                    returning different counts, is the kind of thing that makes
                    people stop trusting both. This one owns the broader
                    reorder question and says so. */}
                Needs reordering
                <span className="text-gray-500">
                  : at or below the min quantity you set
                </span>
              </button>
            </When>

            <div className="flex items-center justify-between px-4 py-3">
              <div>
                <Button
                  type="button"
                  variant="secondary"
                  className="text-[14px] font-medium"
                  size="xs"
                  disabled={
                    disabled || availableColumns.length === 0
                      ? {
                          reason:
                            "You are not able to add more filters because all columns are already used. If you want to filter by more columns, please enable them on your column settings.",
                        }
                      : false
                  }
                  onClick={addFilter}
                >
                  <div className="mr-1 inline-block size-[14px] align-middle">
                    <PlusIcon />
                  </div>
                  <span className="inline-block align-middle">Add filter</span>
                </Button>
                <Button
                  variant="block-link-gray"
                  size="xs"
                  className="ml-1"
                  to="mailto:nikolay@shelf.nu?subject=Advanced filtering suggestions"
                >
                  Need more filtering options?
                </Button>
              </div>
              <div className="ml-8 flex items-center justify-between gap-2">
                {(filters.length > 0 || lowStockActive) && (
                  <Button
                    type="button"
                    variant="block-link"
                    size="xs"
                    className="mt-0 whitespace-nowrap text-[14px]"
                    onClick={clearAllFilters}
                  >
                    Clear all
                  </Button>
                )}

                <SaveFilterButton hasUnappliedFilters={hasUnappliedChanges} />

                <Button
                  type="button"
                  variant="secondary"
                  className="whitespace-nowrap text-[14px] font-medium"
                  size="xs"
                  disabled={!validation.canApplyFilters || disabled}
                  onClick={applyFilters}
                >
                  Apply filters
                </Button>
              </div>
            </div>
          </PopoverContent>
        </PopoverPortal>
      </Popover>
    </>
  );
}

/**
 * Sort popover of the advanced asset index. Rules are edited locally, reordered
 * by drag or Alt+Arrow on their handles, and written to the URL as repeated
 * `sortBy=name:direction[:cfType]` params on Apply.
 */
export function AdvancedSorting() {
  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
  const [sorts, setSorts] = useState<Sort[]>([]);
  const [searchParams, setSearchParams] = useSearchParams();
  const { lastAuditDateAccess } = useLoaderData<AssetIndexLoaderData>();
  // A sort on the last audit date the server ignores must not show as active.
  const sortAccess = lastAuditDateAccess ?? "hidden";

  const disabled = useDisabled();

  const { handleKeyDown, announcement, itemRefs } = useKeyboardReorder({
    items: sorts,
    onReorder: setSorts,
    getItemName: (s) => parseColumnName(s.name),
  });
  const instructionsId = useId();

  // Track if we're applying sorts internally to avoid resetting state
  const isApplyingInternally = useRef(false);

  // Track the last URL sort string we synced from to detect external changes
  const lastSyncedUrlSorts = useRef<string>("");

  // Create a stable string from search params excluding getAll parameter
  // This prevents sort resets when dropdown "show all" actions modify the URL
  const relevantSearchParamsString = useMemo(() => {
    const params = new URLSearchParams(searchParams);
    params.delete("getAll");
    return params.toString();
  }, [searchParams]);

  useEffect(() => {
    // Get current URL sorts as string
    const currentUrlSorts = searchParams.getAll("sortBy").join(",");

    // Skip if URL hasn't changed or we're applying internally
    if (currentUrlSorts === lastSyncedUrlSorts.current) {
      return;
    }

    // Only sync from URL if we're not applying internally
    if (isApplyingInternally.current) {
      isApplyingInternally.current = false;
      lastSyncedUrlSorts.current = currentUrlSorts;
      return;
    }

    const parsedSorts = filterQueryableColumns(
      searchParams.getAll("sortBy").map((s) => {
        const [name, direction, cfType] = splitSortParam(s);
        return { name, direction, cfType } as Sort;
      }),
      sortAccess
    );
    setSorts(parsedSorts);
    lastSyncedUrlSorts.current = currentUrlSorts;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relevantSearchParamsString]);

  const initialSorts = filterQueryableColumns(
    searchParams.getAll("sortBy").map((s) => {
      const [name, direction, cfType] = splitSortParam(s);
      return { name, direction, cfType } as Sort;
    }),
    sortAccess
  );

  const haveSortsChanged =
    JSON.stringify(initialSorts) !== JSON.stringify(sorts);

  function removeSort(columnName: Sort["name"]) {
    setSorts((prev) => prev.filter((s) => s.name !== columnName));
  }

  function toggleSortDirection(index: number) {
    setSorts((prev) =>
      prev.map((sort, i) =>
        i === index
          ? { ...sort, direction: sort.direction === "asc" ? "desc" : "asc" }
          : sort
      )
    );
  }

  function applySorting() {
    isApplyingInternally.current = true;
    setSearchParams((prev) => {
      prev.delete("sortBy");

      // If no sorts, return search
      if (sorts.length === 0) {
        return prev;
      }

      // Append new sortBy parameters
      sorts.forEach((s) => {
        const sortA = [s.name, s.direction];
        if (s.name.startsWith("cf_") && s.cfType) {
          // we check for the cfType but we can already expect it will be preset because the field is a custom field
          sortA.push(s.cfType);
        }
        prev.append("sortBy", sortA.join(":"));
      });

      return prev;
    });
  }

  function clearAllSorts() {
    setSorts([]);
    /** If there are already sorts, clear them from the search params */
    if (searchParams.has("sortBy")) {
      isApplyingInternally.current = true;
      setSearchParams((prev) => {
        prev.delete("sortBy");
        return prev;
      });
    }
  }

  return (
    <Popover open={isPopoverOpen} onOpenChange={setIsPopoverOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="secondary"
          className={getTriggerClasses(isPopoverOpen, initialSorts.length)}
          icon="sort"
        >
          {/* We use the initial sorts, as we only count the ones returned from the server as those are already active filters */}
          {initialSorts.length > 0
            ? `Sorted by ${initialSorts.length}`
            : "Sort"}
        </Button>
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent
          align="start"
          className={tw(
            "z-[9999]  mt-2 w-[480px] rounded-md border border-gray-200 bg-white"
          )}
        >
          <div className="border-b p-4 pb-5">
            <div
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className="sr-only"
            >
              {announcement}
            </div>
            {sorts.length === 0 ? (
              <div>
                <h5>No sorting applied to this view</h5>
                <p>Add a column below to sort by</p>
              </div>
            ) : (
              <div>
                <div className="sr-only" id={instructionsId}>
                  Press Alt plus Arrow Up or Arrow Down on a drag handle to move
                  the sort rule.
                </div>
                <Reorder.Group values={sorts} onReorder={setSorts}>
                  {sorts.map((s, index) => (
                    <SortRuleItem
                      key={s.name}
                      sort={s}
                      index={index}
                      instructionsId={instructionsId}
                      handleRef={(el) => {
                        itemRefs.current[index] = el;
                      }}
                      onHandleKeyDown={(e) => handleKeyDown(e, index)}
                      onToggleDirection={() => toggleSortDirection(index)}
                      onRemove={() => removeSort(s.name)}
                    />
                  ))}
                </Reorder.Group>
                {sorts.length > 1 ? <ReorderHint className="mt-2" /> : null}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between px-4 py-3">
            <div>
              <PickAColumnToSortBy sorts={sorts} setSorts={setSorts} />
            </div>
            <div className="flex items-center justify-between gap-4">
              {sorts.length > 0 && (
                <Button
                  type="button"
                  variant="block-link"
                  size="xs"
                  className="mt-0 text-[14px]"
                  onClick={clearAllSorts}
                >
                  Clear all
                </Button>
              )}

              <Button
                type="button"
                variant="secondary"
                className="text-[14px] font-medium"
                size="xs"
                disabled={!haveSortsChanged || disabled}
                onClick={applySorting}
              >
                Apply sorting
              </Button>
            </div>
          </div>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  );
}

function SortRuleItem({
  sort,
  index,
  instructionsId,
  handleRef,
  onHandleKeyDown,
  onToggleDirection,
  onRemove,
}: {
  sort: Sort;
  /** Position in the list; the first rule reads "sort by", the rest "then by". */
  index: number;
  /** Id of the sr-only keyboard instructions the handle points at. */
  instructionsId: string;
  /** Stores the handle in `useKeyboardReorder`'s `itemRefs` at `index`. */
  handleRef: (element: HTMLButtonElement | null) => void;
  /** Alt+Arrow handler from `useKeyboardReorder`, bound to `index`. */
  onHandleKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  /** Flips the rule between ascending and descending. */
  onToggleDirection: () => void;
  /** Removes the rule from the list. */
  onRemove: () => void;
}) {
  const dragControls = useDragControls();
  const name = parseColumnName(sort.name);

  return (
    <Reorder.Item
      value={sort}
      dragListener={false}
      dragControls={dragControls}
      {...reorderItemProps}
      // Bleeds into the popover padding so the lifted row has room around its
      // text without shifting it.
      className={tw(reorderItemProps.className, "-mx-2 px-2")}
    >
      <div className="flex items-center justify-between">
        <div className="flex h-full items-center gap-2 py-[6px]">
          <ReorderHandle
            ref={handleRef}
            dragControls={dragControls}
            label={name}
            onKeyDown={onHandleKeyDown}
            describedById={instructionsId}
          />
          <div className="mt-[-2px]">
            <span className="text-gray-500 ">
              {index === 0 ? "sort" : "then"} by
            </span>{" "}
            {name}
          </div>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <label
              htmlFor={`sort-${sort.name}`}
              className="text-[12px] text-gray-500"
            >
              ascending:{" "}
            </label>
            <Switch
              id={`sort-${sort.name}`}
              checked={sort.direction === "asc"}
              onCheckedChange={onToggleDirection}
              className="h-[18px] w-[33px] [&_span]:size-[16px]"
            />
          </div>
          <Button
            type="button"
            variant="block-link-gray"
            className="mt-[2px] text-[10px] font-normal text-gray-600"
            icon="x"
            onClick={onRemove}
          />
        </div>
      </div>
    </Reorder.Item>
  );
}

function PickAColumnToSortBy({
  sorts,
  setSorts,
}: {
  sorts: Sort[];
  setSorts: Dispatch<SetStateAction<Sort[]>>;
}) {
  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const { settings, lastAuditDateAccess } =
    useLoaderData<AssetIndexLoaderData>();
  const columns = useMemo(
    () =>
      filterQueryableColumns(
        settings.columns as Column[],
        lastAuditDateAccess ?? "hidden"
      ),
    [settings.columns, lastAuditDateAccess]
  );
  const searchInputRef = useRef<HTMLInputElement>(null);

  const availableColumns = useMemo(
    () => getAvailableColumns(columns, sorts, "sort"),
    [columns, sorts]
  );

  // Convert to sort options with proper handling of the name column
  const baseOptions: Sort[] = useMemo(() => {
    const options = availableColumns.map((column) => ({
      name: column.name,
      direction: "asc" as const, // Use const assertion to specify literal type
      ...(column?.cfType ? { cfType: column.cfType } : undefined),
    }));

    if (!sorts.some((s) => s.name === "name")) {
      options.unshift({
        name: "name",
        direction: "asc" as const,
      });
    }

    return options.sort((a, b) => {
      if (a.name === "name") return -1;
      if (b.name === "name") return 1;
      return 0;
    });
  }, [availableColumns, sorts]);

  // Filter options based on search query
  const filteredOptions = useMemo(() => {
    if (!searchQuery) return baseOptions;

    return baseOptions.filter((option) =>
      parseColumnName(option.name)
        .toLowerCase()
        .includes(searchQuery.toLowerCase())
    );
  }, [baseOptions, searchQuery]);

  const handleSearch = (event: ChangeEvent<HTMLInputElement>) => {
    setSearchQuery(event.target.value);
    setSelectedIndex(0);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setSelectedIndex((prev) =>
          prev < filteredOptions.length - 1 ? prev + 1 : prev
        );
        break;
      case "ArrowUp":
        event.preventDefault();
        setSelectedIndex((prev) => (prev > 0 ? prev - 1 : prev));
        break;
      case "Enter":
        event.preventDefault();
        if (filteredOptions[selectedIndex]) {
          addSort(filteredOptions[selectedIndex]);
        }
        break;
    }
  };

  const addSort = (column: Sort) => {
    setSorts((prev) => {
      const newCols = [...prev];
      newCols.push(column);
      return newCols;
    });
    setIsPopoverOpen(false);
    setSearchQuery("");
    setSelectedIndex(0);
  };

  useEffect(() => {
    const selectedElement = document.getElementById(
      `sort-option-${selectedIndex}`
    );
    if (selectedElement) {
      selectedElement.scrollIntoView({ block: "nearest" });
    }
  }, [selectedIndex]);

  return (
    <Popover open={isPopoverOpen} onOpenChange={setIsPopoverOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="block-link-gray"
          className="text-[14px] font-normal text-gray-600"
          disabled={
            availableColumns.length === 0
              ? {
                  reason:
                    "You are not able to add more sorts because all columns are already used. If you want to sort by more columns, please enable them on your column settings.",
                }
              : false
          }
        >
          <span>Pick a column to sort by</span>{" "}
          <ChevronRight className="ml-2 inline-block rotate-90" />
        </Button>
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent
          align="start"
          className={tw(
            "z-[9999] mt-2 max-h-[400px] w-[250px] overflow-scroll rounded-md border border-gray-200 bg-white"
          )}
        >
          <div className="flex items-center border-b">
            <Search className="ml-4 size-4 text-gray-500" />
            <input
              ref={searchInputRef}
              placeholder="Search column..."
              className="border-0 px-4 py-2 pl-2 text-[14px] focus:border-0 focus:ring-0"
              value={searchQuery}
              onChange={handleSearch}
              onKeyDown={handleKeyDown}
            />
          </div>
          <div>
            {filteredOptions.map((option, index) => (
              <div
                id={`sort-option-${index}`}
                key={option.name}
                className={tw(
                  "px-4 py-2 text-[14px] text-gray-600 hover:cursor-pointer hover:bg-gray-50",
                  selectedIndex === index && [
                    "bg-gray-50",
                    "relative",
                    index !== 0 &&
                      "before:absolute before:inset-x-0 before:top-0 before:border-t before:border-gray-200",
                    index !== filteredOptions.length - 1 &&
                      "after:absolute after:inset-x-0 after:bottom-0 after:border-b after:border-gray-200",
                  ]
                )}
                role="option"
                aria-selected={selectedIndex === index}
                tabIndex={0}
                onClick={() => addSort(option)}
                onKeyDown={handleActivationKeyPress(() => addSort(option))}
              >
                {parseColumnName(option.name)}
              </div>
            ))}
            {filteredOptions.length === 0 && (
              <div className="px-4 py-2 text-[14px] text-gray-500">
                No columns found
              </div>
            )}
          </div>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  );
}
