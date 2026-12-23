import type { AuditAssetStatus } from "@prisma/client";
import {
  AUDIT_ASSET_STATUS_LABELS,
  AUDIT_RESULT_LABELS,
  auditAssetStatusLabel,
  type AuditAssetStatusLabel,
} from "@shelf/labels";
import { locatedLineKind } from "./quantity";
import type { AuditRowQuantity } from "./quantity";

/**
 * The overview's list filters (`?auditStatus=`). FOUND lists every expected
 * line located, at any count, as the audits list's Found count does. The
 * overview's statistics split those lines, and each split has its own filter:
 * FULLY_FOUND, COUNTED_SHORT and NOT_COUNTED (see `locatedLineKind`).
 */
export type AuditFilterType =
  | "ALL"
  | "EXPECTED"
  | "FOUND"
  | "FULLY_FOUND"
  | "COUNTED_SHORT"
  | "NOT_COUNTED"
  | "MISSING"
  | "UNEXPECTED";

/** Every {@link AuditFilterType}, for validating `?auditStatus=`. */
export const AUDIT_FILTER_TYPES: [AuditFilterType, ...AuditFilterType[]] = [
  "ALL",
  "EXPECTED",
  "FOUND",
  "FULLY_FOUND",
  "COUNTED_SHORT",
  "NOT_COUNTED",
  "MISSING",
  "UNEXPECTED",
];

/**
 * The overview's status filter options, URL value to the words the user
 * reads, in the order of the statistics cards. Every card's filter is here,
 * so the control always names the list on screen. FOUND, every located line
 * at any count, reads "Found (any count)" beside the fully found "Found".
 *
 * MISSING is completion-aware, as its card is: an expected asset is only
 * missing once the audit is completed. Keys stay the enum names so existing
 * filtered links keep working.
 *
 * An audit without quantity-tracked assets has nothing to count short, so
 * Found is every located line: it offers a plain "Found" (FOUND) and leaves
 * out the split's filters, except one a link already applies, so the control
 * still names the list on screen. A link to the fully found list (FULLY_FOUND)
 * keeps that option, which then is the only "Found" (plain FOUND is left out,
 * so "Found" shows once and stays selected).
 *
 * @param isAuditCompleted - whether the audit is completed
 * @param options.hasQuantities - the audit holds quantity-tracked rows (its
 *   result has units)
 * @param options.currentFilter - the filter applied now (`?auditStatus=`)
 */
export function auditStatusFilterOptions(
  isAuditCompleted: boolean,
  {
    hasQuantities = true,
    currentFilter = null,
  }: { hasQuantities?: boolean; currentFilter?: string | null } = {}
): Partial<Record<Exclude<AuditFilterType, "ALL">, string>> {
  const all: Record<Exclude<AuditFilterType, "ALL">, string> = {
    EXPECTED: "Expected",
    FULLY_FOUND: AUDIT_ASSET_STATUS_LABELS.FOUND,
    COUNTED_SHORT: AUDIT_RESULT_LABELS.countedShort,
    NOT_COUNTED: AUDIT_RESULT_LABELS.notCounted,
    FOUND: `${AUDIT_ASSET_STATUS_LABELS.FOUND} (any count)`,
    MISSING: auditAssetStatusLabel("PENDING", isAuditCompleted),
    UNEXPECTED: AUDIT_ASSET_STATUS_LABELS.UNEXPECTED,
  };
  if (hasQuantities) return all;
  const options: Partial<Record<Exclude<AuditFilterType, "ALL">, string>> = {
    ...all,
    FOUND: AUDIT_ASSET_STATUS_LABELS.FOUND,
  };
  for (const split of QUANTITY_SPLIT_FILTERS) {
    if (split !== currentFilter) delete options[split];
  }
  if (currentFilter === "FULLY_FOUND") delete options.FOUND;
  return options;
}

/**
 * The filters that only split a quantity-tracked line (and the fully found
 * one, which equals Found without quantities).
 */
const QUANTITY_SPLIT_FILTERS = [
  "FULLY_FOUND",
  "COUNTED_SHORT",
  "NOT_COUNTED",
] as const;

interface EmptyStateContent {
  title: string;
  text: string;
}

interface AuditFilterMetadata {
  label: string;
  emptyState: EmptyStateContent;
}

const FILTER_METADATA: Record<AuditFilterType, AuditFilterMetadata> = {
  ALL: {
    label: "All Assets",
    emptyState: {
      title: "No assets",
      text: "This audit has no assets.",
    },
  },
  EXPECTED: {
    label: "Expected Assets",
    emptyState: {
      title: "No expected assets",
      text: "This audit has no assets assigned to it.",
    },
  },
  FOUND: {
    label: "Found Assets (any count)",
    emptyState: {
      title: "No found assets",
      text: "No assets have been scanned yet. Start scanning to see found assets here.",
    },
  },
  FULLY_FOUND: {
    label: "Found Assets",
    emptyState: {
      title: "No assets found in full",
      text: "No expected asset has been found with every unit counted yet.",
    },
  },
  COUNTED_SHORT: {
    label: `${AUDIT_RESULT_LABELS.countedShort} Assets`,
    emptyState: {
      title: "Nothing counted short",
      text: "No located asset was counted below what was expected.",
    },
  },
  NOT_COUNTED: {
    label: `${AUDIT_RESULT_LABELS.notCounted} Assets`,
    emptyState: {
      title: "Nothing left to count",
      text: "Every located quantity-tracked asset has a count.",
    },
  },
  MISSING: {
    label: `${AUDIT_ASSET_STATUS_LABELS.MISSING} Assets`,
    emptyState: {
      title: "No missing assets",
      text: "All expected assets have been found. Great job!",
    },
  },
  UNEXPECTED: {
    label: "Unexpected Assets",
    emptyState: {
      title: "No unexpected assets",
      text: "No unexpected assets were scanned during this audit.",
    },
  },
};

/**
 * Get filter metadata (label and empty state) for a given audit filter type.
 * Falls back to ALL metadata if invalid filter type is provided.
 *
 * @param filterType - `?auditStatus=`
 * @param isAuditCompleted - whether the audit is completed
 * @param hasQuantities - the audit holds quantity-tracked rows; without them
 *   FOUND is plain "Found Assets", every located line being found in full
 */
export function getAuditFilterMetadata(
  filterType: string | null,
  isAuditCompleted: boolean = false,
  hasQuantities: boolean = true
): AuditFilterMetadata {
  // If no filter is provided, default to "ALL" (show all assets)
  const normalizedFilter = (filterType || "ALL") as AuditFilterType;
  const metadata = FILTER_METADATA[normalizedFilter] || FILTER_METADATA.ALL;

  // Without quantities every located line is found in full: FOUND and
  // FULLY_FOUND are the same list, named and emptied as plain Found.
  if (normalizedFilter === "FOUND" && !hasQuantities) {
    return { ...metadata, label: FILTER_METADATA.FULLY_FOUND.label };
  }
  if (normalizedFilter === "FULLY_FOUND" && !hasQuantities) {
    return { ...metadata, emptyState: FILTER_METADATA.FOUND.emptyState };
  }

  // why: the MISSING filter is reached by clicking the statistics tile, and
  // that tile reads "Not scanned" until the audit is completed. Leaving this
  // heading as "Missing Assets" would contradict the control the user just
  // clicked, and would re-assert the very claim this rule removes: nothing is
  // missing until the audit closes. The URL key stays MISSING so existing
  // links keep working.
  if (normalizedFilter === "MISSING" && !isAuditCompleted) {
    return {
      label: `${AUDIT_ASSET_STATUS_LABELS.PENDING} Assets`,
      emptyState: {
        title: "Nothing left to scan",
        text: "Every expected asset has been found. Great job!",
      },
    };
  }

  return metadata;
}

/**
 * Per-asset audit status label, with the words owned by `@shelf/labels`: the
 * row's status, or for an expected pool located short of its count or without
 * one, the result split the audit's statistics use.
 */
export type AuditStatusLabel =
  | AuditAssetStatusLabel
  | (typeof AUDIT_RESULT_LABELS)[keyof typeof AUDIT_RESULT_LABELS];

/**
 * Determine the audit status label for an asset based on its audit data.
 * Used to display status badges in the "ALL" filter view.
 *
 * The label changes based on audit completion state:
 * - Active/Pending audit: expected assets show "Not scanned" or "Found"
 * - Completed audit: expected assets that weren't scanned show "Missing"
 *
 * @param auditData - The asset's audit status data
 * @param isAuditCompleted - Whether the audit has been completed (default: false)
 */
export function getAuditStatusLabel(
  auditData:
    | ({
        expected: boolean;
        auditStatus: AuditAssetStatus;
      } & Partial<AuditRowQuantity>)
    | null,
  isAuditCompleted: boolean = false
): AuditStatusLabel {
  if (!auditData) return auditAssetStatusLabel("PENDING", isAuditCompleted);

  // An expected asset that was scanned reads as the statistics split it
  // (`locatedLineKind`): a pool counted below what was expected is counted
  // short, one without a count is not counted, anything else is found.
  if (auditData.expected && auditData.auditStatus === "FOUND") {
    const kind = locatedLineKind({
      expectedQuantity: auditData.expectedQuantity,
      foundQuantity: auditData.foundQuantity,
    });
    if (kind === "countedShort") return AUDIT_RESULT_LABELS.countedShort;
    if (kind === "notCounted") return AUDIT_RESULT_LABELS.notCounted;
    return AUDIT_ASSET_STATUS_LABELS.FOUND;
  }

  // Missing: Expected asset that wasn't scanned (always shows as Missing)
  if (auditData.expected && auditData.auditStatus === "MISSING") {
    return AUDIT_ASSET_STATUS_LABELS.MISSING;
  }

  // Unexpected: Asset that was scanned but not expected
  if (!auditData.expected && auditData.auditStatus === "UNEXPECTED") {
    return AUDIT_ASSET_STATUS_LABELS.UNEXPECTED;
  }

  // Expected assets with PENDING status:
  // - On a completed audit: "Missing" (they were never scanned)
  // - While the audit is open: "Not scanned" (still waiting to be reached)
  if (auditData.expected && auditData.auditStatus === "PENDING") {
    return auditAssetStatusLabel("PENDING", isAuditCompleted);
  }

  // Default fallback
  return auditAssetStatusLabel("PENDING", isAuditCompleted);
}
