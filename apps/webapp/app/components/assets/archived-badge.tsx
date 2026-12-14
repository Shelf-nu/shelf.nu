/**
 * Archived Badge
 *
 * A small "Archived" chip for an asset that has been archived (soft-removed
 * from default views, reinstatable; issue #382 and `Asset.archivedAt`).
 *
 * {@link AssetStatusBadge} draws it IN PLACE of the status, with no other chip:
 * an archived asset is frozen, so its live status or out-of-service state
 * beside it would only ask the reader to reconcile two signals. Rows that show
 * no status (a returned booking row, audits, reminders) draw it beside the
 * title, where it likewise wins over the out-of-service chip.
 *
 * Used on surfaces where an archived asset still legitimately appears, e.g. the
 * "Archived" index view and historical/completed bookings, so it reads clearly
 * as frozen rather than 404-ing or silently vanishing.
 *
 * @see {@link file://./asset-status-badge/asset-status-badge.tsx}
 */

import { ArchiveIcon } from "lucide-react";
import { BADGE_COLORS } from "~/utils/badge-colors";
import { Badge } from "../shared/badge";

/**
 * Renders the calm, gray "Archived" chip (icon + label) used as the single
 * status signal for an archived asset.
 *
 * @param props.className - Optional extra classes forwarded to the Badge.
 */
export function ArchivedBadge({ className }: { className?: string }) {
  return (
    <Badge
      color={BADGE_COLORS.gray.bg}
      textColor={BADGE_COLORS.gray.text}
      withDot={false}
      className={className}
    >
      <span className="flex items-center gap-1">
        <ArchiveIcon className="size-3" aria-hidden />
        Archived
      </span>
    </Badge>
  );
}
