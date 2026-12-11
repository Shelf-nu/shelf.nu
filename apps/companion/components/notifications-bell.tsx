/**
 * The bell in the Home header: opens the Notifications inbox and shows the
 * unread count of the open workspace, like the web sidebar's Notifications
 * item.
 *
 * Hidden on a server without the notification routes
 * (`useMentionsSupport`). The count is read when Home comes into view, when
 * the workspace changes, when the app returns to the foreground, and when a
 * push arrives while the app is open. It is never polled. A count is only
 * shown in the workspace, and kept from the server, it was read for.
 *
 * @see {@link file://../app/(tabs)/notifications.tsx} the inbox
 * @see {@link file://../../webapp/app/routes/api+/mobile+/notifications.unread-count.ts}
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Text, TouchableOpacity, View } from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import * as Notifications from "expo-notifications";
import { Ionicons } from "@expo/vector-icons";
import { useMentionsSupport } from "@/hooks/use-mentions-support";
import { api } from "@/lib/api";
import {
  mentionsSupportFromAnswer,
  rememberMentionsSupport,
} from "@/lib/mentions-support";
import {
  unreadAfterAnswer,
  unreadShown,
  type WorkspaceUnread,
} from "@/lib/notifications-inbox";
import { getActiveServer } from "@/lib/server/active-server";
import { unreadBadgeText } from "@/lib/booking-activity-view";
import { fontSize, hitSlop, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import { useOrg } from "@/lib/org-context";
import { useTheme } from "@/lib/theme-context";

/** The Home header's Notifications button with its unread badge. */
export function NotificationsBell() {
  const router = useRouter();
  const { currentOrg } = useOrg();
  const orgId = currentOrg?.id ?? null;
  const { colors } = useTheme();
  const styles = useStyles();
  const [unread, setUnread] = useState<WorkspaceUnread>(null);
  const support = useMentionsSupport();
  // The workspace open when an answer lands, which can be another than the
  // one it was asked for.
  const openOrgRef = useRef(orgId);
  useEffect(() => {
    openOrgRef.current = orgId;
  }, [orgId]);

  const refresh = useCallback(async () => {
    if (!orgId) return;
    // Read before the request: the answer is about this server, also when
    // another one is active by the time it lands.
    const { baseUrl } = getActiveServer();
    const answer = await api.unreadNotificationCount(orgId);
    rememberMentionsSupport(baseUrl, mentionsSupportFromAnswer(answer));
    if (getActiveServer().baseUrl !== baseUrl) return;
    // A failed read keeps the workspace's last count rather than showing
    // zero; an earlier workspace's answer is dropped.
    setUnread((held) =>
      unreadAfterAnswer(
        held,
        { orgId, count: answer.data ? answer.data.unreadCount : null },
        openOrgRef.current
      )
    );
  }, [orgId]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh])
  );

  useEffect(() => {
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh();
    });
    const received = Notifications.addNotificationReceivedListener(() => {
      void refresh();
    });
    return () => {
      appState.remove();
      received.remove();
    };
  }, [refresh]);

  // A server without the notification routes has no inbox to open.
  if (support === "unsupported") return null;

  const badge = unreadBadgeText(unreadShown(unread, orgId));
  return (
    <TouchableOpacity
      style={styles.button}
      onPress={() => router.push("/(tabs)/notifications")}
      hitSlop={hitSlop.sm}
      accessibilityRole="button"
      accessibilityLabel={
        badge ? `Notifications, ${badge} unread` : "Notifications"
      }
      testID="notifications-bell"
    >
      <Ionicons
        name="notifications-outline"
        size={22}
        color={colors.foreground}
      />
      {badge ? (
        <View style={styles.badge} testID="notifications-bell-count">
          <Text style={styles.badgeText}>{badge}</Text>
        </View>
      ) : null}
    </TouchableOpacity>
  );
}

const useStyles = createStyles((colors) => ({
  button: {
    marginRight: spacing.lg,
    minWidth: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  badge: {
    position: "absolute",
    top: 4,
    right: 2,
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 4,
    backgroundColor: colors.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    fontSize: fontSize.xs,
    fontWeight: "700",
    color: colors.primaryForeground,
  },
}));
