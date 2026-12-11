/**
 * The Notifications inbox: the signed-in person's notifications in the open
 * workspace, newest first, as the web inbox lists them.
 *
 * Opened from the bell in the Home header. Tapping an unread row marks it
 * read on the server (`intent: "open"`, which answers the booking and the
 * comment from the stored row) and opens that booking's activity at the
 * comment; a read row opens it directly. "Mark all as read" marks every row.
 * A row for a booking the reader can no longer open names none and opens
 * nothing; tapping it marks it read. Older rows load by the cursor the
 * server answers. Each row shows how long ago it arrived, as the web inbox
 * does, with the exact time for screen readers.
 *
 * @see {@link file://../../../webapp/app/routes/api+/mobile+/notifications.ts}
 * @see {@link file://../../lib/booking-activity-view.ts} the row text
 */
import { memo, useCallback, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  RefreshControl,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { useFocusEffect } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { ErrorBoundary } from "@/components/error-boundary";
import { api, type NotificationItem } from "@/lib/api";
import {
  NO_BOOKING_TEXT,
  notificationRowText,
} from "@/lib/booking-activity-view";
import { borderRadius, fontSize, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import { bookingActivityHref } from "@/lib/comment-link";
import { pushIntoTab } from "@/lib/navigation";
import { useOrg } from "@/lib/org-context";
import { useTheme } from "@/lib/theme-context";
import { timeAgo } from "@/lib/time-ago";
import { useDateFormatter } from "@/lib/use-date-formatter";

export default function NotificationsScreen() {
  return (
    <ErrorBoundary screenName="Notifications">
      <NotificationsContent />
    </ErrorBoundary>
  );
}

/** The inbox as loaded so far. */
type Inbox = {
  items: NotificationItem[];
  /** Where the next, older page starts; null once the last page is in. */
  nextCursor: string | null;
  unreadCount: number;
  /** When the newest page was read; mark all only marks rows from before it. */
  listedAt: number;
};

function NotificationsContent() {
  const { currentOrg } = useOrg();
  const orgId = currentOrg?.id ?? null;
  const styles = useStyles();
  const { colors } = useTheme();
  const [inbox, setInbox] = useState<Inbox | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);

  /**
   * Reads one page. Without a cursor, the newest page replaces the list;
   * with one, the next older page is appended.
   */
  const loadPage = useCallback(
    async (cursor: string | null) => {
      if (!orgId) return;
      const { data, error: loadError } = await api.notificationsInbox(
        orgId,
        cursor
      );
      if (!data) {
        setError(loadError ?? "Could not load your notifications.");
        return;
      }
      setError(null);
      setInbox((current) => ({
        items:
          cursor === null || !current
            ? data.items
            : [...current.items, ...data.items],
        nextCursor: data.nextCursor,
        unreadCount: data.unreadCount,
        // Older pages keep the newest page's time: the list began there.
        listedAt:
          cursor === null || !current ? data.listedAt : current.listedAt,
      }));
    },
    [orgId]
  );

  useFocusEffect(
    useCallback(() => {
      void loadPage(null);
    }, [loadPage])
  );

  const refresh = useCallback(async () => {
    setIsRefreshing(true);
    await loadPage(null);
    setIsRefreshing(false);
  }, [loadPage]);

  const loadMore = useCallback(async () => {
    if (!inbox || isLoadingMore || inbox.nextCursor === null) return;
    setIsLoadingMore(true);
    await loadPage(inbox.nextCursor);
    setIsLoadingMore(false);
  }, [inbox, isLoadingMore, loadPage]);

  /** Shows one row as read at once; the server call follows. */
  const showRead = useCallback((id: string) => {
    setInbox((current) =>
      current
        ? {
            ...current,
            items: current.items.map((item) =>
              item.id === id ? { ...item, unread: false } : item
            ),
            unreadCount: Math.max(0, current.unreadCount - 1),
          }
        : current
    );
  }, []);

  const open = useCallback(
    async (item: NotificationItem) => {
      if (!orgId) return;
      if (!item.booking) {
        // A booking the reader can no longer open: the tap only marks the
        // row read, as the web row's own button does.
        if (item.unread) {
          showRead(item.id);
          await api.markNotificationRead(orgId, item.id);
        }
        return;
      }
      let bookingId: string | null = item.booking.id;
      let noteId: string | null = item.booking.noteId;
      if (item.unread) {
        showRead(item.id);
        // The booking and comment to open come from the stored row.
        const { data } = await api.openNotification(orgId, item.id);
        if (data) ({ bookingId, noteId } = data);
      }
      if (!bookingId) return;
      // Opens the activity at the comment, as the web row's link does.
      pushIntoTab("/(tabs)/bookings", bookingActivityHref(bookingId, noteId));
    },
    [orgId, showRead]
  );

  const markAll = useCallback(async () => {
    if (!orgId || !inbox) return;
    const { listedAt } = inbox;
    setInbox((current) =>
      current
        ? {
            ...current,
            items: current.items.map((item) => ({ ...item, unread: false })),
            unreadCount: 0,
          }
        : current
    );
    await api.markAllNotificationsRead(orgId, listedAt);
    await loadPage(null);
  }, [orgId, inbox, loadPage]);

  if (!inbox) {
    return (
      <View style={styles.center}>
        {error ? (
          <>
            <Text style={styles.message}>{error}</Text>
            <TouchableOpacity
              style={styles.retryButton}
              onPress={() => void loadPage(null)}
              accessibilityRole="button"
            >
              <Text style={styles.retryText}>Try again</Text>
            </TouchableOpacity>
          </>
        ) : (
          <ActivityIndicator color={colors.primary} />
        )}
      </View>
    );
  }

  return (
    <FlatList
      style={styles.list}
      contentContainerStyle={styles.listContent}
      data={inbox.items}
      keyExtractor={(item) => item.id}
      onEndReached={loadMore}
      onEndReachedThreshold={0.5}
      refreshControl={
        <RefreshControl refreshing={isRefreshing} onRefresh={refresh} />
      }
      ListHeaderComponent={
        inbox.items.length > 0 ? (
          <View style={styles.header}>
            <Text style={styles.headerText}>
              {inbox.unreadCount > 0
                ? `${inbox.unreadCount} unread`
                : "All caught up"}
            </Text>
            <TouchableOpacity
              onPress={markAll}
              disabled={inbox.unreadCount === 0}
              accessibilityRole="button"
              accessibilityState={{ disabled: inbox.unreadCount === 0 }}
              style={styles.markAll}
              testID="notifications-mark-all"
            >
              <Text
                style={[
                  styles.markAllText,
                  inbox.unreadCount === 0 && styles.markAllDisabled,
                ]}
              >
                Mark all as read
              </Text>
            </TouchableOpacity>
          </View>
        ) : undefined
      }
      ListEmptyComponent={
        <View style={styles.empty}>
          <Text style={styles.emptyTitle}>No notifications yet</Text>
          <Text style={styles.message}>
            When a teammate mentions you in a booking comment, it shows up here.
          </Text>
        </View>
      }
      ListFooterComponent={
        isLoadingMore ? <ActivityIndicator color={colors.primary} /> : undefined
      }
      renderItem={({ item }) => <NotificationRow item={item} onOpen={open} />}
    />
  );
}

/** One inbox row. */
const NotificationRow = memo(function NotificationRow({
  item,
  onOpen,
}: {
  item: NotificationItem;
  onOpen: (item: NotificationItem) => void;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const { formatDateTime } = useDateFormatter();
  const text = notificationRowText(item);

  return (
    <TouchableOpacity
      style={[styles.row, item.unread && styles.rowUnread]}
      onPress={() => onOpen(item)}
      disabled={!item.booking && !item.unread}
      accessibilityRole="button"
      accessibilityLabel={text.sentence}
      accessibilityHint={text.excerpt ?? undefined}
      testID={`notification-row-${item.id}`}
    >
      <View style={styles.dotColumn}>
        {item.unread ? <View style={styles.dot} /> : null}
      </View>
      <View style={styles.rowBody}>
        <Text style={styles.sentence}>
          <Text style={styles.bold}>{text.actor}</Text> mentioned{" "}
          {item.groupName ? (
            <Text style={styles.bold}>{text.target}</Text>
          ) : (
            text.target
          )}{" "}
          on{" "}
          {text.bookingName ? (
            <Text style={styles.bold}>{text.bookingName}</Text>
          ) : (
            <Text style={styles.italic}>{NO_BOOKING_TEXT}</Text>
          )}
        </Text>
        {text.excerpt ? (
          <Text style={styles.excerpt} numberOfLines={2}>
            {text.excerpt}
          </Text>
        ) : null}
        <Text
          style={styles.time}
          accessibilityLabel={formatDateTime(item.createdAt)}
        >
          {timeAgo(item.createdAt)}
        </Text>
      </View>
      {item.booking ? (
        <Ionicons name="chevron-forward" size={16} color={colors.muted} />
      ) : null}
    </TouchableOpacity>
  );
});

const useStyles = createStyles((colors) => ({
  list: { flex: 1, backgroundColor: colors.background },
  listContent: { padding: spacing.lg, gap: spacing.sm },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.xl,
    gap: spacing.md,
    backgroundColor: colors.background,
  },
  message: {
    fontSize: fontSize.base,
    color: colors.muted,
    textAlign: "center",
  },
  retryButton: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderRadius: borderRadius.lg,
    backgroundColor: colors.primary,
    minHeight: 44,
    justifyContent: "center",
  },
  retryText: { color: colors.primaryForeground, fontWeight: "600" },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: spacing.xs,
  },
  headerText: { fontSize: fontSize.sm, color: colors.muted },
  markAll: { minHeight: 44, justifyContent: "center" },
  markAllText: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.primaryText,
  },
  markAllDisabled: { color: colors.mutedLight },
  empty: { alignItems: "center", gap: spacing.sm, paddingVertical: spacing.xl },
  emptyTitle: {
    fontSize: fontSize.lg,
    fontWeight: "600",
    color: colors.foreground,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    minHeight: 44,
  },
  rowUnread: { borderColor: colors.primary },
  dotColumn: { width: 8, alignItems: "center" },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.primary,
  },
  rowBody: { flex: 1, gap: 2 },
  sentence: { fontSize: fontSize.base, color: colors.foreground },
  bold: { fontWeight: "600" },
  italic: { fontStyle: "italic", color: colors.muted },
  excerpt: { fontSize: fontSize.sm, color: colors.foregroundSecondary },
  time: { fontSize: fontSize.xs, color: colors.mutedLight },
}));
