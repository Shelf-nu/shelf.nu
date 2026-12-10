/**
 * Kit Status Badge
 *
 * The chip that names a kit's state, plus the pure label/colour mappings behind
 * it. Rendered on the kits index, the kit detail header, the location kit
 * lists, and beside a booking's kit rows, where it sits directly above the
 * member assets' own status badges.
 *
 * A kit has no out-of-service state of its own. When members are out of
 * service the badge adds a red "Has out-of-service asset" chip naming them,
 * and leaves out the "Not bookable" chip, which says less.
 *
 * @see {@link file://./../assets/asset-status-badge/status-labels.ts} the
 *   asset-side pair of the same two mappings
 * @see {@link file://./../../modules/kit/out-of-service-members.ts}
 */

import { KitStatus } from "@prisma/client";
import { ASSET_CHIP_LABELS, KIT_STATUS_LABELS } from "@shelf/labels";
import type { KitOutOfServiceMember } from "~/modules/kit/out-of-service-members";
import { BADGE_COLORS, type BadgeColorScheme } from "~/utils/badge-colors";
import type { ExtendedKitStatus } from "~/utils/booking-assets";
import { reportUnfetchedBadgeData } from "../assets/asset-status-badge/out-of-service-fields";
import { Badge } from "../shared/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../shared/tooltip";
import { UnavailableBadge } from "../shared/unavailable-badge";

/** How many members the chip's tooltip names before "and N more". */
const NAMED_MEMBERS = 5;

/**
 * Maps a kit status — including the booking-derived `PARTIALLY_CHECKED_IN`
 * pseudo-status — to its user-facing label.
 *
 * Every string comes from the shared `@shelf/labels` package, so the companion
 * app's kit badges cannot word a state differently from the website's.
 *
 * @param status The persisted `KitStatus`, or a booking-context pseudo-status
 * @returns Short human-readable label suitable for a badge
 */
export function userFriendlyKitStatus(status: ExtendedKitStatus) {
  switch (status) {
    case KitStatus.IN_CUSTODY:
      return KIT_STATUS_LABELS.IN_CUSTODY;
    case KitStatus.CHECKED_OUT:
      return KIT_STATUS_LABELS.CHECKED_OUT;
    case "PARTIALLY_CHECKED_IN":
      return KIT_STATUS_LABELS.PARTIALLY_CHECKED_IN;
    default:
      return KIT_STATUS_LABELS.AVAILABLE;
  }
}

/**
 * Maps a kit status to its badge colour scheme. Pairs with
 * {@link userFriendlyKitStatus}.
 */
export const kitStatusColorMap = (
  status: ExtendedKitStatus
): BadgeColorScheme => {
  switch (status) {
    case KitStatus.IN_CUSTODY:
      return BADGE_COLORS.blue;
    case "PARTIALLY_CHECKED_IN":
      return BADGE_COLORS.blue;
    case KitStatus.CHECKED_OUT:
      return BADGE_COLORS.violet;
    default:
      // AVAILABLE
      return BADGE_COLORS.green;
  }
};

/**
 * The members a tooltip names: up to {@link NAMED_MEMBERS} titles, then
 * "and N more".
 *
 * @param members - The out-of-service members, at least one
 */
function namedMembers(members: KitOutOfServiceMember[]): string {
  const titles = members.slice(0, NAMED_MEMBERS).map((member) => member.title);
  const more = members.length - titles.length;
  return more > 0 ? `${titles.join(", ")} and ${more} more` : titles.join(", ");
}

/**
 * Renders a kit's status chip, then the red out-of-service chip when members
 * are out of service, or else the "Not bookable" chip when the kit cannot be
 * booked.
 *
 * @param status The kit's status in the surface's context
 * @param availableToBook Whether every asset in the kit is bookable; `false`
 *   adds the "Not bookable" chip. Callers that already say so in words beside
 *   the badge hold it `true`.
 * @param outOfServiceMembers The kit's out-of-service members, archived ones
 *   left out (`outOfServiceKitMembers`); empty when none
 */
export function KitStatusBadge({
  status,
  availableToBook = true,
  outOfServiceMembers,
}: {
  status: ExtendedKitStatus;
  availableToBook: boolean;
  outOfServiceMembers: KitOutOfServiceMember[];
}) {
  // A loosely typed source (the kit calendar) that never projected the list
  // hands `undefined`; that is a missing select, not a kit with none.
  let members = outOfServiceMembers;
  if (!Array.isArray(members)) {
    reportUnfetchedBadgeData(
      "KitStatusBadge got no outOfServiceMembers: the query feeding this badge must select its members through KIT_MEMBER_OUT_OF_SERVICE_SELECT.",
      `kit:${status}`
    );
    members = [];
  }
  const colors = kitStatusColorMap(status);

  return (
    <div className="flex flex-wrap items-center gap-[6px]">
      <Badge color={colors.bg} textColor={colors.text}>
        {userFriendlyKitStatus(status)}
      </Badge>
      {members.length > 0 ? (
        <TooltipProvider delayDuration={100}>
          <Tooltip>
            <TooltipTrigger asChild>
              {/* Focusable so a keyboard user can open the names too. */}
              <span
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- why: the tooltip opens on focus, and the chip never sits inside a link
                tabIndex={0}
                className="inline-flex rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-1"
              >
                <Badge
                  color={BADGE_COLORS.red.bg}
                  textColor={BADGE_COLORS.red.text}
                  withDot={false}
                >
                  {ASSET_CHIP_LABELS.KIT_HAS_OUT_OF_SERVICE_ASSET}
                </Badge>
              </span>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="max-w-72">
              <p>Out of service: {namedMembers(members)}</p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      ) : !availableToBook ? (
        <UnavailableBadge title="This kit is not available for Bookings because some of its assets are marked as unavailable" />
      ) : null}
    </div>
  );
}
