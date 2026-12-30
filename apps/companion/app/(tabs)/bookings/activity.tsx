/**
 * A booking's comments, newest first, a page at a time.
 *
 * Opened from the booking screen's "Comments" row, from a push about a
 * comment, and from a Shelf link to a booking's activity page, whether the OS
 * delivers it or it is tapped in the app. All of them build the route with
 * `bookingCommentsRoute` (`lib/resource-path.ts`). Params: `id`, the booking, and an optional
 * `comment`, which is scrolled into view and highlighted for a moment when it
 * is on the first page; when it is not, the list simply opens at the top.
 *
 * The server decides who may read the comments, with the same rule as the web
 * activity page; a refusal (a 403, or a 404 with the server's own error) takes
 * the comments off the screen and shows the server's message. A 404 without
 * one is a server that lacks this route. The app-wide offline banner covers a lost
 * connection; any other failed load offers a retry, and keeps the comments
 * already shown.
 *
 * The list opens with the booking's name, which opens the booking. Coming
 * back to the screen once its comments are a minute old reloads the first
 * page on top of the comments shown, so neither the scroll position nor the
 * older pages already loaded are lost.
 *
 * @see {@link file://../../../lib/api/booking-activity-payload.ts} the answer reader
 * @see {@link file://../../../components/bookings/booking-comment-row.tsx} one comment
 * @see {@link file://../../../../webapp/app/routes/api+/mobile+/bookings.$bookingId.activity.ts}
 */
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  RefreshControl,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import {
  Stack,
  useFocusEffect,
  useLocalSearchParams,
  useNavigation,
  useRouter,
} from "expo-router";
import { api, type BookingComment } from "@/lib/api";
import {
  COMMENTS_UNREADABLE_MESSAGE,
  indexOfBookingComment,
} from "@/lib/api/booking-activity-payload";
import {
  bookingCommentsFirstLoadError,
  bookingCommentsLoadsMore,
  bookingCommentsLoadsMoreAtEnd,
  bookingCommentsReducer,
  bookingCommentsRefreshFailed,
  bookingCommentsScreenKey,
  INITIAL_BOOKING_COMMENTS_STATE,
  opensBookingByGoingBack,
  shouldReloadCommentsOnFocus,
} from "@/lib/booking-comments-screen";
import { borderRadius, fontSize, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import { createLatestRequest } from "@/lib/latest-request";
import { useOrg } from "@/lib/org-context";
import { useTheme } from "@/lib/theme-context";
import { ErrorBoundary } from "@/components/error-boundary";
import { BookingCommentRow } from "@/components/bookings/booking-comment-row";
import { LoadErrorBanner } from "@/components/shared/load-error-banner";

/** How long a comment named by a push stays highlighted. */
const HIGHLIGHT_MS = 2500;

/** The comments screen route: reads its params and mounts the screen under its key. */
export default function BookingActivityRoute() {
  const { id, comment } = useLocalSearchParams<{
    id: string;
    comment?: string;
  }>();
  const { currentOrg } = useOrg();
  // A new booking, workspace or named comment starts the screen afresh.
  const screenKey = bookingCommentsScreenKey({
    workspaceId: currentOrg?.id,
    bookingId: id,
    commentId: comment,
  });
  return (
    <ErrorBoundary screenName="Booking Comments">
      <Stack.Screen options={{ title: "Comments" }} />
      <BookingActivityScreen key={screenKey} id={id} commentId={comment} />
    </ErrorBoundary>
  );
}

/**
 * The comments list for one booking.
 *
 * @param props.id - The booking
 * @param props.commentId - The comment to scroll to and highlight, if any
 */
function BookingActivityScreen({
  id,
  commentId,
}: {
  id: string;
  commentId: string | undefined;
}) {
  const { currentOrg, error: orgError, refresh: refreshOrg } = useOrg();
  const orgId = currentOrg?.id;
  const { colors } = useTheme();
  const styles = useStyles();
  const [state, dispatch] = useReducer(
    bookingCommentsReducer,
    INITIAL_BOOKING_COMMENTS_STATE
  );
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const latestRequest = useRef(createLatestRequest()).current;
  const router = useRouter();
  const navigation = useNavigation();
  // When the comments on screen were loaded; null while none are.
  const loadedAt = useRef<number | null>(null);
  const listRef = useRef<FlatList<BookingComment>>(null);
  // The named comment is looked for once, in the first page only. One that
  // is not there is not paged in: the list shows from the top, on purpose,
  // since an older comment is one scroll away and a missing one is gone.
  const lookedForComment = useRef(false);
  // Whether a failed scroll to the named comment was already retried.
  const retriedScroll = useRef(false);
  // The scroll and highlight timers, cleared when the screen goes. Not tied
  // to the effect that starts them: a later page re-runs that effect, and
  // must not cancel the end of the highlight.
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(
    () => () => {
      for (const timer of timers.current) clearTimeout(timer);
    },
    []
  );

  /**
   * Loads the first page. `replace` shows it alone (the first load, a pull
   * to refresh, a retry); `keep` puts it on top of the comments shown (a
   * reload on focus).
   */
  const loadFirstPage = useCallback(
    async (mode: "replace" | "keep" = "replace") => {
      if (!orgId) return;
      dispatch({ type: "load_start" });
      const signal = latestRequest.beginReset();
      const { data, error, status } = await api.bookingActivity(id, orgId, {
        signal,
      });
      latestRequest.endReset(signal);
      // Only a cancelled request is silent: its successor reports. An answer
      // with neither a page nor an error is an empty body, an error.
      if (signal.aborted) return;
      if (!data) {
        dispatch({
          type: "load_error",
          error: error ?? COMMENTS_UNREADABLE_MESSAGE,
          status,
        });
        return;
      }
      loadedAt.current = Date.now();
      dispatch({
        type: mode === "keep" ? "reload_success" : "load_success",
        page: data,
      });
    },
    [id, orgId, latestRequest]
  );

  useEffect(() => {
    void loadFirstPage();
    return () => latestRequest.cancel();
  }, [loadFirstPage, latestRequest]);

  // Back on screen with comments a minute old: reload, keeping the place.
  useFocusEffect(
    useCallback(() => {
      if (
        shouldReloadCommentsOnFocus({
          loadedAt: loadedAt.current,
          now: Date.now(),
        })
      ) {
        void loadFirstPage("keep");
      }
    }, [loadFirstPage])
  );

  // The booking's name opens it: back to it when the screen came from it,
  // otherwise on top of the comments.
  const openBooking = useCallback(() => {
    const routes = navigation.getState()?.routes ?? [];
    if (opensBookingByGoingBack(routes.at(-2), id)) router.back();
    else router.push(`/(tabs)/bookings/${id}`);
  }, [navigation, router, id]);

  const onRefresh = useCallback(async () => {
    setIsRefreshing(true);
    await loadFirstPage();
    setIsRefreshing(false);
  }, [loadFirstPage]);

  const cursor = state.page?.nextCursor ?? null;
  const loadMore = useCallback(async () => {
    if (!orgId || !cursor || state.loadingMore) return;
    // A reload in flight replaces the list; a page of the old one must not
    // join it. The next page loads once the reload ends.
    if (state.loading || latestRequest.isResetPending()) {
      dispatch({ type: "more_wanted" });
      return;
    }
    dispatch({ type: "more_start" });
    const signal = latestRequest.begin();
    const { data, error, status } = await api.bookingActivity(id, orgId, {
      cursor,
      signal,
    });
    // Only a cancelled request is silent; no page is a failed load more.
    if (signal.aborted) return;
    dispatch(
      data
        ? { type: "more_success", page: data }
        : { type: "more_error", error, status }
    );
  }, [id, orgId, cursor, state.loadingMore, state.loading, latestRequest]);

  // The next page asked for during a reload, once the reload has ended.
  const loadsMore = bookingCommentsLoadsMore(state);
  useEffect(() => {
    if (loadsMore) void loadMore();
  }, [loadsMore, loadMore]);

  // Scroll to the comment a push or link named, once the first page is shown.
  const comments = state.page?.comments;
  useEffect(() => {
    if (!comments || lookedForComment.current) return;
    lookedForComment.current = true;
    const index = indexOfBookingComment(comments, commentId);
    if (index === null || !commentId) return;
    setHighlightedId(commentId);
    timers.current.push(
      // After the rows are laid out, so the list knows where the row is.
      setTimeout(() => {
        listRef.current?.scrollToIndex({ index, viewPosition: 0.3 });
      }, 50),
      setTimeout(() => setHighlightedId(null), HIGHLIGHT_MS)
    );
  }, [comments, commentId]);

  const mentionNames = state.page?.mentionNames;
  const renderItem = useCallback(
    ({ item }: { item: BookingComment }) => (
      <BookingCommentRow
        comment={item}
        mentionNames={mentionNames ?? EMPTY_NAMES}
        highlighted={item.id === highlightedId}
      />
    ),
    [mentionNames, highlightedId]
  );

  // No workspace loaded because the workspace read failed: the comments
  // cannot load until it does, so the screen says so and retries that read.
  const firstLoadError = bookingCommentsFirstLoadError({
    state,
    workspaceLoaded: orgId !== undefined,
    workspaceError: orgError,
  });
  if (firstLoadError) {
    const retriesWorkspace = firstLoadError.retry === "workspace";
    return (
      <View style={styles.centered}>
        <Ionicons name="alert-circle-outline" size={48} color={colors.error} />
        <Text style={styles.emptyText}>{firstLoadError.message}</Text>
        <TouchableOpacity
          style={styles.retryButton}
          onPress={() =>
            retriesWorkspace ? void refreshOrg() : void loadFirstPage()
          }
          accessibilityLabel={
            retriesWorkspace
              ? "Retry loading your workspace"
              : "Retry loading comments"
          }
          accessibilityRole="button"
        >
          <Text style={styles.retryText}>Retry</Text>
        </TouchableOpacity>
        {/* A server without the comments route answers every retry the same
            way, so the booking itself is always one tap away. */}
        {firstLoadError.offersBooking ? (
          <TouchableOpacity
            style={styles.openBookingButton}
            onPress={openBooking}
            accessibilityRole="button"
            accessibilityLabel="Open booking"
          >
            <Text style={styles.openBookingText}>Open booking</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    );
  }

  if (!state.page) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator
          color={colors.muted}
          accessibilityLabel="Loading comments"
        />
      </View>
    );
  }

  return (
    <FlatList
      ref={listRef}
      style={styles.container}
      data={state.page.comments}
      renderItem={renderItem}
      keyExtractor={commentKey}
      contentContainerStyle={styles.list}
      ItemSeparatorComponent={Separator}
      refreshControl={
        <RefreshControl
          refreshing={isRefreshing}
          onRefresh={onRefresh}
          tintColor={colors.muted}
          accessibilityLabel="Pull to refresh"
        />
      }
      onEndReached={() => {
        if (bookingCommentsLoadsMoreAtEnd(state)) void loadMore();
      }}
      onEndReachedThreshold={0.5}
      // A row not laid out yet cannot be scrolled to by index: move near it
      // by its estimated offset, then try once more, and only once.
      onScrollToIndexFailed={({ index, averageItemLength }) => {
        listRef.current?.scrollToOffset({
          offset: index * averageItemLength,
          animated: false,
        });
        if (retriedScroll.current) return;
        retriedScroll.current = true;
        timers.current.push(
          setTimeout(() => {
            listRef.current?.scrollToIndex({ index, viewPosition: 0.3 });
          }, 100)
        );
      }}
      // What a reload puts on top (new comments, the refresh-failed message)
      // does not move the comments in view, except at the top of the list,
      // where it scrolls into view instead of landing above it.
      maintainVisibleContentPosition={{
        minIndexForVisible: 0,
        autoscrollToTopThreshold: 10,
      }}
      ListHeaderComponent={
        <>
          {bookingCommentsRefreshFailed(state) ? (
            <LoadErrorBanner
              variant="list"
              message="The comments could not be refreshed."
              onRetry={() => void onRefresh()}
              retryAccessibilityLabel="Retry refreshing comments"
            />
          ) : null}
          <TouchableOpacity
            style={styles.bookingRow}
            onPress={openBooking}
            accessibilityRole="link"
            accessibilityLabel={
              state.page.booking
                ? `Open booking ${state.page.booking.name}`
                : "Open booking"
            }
          >
            <Ionicons name="calendar-outline" size={18} color={colors.muted} />
            <Text style={styles.bookingName} numberOfLines={2}>
              {state.page.booking?.name ?? "Open booking"}
            </Text>
            <Ionicons name="chevron-forward" size={18} color={colors.muted} />
          </TouchableOpacity>
        </>
      }
      ListEmptyComponent={
        <View style={styles.centered}>
          <Ionicons
            name="chatbubbles-outline"
            size={48}
            color={colors.border}
          />
          <Text style={styles.emptyTitle}>No comments yet</Text>
        </View>
      }
      ListFooterComponent={
        state.loadingMore ? (
          <ActivityIndicator style={styles.footer} color={colors.muted} />
        ) : state.loadMoreFailed ? (
          <TouchableOpacity
            style={styles.footer}
            onPress={() => void loadMore()}
            accessibilityRole="button"
            accessibilityLabel="Retry loading more comments"
          >
            <Text style={styles.footerText}>
              More comments could not be loaded. Tap to try again.
            </Text>
          </TouchableOpacity>
        ) : undefined
      }
    />
  );
}

/** No mention names: a stable value, so rows do not re-render for nothing. */
const EMPTY_NAMES: Readonly<Record<string, string>> = {};

/** The list key of a comment. */
function commentKey(comment: BookingComment): string {
  return comment.id;
}

/** The space between two comments. */
function Separator() {
  return <View style={{ height: spacing.sm }} />;
}

const useStyles = createStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.backgroundSecondary },
  list: { padding: spacing.lg, flexGrow: 1 },
  centered: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: spacing.md,
    paddingVertical: spacing.xxxl,
    backgroundColor: colors.backgroundSecondary,
  },
  emptyTitle: {
    fontSize: fontSize.lg,
    fontWeight: "600",
    color: colors.foreground,
    textAlign: "center",
  },
  emptyText: {
    fontSize: fontSize.base,
    color: colors.muted,
    textAlign: "center",
    paddingHorizontal: spacing.xxxl,
  },
  retryButton: {
    backgroundColor: colors.primary,
    paddingHorizontal: spacing.xxl,
    paddingVertical: 10,
    borderRadius: borderRadius.md,
    marginTop: spacing.sm,
  },
  retryText: {
    color: colors.primaryForeground,
    fontWeight: "600",
    fontSize: fontSize.base,
  },
  openBookingButton: {
    paddingHorizontal: spacing.xxl,
    paddingVertical: 10,
    borderRadius: borderRadius.md,
    borderWidth: 1,
    borderColor: colors.border,
    marginTop: spacing.sm,
  },
  openBookingText: {
    color: colors.foreground,
    fontWeight: "600",
    fontSize: fontSize.base,
  },
  footer: { paddingVertical: spacing.lg, alignItems: "center" },
  bookingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md,
    marginBottom: spacing.md,
    borderRadius: borderRadius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.white,
  },
  bookingName: {
    flex: 1,
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
  },
  footerText: {
    fontSize: fontSize.sm,
    color: colors.muted,
    textAlign: "center",
  },
}));
