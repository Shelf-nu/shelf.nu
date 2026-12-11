/**
 * The sidebar's Notifications item: a link to the inbox with the unread count
 * of the current workspace.
 *
 * The count is the layout loader's, replaced by a live one when the SSE
 * stream says it changed (see `use-live-notification-count.ts`). Expanded,
 * the count shows as a number next to the title; collapsed to icons, as a dot
 * on the icon.
 *
 * @see {@link file://./../../../routes/_layout+/notifications.tsx}
 */
import { InboxIcon } from "lucide-react";
import { NavLink } from "react-router";
import { useIsRouteActive } from "~/hooks/use-is-route-active";
import {
  NOTIFICATIONS_PAGE_PATH,
  useUnreadNotificationCount,
} from "~/hooks/use-live-notification-count";
import { BADGE_COLORS } from "~/utils/badge-colors";
import { tw } from "~/utils/tw";
import { SidebarMenuButton, SidebarMenuItem } from "./sidebar";

/** Counts above this show as "99+". */
const MAX_SHOWN_COUNT = 99;

/**
 * The count as shown: the number, or "99+" above that.
 *
 * @param count - The unread count
 * @returns The text for the badge
 */
export function formatUnreadCount(count: number): string {
  return count > MAX_SHOWN_COUNT ? `${MAX_SHOWN_COUNT}+` : String(count);
}

/**
 * The Notifications item.
 *
 * @param props.closeIfMobile - Closes the sidebar sheet on phones after a tap
 */
export default function NotificationsNavItem({
  closeIfMobile,
}: {
  closeIfMobile?: () => void;
}) {
  const count = useUnreadNotificationCount();
  const isActive = useIsRouteActive(NOTIFICATIONS_PAGE_PATH);
  const label = count > 0 ? `Notifications, ${count} unread` : "Notifications";

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        tooltip={
          count > 0 ? `Notifications (${count} unread)` : "Notifications"
        }
        onClick={closeIfMobile}
      >
        <NavLink
          to={NOTIFICATIONS_PAGE_PATH}
          aria-label={label}
          className={tw(
            "font-semibold",
            isActive ? "bg-transparent font-bold text-primary" : ""
          )}
        >
          <div className="relative">
            <InboxIcon
              className={tw("size-4 text-gray-600", isActive && "text-primary")}
            />
            {count > 0 ? (
              // Only seen while the sidebar is collapsed to icons.
              <div
                data-testid="notifications-unread-dot"
                className="absolute -right-1 -top-1 hidden size-2 rounded-full bg-primary-500 group-data-[collapsible=icon]:block"
              />
            ) : null}
          </div>
          <span className="flex flex-1 items-center justify-between gap-2">
            <span>Notifications</span>
            {count > 0 ? (
              <span
                data-testid="notifications-unread-count"
                className="rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums"
                style={{
                  backgroundColor: BADGE_COLORS.blue.bg,
                  color: BADGE_COLORS.blue.text,
                }}
              >
                {formatUnreadCount(count)}
              </span>
            ) : null}
          </span>
        </NavLink>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/**
 * A dot for the phone header's menu button while notifications are unread,
 * since the sidebar (and its count) is hidden behind that button there.
 * Place it inside a `relative` wrapper around the button.
 */
export function NotificationsMenuDot() {
  const count = useUnreadNotificationCount();
  if (count <= 0) return null;
  return (
    <span
      data-testid="notifications-menu-dot"
      className="pointer-events-none absolute right-0 top-0 size-2 rounded-full bg-primary-500"
    >
      <span className="sr-only">Unread notifications</span>
    </span>
  );
}
