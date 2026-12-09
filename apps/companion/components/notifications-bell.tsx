/**
 * The bell in the Home header: opens the Notifications inbox and shows the
 * unread count of the open workspace, like the web sidebar's Notifications
 * item.
 *
 * The count is read when Home comes into view, when the workspace changes,
 * when the app returns to the foreground, and when a push arrives while the
 * app is open. It is never polled.
 *
 * @see {@link file://../app/(tabs)/notifications.tsx} the inbox
 * @see {@link file://../../webapp/app/routes/api+/mobile+/notifications.unread-count.ts}
 */
import { useCallback, useEffect, useState } from "react";
import { AppState, Text, TouchableOpacity, View } from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import * as Notifications from "expo-notifications";
import { Ionicons } from "@expo/vector-icons";
import { api } from "@/lib/api";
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
  const [count, setCount] = useState(0);

  const refresh = useCallback(async () => {
    if (!orgId) {
      setCount(0);
      return;
    }
    const { data } = await api.unreadNotificationCount(orgId);
    // A failed read keeps the last count rather than showing zero.
    if (data) setCount(data.unreadCount);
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

  const badge = unreadBadgeText(count);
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
