/**
 * Create-booking screen.
 *
 * Renders the form for creating a new booking (name, description, custodian,
 * start/end date-time, optional tags). On submit the booking is created as a
 * DRAFT and the user is taken to its detail screen, where assets/kits are added
 * via the availability picker / scanner — mirroring the web "create then
 * manage-assets" flow.
 *
 * Validation (future date, working-hours, buffer, max-length, required-tags) is
 * enforced server-side by the shared `BookingFormSchema`; this screen surfaces
 * those messages. Dates are sent as local wire strings (`yyyy-MM-dd'T'HH:mm`)
 * plus the device IANA `timeZone`, since native clients have no client-hint
 * cookie.
 *
 * @see {@link file://../assets/new.tsx} the asset-create screen this mirrors.
 */

import { useState, useEffect, useCallback, useRef } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useDiscardGuard } from "@/hooks/use-discard-guard";
import { useRevealFocusedField } from "@/hooks/use-reveal-focused-field";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import { api, type BookingTag, type TeamMember } from "@/lib/api";
import { useOrg } from "@/lib/org-context";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import {
  instantFromWallClockInZone,
  wallClockOnDayInZone,
  wallClockWireInZone,
} from "@shelf/datetime";
import { countCharacters } from "@/lib/asset-description";
import { keepEndAfterStart } from "@/lib/booking-dates";
import {
  BOOKING_DESCRIPTION_MAX_LENGTH,
  BOOKING_DESCRIPTION_TOO_LONG_MESSAGE,
  isBookingDescriptionTooLong,
} from "@/lib/booking-description";
import { useDateFormatter } from "@/lib/use-date-formatter";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { labelForRequired } from "@/lib/a11y";
import { TeamMemberPicker } from "@/components/team-member-picker";
import { DateTimeField } from "@/components/date-time-field";
import { CharacterCount } from "@/components/shared/character-count";
import { ErrorBoundary } from "@/components/error-boundary";

/**
 * The default booking window — 09:00-17:00 as `timeZone` reads it, on `day`
 * when one is given and on tomorrow otherwise.
 *
 * Both are real instants. The day and the hours are resolved in `timeZone`, so
 * the window means the same wall clock regardless of where the device is. The
 * start never seeds in the past: it is clamped to ten minutes from now, the
 * earliest start the server accepts.
 *
 * @param timeZone - the acting user's preference zone
 * @param day - a `YYYY-MM-DD` calendar date, as the calendar lens keys its days
 * @returns the start and end instants of the default window
 */
function defaultBookingWindow(
  timeZone: string,
  day?: string
): { from: Date; to: Date } {
  // The shape check is not enough on its own: it passes "2026-13-45", which
  // `instantFromWallClockInZone` would silently roll forward into 2027. Round
  // trip through a Date and keep the value only if every part survives.
  const parts = /^\d{4}-\d{2}-\d{2}$/.test(day ?? "")
    ? (day as string).split("-").map(Number)
    : null;
  const probe = parts ? new Date(parts[0], parts[1] - 1, parts[2]) : null;
  const onDay =
    parts &&
    probe &&
    probe.getFullYear() === parts[0] &&
    probe.getMonth() === parts[1] - 1 &&
    probe.getDate() === parts[2]
      ? parts
      : null;
  if (onDay) {
    const at = (hour: number) =>
      instantFromWallClockInZone(
        { year: onDay[0], month: onDay[1], day: onDay[2], hour, minute: 0 },
        timeZone
      );
    // A booking can only start in the future, so the seed is clamped to ten
    // minutes from now — the same earliest-start the server holds submissions
    // to. Without the clamp, opening the form from today's panel after 09:00
    // (or from a past day left on the back stack) seeds a start the server
    // rejects on an untouched form.
    // Ceil to the next whole minute: flooring the seconds could land up to
    // 59s inside the ten-minute minimum and fail an untouched form.
    const earliest = new Date(
      Math.ceil((Date.now() + 10 * 60 * 1000) / 60_000) * 60_000
    );
    const from = at(9) < earliest ? earliest : at(9);
    // Keep the day's 17:00 end when it still leaves a window; once the clamp
    // passes it, fall back to the same eight-hour span 09:00–17:00 describes.
    const to =
      at(17) > from ? at(17) : new Date(from.getTime() + 8 * 60 * 60 * 1000);
    return { from, to };
  }
  const now = new Date();
  return {
    from: wallClockOnDayInZone(now, 1, 9, 0, timeZone),
    to: wallClockOnDayInZone(now, 1, 17, 0, timeZone),
  };
}

export default function CreateBookingScreen() {
  return (
    <ErrorBoundary screenName="Create booking">
      <CreateBookingContent />
    </ErrorBoundary>
  );
}

function CreateBookingContent() {
  const router = useRouter();
  /**
   * The calendar lens opens this screen from a day panel, so the booking
   * defaults to the day the panel is showing rather than to tomorrow.
   */
  const { day } = useLocalSearchParams<{ day?: string }>();
  const { currentOrg } = useOrg();
  const { colors } = useTheme();
  const styles = useStyles();
  const descriptionReveal = useRevealFocusedField();
  // `from`/`to` are real instants throughout. Both pickers are driven in the
  // preference zone via `timeZoneName`, so what the user picks, what the labels
  // render, and what the detail screen shows after saving are one wall clock.
  const { formatDateTime, prefs } = useDateFormatter();

  // ── Form state ──────────────────────────────────
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [custodian, setCustodian] = useState<TeamMember | null>(null);
  // Default to a sensible working window (9:00–17:00) so the form is one-tap
  // usable; the user can still adjust either picker.
  const [initialWindow] = useState(() =>
    defaultBookingWindow(prefs.timeZone, day)
  );
  const [from, setFrom] = useState<Date | null>(initialWindow.from);
  const [to, setTo] = useState<Date | null>(initialWindow.to);
  // Capture the default window so a date-only change still counts as an unsaved
  // edit in the discard guard below. Re-seeding keeps these in step.
  const initialFromRef = useRef(from?.getTime() ?? null);
  const initialToRef = useRef(to?.getTime() ?? null);
  // Whether the user has picked a date themselves; gates the re-seed below.
  const datesTouchedRef = useRef(false);
  const [selectedTagIds, setSelectedTagIds] = useState<Set<string>>(new Set());
  const [isSubmitting, setIsSubmitting] = useState(false);

  // ── Picker visibility ───────────────────────────
  const [showCustodianPicker, setShowCustodianPicker] = useState(false);
  const [showFromPicker, setShowFromPicker] = useState(false);
  const [showToPicker, setShowToPicker] = useState(false);

  // ── Tags (optional; may be required server-side) ──
  const [tags, setTags] = useState<BookingTag[]>([]);

  useEffect(() => {
    if (!currentOrg) return;
    let active = true;
    api.bookingTags(currentOrg.id).then(({ data }) => {
      if (active && data?.tags) setTags(data.tags);
    });
    return () => {
      active = false;
    };
  }, [currentOrg]);

  // ── Unsaved-changes guard ───────────────────────
  const didSubmitRef = useRef(false);
  const hasUnsavedChanges =
    name.trim().length > 0 ||
    description.trim().length > 0 ||
    !!custodian ||
    selectedTagIds.size > 0 ||
    (from ? from.getTime() : null) !== initialFromRef.current ||
    (to ? to.getTime() : null) !== initialToRef.current;

  useDiscardGuard({
    active: hasUnsavedChanges,
    decide: () => (didSubmitRef.current ? "leave" : "prompt"),
    title: "Discard booking?",
    message: "You have unsaved changes. Are you sure you want to leave?",
  });

  // ── Date pickers ────────────────────────────────
  const closeFromPicker = useCallback(() => setShowFromPicker(false), []);
  const closeToPicker = useCallback(() => setShowToPicker(false), []);

  const onFromConfirm = useCallback(
    (selected: Date) => {
      setShowFromPicker(false);
      datesTouchedRef.current = true;
      setFrom(selected);
      setTo((prev) => keepEndAfterStart(prev, selected, prefs.timeZone));
    },
    [prefs.timeZone]
  );

  const onToConfirm = useCallback((selected: Date) => {
    setShowToPicker(false);
    datesTouchedRef.current = true;
    setTo(selected);
  }, []);

  // The preference zone arrives with the user profile, so on a cold start this
  // screen can mount while `/me` is still in flight — at which point
  // `formatPrefs` still holds the device-zone fallback and the seeded window
  // means the wrong wall clock. Re-seed once the real zone lands, but never over
  // a date the user has already picked.
  useEffect(() => {
    if (datesTouchedRef.current) return;
    const seeded = defaultBookingWindow(prefs.timeZone, day);
    setFrom(seeded.from);
    setTo(seeded.to);
    initialFromRef.current = seeded.from.getTime();
    initialToRef.current = seeded.to.getTime();
  }, [prefs.timeZone, day]);

  const toggleTag = useCallback((id: string) => {
    setSelectedTagIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const descriptionTooLong = isBookingDescriptionTooLong(description);

  // ── Submit ──────────────────────────────────────
  const handleSubmit = async () => {
    if (!currentOrg) return;
    if (name.trim().length < 2) {
      Alert.alert("Validation", "Name must be at least 2 characters.");
      return;
    }
    if (descriptionTooLong) {
      Alert.alert("Validation", BOOKING_DESCRIPTION_TOO_LONG_MESSAGE);
      return;
    }
    if (!custodian) {
      Alert.alert("Validation", "Please select a custodian.");
      return;
    }
    if (!from || !to) {
      Alert.alert("Validation", "Please choose start and end date-times.");
      return;
    }
    if (to <= from) {
      Alert.alert("Validation", "End date must be after the start date.");
      return;
    }

    setIsSubmitting(true);
    const { data, error } = await api.createBooking(currentOrg.id, {
      name: name.trim(),
      description: description.trim() || undefined,
      custodianTeamMemberId: custodian.id,
      startDate: wallClockWireInZone(from, prefs.timeZone),
      endDate: wallClockWireInZone(to, prefs.timeZone),
      // The wire strings carry no offset, so the zone they were written in has
      // to travel with them — that is the preference zone the pickers edit in.
      timeZone: prefs.timeZone,
      tags: selectedTagIds.size > 0 ? Array.from(selectedTagIds) : undefined,
    });
    setIsSubmitting(false);

    if (error || !data) {
      Alert.alert("Couldn't create booking", error || "Please try again.");
      return;
    }

    didSubmitRef.current = true;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

    // Go to the new DRAFT booking — assets/kits are added there.
    router.replace(`/(tabs)/bookings/${data.booking.id}`);
  };

  const canSubmit =
    name.trim().length >= 2 &&
    !descriptionTooLong &&
    !!custodian &&
    !!from &&
    !!to &&
    !isSubmitting;

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      keyboardVerticalOffset={100}
    >
      <ScrollView
        {...descriptionReveal.scrollViewProps}
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        {/* ── Name (required) ──────────────────────── */}
        <View style={styles.field}>
          <Text style={styles.label}>
            Name <Text style={styles.required}>*</Text>
          </Text>
          <TextInput
            style={styles.input}
            value={name}
            onChangeText={setName}
            placeholder="e.g. Studio 3 — Friday session"
            placeholderTextColor={colors.placeholderText}
            autoFocus
            returnKeyType="next"
            maxLength={100}
            accessibilityLabel={labelForRequired("Booking name")}
          />
          {name.length > 0 && name.trim().length < 2 && (
            <Text
              style={styles.errorHint}
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              Must be at least 2 characters
            </Text>
          )}
        </View>

        {/* ── Description (optional) ───────────────── */}
        <View style={styles.field} {...descriptionReveal.fieldProps}>
          <Text style={styles.label}>Description</Text>
          <TextInput
            {...descriptionReveal.inputProps}
            style={[styles.input, styles.textArea]}
            value={description}
            onChangeText={setDescription}
            placeholder="Optional notes..."
            placeholderTextColor={colors.placeholderText}
            multiline
            textAlignVertical="top"
            accessibilityLabel="Description"
          />
          <CharacterCount
            count={countCharacters(description)}
            max={BOOKING_DESCRIPTION_MAX_LENGTH}
          />
          {descriptionTooLong && (
            <Text
              style={styles.errorHint}
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              {BOOKING_DESCRIPTION_TOO_LONG_MESSAGE}
            </Text>
          )}
        </View>

        {/* ── Custodian (required) ─────────────────── */}
        <View style={styles.field}>
          <Text style={styles.label}>
            Custodian <Text style={styles.required}>*</Text>
          </Text>
          <TouchableOpacity
            style={styles.pickerButton}
            onPress={() => setShowCustodianPicker(true)}
            accessibilityRole="button"
            accessibilityLabel={
              custodian
                ? `Custodian: ${custodian.name}, tap to change`
                : "Select a custodian"
            }
          >
            {custodian ? (
              <View style={styles.pickerSelected}>
                <Ionicons
                  name="person-outline"
                  size={16}
                  color={colors.iconDefault}
                />
                <Text style={styles.pickerSelectedText}>{custodian.name}</Text>
              </View>
            ) : (
              <Text style={styles.pickerPlaceholder}>
                Select a custodian...
              </Text>
            )}
            <Ionicons
              name="chevron-forward"
              size={18}
              color={colors.mutedLight}
            />
          </TouchableOpacity>
        </View>

        {/* ── Start / End date-time (required) ─────── */}
        <View style={styles.field}>
          <Text style={styles.label}>
            Starts <Text style={styles.required}>*</Text>
          </Text>
          <TouchableOpacity
            style={styles.pickerButton}
            onPress={() => {
              setShowFromPicker((o) => !o);
              setShowToPicker(false);
            }}
            accessibilityRole="button"
            accessibilityLabel={
              from
                ? `Starts ${formatDateTime(from)}, tap to change`
                : "Choose start"
            }
          >
            <Text
              style={
                from ? styles.pickerSelectedText : styles.pickerPlaceholder
              }
            >
              {from ? formatDateTime(from) : "Choose start date & time..."}
            </Text>
            <Ionicons
              name="calendar-outline"
              size={18}
              color={colors.mutedLight}
            />
          </TouchableOpacity>
          {showFromPicker && (
            <DateTimeField
              value={from ?? new Date()}
              timeZoneName={prefs.timeZone}
              onConfirm={onFromConfirm}
              onCancel={closeFromPicker}
              inlineStyle={styles.dateInlineWrap}
              accentColor={colors.primary}
            />
          )}
        </View>

        <View style={styles.field}>
          <Text style={styles.label}>
            Ends <Text style={styles.required}>*</Text>
          </Text>
          <TouchableOpacity
            style={styles.pickerButton}
            onPress={() => {
              setShowToPicker((o) => !o);
              setShowFromPicker(false);
            }}
            accessibilityRole="button"
            accessibilityLabel={
              to ? `Ends ${formatDateTime(to)}, tap to change` : "Choose end"
            }
          >
            <Text
              style={to ? styles.pickerSelectedText : styles.pickerPlaceholder}
            >
              {to ? formatDateTime(to) : "Choose end date & time..."}
            </Text>
            <Ionicons
              name="calendar-outline"
              size={18}
              color={colors.mutedLight}
            />
          </TouchableOpacity>
          {showToPicker && (
            <DateTimeField
              value={to ?? from ?? new Date()}
              timeZoneName={prefs.timeZone}
              minimumDate={from ?? undefined}
              onConfirm={onToConfirm}
              onCancel={closeToPicker}
              inlineStyle={styles.dateInlineWrap}
              accentColor={colors.primary}
            />
          )}
        </View>

        {/* ── Tags (optional) ──────────────────────── */}
        {tags.length > 0 && (
          <View style={styles.field}>
            <Text style={styles.label}>Tags</Text>
            <View style={styles.tagRow}>
              {tags.map((tag) => {
                const selected = selectedTagIds.has(tag.id);
                return (
                  <TouchableOpacity
                    key={tag.id}
                    style={[styles.tagChip, selected && styles.tagChipSelected]}
                    onPress={() => toggleTag(tag.id)}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityLabel={`Tag ${tag.name}${
                      selected ? ", selected" : ""
                    }`}
                  >
                    <Text
                      style={[
                        styles.tagChipText,
                        selected && styles.tagChipTextSelected,
                      ]}
                    >
                      {tag.name}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        )}

        <Text style={styles.assetsHint}>
          You&apos;ll add assets and kits on the next screen, after the booking
          is created.
        </Text>
      </ScrollView>

      {/* ── Bottom action bar ──────────────────────── */}
      <View style={styles.bottomBar}>
        <TouchableOpacity
          style={[
            styles.submitButton,
            !canSubmit && styles.submitButtonDisabled,
          ]}
          disabled={!canSubmit}
          onPress={handleSubmit}
          accessibilityLabel={
            isSubmitting ? "Creating booking" : "Create booking"
          }
          accessibilityRole="button"
        >
          {isSubmitting ? (
            <ActivityIndicator color={colors.primaryForeground} size="small" />
          ) : (
            <>
              <Ionicons
                name="add-circle"
                size={20}
                color={colors.primaryForeground}
              />
              <Text style={styles.submitButtonText}>Create Booking</Text>
            </>
          )}
        </TouchableOpacity>
      </View>

      {/* ── Custodian picker (modal) ───────────────── */}
      {currentOrg && (
        <TeamMemberPicker
          visible={showCustodianPicker}
          orgId={currentOrg.id}
          onSelect={(member) => {
            setCustodian(member);
            setShowCustodianPicker(false);
          }}
          onClose={() => setShowCustodianPicker(false)}
        />
      )}
    </KeyboardAvoidingView>
  );
}

const useStyles = createStyles((colors, shadows) => ({
  container: {
    flex: 1,
    backgroundColor: colors.backgroundSecondary,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    padding: spacing.lg,
    paddingBottom: 120,
  },
  field: {
    marginBottom: spacing.lg,
  },
  label: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
    marginBottom: spacing.xs,
  },
  required: {
    color: colors.error,
  },
  input: {
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.sm,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: fontSize.lg,
    color: colors.foreground,
    ...shadows.sm,
  },
  textArea: {
    // Grows with the text to about ten lines, then scrolls inside. A
    // `numberOfLines` prop would cap it at that many lines on iOS.
    minHeight: 80,
    maxHeight: 260,
    paddingTop: 12,
  },
  errorHint: {
    fontSize: fontSize.sm,
    color: colors.error,
    marginTop: 4,
  },
  pickerButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.sm,
    paddingHorizontal: 14,
    paddingVertical: 12,
    ...shadows.sm,
  },
  pickerPlaceholder: {
    fontSize: fontSize.lg,
    color: colors.mutedLight,
  },
  pickerSelected: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  pickerSelectedText: {
    fontSize: fontSize.lg,
    color: colors.foreground,
    fontWeight: "500",
  },
  dateInlineWrap: {
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.sm,
    marginTop: spacing.xs,
    paddingHorizontal: spacing.sm,
  },
  tagRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
  },
  tagChip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: borderRadius.pill,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.border,
  },
  tagChipSelected: {
    backgroundColor: colors.primary,
    borderColor: colors.primary,
  },
  tagChipText: {
    fontSize: fontSize.sm,
    fontWeight: "500",
    color: colors.muted,
  },
  tagChipTextSelected: {
    color: colors.primaryForeground,
  },
  assetsHint: {
    fontSize: fontSize.sm,
    color: colors.mutedLight,
    textAlign: "center",
    paddingHorizontal: spacing.lg,
    marginTop: spacing.sm,
  },
  bottomBar: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    paddingBottom: spacing.xxxl,
    backgroundColor: colors.white,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    ...shadows.lg,
  },
  submitButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.primary,
    paddingVertical: 14,
    borderRadius: borderRadius.md,
    gap: spacing.sm,
  },
  submitButtonDisabled: {
    opacity: 0.5,
  },
  submitButtonText: {
    color: colors.primaryForeground,
    fontSize: fontSize.lg,
    fontWeight: "600",
  },
}));
