import { BookingStatus } from "@prisma/client";
import type {
  Asset,
  AssetType,
  Location,
  Prisma,
  CustomFieldType,
  User,
} from "@prisma/client";
import _ from "lodash";
import { z } from "zod";
import type { Filter } from "~/components/assets/assets-index/advanced-filters/schema";
import { filterOperatorSchema } from "~/components/assets/assets-index/advanced-filters/schema";
import { db } from "~/database/db.server";
import { buildAssetStatusWhere } from "~/modules/asset/search.server";
import {
  OUT_OF_SERVICE_STATUS_FILTER,
  parseAssetStatusFilterValue,
} from "~/modules/asset/status-filter";
import { formatUnitCount } from "~/utils/asset-quantity";
import { CUSTODY_FILTER_REFUSED } from "~/utils/custody-filter";
import { getCustomFieldDisplayValue } from "~/utils/custom-fields";
import { getParamsValues } from "~/utils/list";
import {
  wrapUserLinkForNote,
  wrapLinkForNote,
  wrapNameForNote,
} from "~/utils/markdoc-wrappers";
import { splitFilterParam } from "./filter-param";
import { parseFiltersWithHierarchy } from "./query.server";
import type { ArchivedFilter, ICustomFieldValueJson } from "./types";
import type { Column } from "../asset-index-settings/helpers";

/**
 * Builds the per-asset system-note text for a location set / move / removal.
 *
 * For a QUANTITY_TRACKED asset the phrasing names the affected unit count
 * sourced from the `AssetLocation` pivot row ("placed 50 units at …" /
 * "moved 50 units from … to …" / "removed 50 units from …"). INDIVIDUAL
 * assets — and any caller that omits the quantity fields — keep the exact
 * original countless phrasing, byte-for-byte.
 *
 * @param currentLocation - The asset's prior placement (for moves / removals)
 * @param newLocation - The asset's new placement (for sets / moves)
 * @param userId - Acting user id (for the actor link)
 * @param firstName - Acting user's first name
 * @param lastName - Acting user's last name
 * @param displayName - Acting user's `User.displayName`, when the caller has
 *   it. `wrapUserLinkForNote` prefers it over first+last, so a caller holding
 *   the full user row should pass it or the note names the person differently
 *   from every other surface that renders them.
 * @param isRemoving - When true, render the removal phrasing
 * @param type - Asset type; only QUANTITY_TRACKED gets a unit count
 * @param unitOfMeasure - Optional unit label ("boxes", defaults to "units")
 * @param quantity - The affected `AssetLocation.quantity` (NOT `Asset.quantity`)
 * @returns Markdoc-formatted note content string
 */
export function getLocationUpdateNoteContent({
  currentLocation,
  newLocation,
  userId,
  firstName,
  lastName,
  displayName,
  isRemoving,
  type,
  unitOfMeasure,
  quantity,
}: {
  currentLocation?: Pick<Location, "id" | "name"> | null;
  newLocation?: Pick<Location, "id" | "name"> | null;
  userId: string;
  firstName: string;
  lastName: string;
  /** Optional — see the `@param` note; callers that omit it keep first+last. */
  displayName?: string | null;
  isRemoving?: boolean;
  /** Asset type — only QUANTITY_TRACKED triggers the unit-count phrasing. */
  type?: AssetType;
  /** Unit label for the count (e.g. "boxes"); defaults to "units". */
  unitOfMeasure?: string | null;
  /**
   * The affected per-row `AssetLocation.quantity` (units placed / moved /
   * removed at this location) — NOT the asset's full `Asset.quantity`.
   */
  quantity?: number | null;
}) {
  const userLink = wrapUserLinkForNote({
    id: userId,
    displayName: displayName ?? null,
    firstName,
    lastName,
  });

  // `null` for INDIVIDUAL / missing qty — keeps the original phrasing.
  const count =
    type != null ? formatUnitCount({ type, unitOfMeasure }, quantity) : null;

  let message = "";
  if (currentLocation && newLocation) {
    const currentLocationLink = wrapLinkForNote(
      `/locations/${currentLocation.id}`,
      currentLocation.name.trim()
    );
    const newLocationLink = wrapLinkForNote(
      `/locations/${newLocation.id}`,
      newLocation.name.trim()
    );
    message = count
      ? `${userLink} moved ${count} from ${currentLocationLink} to ${newLocationLink}.`
      : `${userLink} updated the location from ${currentLocationLink} to ${newLocationLink}.`; // updating location
  }

  if (newLocation && !currentLocation) {
    const newLocationLink = wrapLinkForNote(
      `/locations/${newLocation.id}`,
      newLocation.name.trim()
    );
    message = count
      ? `${userLink} placed ${count} at ${newLocationLink}.`
      : `${userLink} set the location to ${newLocationLink}.`; // setting to first location
  }

  if (isRemoving || !newLocation) {
    const currentLocationLink = wrapLinkForNote(
      `/locations/${currentLocation?.id}`,
      currentLocation?.name.trim() || ""
    );
    message = count
      ? `${userLink} removed ${count} from ${currentLocationLink}.`
      : `${userLink} removed the asset from location ${currentLocationLink}.`; // removing location
  }

  return message;
}

/**
 * Builds the system-note text for the single primary placement an asset is
 * created with, or `null` when it was created without a location.
 *
 * Both asset-create routes (web `assets.new` and mobile `asset.create`) need
 * exactly this, and each used to re-derive it: pick `assetLocations[0]`, guard
 * on its location, then map eight arguments into
 * {@link getLocationUpdateNoteContent}. Two copies of that mapping is how the
 * actor naming drifts — the `displayName` argument is optional, so one route
 * could silently fall back to first+last and start naming users differently
 * from the other, with nothing to catch it. Deriving it once removes that.
 *
 * `createAsset` writes at most ONE `AssetLocation` row at creation time. A
 * quantity-tracked asset can accumulate more later, but only this row is the
 * primary, and its `quantity` (units placed here) — NOT `Asset.quantity` — is
 * the multiplier the phrasing uses.
 *
 * The parameter is typed structurally rather than as
 * `Awaited<ReturnType<typeof createAsset>>`: `service.server.ts` already
 * imports from this module, so naming it here would close a module cycle.
 *
 * @param asset - The just-created asset, with its `user` row and placement pivot
 * @returns Markdoc-formatted note content, or `null` when the asset is unplaced
 */
export function getInitialPlacementNoteContent(asset: {
  user: Pick<User, "id" | "firstName" | "lastName" | "displayName">;
  type: AssetType;
  unitOfMeasure: string | null;
  assetLocations?: {
    quantity: number;
    location: Pick<Location, "id" | "name"> | null;
  }[];
}): string | null {
  const primaryPlacement = asset.assetLocations?.[0] ?? null;
  if (!primaryPlacement?.location) return null;

  return getLocationUpdateNoteContent({
    newLocation: primaryPlacement.location,
    userId: asset.user.id,
    firstName: asset.user.firstName ?? "",
    lastName: asset.user.lastName ?? "",
    displayName: asset.user.displayName,
    type: asset.type,
    unitOfMeasure: asset.unitOfMeasure,
    quantity: primaryPlacement.quantity,
  });
}

/**
 * Generates a markdown-formatted note content for custom field changes.
 *
 * @param params - The parameters for generating the note content
 * @param params.customFieldName - Name of the custom field that was changed
 * @param params.previousValue - Previous value of the field (null if first time set)
 * @param params.newValue - New value of the field (null if value was removed)
 * @param params.firstName - First name of the user making the change
 * @param params.lastName - Last name of the user making the change
 * @param params.displayName - Acting user's `User.displayName`, when the caller
 *   has it. `wrapUserLinkForNote` prefers it over first+last, so a caller
 *   holding the full user row should pass it or the note names the person
 *   differently from every other surface that renders them.
 * @param params.assetName - Name of the asset being updated
 * @param params.isFirstTimeSet - Whether this is the first time a value is being set
 * @returns Markdown-formatted note content string, or empty string if invalid scenario
 *
 * @example
 * // First time setting a value
 * getCustomFieldUpdateNoteContent({
 *   customFieldName: "Serial Number",
 *   previousValue: null,
 *   newValue: "SN123456",
 *   firstName: "John",
 *   lastName: "Doe",
 *   isFirstTimeSet: true
 * })
 * // Returns: '{% link to="/settings/team/users/..." text="John Doe" /%} set
 * //   {% name text="Serial Number" /%} to {% name text="SN123456" chips=true /%}.'
 *
 * // Updating existing value
 * getCustomFieldUpdateNoteContent({
 *   customFieldName: "Status",
 *   previousValue: "Active",
 *   newValue: "Inactive",
 *   firstName: "Jane",
 *   lastName: "Smith",
 *   isFirstTimeSet: false
 * })
 * // Returns: '{% link to="/settings/team/users/..." text="Jane Smith" /%} updated
 * //   {% name text="Status" /%} from {% name text="Active" chips=true /%} to
 * //   {% name text="Inactive" chips=true /%}.'
 */
export function getCustomFieldUpdateNoteContent({
  customFieldName,
  previousValue,
  newValue,
  userId,
  firstName,
  lastName,
  displayName,
  isFirstTimeSet,
}: {
  customFieldName: string;
  previousValue?: string | null;
  newValue?: string | null;
  userId: string;
  firstName: string;
  lastName: string;
  /** Optional — see the `@param` note; callers that omit it keep first+last. */
  displayName?: string | null;
  isFirstTimeSet: boolean;
}) {
  const userLink = wrapUserLinkForNote({
    id: userId,
    displayName: displayName ?? null,
    firstName,
    lastName,
  });
  // Custom field NAMES and VALUES are both free-form user input, so each goes
  // inside a `name` tag. Values show their web links as chips, like the asset
  // page does; field names never do.
  const fieldName = wrapNameForNote(customFieldName);
  const safeNew = wrapNameForNote(newValue, { chips: true });
  const safePrevious = wrapNameForNote(previousValue, { chips: true });
  let message = "";

  if (isFirstTimeSet && newValue) {
    // First time setting a value
    message = `${userLink} set ${fieldName} to ${safeNew}.`;
  } else if (previousValue && newValue) {
    // Changing from one value to another
    message = `${userLink} updated ${fieldName} from ${safePrevious} to ${safeNew}.`;
  } else if (previousValue && !newValue) {
    // Removing a value
    message = `${userLink} removed ${fieldName} value ${safePrevious}.`;
  }

  return message;
}

/**
 * Compares two custom field values to determine if they represent a meaningful change.
 * Uses type-specific comparison logic to handle different custom field types appropriately.
 *
 * @param oldValue - The previous custom field value
 * @param newValue - The new custom field value
 * @param fieldType - The type of the custom field (TEXT, DATE, BOOLEAN, etc.)
 * @returns true if the values represent a change, false if they are equivalent
 *
 * @example
 * // Date comparison
 * compareCustomFieldValues(
 *   { raw: "2024-01-15" },
 *   { raw: "2024-01-16" },
 *   "DATE"
 * ) // Returns: true
 *
 * // Boolean comparison with string normalization
 * compareCustomFieldValues(
 *   { raw: "true" },
 *   { raw: "false" },
 *   "BOOLEAN"
 * ) // Returns: true
 *
 * // Text comparison
 * compareCustomFieldValues(
 *   { raw: "old text" },
 *   { raw: "old text" },
 *   "TEXT"
 * ) // Returns: false
 */
export function compareCustomFieldValues(
  oldValue: ICustomFieldValueJson | null | undefined,
  newValue: ICustomFieldValueJson | null | undefined,
  fieldType: CustomFieldType
): boolean {
  // Handle null/undefined cases
  if (!oldValue && !newValue) return false; // No change
  if (!oldValue || !newValue) return true; // One is empty = change

  // Type-specific comparison
  switch (fieldType) {
    case "DATE":
      try {
        const oldTime = new Date(String(oldValue.raw)).getTime();
        const newTime = new Date(String(newValue.raw)).getTime();

        // Handle invalid dates (NaN values)
        if (isNaN(oldTime) || isNaN(newTime)) {
          // Fallback to string comparison if either date is invalid
          return String(oldValue.raw) !== String(newValue.raw);
        }

        return oldTime !== newTime;
      } catch {
        // Fallback to string comparison if date parsing fails
        return String(oldValue.raw) !== String(newValue.raw);
      }
    case "BOOLEAN": {
      // Handle string boolean values more intelligently
      const normalizeBoolean = (value: any) => {
        if (typeof value === "boolean") return value;
        if (typeof value === "string") {
          const lowerValue = value.toLowerCase().trim();
          if (lowerValue === "true" || lowerValue === "1") return true;
          if (lowerValue === "false" || lowerValue === "0" || lowerValue === "")
            return false;
        }
        return Boolean(value);
      };

      return normalizeBoolean(oldValue.raw) !== normalizeBoolean(newValue.raw);
    }
    case "NUMBER":
      return Number(oldValue.raw) !== Number(newValue.raw);
    default:
      // For text and other types, do deep comparison
      return JSON.stringify(oldValue) !== JSON.stringify(newValue);
  }
}

/** The custom-field writes an asset save has to make, split by kind. */
export type CustomFieldValueWritePlan = {
  /** Fields with a value and no stored row yet. */
  toCreate: Array<{ customFieldId: string; value: ICustomFieldValueJson }>;
  /** Stored rows whose value differs from the submitted one. */
  toUpdate: Array<{ valueId: string; value: ICustomFieldValueJson }>;
  /** Fields submitted empty that still have a stored row. */
  toRemoveFieldIds: string[];
};

/**
 * Decides which custom-field value rows an asset save must create, update or
 * delete, given the rows already stored for the asset.
 *
 * The edit form submits every custom field, changed or not, and each nested
 * update or delete costs Prisma a lookup query plus the write. So a field is
 * only written when its stored value actually differs (compared in full, not
 * just `raw`), and only deleted when a stored row exists.
 *
 * The schema does not enforce one row per (asset, custom field); the app keeps
 * it to one by creating a row only when none is stored. If duplicates exist,
 * every stored row that differs is updated, so they converge on the submitted
 * value, and clearing the field deletes them all.
 *
 * @param existingValues - The asset's stored value rows
 * @param formValues - The submitted values, keyed by custom field id (`id`);
 *   a falsy `value` means the field was cleared
 * @returns The writes to make, each list possibly empty
 */
export function planCustomFieldValueWrites(
  existingValues: Array<{
    id: string;
    customFieldId: string;
    value: unknown;
  }>,
  formValues: Array<{ id: string; value: ICustomFieldValueJson | null }>
): CustomFieldValueWritePlan {
  const existingByFieldId = new Map<
    string,
    Array<(typeof existingValues)[number]>
  >();
  for (const row of existingValues) {
    const rows = existingByFieldId.get(row.customFieldId) ?? [];
    rows.push(row);
    existingByFieldId.set(row.customFieldId, rows);
  }
  const plan: CustomFieldValueWritePlan = {
    toCreate: [],
    toUpdate: [],
    toRemoveFieldIds: [],
  };

  for (const { id: customFieldId, value } of formValues) {
    const existing = existingByFieldId.get(customFieldId) ?? [];
    if (!value) {
      if (existing.length > 0) plan.toRemoveFieldIds.push(customFieldId);
    } else if (existing.length === 0) {
      plan.toCreate.push({ customFieldId, value });
    } else {
      for (const row of existing) {
        if (!_.isEqual(row.value, value)) {
          plan.toUpdate.push({ valueId: row.id, value });
        }
      }
    }
  }

  return plan;
}

/**
 * Performs a quick scan to detect potential changes in custom field values.
 * This is an optimization function that uses basic comparison to avoid expensive
 * operations when no changes are detected.
 *
 * @param existingValues - Array of current custom field values with metadata
 * @param formValues - Array of new custom field values from form submission
 * @returns Array of field IDs that potentially have changes
 *
 * @example
 * const potentialChanges = detectPotentialChanges(
 *   [{ id: "1", customFieldId: "field1", value: { raw: "old" } }],
 *   [{ id: "field1", value: { raw: "new" } }]
 * )
 * // Returns: [{ fieldId: "field1", hasChange: true }]
 */
export function detectPotentialChanges(
  existingValues: Array<{
    id: string;
    customFieldId: string;
    value: ICustomFieldValueJson | null;
  }>,
  formValues: Array<{
    id: string;
    value: ICustomFieldValueJson | null;
  }>
): Array<{ fieldId: string; hasChange: boolean }> {
  const changes: Array<{ fieldId: string; hasChange: boolean }> = [];

  for (const formField of formValues) {
    const existingValue = existingValues.find(
      (cf) => cf.customFieldId === formField.id
    );

    // Quick check for potential changes
    let hasChange = false;

    if (!existingValue && formField.value) {
      // First time setting a value
      hasChange = true;
    } else if (existingValue && !formField.value) {
      // Removing a value
      hasChange = true;
    } else if (existingValue && formField.value) {
      // Basic comparison - if this suggests change, we'll do detailed comparison later
      const oldRaw = existingValue.value?.raw;
      const newRaw = formField.value?.raw;
      hasChange = oldRaw !== newRaw;
    }

    if (hasChange) {
      changes.push({ fieldId: formField.id, hasChange });
    }
  }

  return changes;
}

export interface CustomFieldChangeInfo {
  customFieldName: string;
  previousValue: string | null;
  newValue: string | null;
  isFirstTimeSet: boolean;
}

/**
 * Detects and analyzes changes in custom field values, returning detailed change information.
 * This function performs robust comparison using type-specific logic and formats values
 * for display using the same logic as the UI.
 *
 * @param existingValues - Current custom field values with field metadata
 * @param formValues - New custom field values from form submission
 * @param customFields - Custom field definitions for type information
 * @returns Array of change information objects with formatted display values
 *
 * @example
 * const changes = detectCustomFieldChanges(
 *   [{
 *     id: "1",
 *     customFieldId: "field1",
 *     value: { raw: "old" },
 *     customField: { id: "field1", name: "Status", type: "TEXT" }
 *   }],
 *   [{ id: "field1", value: { raw: "new" } }],
 *   [{ id: "field1", name: "Status", type: "TEXT" }]
 * )
 * // Returns: [{
 * //   customFieldName: "Status",
 * //   previousValue: "old",
 * //   newValue: "new",
 * //   isFirstTimeSet: false
 * // }]
 */
export function detectCustomFieldChanges(
  existingValues: Array<{
    id: string;
    customFieldId: string;
    value: ICustomFieldValueJson | null;
    customField: { id: string; name: string; type: CustomFieldType };
  }>,
  formValues: Array<{
    id: string;
    value: ICustomFieldValueJson | null;
  }>,
  customFields: Array<{
    id: string;
    name: string;
    type: CustomFieldType;
  }>
): CustomFieldChangeInfo[] {
  const changes: CustomFieldChangeInfo[] = [];

  // Create lookup map for performance
  const customFieldLookup = new Map(customFields.map((cf) => [cf.id, cf]));

  for (const formField of formValues) {
    const customField = customFieldLookup.get(formField.id);
    if (!customField) continue;

    const existingValue = existingValues.find(
      (cf) => cf.customFieldId === formField.id
    );

    // Format values for display using the same function as the UI
    const formatValue = (value: any) => {
      if (!value) return null;
      try {
        const displayValue = getCustomFieldDisplayValue(value);

        // Handle different return types from getCustomFieldDisplayValue
        if (typeof displayValue === "string") {
          return displayValue;
        } else if (displayValue && typeof displayValue === "object") {
          // For React nodes (multi-line text), use raw value
          return String(value.raw || "");
        }

        return String(displayValue);
      } catch {
        return String(value.raw || value);
      }
    };

    const newValueDisplay = formField.value
      ? formatValue(formField.value)
      : null;
    const oldValueDisplay = existingValue?.value
      ? formatValue(existingValue.value)
      : null;

    // Determine if this is a change worth noting using robust comparison
    let shouldCreateNote = false;
    let isFirstTimeSet = false;

    if (!existingValue && newValueDisplay) {
      // First time setting a value
      shouldCreateNote = true;
      isFirstTimeSet = true;
    } else if (existingValue && !newValueDisplay) {
      // Removing a value
      shouldCreateNote = true;
    } else if (existingValue && newValueDisplay) {
      // Use robust comparison
      shouldCreateNote = compareCustomFieldValues(
        existingValue.value,
        formField.value,
        customField.type
      );
    }

    if (shouldCreateNote) {
      changes.push({
        customFieldName: customField.name,
        previousValue: oldValueDisplay ? String(oldValueDisplay) : null,
        newValue: newValueDisplay ? String(newValueDisplay) : null,
        isFirstTimeSet,
      });
    }
  }

  return changes;
}

/**
 * Builds the per-asset system-note text for a location change cascaded from a
 * parent kit assignment / removal. Delegates the base phrasing (including the
 * QUANTITY_TRACKED unit count, when the qty fields are supplied) to
 * {@link getLocationUpdateNoteContent}, then appends the kit-cascade suffix.
 *
 * @param quantity - The affected per-row `AssetLocation.quantity` (= the
 *   `AssetKit.quantity` the kit's cascade wrote into the pivot row), NOT
 *   `Asset.quantity`
 * @see {@link getLocationUpdateNoteContent} for the base-phrase parameters.
 */
export function getKitLocationUpdateNoteContent({
  currentLocation,
  newLocation,
  userId,
  firstName,
  lastName,
  isRemoving,
  type,
  unitOfMeasure,
  quantity,
}: {
  currentLocation?: Pick<Location, "id" | "name"> | null;
  newLocation?: Pick<Location, "id" | "name"> | null;
  userId: string;
  firstName: string;
  lastName: string;
  isRemoving?: boolean;
  /** Asset type — only QUANTITY_TRACKED triggers the unit-count phrasing. */
  type?: AssetType;
  /** Unit label for the count (e.g. "boxes"); defaults to "units". */
  unitOfMeasure?: string | null;
  /** The affected `AssetLocation.quantity`, NOT `Asset.quantity`. */
  quantity?: number | null;
}) {
  const baseMessage = getLocationUpdateNoteContent({
    currentLocation,
    newLocation,
    userId,
    firstName,
    lastName,
    isRemoving,
    type,
    unitOfMeasure,
    quantity,
  });

  if (isRemoving) {
    return `${baseMessage.replace(/\.$/, "")} via parent kit removal.`;
  } else {
    return `${baseMessage.replace(/\.$/, "")} via parent kit assignment.`;
  }
}

export const CurrentSearchParamsSchema = z.object({
  currentSearchParams: z.string().optional().nullable(),
});

// Defined in `./types` so `query.server.ts` can share it without an import
// cycle (this module already imports from there); re-exported for callers.
export type { ArchivedFilter } from "./types";

/**
 * Reads the `archived` view dimension from URL search params. Defaults to
 * `active` so every list hides archived assets unless explicitly asked.
 *
 * @param searchParams - The request's search params.
 * @returns The resolved {@link ArchivedFilter}.
 */
export function getArchivedFilterFromParams(
  searchParams: URLSearchParams
): ArchivedFilter {
  const value = searchParams.get("archived");
  if (value === "archived" || value === "all") {
    return value;
  }
  return "active";
}

/**
 * Adds one filter group to a Prisma asset `where` clause with AND semantics.
 * Mutates the passed `where`.
 *
 * Every list filter (search, category, tag, location, custodian) is one group.
 * The options inside a group combine with OR ("untagged" or tag X), and groups
 * combine with AND, so adding a filter can only narrow the list. Writing a
 * group to the shared `where.OR` instead would merge its options with every
 * other group's, and a tag would then widen a search rather than narrow it.
 *
 * @param where - The Prisma asset where clause to narrow.
 * @param clause - The filter group to require.
 */
export function andAssetWhere(
  where: Prisma.AssetWhereInput,
  clause: Prisma.AssetWhereInput
): void {
  where.AND = [
    ...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
    clause,
  ];
}

/**
 * Applies an {@link ArchivedFilter} to a Prisma asset `where` clause.
 * Mutates and returns the passed `where` for chaining.
 *
 * @param where - The Prisma asset where clause to narrow.
 * @param archivedFilter - The resolved view dimension.
 */
export function applyArchivedFilter(
  where: Prisma.AssetWhereInput,
  archivedFilter: ArchivedFilter
): Prisma.AssetWhereInput {
  if (archivedFilter === "active") {
    where.archivedAt = null;
  } else if (archivedFilter === "archived") {
    where.archivedAt = { not: null };
  }
  // "all" → leave the archived dimension unconstrained.
  return where;
}

/**
 * Which custodian ids a caller may filter a "select all" query by.
 *
 * `"all"` means the caller has already been proven allowed to see everyone's
 * custody — either by `canSeeAllCustody`, or because the surface is reachable
 * only with a permission that restricted roles do not hold. Anything else is a
 * concrete allow-list, normally from `scopeCustodianFilterIds`.
 *
 * @see {@link file://./../team-member/service.server.ts} — `scopeCustodianFilterIds`
 */
export type AllowedCustodianFilterIds = string[] | "all";

/**
 * Applies a custodian allow-list to ids taken from the query string.
 *
 * `"all"` passes them through. Otherwise only ids on the list survive, and a
 * request that asked ONLY for others collapses to a single unmatchable id.
 *
 * `getAssetsWhereInput` also AND-s a predicate nothing satisfies when it sees
 * that id, so the refusal holds regardless of how the custodian group is
 * built (see the note at that call site). Dropping the filter
 * instead of refusing it would widen the query to every row, which is the
 * opposite of what a refusal should do.
 */
export function applyCustodianAllowList(
  requestedIds: string[],
  allowedTeamMemberIds: AllowedCustodianFilterIds
): string[] {
  /**
   * A blank value is not a selection. `?teamMember=` arrives as `[""]`, from a
   * cleared filter or a stale link, and it has to fall through to "no filter":
   * carried forward it becomes an unmatchable id and answers "nothing found"
   * where the caller asked for no restriction at all. Dropping it before the
   * count below also keeps it out of the refusal branch, since asking for nobody
   * is not asking after someone else's custody.
   */
  const requested = requestedIds.filter((id) => id.trim() !== "");

  if (allowedTeamMemberIds === "all") {
    return requested;
  }

  const allowed = new Set(allowedTeamMemberIds);
  const kept = requested.filter((id) => allowed.has(id));

  return requested.length > 0 && kept.length === 0
    ? [CUSTODY_FILTER_REFUSED]
    : kept;
}

/**
 * Low-stock fragment for the simple list: QUANTITY_TRACKED assets whose TOTAL
 * quantity is at or below their minimum.
 *
 * Deliberately not the advanced index's `lowStockOnly` rule, which compares
 * Free now (total minus custody, kits and units out) and needs the SQL pool
 * aggregate this Prisma query cannot express. The two lists can therefore
 * disagree on an asset with units held or out; the low-stock email follows
 * the advanced rule. A function, not a constant, because the field reference
 * comes from the live client.
 */
export function buildLowStockWhere(): Prisma.AssetWhereInput {
  return {
    type: "QUANTITY_TRACKED",
    minQuantity: { not: null },
    quantity: { lte: db.asset.fields.minQuantity },
  };
}

/**
 * Prisma `where` clause for "select all" on a location's assets tab, built
 * from a serialized list query string (search by title, status, category,
 * tag, location, custodian), always scoped to the organization.
 *
 * Lists served by `getAssets` (the asset index and the kit, location and
 * booking pickers) do not use this: their select-all runs the list's own query
 * through `getAssetListWhereForSelectAll` in `list-where.server.ts`.
 *
 * @returns The clause; just `{ organizationId }` when there is no query string
 */
export function getAssetsWhereInput({
  organizationId,
  currentSearchParams,
  allowedTeamMemberIds,
  locationIdsOverride,
  honorArchivedView = false,
}: {
  organizationId: Asset["organizationId"];
  currentSearchParams?: string | null;
  /**
   * Location ids the clause matches, in place of the `location` values in
   * `currentSearchParams`. Omitted, the URL's own values are matched exactly.
   *
   * For surfaces whose visible list widens the ticked locations (to include
   * their child locations): pass the same resolved set the list used, so
   * "select all" acts on exactly the rows the user was shown.
   *
   * @see {@link file://./../location/child-locations-filter.server.ts}
   */
  locationIdsOverride?: string[];
  /**
   * Required, with no default, so every call site states an answer.
   *
   * `?teamMember=` rides in on `currentSearchParams`, which is raw request
   * input. A "select all" caller who may not see all custody could otherwise
   * filter by a colleague's id and read back exactly which rows that person
   * holds — verified live against `/api/assets/get-assets-for-bulk-qr-download`,
   * which a BASE user can reach with `qr: read`.
   */
  allowedTeamMemberIds: AllowedCustodianFilterIds;
  /**
   * Apply the `?archived=` view (issue #382). Off by default: the param is raw
   * URL input, so a "select all" caller gets active assets unless it opts in
   * for a member allowed to see archived ones. See
   * `resolveAssetIdsForBulkOperation`.
   */
  honorArchivedView?: boolean;
}) {
  const where: Prisma.AssetWhereInput = { organizationId };

  if (!currentSearchParams) {
    // No params at all means the default "active" view — hide archived assets.
    applyArchivedFilter(where, "active");
    return where;
  }

  const searchParams = new URLSearchParams(currentSearchParams);
  const paramsValues = getParamsValues(searchParams);

  // Active/Archived/All dimension: active unless the caller opted in.
  applyArchivedFilter(
    where,
    honorArchivedView ? getArchivedFilterFromParams(searchParams) : "active"
  );

  const { categoriesIds, tagsIds, search } = paramsValues;
  const locationIds = locationIdsOverride ?? paramsValues.locationIds;

  const teamMemberIds = applyCustodianAllowList(
    paramsValues.teamMemberIds ?? [],
    allowedTeamMemberIds
  );

  /**
   * Only a status filter value narrows the list. Anything else (`ALL`, or
   * advanced-mode syntax such as `is:AVAILABLE` carried in a stale URL) is
   * ignored: Prisma rejects an unknown enum value and the request would fail.
   */
  const status = parseAssetStatusFilterValue(searchParams.get("status"));

  if (searchParams.get("lowStockOnly") === "true") {
    andAssetWhere(where, buildLowStockWhere());
  }

  if (search) {
    where.title = {
      contains: search.toLowerCase().trim(),
      mode: "insensitive",
    };
  }

  if (status) {
    // why: qty-tracked rows whose row-level status flipped to
    // IN_CUSTODY/CHECKED_OUT can still have available units, so the AVAILABLE
    // filter must include them; it also leaves out out-of-service assets, and
    // OUT_OF_SERVICE is not a status, so neither may reach `where.status`.
    if (status === "AVAILABLE" || status === OUT_OF_SERVICE_STATUS_FILTER) {
      // Fragment shared with getAssets and the mobile assets endpoint. See
      // buildAssetStatusWhere for the rationale.
      andAssetWhere(where, buildAssetStatusWhere(status));
    } else {
      where.status = status;
    }
  }

  if (categoriesIds && categoriesIds.length > 0) {
    if (categoriesIds.includes("uncategorized")) {
      andAssetWhere(where, {
        OR: [{ categoryId: { in: categoriesIds } }, { categoryId: null }],
      });
    } else {
      where.categoryId = {
        in: categoriesIds,
      };
    }
  }

  if (tagsIds && tagsIds.length > 0) {
    if (tagsIds.includes("untagged")) {
      andAssetWhere(where, {
        OR: [
          { tags: { some: { id: { in: tagsIds } } } },
          { tags: { none: {} } },
        ],
      });
    } else {
      where.tags = {
        some: {
          id: {
            in: tagsIds,
          },
        },
      };
    }
  }

  if (locationIds && locationIds.length > 0) {
    if (locationIds.includes("without-location")) {
      // "in these locations" → at least one pivot row matches; "without
      // location" → no pivot rows at all.
      andAssetWhere(where, {
        OR: [
          { assetLocations: { some: { locationId: { in: locationIds } } } },
          { assetLocations: { none: {} } },
        ],
      });
    } else {
      where.assetLocations = {
        some: { locationId: { in: locationIds } },
      };
    }
  }

  if (teamMemberIds && teamMemberIds.length) {
    andAssetWhere(where, {
      OR: [
        {
          custody: { some: { teamMemberId: { in: teamMemberIds } } },
        },
        {
          custody: {
            some: { custodian: { userId: { in: teamMemberIds } } },
          },
        },
        // A booking custodian holds the asset only while the booking is out,
        // the same rule the lists apply.
        {
          bookingAssets: {
            some: {
              booking: {
                custodianTeamMemberId: { in: teamMemberIds },
                status: { in: [BookingStatus.ONGOING, BookingStatus.OVERDUE] },
              },
            },
          },
        },
        {
          bookingAssets: {
            some: {
              booking: {
                custodianUserId: { in: teamMemberIds },
                status: { in: [BookingStatus.ONGOING, BookingStatus.OVERDUE] },
              },
            },
          },
        },
        ...(teamMemberIds.includes("without-custody")
          ? [{ custody: { none: {} } }]
          : []),
      ],
    });

    /**
     * A refused custodian filter matches nothing, whatever else it is
     * combined with. The custodian group above already matches no row for
     * the sentinel id; this predicate keeps the refusal true even if a
     * branch is ever added to that group that does not test the id.
     */
    if (teamMemberIds.includes(CUSTODY_FILTER_REFUSED)) {
      andAssetWhere(where, { id: CUSTODY_FILTER_REFUSED });
    }
  }

  return where;
}

/**
 * Schema for validating advanced filter parameter format
 * Validates the 'operator:value' format and ensures operator is valid
 */
export const advancedFilterFormatSchema = z.string().refine(
  (value) => {
    // Only the first colon separates; the rest belong to the value. Counting
    // fields instead would reject any value containing a colon — legal in
    // Code128, DataMatrix and ExternalQR, and unavoidable in a URL — and
    // `validateAdvancedFilterParams` drops what fails here, so the filter
    // would vanish from the URL rather than merely mismatch.
    const [operator, filterValue] = splitFilterParam(value);
    if (filterValue === undefined) return false;

    return filterOperatorSchema.safeParse(operator).success;
  },
  {
    message: "Filter must be in format 'operator:value' with valid operator",
  }
);

/**
 * Validates if a filter value matches the expected advanced filter format
 * Uses Zod schema for strict type validation
 * @param value - The filter value to validate
 * @returns boolean indicating if the value matches advanced filter format
 */
function isValidAdvancedFilterFormat(value: string): boolean {
  return advancedFilterFormatSchema.safeParse(value).success;
}

/**
 * Validates and sanitizes URL parameters for advanced index mode
 * Removes any parameters that don't match the expected advanced filter format
 * @param searchParams - The URL search parameters to validate
 * @param columns - The configured columns for advanced index
 * @returns Validated and sanitized search parameters
 */
export function validateAdvancedFilterParams(
  searchParams: URLSearchParams,
  columns: Column[]
): URLSearchParams {
  const validatedParams = new URLSearchParams();
  const columnNames = columns.map((col) => col.name);

  // Iterate through all parameters
  searchParams.forEach((value, key) => {
    // Preserve non-filter params (pagination, sorting, etc)
    if (!columnNames.includes(key as any)) {
      validatedParams.append(key, value);
      return;
    }

    // Validate filter format for column parameters
    if (isValidAdvancedFilterFormat(value)) {
      validatedParams.append(key, value);
    }
    // Invalid format - parameter will be dropped
  });

  return validatedParams;
}

export const ASSET_CSV_HEADERS = [
  // Row matcher for the update importer (`/assets/import-update`) — the
  // asset's cuid. The create importer accepts this header (so a re-exported
  // file round-trips) but never reads it: createAssetsFromContentImport
  // always generates a fresh id, so a caller-supplied id can't be used to
  // set/connect/upsert onto another workspace's asset.
  "id",
  "title",
  "description",
  "category",
  "kit",
  "tags",
  "location",
  "custodian",
  "bookable",
  "imageUrl",
  "valuation",
  "qrId",
  "barcode_Code128",
  "barcode_Code39",
  "barcode_DataMatrix",
  "barcode_ExternalQR",
  "barcode_EAN13",
  // AssetModel reference by name (case-insensitive). Resolved /
  // upserted via createAssetModelsIfNotExists during import.
  "assetModel",
  // Quantity-tracked columns. Defaults: type=INDIVIDUAL, quantity=1.
  // For QUANTITY_TRACKED rows, quantity is required (>0) and
  // consumptionType is required. unitOfMeasure is free-form text
  // (sanitised against Markdoc injection in the importer).
  "type",
  "quantity",
  "minQuantity",
  "unitOfMeasure",
  "consumptionType",
];

type AllSelectedValues = {
  selectedTags: string[];
  selectedCategory: string[];
  selectedLocation: string[];
  selectedAssetModel: string[];
};

/**
 * This function returns all the selected values from filters
 *
 * @returns {AllSelectedValues}
 */
export async function getAllSelectedValuesFromFilters(
  filters: string = "",
  columns: Column[],
  organizationId?: string,
  /** Pre-parsed filters — pass these to avoid a redundant parseFiltersWithHierarchy call */
  preParsedFilters?: Filter[]
) {
  const parsedFilters =
    preParsedFilters ??
    (await parseFiltersWithHierarchy(filters, columns, organizationId));
  return parsedFilters.reduce((acc, curr) => {
    /*
     * We only have to take care of string values because most dropdown has string values only.
     * If in future we need any other type of selected values, then we can add them here.
     */
    if (typeof curr.value !== "string") {
      return acc;
    }

    return {
      ...acc,
      [`selected${_.capitalize(curr.name)}`]: curr.value.split(",") ?? [],
    };
  }, {} as AllSelectedValues);
}
