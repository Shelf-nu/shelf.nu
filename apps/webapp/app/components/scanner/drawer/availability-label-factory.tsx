import type { ReactNode, FC } from "react";
import { ASSET_DISPLAY_STATE_LABELS } from "@shelf/labels";
import { AvailabilityBadge } from "~/components/booking/availability-label";

/**
 * Configuration type for a single availability label
 */
export type AvailabilityLabelConfig = {
  /** Condition to determine if this label should be shown */
  condition: boolean;
  /** Text to display on the badge */
  badgeText: string;
  /** Title for the tooltip */
  tooltipTitle: string;
  /** Content of the tooltip */
  tooltipContent: ReactNode;
  /** Optional priority for sorting (higher numbers appear first) */
  priority?: number;
  /** Class name to be pased to the availability label */
  className?: string;
};

/**
 * Creates a set of availability labels based on the provided configurations
 * @param configs - Array of label configurations
 * @param options - Optional settings for how labels are displayed
 * @returns A tuple with [hasLabels, LabelsComponent]
 */
export function createAvailabilityLabels(
  configs: AvailabilityLabelConfig[],
  options: {
    /** Maximum number of labels to show (default: show all) */
    maxLabels?: number;
    /** Sort labels by priority (default: true) */
    sortByPriority?: boolean;
  } = {}
): [boolean, FC] {
  const { maxLabels, sortByPriority = true } = options;

  // Filter the active labels based on conditions
  let activeLabels = configs.filter((config) => config.condition);

  // Sort by priority if enabled (higher numbers come first)
  if (sortByPriority) {
    activeLabels = activeLabels.sort(
      (a, b) => (b.priority || 0) - (a.priority || 0)
    );
  }

  // Limit the number of labels if maxLabels is set
  if (maxLabels !== undefined && activeLabels.length > maxLabels) {
    activeLabels = activeLabels.slice(0, maxLabels);
  }

  const hasLabels = activeLabels.length > 0;

  // Create the component that will render the labels
  const AvailabilityLabels: FC = () => {
    if (!hasLabels) return null;

    return (
      <div className="flex flex-wrap gap-1">
        {activeLabels.map((label) => (
          // `badgeText` is the user-facing label and is unique across the
          // preset configurations defined below (e.g. "In custody", "Checked
          // out", etc.), so it serves as a stable identity for this badge.
          <AvailabilityBadge
            key={label.badgeText}
            badgeText={label.badgeText}
            tooltipTitle={label.tooltipTitle}
            tooltipContent={label.tooltipContent}
            className={label.className}
          />
        ))}
      </div>
    );
  };

  return [hasLabels, AvailabilityLabels];
}

/**
 * The out-of-service label's tooltip, by what the drawer does with the asset.
 * Nothing new may start on an out-of-service asset; whatever is already
 * running on it may end, and it may still move, be audited, or join a kit
 * that holds nothing running.
 */
const OUT_OF_SERVICE_TOOLTIPS = {
  /** Custody, booking and check-out drawers, which refuse it. */
  refused:
    "Nothing new can start on an out-of-service asset. Remove it from the list to continue.",
  /** Check-in and custody release, which take it back. */
  returning: "This asset is out of service. It can still be returned.",
  /** Location drawers, which move it. */
  moving: "This asset is out of service. It can still be moved.",
  /** The add-to-kit drawer: refused only while the kit is in use. */
  "joining-kit":
    "This asset is out of service. It can join a kit that is not in custody or on an active booking.",
  /** Audits, where it still counts. */
  audit: "This asset is out of service, but it still counts in this audit.",
} as const;

/** What a drawer does with an out-of-service asset; keys the label's tooltip. */
export type OutOfServiceLabelUse = keyof typeof OUT_OF_SERVICE_TOOLTIPS;

/**
 * Predefined label configurations for common asset states
 */
export const assetLabelPresets = {
  /**
   * Archived assets are read-only (issue #382) and still read AVAILABLE, so
   * without this a scanned archived asset looks like any other row. The
   * tooltip tells the operator to remove the row, so use it only where the
   * drawer refuses archived assets; an audit uses {@link archivedInAudit}, and
   * check-in and custody release use {@link archivedReturning}.
   */
  archived: (isArchived: boolean = false): AvailabilityLabelConfig => ({
    condition: isArchived,
    badgeText: "Archived",
    tooltipTitle: "Asset is archived",
    tooltipContent:
      "Archived assets are read-only. Remove it from the list to continue.",
    priority: 120,
  }),

  /**
   * The audit counterpart of {@link archived}. An archived asset still counts
   * in an audit (it is physically somewhere), so the badge only says it is
   * archived and asks for nothing.
   */
  archivedInAudit: (isArchived: boolean = false): AvailabilityLabelConfig => ({
    condition: isArchived,
    badgeText: "Archived",
    tooltipTitle: "Asset is archived",
    tooltipContent:
      "This asset is archived, but it still counts in this audit.",
    priority: 120,
  }),

  /**
   * The counterpart of {@link archived} for drawers that bring an asset back:
   * check-in and custody release. Neither refuses an archived asset, so the
   * badge only says it is archived and asks for nothing.
   */
  archivedReturning: (
    isArchived: boolean = false
  ): AvailabilityLabelConfig => ({
    condition: isArchived,
    badgeText: "Archived",
    tooltipTitle: "Asset is archived",
    tooltipContent: "This asset is archived. It can still be returned.",
    priority: 120,
  }),

  /**
   * An asset that is out of service (and not archived: archived wins, with its
   * own label). The badge is the same everywhere; the tooltip follows what the
   * drawer does with the asset, from {@link OUT_OF_SERVICE_TOOLTIPS}. Use
   * `"refused"` only where the drawer raises the `assets-out-of-service`
   * blocker.
   */
  outOfService: (
    isOutOfService: boolean = false,
    use: OutOfServiceLabelUse = "refused"
  ): AvailabilityLabelConfig => ({
    condition: isOutOfService,
    badgeText: ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE,
    tooltipTitle: "Asset is out of service",
    tooltipContent: OUT_OF_SERVICE_TOOLTIPS[use],
    priority: 115,
  }),

  inCustody: (isInCustody: boolean = false): AvailabilityLabelConfig => ({
    condition: isInCustody,
    badgeText: "In custody",
    tooltipTitle: "Asset is in custody",
    tooltipContent:
      "This asset is already in custody. You need to release it before assigning it again.",
    priority: 100,
  }),

  checkedOut: (isCheckedOut: boolean = false): AvailabilityLabelConfig => ({
    condition: isCheckedOut,
    badgeText: "Checked out",
    tooltipTitle: "Asset is checked out",
    tooltipContent:
      "This asset is already checked out. You need to check it in before assigning it custody.",
    priority: 90,
  }),

  /**
   * "Part of kit" badge. Copy differs by asset type:
   *
   *   - INDIVIDUAL — whole asset is committed to the kit, so it comes
   *     along when the kit is scanned; acting on it alone means taking
   *     it out of the kit first.
   *   - QUANTITY_TRACKED — only a slice (`AssetKit.quantity`) is in
   *     the kit; the rest of the pool is free and the action is
   *     still allowed. The booking + custody drawer blocker is scoped
   *     to INDIVIDUAL only, so this label needs matching copy so the
   *     tooltip doesn't contradict the allowed qty-tracked action.
   */
  partOfKit: (
    isPartOfKit: boolean = false,
    isQuantityTracked: boolean = false
  ): AvailabilityLabelConfig => ({
    condition: isPartOfKit,
    badgeText: "Part of kit",
    tooltipTitle: "Asset is part of a kit",
    tooltipContent: isQuantityTracked
      ? "Part of this asset's quantity is allocated to a kit. The remaining free pool is still available to add individually."
      : "Scan the kit's QR to take the whole kit, or remove the asset from the kit to use it on its own.",
    priority: 80,
  }),

  unavailable: (isUnavailable: boolean = false): AvailabilityLabelConfig => ({
    condition: isUnavailable,
    badgeText: "Unavailable",
    tooltipTitle: "Asset is unavailable",
    tooltipContent: "This asset is marked as unavailable and cannot be used.",
    priority: 110,
  }),

  alreadyInBooking: (
    isInBooking: boolean = false
  ): AvailabilityLabelConfig => ({
    condition: isInBooking,
    badgeText: "Already in booking",
    tooltipTitle: "Asset is already in this booking",
    tooltipContent: "This asset is already added to the current booking.",
    priority: 70,
  }),
};

/**
 * Predefined label configurations for common kit states
 */
export const kitLabelPresets = {
  inCustody: (isInCustody: boolean = false): AvailabilityLabelConfig => ({
    condition: isInCustody,
    badgeText: "In custody",
    tooltipTitle: "Kit is in custody",
    tooltipContent:
      "This kit is already in custody. You need to release it before assigning it again.",
    priority: 100,
  }),

  checkedOut: (isCheckedOut: boolean = false): AvailabilityLabelConfig => ({
    condition: isCheckedOut,
    badgeText: "Checked out",
    tooltipTitle: "Kit is checked out",
    tooltipContent:
      "This kit is already checked out. You need to check it in before assigning it custody.",
    priority: 90,
  }),

  hasAssetsInCustody: (
    hasInCustody: boolean = false
  ): AvailabilityLabelConfig => ({
    condition: hasInCustody,
    badgeText: "Contains assets in custody",
    tooltipTitle: "Kit contains assets in custody",
    tooltipContent:
      "Some assets in this kit are already in custody. Release them first before assigning the kit.",
    priority: 85,
  }),

  /**
   * A kit with an out-of-service member, named. The kit goes whole, so the
   * drawers that put a kit into custody, on a booking or out on one refuse it
   * (`kits-with-out-of-service-assets`); use it only there.
   */
  containsOutOfServiceAssets: (
    memberTitles: string[] = []
  ): AvailabilityLabelConfig => ({
    condition: memberTitles.length > 0,
    badgeText: "Contains out-of-service assets",
    tooltipTitle: "Kit holds an out-of-service asset",
    tooltipContent: `${memberTitles.map((title) => `"${title}"`).join(", ")} ${
      memberTitles.length === 1 ? "is" : "are"
    } out of service. The kit goes whole, so remove it from the list to continue.`,
    priority: 115,
  }),

  containsUnavailableAssets: (
    hasUnavailable: boolean = false
  ): AvailabilityLabelConfig => ({
    condition: hasUnavailable,
    badgeText: "Contains unavailable assets",
    tooltipTitle: "Kit contains unavailable assets",
    tooltipContent:
      "Some assets in this kit are marked as unavailable. Address this before proceeding.",
    priority: 110,
  }),
};
