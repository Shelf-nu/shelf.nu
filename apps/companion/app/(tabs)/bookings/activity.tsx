/**
 * A booking's activity on the phone: its comments and system notes, newest
 * first, and a comment box with an "@" picker.
 *
 * Opened from the booking screen, from an inbox row, from a mention push
 * (`/bookings/:id/activity`) and from a link to that page. The booking comes
 * from `?id=`. With `?comment=<noteId>` (an inbox row, or a link that names
 * a comment) the screen scrolls that comment into view, moves screen-reader
 * focus to it and tints it for a moment; the tint fades, or just goes with
 * Reduce Motion on. A comment that is not in the activity leaves the reader
 * at the top. A comment reads as the plain text the server sanitized (as in
 * the inbox and email), with each mention set apart in an accent style.
 * Each note shows how long ago it was written, as the web inbox does, with
 * the exact time for screen readers.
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
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Alert,
  Animated,
  findNodeHandle,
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
import { api, type MentionCandidatesResponse } from "@/lib/api";
import {
  activityLoadReducer,
  commentSegments,
  toActivityRows,
  type ActivityRow,
} from "@/lib/booking-activity-view";
import { markBookingDirty } from "@/lib/booking-refresh";
import {
  LINKED_COMMENT_HIGHLIGHT_MS,
  MAX_COMMENT_SCROLL_ATTEMPTS,
  linkedCommentKey,
  linkedCommentStep,
  readLinkedCommentParam,
} from "@/lib/comment-link";
import { useReducedMotion } from "@/lib/a11y";
import { borderRadius, fontSize, formatStatus, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import { createLatestRequest } from "@/lib/latest-request";
import type { CommentSubmission } from "@/lib/mentions";
import { markdocToSegments } from "@/lib/note-plain-text";
import { useOrg } from "@/lib/org-context";
import { getActiveServer } from "@/lib/server/active-server";
import { useTheme } from "@/lib/theme-context";
import { timeAgo } from "@/lib/time-ago";
import { useDateFormatter } from "@/lib/use-date-formatter";

/** How long the linked comment's tint takes to fade once its time is up. */
const HIGHLIGHT_FADE_MS = 600;
/** How long to wait for the list to lay out rows before scrolling again. */
const SCROLL_RETRY_MS = 120;

export default function BookingActivityScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const { currentOrg } = useOrg();
  // One mount per workspace and booking: the navigator keeps this screen
  // while the workspace is switched in Settings, and the activity, the "@"
  // picker's people and a half-written comment belong to the workspace they
  // were read in. A new key starts the screen empty for the new one.
  const subject = `${currentOrg?.id ?? ""}:${String(id ?? "")}`;
  return (
    <ErrorBoundary screenName="Booking activity">
      <BookingActivityContent key={subject} />
    </ErrorBoundary>
  );
}

function BookingActivityContent() {
  const { id, comment, opening } = useLocalSearchParams<{
    id?: string;
    comment?: string;
    opening?: string;
  }>();
  const linkedId = readLinkedCommentParam(comment);
  // One key per opening: an inbox row for the comment already opened here
  // is a new opening, and scrolls to it again.
  const linkKey = linkedCommentKey(linkedId, opening);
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
  const listRef = useRef<FlatList<ActivityRow>>(null);
  // The opening of the linked comment already handled (or found missing),
  // so a refresh of the activity never scrolls the reader back to it.
  const openedRef = useRef<string | null>(null);
  // The comment link the screen had when it asked for the rows it shows. A
  // link opened onto the mounted screen waits for its own read.
  const [rowsReadFor, setRowsReadFor] = useState<string | null>(null);
  const scrollAttemptsRef = useRef(0);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const reduceMotion = useReducedMotion();
  // Read through a ref when scrolling, so `scrollToRow` keeps its identity:
  // the preference arriving must not re-run (and cancel) the linked
  // comment's one scroll.
  const reduceMotionRef = useRef(reduceMotion);
  useEffect(() => {
    reduceMotionRef.current = reduceMotion;
  }, [reduceMotion]);
  // Only the newest read of the activity answers: an older one landing late
  // would take a just-posted comment off the screen again.
  const latestLoad = useRef(createLatestRequest()).current;

  const rows = useMemo(
    () => (state.kind === "loaded" ? toActivityRows(state.activity) : null),
    [state]
  );

  /** Scrolls the row at `index` to the middle of the list. */
  const scrollToRow = useCallback((index: number) => {
    listRef.current?.scrollToIndex({
      index,
      viewPosition: 0.5,
      animated: !reduceMotionRef.current,
    });
  }, []);

  useEffect(() => {
    if (!rows) return;
    const step = linkedCommentStep({
      rows,
      linkedId,
      linkKey,
      openedKey: openedRef.current,
      rowsReadFor,
    });
    if (step.kind === "none") return;
    openedRef.current = linkKey;
    if (step.kind === "missing") return;
    scrollAttemptsRef.current = 0;
    // After this frame's layout, so the list has its first rows measured.
    const frame = requestAnimationFrame(() => scrollToRow(step.index));
    setHighlighted(step.noteId);
    return () => cancelAnimationFrame(frame);
  }, [rows, linkedId, linkKey, rowsReadFor, scrollToRow]);

  // The tint's own timer, apart from the effect above: a refresh of the
  // activity must not cancel the fade.
  useEffect(() => {
    if (!highlighted) return;
    const timer = setTimeout(
      () => setHighlighted(null),
      LINKED_COMMENT_HIGHLIGHT_MS
    );
    return () => clearTimeout(timer);
  }, [highlighted]);

  /**
   * A row the list has not laid out yet: jump near it by the average row
   * height, then try again, a few times at most. After that the reader stays
   * where the list is.
   */
  const onScrollToIndexFailed = useCallback(
    ({
      index,
      averageItemLength,
    }: {
      index: number;
      averageItemLength: number;
    }) => {
      scrollAttemptsRef.current += 1;
      if (scrollAttemptsRef.current > MAX_COMMENT_SCROLL_ATTEMPTS) return;
      listRef.current?.scrollToOffset({
        offset: averageItemLength * index,
        animated: false,
      });
      setTimeout(() => scrollToRow(index), SCROLL_RETRY_MS);
    },
    [scrollToRow]
  );

  /**
   * The keyboard offset is where this view starts in the window: the status
   * bar and the header above it, whatever their height on this phone.
   */
  const measureKeyboardOffset = useCallback(() => {
    keyboardViewRef.current?.measureInWindow((_x: number, y: number) =>
      setKeyboardOffset(y)
    );
  }, []);

  /**
   * Reads the activity, then clears the reader's unread mentions on it.
   * A new comment link makes this a new function, so the focus effect reads
   * again for it, and the rows that arrive are the ones the link waits for.
   */
  const load = useCallback(async () => {
    if (!id || !orgId) return;
    const signal = latestLoad.begin();
    const { data, error } = await api.bookingActivity(id, orgId);
    // A newer read has started since: its answer is the one to show.
    if (signal.aborted) return;
    if (!data) {
      // Once loaded, a failed refresh keeps the activity and the comment box
      // on screen and shows the error over them.
      dispatch({
        type: "failed",
        message: error ?? "Could not load the activity.",
      });
      return;
    }
    setRowsReadFor(linkKey);
    dispatch({ type: "loaded", activity: data });
    if (data.unreadMentions > 0) {
      // A failure only leaves the notifications unread; nothing to show.
      void api.markBookingNotificationsRead(orgId, id);
    }
    if (data.canComment) {
      const picker = await api.bookingMentionCandidates(id, orgId);
      if (signal.aborted) return;
      setCandidates(picker.data);
    }
  }, [id, orgId, linkKey, latestLoad]);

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
  const shownRows = rows ?? [];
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
          ref={listRef}
          style={styles.flex}
          contentContainerStyle={styles.list}
          data={shownRows}
          keyExtractor={(row) => row.id}
          onScrollToIndexFailed={onScrollToIndexFailed}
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
          extraData={highlighted}
          renderItem={({ item }) => (
            <ActivityNote
              row={item}
              highlighted={item.id === highlighted}
              reduceMotion={reduceMotion}
            />
          )}
        />
      </KeyboardAvoidingView>
    </View>
  );
}

/**
 * One note of the activity.
 *
 * @param props.highlighted - The note is the comment a link opened: tinted
 *   now, the tint fading once this turns false
 * @param props.reduceMotion - Drop the tint at once instead of fading it
 */
const ActivityNote = memo(function ActivityNote({
  row,
  highlighted,
  reduceMotion,
}: {
  row: ActivityRow;
  highlighted: boolean;
  reduceMotion: boolean;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const { formatDateTime, formatDate } = useDateFormatter();
  const noteRef = useRef<ComponentRef<typeof View>>(null);
  const tint = useRef(new Animated.Value(highlighted ? 1 : 0)).current;
  // Whether this note has been tinted, so only a tinted note ever fades.
  const wasHighlightedRef = useRef(false);

  useEffect(() => {
    if (highlighted) {
      wasHighlightedRef.current = true;
      tint.setValue(1);
      // Screen readers start at the comment the link opened.
      const node = noteRef.current ? findNodeHandle(noteRef.current) : null;
      if (node) AccessibilityInfo.setAccessibilityFocus(node);
      return;
    }
    if (!wasHighlightedRef.current || reduceMotion) {
      // Never tinted, a fade cut short, or Reduce Motion on: the tint goes
      // at once, with no animation.
      wasHighlightedRef.current = false;
      tint.setValue(0);
      return;
    }
    wasHighlightedRef.current = false;
    const fade = Animated.timing(tint, {
      toValue: 0,
      duration: HIGHLIGHT_FADE_MS,
      useNativeDriver: true,
    });
    fade.start();
    return () => fade.stop();
  }, [highlighted, reduceMotion, tint]);
  const baseUrl = getActiveServer().baseUrl;
  // A comment shows the text and mention runs the server sanitized; a
  // system note is read from its Markdoc, whose link tags open screens and
  // whose typed values never hide an outside link (as on the web).
  const segments = useMemo(
    () =>
      row.runs
        ? commentSegments(row.runs)
        : markdocToSegments(
            row.content,
            { date: (iso) => formatDate(iso), status: formatStatus },
            baseUrl,
            { allowExternalLinks: false }
          ),
    [row.runs, row.content, baseUrl, formatDate]
  );
  const plainText = row.runs
    ? row.runs.map((run) => run.text).join("")
    : row.content;

  return (
    <View
      ref={noteRef}
      style={[styles.note, row.isUpdate && styles.noteUpdate]}
      testID={`activity-note-${row.id}`}
    >
      <Animated.View
        pointerEvents="none"
        style={[styles.noteTint, { opacity: tint }]}
        testID={highlighted ? "activity-note-highlighted" : undefined}
      />
      <View style={styles.noteHeader}>
        <View style={styles.noteAuthor}>
          <Ionicons
            name={row.isUpdate ? "refresh-outline" : "chatbubble-outline"}
            size={14}
            color={colors.muted}
          />
          <Text style={styles.noteAuthorName}>{row.authorName}</Text>
        </View>
        <Text
          style={styles.noteTime}
          accessibilityLabel={formatDateTime(row.createdAt)}
        >
          {timeAgo(row.createdAt)}
        </Text>
      </View>
      <LinkedParagraph
        text={plainText}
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
  // Over the note's own border, under its text: the web's primary-50 fill
  // and primary-300 border.
  noteTint: {
    position: "absolute",
    top: -1,
    left: -1,
    right: -1,
    bottom: -1,
    borderRadius: borderRadius.lg,
    borderWidth: 1,
    borderColor: colors.primaryLight,
    backgroundColor: colors.primaryBg,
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
