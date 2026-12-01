/**
 * Not Bookable Chip
 *
 * The small gray "Not bookable" chip drawn beside a status badge when the
 * owner switched an asset (or a member of a kit) off for bookings. The words
 * carry the fact; the tooltip says why. Callers leave it out where the row
 * already says the same in its own words (the booking pickers), and the asset
 * status badge leaves it out when the asset is out of service, which says
 * more.
 *
 * @see {@link file://../assets/asset-status-badge/asset-status-badge.tsx}
 * @see {@link file://../kits/kit-status-badge.tsx}
 */
import { ASSET_CHIP_LABELS } from "@shelf/labels";
import { BADGE_COLORS } from "~/utils/badge-colors";
import { Badge } from "./badge";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "./tooltip";

/**
 * Renders the "Not bookable" chip with its explanation in a tooltip.
 *
 * @param props.title - The tooltip's explanation
 */
export function UnavailableBadge({ title }: { title: string }) {
  return (
    <TooltipProvider delayDuration={100}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <Badge
              color={BADGE_COLORS.gray.bg}
              textColor={BADGE_COLORS.gray.text}
              withDot={false}
            >
              {ASSET_CHIP_LABELS.NOT_BOOKABLE}
            </Badge>
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <p>{title}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
