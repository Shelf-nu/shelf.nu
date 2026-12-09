/**
 * A booking's activity on the phone: its comments and system notes, newest
 * first, and a comment box with an "@" picker.
 *
 * Opened from the booking screen, from an inbox row, from a mention push
 * (`/bookings/:id/activity`) and from a link to that page. The booking comes
 * from `?id=`. Mention chips read as plain `@Name` text, with the current
 * names the server sends beside the notes.
 *
 * Seeing the activity is reading its comments: once it shows with unread
 * mentions, the screen marks the reader's notifications about the booking
 * read with its own call, as the web activity page does. Loading never writes.
 *
 * @see {@link file://../../../../webapp/app/routes/api+/mobile+/bookings.$bookingId.activity.ts}
 * @see {@link file://../../../components/bookings/booking-comment-composer.tsx}
 */
import {
  memo,
  type ComponentRef,
  useCallback,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  RefreshControl,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { useFocusEffect, useLocalSearchParams } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { ErrorBoundary } from "@/components/error-boundary";
import { BookingCommentComposer } from "@/components/bookings/booking-comment-composer";
import { LinkedParagraph } from "@/components/links/linked-paragraph";
import {
  api,
  type BookingActivityResponse,
  type MentionCandidatesResponse,
} from "@/lib/api";
import {
  activityLoadReducer,
  mentionWords,
  toActivityRows,
  type ActivityRow,
} from "@/lib/booking-activity-view";
import { markBookingDirty } from "@/lib/booking-refresh";
import { borderRadius, fontSize, formatStatus, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import type { CommentSubmission } from "@/lib/mentions";
import { markdocToSegments } from "@/lib/note-plain-text";
import { useOrg } from "@/lib/org-context";
import { getActiveServer } from "@/lib/server/active-server";
import { useTheme } from "@/lib/theme-context";
import { useDateFormatter } from "@/lib/use-date-formatter";

export default function BookingActivityScreen() {
  return (
    <ErrorBoundary screenName="Booking activity">
      <BookingActivityContent />
    </ErrorBoundary>
  );
}

function BookingActivityContent() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const { currentOrg } = useOrg();
  const orgId = currentOrg?.id ?? null;
  const styles = useStyles();
  const { colors } = useTheme();
  const [state, dispatch] = useReducer(activityLoadReducer, {
    kind: "loading",
  });
  const [candidates, setCandidates] =
    useState<MentionCandidatesResponse | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const keyboardViewRef = useRef<ComponentRef<typeof View>>(null);
  const [keyboardOffset, setKeyboardOffset] = useState(0);

  /**
   * The keyboard offset is where this view starts in the window: the status
   * bar and the header above it, whatever their height on this phone.
   */
  const measureKeyboardOffset = useCallback(() => {
    keyboardViewRef.current?.measureInWindow((_x: number, y: number) =>
      setKeyboardOffset(y)
    );
  }, []);

  /** Reads the activity, then clears the reader's unread mentions on it. */
  const load = useCallback(async () => {
    if (!id || !orgId) return;
    const { data, error } = await api.bookingActivity(id, orgId);
    if (!data) {
      // Once loaded, a failed refresh keeps the activity and the comment box
      // on screen and shows the error over them.
      dispatch({
        type: "failed",
        message: error ?? "Could not load the activity.",
      });
      return;
    }
    dispatch({ type: "loaded", activity: data });
    if (data.unreadMentions > 0) {
      // A failure only leaves the notifications unread; nothing to show.
      void api.markBookingNotificationsRead(orgId, id);
    }
    if (data.canComment) {
      const picker = await api.bookingMentionCandidates(id, orgId);
      setCandidates(picker.data);
    }
  }, [id, orgId]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load])
  );

  const refresh = useCallback(async () => {
    setIsRefreshing(true);
    await load();
    setIsRefreshing(false);
  }, [load]);

  const send = useCallback(
    async (comment: CommentSubmission) => {
      if (!id || !orgId) return false;
      const { data, error } = await api.addBookingComment(id, orgId, comment);
      if (!data) {
        Alert.alert("Comment not posted", error ?? "Please try again.");
        return false;
      }
      markBookingDirty(id);
      await load();
      return true;
    },
    [id, orgId, load]
  );

  if (!id) {
    return (
      <View style={styles.center}>
        <Text style={styles.errorText}>This booking could not be found.</Text>
      </View>
    );
  }

  if (state.kind === "loading") {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={colors.primary} />
      </View>
    );
  }

  if (state.kind === "failed") {
    return (
      <View style={styles.center}>
        <Text style={styles.errorText}>{state.message}</Text>
        <TouchableOpacity
          style={styles.retryButton}
          onPress={() => {
            dispatch({ type: "retry" });
            void load();
          }}
          accessibilityRole="button"
        >
          <Text style={styles.retryText}>Try again</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const { activity, refreshError } = state;
  return (
    <View
      ref={keyboardViewRef}
      onLayout={measureKeyboardOffset}
      style={styles.flex}
    >
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        keyboardVerticalOffset={keyboardOffset}
      >
        {refreshError ? (
          <View
            style={styles.banner}
            accessibilityRole="alert"
            testID="activity-refresh-error"
          >
            <Text style={styles.bannerText}>{refreshError}</Text>
            <TouchableOpacity
              onPress={refresh}
              accessibilityRole="button"
              style={styles.bannerButton}
            >
              <Text style={styles.bannerAction}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : null}
        <FlatList
          style={styles.flex}
          contentContainerStyle={styles.list}
          data={toActivityRows(activity)}
          keyExtractor={(row) => row.id}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl refreshing={isRefreshing} onRefresh={refresh} />
          }
          ListHeaderComponent={
            activity.canComment ? (
              <View style={styles.composer}>
                <BookingCommentComposer candidates={candidates} onSend={send} />
              </View>
            ) : undefined
          }
          ListEmptyComponent={<Text style={styles.empty}>No activity yet</Text>}
          renderItem={({ item }) => (
            <ActivityNote row={item} activity={activity} />
          )}
        />
      </KeyboardAvoidingView>
    </View>
  );
}

/** One note of the activity. */
const ActivityNote = memo(function ActivityNote({
  row,
  activity,
}: {
  row: ActivityRow;
  activity: BookingActivityResponse;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const { formatDateTime, formatDate } = useDateFormatter();
  const baseUrl = getActiveServer().baseUrl;
  const segments = useMemo(
    () =>
      markdocToSegments(
        row.content,
        {
          date: (iso) => formatDate(iso),
          status: formatStatus,
          mention: mentionWords(activity),
        },
        baseUrl,
        // A comment's Markdown links read as their labels; a system note's
        // typed values never hide an outside link (as on the web).
        { allowExternalLinks: !row.isUpdate }
      ),
    [row.content, row.isUpdate, activity, baseUrl, formatDate]
  );

  return (
    <View
      style={[styles.note, row.isUpdate && styles.noteUpdate]}
      testID={`activity-note-${row.id}`}
    >
      <View style={styles.noteHeader}>
        <View style={styles.noteAuthor}>
          <Ionicons
            name={row.isUpdate ? "refresh-outline" : "chatbubble-outline"}
            size={14}
            color={colors.muted}
          />
          <Text style={styles.noteAuthorName}>{row.authorName}</Text>
        </View>
        <Text style={styles.noteTime}>{formatDateTime(row.createdAt)}</Text>
      </View>
      <LinkedParagraph
        text={row.content}
        segments={segments}
        style={styles.noteContent}
        selectable
      />
    </View>
  );
});

const useStyles = createStyles((colors) => ({
  flex: { flex: 1, backgroundColor: colors.background },
  list: { padding: spacing.lg, gap: spacing.sm },
  composer: { marginBottom: spacing.md },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.xl,
    gap: spacing.md,
    backgroundColor: colors.background,
  },
  errorText: {
    fontSize: fontSize.base,
    color: colors.foreground,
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
  empty: {
    fontSize: fontSize.base,
    color: colors.mutedLight,
    textAlign: "center",
    paddingVertical: spacing.xl,
  },
  note: {
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  noteUpdate: {
    borderColor: colors.borderLight,
    backgroundColor: colors.backgroundTertiary,
  },
  noteHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: spacing.xs,
    gap: spacing.sm,
  },
  noteAuthor: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    flexShrink: 1,
  },
  noteAuthorName: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.foreground,
  },
  noteTime: { fontSize: fontSize.xs, color: colors.mutedLight },
  noteContent: {
    fontSize: fontSize.base,
    color: colors.foregroundSecondary,
    lineHeight: 20,
  },
}));
