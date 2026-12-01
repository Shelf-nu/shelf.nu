import { ASSET_DISPLAY_STATE_LABELS } from "@shelf/labels";
import { operatorsMap } from "~/components/assets/assets-index/advanced-filters/operator-selector";
import type { Filter } from "~/components/assets/assets-index/advanced-filters/schema";
import { parseFilters } from "~/modules/asset/filter-parsing";
import {
  parseAssetStatusFilterValue,
  type AssetStatusFilterValue,
} from "~/modules/asset/status-filter";
import type { Column } from "~/modules/asset-index-settings/helpers";
import { formatDate, type ResolvedFormatPrefs } from "~/utils/date-format";

/**
 * Lookup data for resolving IDs to user-friendly names.
 */
export interface FilterLookupData {
  locations?: Array<{ id: string; name: string }>;
  categories?: Array<{ id: string; name: string }>;
  tags?: Array<{ id: string; name: string }>;
  teamMembers?: Array<{ id: string; name: string }>;
}

/**
 * Parses sortBy parameters from query string.
 * Format: sortBy=name:asc&sortBy=category:desc
 */
function parseSorting(
  query: string
): Array<{ name: string; direction: string }> {
  const params = new URLSearchParams(query);
  const sortByParams = params.getAll("sortBy");

  return sortByParams
    .map((sort) => {
      const [name, direction] = sort.split(":");
      if (name && direction) {
        return { name, direction };
      }
      return null;
    })
    .filter((s): s is { name: string; direction: string } => s !== null);
}

/**
 * Formats sorting options to human-readable text.
 */
function formatSorting(
  sorts: Array<{ name: string; direction: string }>
): string {
  if (sorts.length === 0) return "";

  const sortTexts = sorts.map((sort) => {
    const fieldName = formatFieldName(sort.name);
    const direction = sort.direction === "asc" ? "ascending" : "descending";
    return `${fieldName} (${direction})`;
  });

  return sortTexts.join(", ");
}

/**
 * Formats a query string into a human-readable filter summary.
 * Example: "Status is: Available, Category is: Laptops | Sort: Name (ascending)"
 *
 * Uses the shared parseFilters function for consistency with server parsing.
 *
 * @param query - URL query string with filter parameters
 * @param columns - Column definitions for parsing filters
 * @param lookupData - Optional lookup data for resolving IDs to names
 * @param prefs - Optional resolved user format prefs for rendering date values
 *   in the user's configured order (supplied by the calling component via
 *   `useDateFormatter().prefs`). When omitted, date values render raw.
 * @returns Formatted filter summary string
 */
export function formatFilterSummary(
  query: string,
  columns: Column[],
  lookupData?: FilterLookupData,
  prefs?: ResolvedFormatPrefs
): string {
  if (!query) return "No filters or sorting";

  try {
    // Parse filters
    const filters = parseFilters(query, columns);

    // Parse search query
    const params = new URLSearchParams(query);
    const searchQuery = params.get("s");

    // Parse sorting
    const sorts = parseSorting(query);

    if (filters.length === 0 && sorts.length === 0 && !searchQuery) {
      return "No filters or sorting";
    }

    // Format filters
    const filterSummaries = filters.map((filter: Filter) => {
      const fieldName = formatFieldName(filter.name);
      const operatorText = formatOperator(filter.operator);
      const valueText = formatValue(
        filter.value,
        filter.type,
        filter.operator,
        filter.name,
        lookupData,
        prefs
      );

      // Format: "Field operator: value" with colon after operator
      return `${fieldName} ${operatorText}: ${valueText}`;
    });

    // Combine filters and sorting
    const parts: string[] = [];

    // Add search query first if present
    if (searchQuery) {
      parts.push(`Search: ${searchQuery}`);
    }

    if (filterSummaries.length > 0) {
      parts.push(filterSummaries.join(", "));
    }

    if (sorts.length > 0) {
      const sortText = formatSorting(sorts);
      parts.push(`Sort: ${sortText}`);
    }

    return parts.join(" | ");
  } catch {
    // If parsing fails, return a generic message
    return "Custom filters and sorting";
  }
}

/**
 * Formats a field name to be human-readable.
 * Converts snake_case and camelCase to Title Case.
 */
function formatFieldName(name: string): string {
  // Handle special cases
  const specialCases: Record<string, string> = {
    mainImage: "Image",
    availableToBook: "Available to book",
    customField: "Custom field",
  };

  if (specialCases[name]) return specialCases[name];

  // Convert camelCase or snake_case to Title Case
  return name
    .replace(/([A-Z])/g, " $1") // Add space before capitals
    .replace(/_/g, " ") // Replace underscores with spaces
    .replace(/^./, (str) => str.toUpperCase()) // Capitalize first letter
    .trim();
}

/**
 * Formats an operator to be human-readable.
 * Reuses the existing operatorsMap from operator-selector component.
 */
function formatOperator(operator: string): string {
  // operatorsMap format: { operator: ["symbol", "label"] }
  return operatorsMap[operator as keyof typeof operatorsMap]?.[1] ?? operator;
}

/**
 * Formats a filter value to be human-readable.
 */
function formatValue(
  value: unknown,
  type: string,
  operator: string,
  fieldName: string,
  lookupData?: FilterLookupData,
  prefs?: ResolvedFormatPrefs
): string {
  // Handle array values
  if (Array.isArray(value)) {
    if (operator === "between" && value.length === 2) {
      return `${formatSingleValue(
        value[0],
        type,
        fieldName,
        lookupData,
        prefs
      )} and ${formatSingleValue(
        value[1],
        type,
        fieldName,
        lookupData,
        prefs
      )}`;
    }
    // For multiple values, show count if more than 3
    if (value.length > 3) {
      return `${value.length} items`;
    }
    return value
      .map((v) => formatSingleValue(v, type, fieldName, lookupData, prefs))
      .join(", ");
  }

  return formatSingleValue(value, type, fieldName, lookupData, prefs);
}

/**
 * Formats a single value based on its type.
 */
function formatSingleValue(
  value: unknown,
  type: string,
  fieldName: string,
  lookupData?: FilterLookupData,
  prefs?: ResolvedFormatPrefs
): string {
  if (value === null || value === undefined) return "empty";

  // Handle field-specific formatting with lookups
  const valueStr = String(value);

  // Handle special filter values for custody, location, and kit
  const specialValues: Record<string, string> = {
    "in-custody": "In custody",
    "without-custody": "Without custody",
    "in-location": "In a location",
    "without-location": "Without location",
    "in-kit": "In a kit",
    "without-kit": "Without kit",
  };
  if (specialValues[valueStr]) {
    return specialValues[valueStr];
  }

  // Location lookup
  if (fieldName === "location" && lookupData?.locations) {
    const location = lookupData.locations.find((loc) => loc.id === valueStr);
    if (location) return location.name;
  }

  // Category lookup
  if (fieldName === "category" && lookupData?.categories) {
    const category = lookupData.categories.find((cat) => cat.id === valueStr);
    if (category) return category.name;
  }

  // Tag lookup
  if ((fieldName === "tag" || fieldName === "tags") && lookupData?.tags) {
    const tag = lookupData.tags.find((t) => t.id === valueStr);
    if (tag) return tag.name;
  }

  // Team member/custody lookup
  if (
    (fieldName === "custody" || fieldName === "teamMember") &&
    lookupData?.teamMembers
  ) {
    const member = lookupData.teamMembers.find((m) => m.id === valueStr);
    if (member) return member.name;
  }

  // Status filter values (the three statuses and "Out of service") read as
  // the status badge names them, one value or a `containsAny` list.
  if (fieldName === "status") {
    const statusValues = valueStr
      .split(",")
      .map((v) => parseAssetStatusFilterValue(v.trim()));
    if (statusValues.every((v): v is AssetStatusFilterValue => v !== null)) {
      return statusValues.map((v) => ASSET_DISPLAY_STATE_LABELS[v]).join(", ");
    }
  }

  // Boolean values
  if (typeof value === "boolean") {
    return value ? "Yes" : "No";
  }

  // Date values
  if (type === "date" && typeof value === "string") {
    try {
      // Render in the user's configured date order when prefs are supplied.
      // `localeOnly` avoids timezone conversion — the filter value is a plain
      // calendar date (YYYY-MM-DD), not a UTC instant.
      return prefs
        ? formatDate(value, prefs, {
            month: "short",
            day: "numeric",
            year: "numeric",
            localeOnly: true,
          })
        : value;
    } catch {
      return String(value);
    }
  }

  // Number/amount values
  if (type === "number" || type === "amount") {
    return String(value);
  }

  // String values - truncate if too long
  return valueStr.length > 30 ? `${valueStr.slice(0, 30)}...` : valueStr;
}
