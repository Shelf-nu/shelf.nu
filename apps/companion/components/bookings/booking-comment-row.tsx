/**
 * One comment in a booking's comments list: who wrote it, when, and the text
 * with its links tappable, read the way the asset screen reads its notes
 * (`markdocToSegments`, see `components/asset-detail/notes-section.tsx`).
 *
 * A comment opened from a push or a link is drawn highlighted for a moment.
 *
 * @see {@link file://../../app/(tabs)/bookings/activity.tsx} the comments screen
 * @see {@link file://../../lib/note-plain-text.ts} `markdocToSegments`
 */
import { memo, useMemo } from "react";
import { Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { formatDate } from "@shelf/datetime";
import type { BookingComment } from "@/lib/api";
import { bookingCommentAuthorName } from "@/lib/api/booking-activity-payload";
import { borderRadius, fontSize, formatStatus, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import { markdocToSegments, type MentionNames } from "@/lib/note-plain-text";
import { getActiveServer } from "@/lib/server/active-server";
import { useTheme } from "@/lib/theme-context";
import { useDateFormatter } from "@/lib/use-date-formatter";
import { LinkedParagraph } from "@/components/links/linked-paragraph";

/** Props of {@link BookingCommentRow}. */
type BookingCommentRowProps = {
  comment: BookingComment;
  /** The name per user id for the comment's mention tags. */
  mentionNames: MentionNames;
  /** True while the row is the comment a push or link pointed at. */
  highlighted: boolean;
};

/**
 * A booking comment, as a card.
 *
 * @param props.comment - The comment
 * @param props.mentionNames - Names for its mention tags
 * @param props.highlighted - Draws the row highlighted
 */
export const BookingCommentRow = memo(function BookingCommentRow({
  comment,
  mentionNames,
  highlighted,
}: BookingCommentRowProps) {
  const { colors } = useTheme();
  const styles = useStyles();
  const { prefs, formatDateTime } = useDateFormatter();
  // The connected server, read each render: a comment link resolves against it.
  const baseUrl = getActiveServer().baseUrl;
  const segments = useMemo(
    () =>
      markdocToSegments(
        comment.content,
        {
          date: (iso) => formatDate(iso, prefs),
          status: formatStatus,
        },
        baseUrl,
        // A person wrote it, so its Markdown links read as their labels, as
        // on the web, and its paragraphs and lines stay as they were typed.
        { allowExternalLinks: true, multiline: true },
        mentionNames
      ),
    [comment.content, prefs, baseUrl, mentionNames]
  );
  const author = bookingCommentAuthorName(comment);
  const time = formatDateTime(comment.createdAt);

  return (
    <View
      style={[styles.card, highlighted && styles.cardHighlighted]}
      accessibilityLabel={`Comment by ${author}, ${time}`}
    >
      <View style={styles.header}>
        <View style={styles.authorRow}>
          <View style={styles.avatar}>
            <Ionicons
              name="chatbubble-outline"
              size={12}
              color={colors.primaryForeground}
            />
          </View>
          <Text style={styles.author}>{author}</Text>
        </View>
        <Text style={styles.time}>{time}</Text>
      </View>
      <LinkedParagraph
        text={comment.content}
        segments={segments}
        style={styles.content}
        selectable
      />
    </View>
  );
});

const useStyles = createStyles((colors) => ({
  card: {
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  cardHighlighted: {
    borderColor: colors.primary,
    backgroundColor: colors.primaryBg,
  },
  // Wraps, so the full name shows at any text size: the time drops below a
  // name that leaves it no room.
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    alignItems: "center",
    columnGap: spacing.sm,
    rowGap: spacing.xs,
    marginBottom: spacing.xs,
  },
  authorRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    flexShrink: 1,
  },
  avatar: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: colors.iconDefault,
    justifyContent: "center",
    alignItems: "center",
  },
  author: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.foreground,
    flexShrink: 1,
  },
  time: { fontSize: fontSize.xs, color: colors.mutedLight },
  content: {
    fontSize: fontSize.base,
    color: colors.foregroundSecondary,
    lineHeight: 20,
  },
}));
