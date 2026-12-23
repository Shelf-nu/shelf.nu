/**
 * Out-of-Service Chip
 *
 * The small red "Out of service" chip drawn beside a status that stays in the
 * status slot (an asset in custody or checked out, a booking-context status),
 * and beside an asset title on rows that show no status at all (audits,
 * reminders). Where the status slot itself says "Out of service", the status
 * badge draws it instead.
 *
 * @see {@link file://./asset-status-badge/asset-status-badge.tsx}
 */
import { ASSET_CHIP_LABELS } from "@shelf/labels";
import { BADGE_COLORS } from "~/utils/badge-colors";
import { Badge } from "../shared/badge";

/**
 * Renders the red "Out of service" chip.
 *
 * @param props.className - Extra classes for the chip
 */
export function OutOfServiceChip({ className }: { className?: string }) {
  return (
    <Badge
      color={BADGE_COLORS.red.bg}
      textColor={BADGE_COLORS.red.text}
      withDot={false}
      className={className}
    >
      {ASSET_CHIP_LABELS.OUT_OF_SERVICE}
    </Badge>
  );
}
