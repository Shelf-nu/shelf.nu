/**
 * A booking's comments, newest first, a page at a time.
 *
 * Opened from the booking screen's "Comments" row and from a push about a
 * comment (`lib/push/routing.ts`). Params: `id`, the booking, and an optional
 * `comment`, which is scrolled into view and highlighted for a moment when it
 * is on the first page; when it is not, the list simply opens at the top.
 *
 * The server decides who may read the comments, with the same rule as the web
 * activity page; a refusal shows as the error state. The app-wide offline
 * banner covers a lost connection; a failed load offers a retry, and a failed
 * "load more" keeps the comments already shown.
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
import { Stack, useLocalSearchParams } from "expo-router";
import { api, type BookingActivityPage, type BookingComment } from "@/lib/api";
import {
  appendBookingActivityPage,
  indexOfBookingComment,
} from "@/lib/api/booking-activity-payload";
import { borderRadius, fontSize, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import { createLatestRequest } from "@/lib/latest-request";
import { useOrg } from "@/lib/org-context";
import { useTheme } from "@/lib/theme-context";
import { ErrorBoundary } from "@/components/error-boundary";
import { BookingCommentRow } from "@/components/bookings/booking-comment-row";

/** How long a comment named by a push stays highlighted. */
const HIGHLIGHT_MS = 2500;

/** The list's state: the first load, the pages shown, and the next page's load. */
type State = {
  /** The first page is on its way (with nothing shown yet). */
  loading: boolean;
  /** Why the first page failed; null otherwise. */
  error: string | null;
  /** The pages loaded so far, as one page. */
  page: BookingActivityPage | null;
  /** The next page is on its way. */
  loadingMore: boolean;
  /** The next page failed; the pages shown stay. */
  loadMoreFailed: boolean;
};

type Action =
  | { type: "load_start" }
  | { type: "load_success"; page: BookingActivityPage }
  | { type: "load_error"; error: string }
  | { type: "more_start" }
  | { type: "more_success"; page: BookingActivityPage }
  | { type: "more_error" };

const INITIAL_STATE: State = {
  loading: true,
  error: null,
  page: null,
  loadingMore: false,
  loadMoreFailed: false,
};

/** The list's transitions. */
function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "load_start":
      return { ...state, loading: true, error: null, loadMoreFailed: false };
    case "load_success":
      return { ...INITIAL_STATE, loading: false, page: action.page };
    case "load_error":
      return { ...state, loading: false, error: action.error };
    case "more_start":
      return { ...state, loadingMore: true, loadMoreFailed: false };
    case "more_success":
      return {
        ...state,
        loadingMore: false,
        page: state.page
          ? appendBookingActivityPage(state.page, action.page)
          : action.page,
      };
    case "more_error":
      return { ...state, loadingMore: false, loadMoreFailed: true };
  }
}

/** The comments route, wrapped in the app's error boundary. */
export default function BookingActivityRoute() {
  const { id, comment } = useLocalSearchParams<{
    id: string;
    comment?: string;
  }>();
  const { currentOrg } = useOrg();
  // A new booking, workspace or named comment starts the screen afresh: the
  // previous workspace's comments leave at once, and a second notification
  // for this booking reloads and shows its comment.
  const screenKey = `${currentOrg?.id ?? ""}:${id}:${comment ?? ""}`;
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
  const { currentOrg } = useOrg();
  const orgId = currentOrg?.id;
  const { colors } = useTheme();
  const styles = useStyles();
  const [state, dispatch] = useReducer(reducer, INITIAL_STATE);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const latestRequest = useRef(createLatestRequest()).current;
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

  const loadFirstPage = useCallback(async () => {
    if (!orgId) return;
    dispatch({ type: "load_start" });
    const signal = latestRequest.beginReset();
    const { data, error } = await api.bookingActivity(id, orgId, { signal });
    latestRequest.endReset(signal);
    // An abandoned request answers with neither; its successor reports.
    if (signal.aborted || (!data && !error)) return;
    if (!data) {
      dispatch({
        type: "load_error",
        error: error ?? "The comments could not be loaded.",
      });
      return;
    }
    dispatch({ type: "load_success", page: data });
  }, [id, orgId, latestRequest]);

  useEffect(() => {
    void loadFirstPage();
    return () => latestRequest.cancel();
  }, [loadFirstPage, latestRequest]);

  const onRefresh = useCallback(async () => {
    setIsRefreshing(true);
    await loadFirstPage();
    setIsRefreshing(false);
  }, [loadFirstPage]);

  const cursor = state.page?.nextCursor ?? null;
  const loadMore = useCallback(async () => {
    if (!orgId || !cursor || state.loadingMore || state.loading) return;
    // A reload in flight replaces the list; a page of the old one must not join it.
    if (latestRequest.isResetPending()) return;
    dispatch({ type: "more_start" });
    const signal = latestRequest.begin();
    const { data, error } = await api.bookingActivity(id, orgId, {
      cursor,
      signal,
    });
    if (signal.aborted || (!data && !error)) return;
    dispatch(
      data ? { type: "more_success", page: data } : { type: "more_error" }
    );
  }, [id, orgId, cursor, state.loadingMore, state.loading, latestRequest]);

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

  if (state.error && !state.page) {
    return (
      <View style={styles.centered}>
        <Ionicons name="alert-circle-outline" size={48} color={colors.error} />
        <Text style={styles.emptyText}>{state.error}</Text>
        <TouchableOpacity
          style={styles.retryButton}
          onPress={() => void loadFirstPage()}
          accessibilityLabel="Retry loading comments"
          accessibilityRole="button"
        >
          <Text style={styles.retryText}>Retry</Text>
        </TouchableOpacity>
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
      onEndReached={() => void loadMore()}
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
      ListHeaderComponent={
        state.error ? (
          <TouchableOpacity
            style={styles.refreshError}
            onPress={() => void onRefresh()}
            accessibilityRole="button"
            accessibilityLabel="Retry refreshing comments"
          >
            <Text style={styles.footerText}>
              The comments could not be refreshed. Tap to try again.
            </Text>
          </TouchableOpacity>
        ) : undefined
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
  footer: { paddingVertical: spacing.lg, alignItems: "center" },
  refreshError: {
    paddingVertical: spacing.md,
    marginBottom: spacing.sm,
    alignItems: "center",
    borderRadius: borderRadius.md,
    backgroundColor: colors.background,
  },
  footerText: {
    fontSize: fontSize.sm,
    color: colors.muted,
    textAlign: "center",
  },
}));
