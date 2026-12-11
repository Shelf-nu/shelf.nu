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
 * so above them, with a way to send that same request again (the page, or
 * the mark the server refused); rows the server did not mark read show
 * unread again.
 *
 * @see {@link file://../../../webapp/app/routes/api+/mobile+/notifications.ts}
 * @see {@link file://../../lib/booking-activity-view.ts} the row text
 * @see {@link file://../../lib/notifications-inbox.ts} the list's state
 */
import { memo, useCallback, useMemo, useReducer, useState } from "react";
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
  const { list: inbox, error } = useMemo(
    () => inboxFor(state, orgId),
    [state, orgId]
  );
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

  /**
   * Marks one row read: shown read at once, confirmed or taken back by the
   * server's answer.
   *
   * @returns What the server answered for the row, null when it refused
   */
  const markRead = useCallback(
    async <T,>(id: string, send: () => Promise<{ data: T | null }>) => {
      if (!orgId) return null;
      dispatch({ type: "read", orgId, id });
      const { data } = await send();
      dispatch(
        data
          ? { type: "readDone", orgId, id }
          : {
              type: "readFailed",
              orgId,
              id,
              message: "Could not mark the notification as read.",
            }
      );
      return data;
    },
    [orgId]
  );

  const open = useCallback(
    async (item: NotificationItem) => {
      if (!orgId) return;
      if (!item.booking) {
        // A booking the reader can no longer open: the tap only marks the
        // row read, as the web row's own button does.
        if (item.unread) {
          await markRead(item.id, () =>
            api.markNotificationRead(orgId, item.id)
          );
        }
        return;
      }
      let bookingId: string | null = item.booking.id;
      let noteId: string | null = item.booking.noteId;
      if (item.unread) {
        // The booking and comment to open come from the stored row. When
        // the server refuses, the booking still opens from the row as listed.
        const opened = await markRead(item.id, () =>
          api.openNotification(orgId, item.id)
        );
        if (opened) ({ bookingId, noteId } = opened);
      }
      if (!bookingId) return;
      // Opens the activity at the comment, as the web row's link does.
      // The tap's time makes this its own opening: a screen that already
      // opened this comment scrolls to it again.
      pushIntoTab(
        "/(tabs)/bookings",
        bookingActivityHref(bookingId, noteId, Date.now())
      );
    },
    [orgId, markRead]
  );

  const markAll = useCallback(async () => {
    if (!orgId || !inbox) return;
    const { listedAt } = inbox;
    dispatch({ type: "allRead", orgId, listedAt });
    const { data } = await api.markAllNotificationsRead(orgId, listedAt);
    if (!data) {
      // The rows show what the server last said again, whether or not a
      // re-read gets through.
      dispatch({
        type: "allReadFailed",
        orgId,
        listedAt,
        message: "Could not mark your notifications as read.",
      });
      return;
    }
    dispatch({ type: "allReadDone", orgId, listedAt });
    await loadPage(null);
  }, [orgId, inbox, loadPage]);

  /** Sends the failed request again: the page, or the mark that was refused. */
  const retry = useCallback(() => {
    if (!error || !orgId) return;
    const { retry: failed } = error;
    switch (failed.kind) {
      case "page":
        void loadPage(failed.cursor);
        return;
      case "markRead":
        void markRead(failed.id, () =>
          api.markNotificationRead(orgId, failed.id)
        );
        return;
      case "markAll":
        void markAll();
    }
  }, [error, orgId, loadPage, markRead, markAll]);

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
            onPress={retry}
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
