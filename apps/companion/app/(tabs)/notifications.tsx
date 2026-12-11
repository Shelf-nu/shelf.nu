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
 * The rows belong to the workspace they were read for
 * (`lib/notifications-inbox.ts`): switching workspace empties the list until
 * the new one's rows arrive, and an answer that no longer fits the list is
 * dropped. A request that fails once the list shows keeps the rows and says
 * so above them, with a way to send it again; a row the server did not mark
 * read shows unread again.
 *
 * @see {@link file://../../../webapp/app/routes/api+/mobile+/notifications.ts}
 * @see {@link file://../../lib/booking-activity-view.ts} the row text
 * @see {@link file://../../lib/notifications-inbox.ts} the list's state
 */
import { memo, useCallback, useReducer, useState } from "react";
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
import { EMPTY_INBOX, inboxFor, inboxReducer } from "@/lib/notifications-inbox";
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

function NotificationsContent() {
  const { currentOrg } = useOrg();
  const orgId = currentOrg?.id ?? null;
  const styles = useStyles();
  const { colors } = useTheme();
  const [state, dispatch] = useReducer(inboxReducer, EMPTY_INBOX);
  // Only what was read for the open workspace is ever shown.
  const { list: inbox, error } = inboxFor(state, orgId);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);

  /**
   * Reads one page. Without a cursor, the newest page replaces the list;
   * with one, the next older page is appended. The reducer drops an answer
   * that no longer fits the list or the open workspace.
   */
  const loadPage = useCallback(
    async (cursor: string | null) => {
      if (!orgId) return;
      if (cursor === null) dispatch({ type: "opened", orgId });
      const { data, error: loadError } = await api.notificationsInbox(
        orgId,
        cursor
      );
      if (!data) {
        dispatch({
          type: "failed",
          orgId,
          cursor,
          message: loadError ?? "Could not load your notifications.",
        });
        return;
      }
      dispatch({ type: "page", orgId, cursor, page: data });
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

  const open = useCallback(
    async (item: NotificationItem) => {
      if (!orgId) return;
      /** The server did not mark the row read: it shows unread again. */
      const showUnread = () =>
        dispatch({
          type: "unread",
          orgId,
          id: item.id,
          message: "Could not mark the notification as read.",
        });
      if (!item.booking) {
        // A booking the reader can no longer open: the tap only marks the
        // row read, as the web row's own button does.
        if (item.unread) {
          // Shown read at once; the server call follows.
          dispatch({ type: "read", orgId, id: item.id });
          const { data } = await api.markNotificationRead(orgId, item.id);
          if (!data) showUnread();
        }
        return;
      }
      let bookingId: string | null = item.booking.id;
      let noteId: string | null = item.booking.noteId;
      if (item.unread) {
        dispatch({ type: "read", orgId, id: item.id });
        // The booking and comment to open come from the stored row.
        const { data } = await api.openNotification(orgId, item.id);
        if (data) ({ bookingId, noteId } = data);
        // The booking still opens from the row as listed.
        else showUnread();
      }
      if (!bookingId) return;
      // Opens the activity at the comment, as the web row's link does.
      pushIntoTab("/(tabs)/bookings", bookingActivityHref(bookingId, noteId));
    },
    [orgId]
  );

  const markAll = useCallback(async () => {
    if (!orgId || !inbox) return;
    const { listedAt } = inbox;
    dispatch({ type: "allRead", orgId });
    const { data } = await api.markAllNotificationsRead(orgId, listedAt);
    // The re-read list shows what the server holds, also after a refusal.
    await loadPage(null);
    if (!data) {
      dispatch({
        type: "failed",
        orgId,
        cursor: null,
        message: "Could not mark your notifications as read.",
      });
    }
  }, [orgId, inbox, loadPage]);

  if (!inbox) {
    return (
      <View style={styles.center}>
        {error ? (
          <>
            <Text style={styles.message}>{error.message}</Text>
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

  const failedCursor = error?.cursor ?? null;
  return (
    <View style={styles.screen}>
      {error ? (
        <View
          style={styles.banner}
          accessibilityRole="alert"
          testID="notifications-error"
        >
          <Text style={styles.bannerText}>{error.message}</Text>
          <TouchableOpacity
            onPress={() => void loadPage(failedCursor)}
            accessibilityRole="button"
            style={styles.bannerButton}
          >
            <Text style={styles.bannerAction}>Try again</Text>
          </TouchableOpacity>
        </View>
      ) : null}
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
              When a teammate mentions you in a booking comment, it shows up
              here.
            </Text>
          </View>
        }
        ListFooterComponent={
          isLoadingMore ? (
            <ActivityIndicator color={colors.primary} />
          ) : undefined
        }
        renderItem={({ item }) => <NotificationRow item={item} onOpen={open} />}
      />
    </View>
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
  screen: { flex: 1, backgroundColor: colors.background },
  list: { flex: 1, backgroundColor: colors.background },
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    backgroundColor: colors.warningBg,
  },
  bannerText: { flex: 1, fontSize: fontSize.sm, color: colors.warningText },
  bannerButton: { minHeight: 44, justifyContent: "center" },
  bannerAction: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.warningText,
  },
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
