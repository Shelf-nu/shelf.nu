/**
 * The comment box of a booking's activity, with an "@" picker.
 *
 * Typing "@" after a space (or at the start) opens a list of the people and
 * groups the server lets this author mention on this booking
 * (`GET .../mention-candidates`, the web picker's own list). Picking one puts
 * `@Name ` in the text. On send, `buildCommentSubmission` turns every picked
 * name still in the text into a numbered placeholder with its id, the body
 * the web editor sends, and the server decides who is mentioned and told.
 *
 * @see {@link file://../../lib/mentions.ts}
 * @see {@link file://../../app/(tabs)/bookings/activity.tsx}
 */
import { memo, useCallback, useMemo, useReducer, useState } from "react";
import {
  ActivityIndicator,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  type TextInputSelectionChangeEvent,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { MentionCandidatesResponse } from "@/lib/api";
import { borderRadius, fontSize, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import {
  composerQuery,
  composerReducer,
  composerSubmission,
  EMPTY_COMPOSER,
} from "@/lib/comment-composer";
import { filterMentionOptions, type CommentSubmission } from "@/lib/mentions";
import { useTheme } from "@/lib/theme-context";

/**
 * The longest comment the web note form accepts. MIRROR of
 * `NOTE_MAX_CONTENT_LENGTH` in `apps/webapp/app/utils/constants.ts`; the
 * server enforces it.
 */
const COMMENT_MAX_LENGTH = 5000;

/** The picker's height cap: three and a half rows, the rest scrolls. */
const PICKER_MAX_HEIGHT = 44 * 3.5 + 8;

/**
 * Props of {@link BookingCommentComposer}.
 *
 * @property candidates - Who may be mentioned; null while loading or when the
 *   list could not be read (the box still sends plain comments)
 * @property onSend - Sends the comment; resolves true when it was saved, so
 *   the box clears
 */
type BookingCommentComposerProps = {
  candidates: MentionCandidatesResponse | null;
  onSend: (comment: CommentSubmission) => Promise<boolean>;
};

/** The comment box with its "@" picker. */
export const BookingCommentComposer = memo(function BookingCommentComposer({
  candidates,
  onSend,
}: BookingCommentComposerProps) {
  const { colors } = useTheme();
  const styles = useStyles();
  const [state, dispatch] = useReducer(composerReducer, EMPTY_COMPOSER);
  const [isSending, setIsSending] = useState(false);

  const query = useMemo(() => composerQuery(state), [state]);
  const options = useMemo(
    () =>
      query && candidates
        ? filterMentionOptions(
            candidates,
            query.query,
            state.picks.map(({ id }) => id)
          )
        : [],
    [query, candidates, state.picks]
  );

  const onSelectionChange = useCallback(
    (event: TextInputSelectionChangeEvent) =>
      dispatch({ type: "select", selection: event.nativeEvent.selection }),
    []
  );
  const onChangeText = useCallback(
    (text: string) => dispatch({ type: "change", text }),
    []
  );

  const send = useCallback(async () => {
    const submission = composerSubmission(state);
    if (!submission || isSending) return;
    setIsSending(true);
    const saved = await onSend(submission);
    setIsSending(false);
    // A comment that did not save stays in the box, to send again. So does
    // anything typed while it was on its way: only the sent text is cleared.
    if (saved) dispatch({ type: "sent", text: state.text });
  }, [state, isSending, onSend]);

  const sendDisabled = !state.text.trim() || isSending;

  return (
    <View style={styles.container}>
      <View style={styles.inputRow}>
        <TextInput
          style={styles.input}
          value={state.text}
          onChangeText={onChangeText}
          selection={state.forcedSelection ?? undefined}
          onSelectionChange={onSelectionChange}
          placeholder="Write a comment, @ to mention"
          placeholderTextColor={colors.placeholderText}
          multiline
          maxLength={COMMENT_MAX_LENGTH}
          accessibilityLabel="Write a comment"
          accessibilityHint="Type @ to mention someone"
          testID="booking-comment-input"
        />
        <TouchableOpacity
          style={[styles.sendButton, sendDisabled && styles.sendDisabled]}
          onPress={send}
          disabled={sendDisabled}
          accessibilityRole="button"
          accessibilityLabel="Post comment"
          accessibilityState={{ disabled: sendDisabled }}
          testID="booking-comment-send"
        >
          {isSending ? (
            <ActivityIndicator size="small" color={colors.primaryForeground} />
          ) : (
            <Ionicons name="send" size={16} color={colors.primaryForeground} />
          )}
        </TouchableOpacity>
      </View>
      {/* Below the box, so the box never moves while the picker opens, and
          capped so it stays above the keyboard on a small phone. */}
      {options.length > 0 ? (
        <ScrollView
          style={styles.picker}
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          accessibilityRole="menu"
          accessibilityLabel="People you can mention"
          testID="mention-picker"
        >
          {options.map((option) => (
            <TouchableOpacity
              key={option.id}
              style={styles.option}
              onPress={() => dispatch({ type: "pick", option })}
              accessibilityRole="menuitem"
              accessibilityLabel={`Mention ${option.name}`}
              accessibilityHint={option.description}
              testID={`mention-option-${option.id}`}
            >
              <Ionicons
                name={option.description ? "people-outline" : "person-outline"}
                size={16}
                color={colors.muted}
              />
              <View style={styles.optionText}>
                <Text style={styles.optionName} numberOfLines={1}>
                  {option.name}
                </Text>
                {option.description ? (
                  <Text style={styles.optionDescription} numberOfLines={1}>
                    {option.description}
                  </Text>
                ) : null}
              </View>
            </TouchableOpacity>
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
});

const useStyles = createStyles((colors, shadows) => ({
  container: { gap: spacing.sm },
  picker: {
    maxHeight: PICKER_MAX_HEIGHT,
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: "hidden",
    ...shadows.sm,
  },
  option: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    minHeight: 44,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderLight,
  },
  optionText: { flex: 1 },
  optionName: {
    fontSize: fontSize.base,
    fontWeight: "500",
    color: colors.foreground,
  },
  optionDescription: { fontSize: fontSize.sm, color: colors.muted },
  inputRow: { flexDirection: "row", alignItems: "flex-end", gap: spacing.sm },
  input: {
    flex: 1,
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    borderWidth: 1,
    borderColor: colors.gray300,
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    fontSize: fontSize.base,
    color: colors.foreground,
    minHeight: 44,
    maxHeight: 120,
  },
  sendButton: {
    backgroundColor: colors.primary,
    width: 44,
    height: 44,
    borderRadius: 22,
    justifyContent: "center",
    alignItems: "center",
  },
  sendDisabled: { opacity: 0.4 },
}));
