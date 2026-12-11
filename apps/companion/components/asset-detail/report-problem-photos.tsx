/**
 * ReportProblemPhotos: the photos part of the "Report an issue" sheet.
 *
 * A thumbnail of each attached photo with its remove button, an "Add photo"
 * tile while the report holds fewer than `PROBLEM_REPORT_MAX_PHOTOS`, and the
 * line that says what the field accepts. It only draws: the sheet picks the
 * photos and keeps the list (`reportFormReducer`).
 *
 * Core React Native only (`Image`, not `expo-image`), like the sheet.
 *
 * @see {@link file://./report-problem-sheet.tsx} the sheet it sits in
 * @see {@link file://../../lib/problem-report.ts} the list's rules
 */
import {
  ActivityIndicator,
  Image,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import {
  PROBLEM_REPORT_LABELS,
  PROBLEM_REPORT_MAX_PHOTOS,
} from "@shelf/labels";
import { borderRadius, fontSize, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import type { ReportPhoto } from "@/lib/problem-report";
import { useTheme } from "@/lib/theme-context";

/** Edge of a thumbnail and of the add tile, in points. */
const TILE_SIZE = 80;

type Props = {
  /** The attached photos, in the order they are sent. */
  photos: readonly ReportPhoto[];
  /** Whether the form takes another photo now: `canAddReportPhoto`. */
  canAdd: boolean;
  /** A picked photo is being prepared: the add tile shows progress. */
  adding: boolean;
  /** The report is sending: no photo can be removed. */
  disabled: boolean;
  /** Starts adding a photo (camera or library). */
  onAdd: () => void;
  /** Removes the photo with this `uri`. */
  onRemove: (uri: string) => void;
};

/**
 * The photos field of the report sheet.
 *
 * @param props - See {@link Props}.
 * @returns The label, the thumbnails with the add tile, and the hint
 */
export function ReportProblemPhotos({
  photos,
  canAdd,
  adding,
  disabled,
  onAdd,
  onRemove,
}: Props) {
  const { colors } = useTheme();
  const styles = useStyles();
  const addDisabled = !canAdd || adding;

  return (
    <View style={styles.section}>
      <Text style={styles.label}>{PROBLEM_REPORT_LABELS.PHOTOS}</Text>
      <View style={styles.row}>
        {photos.map((photo, index) => (
          <View key={photo.uri} style={styles.tile}>
            <Image
              source={{ uri: photo.uri }}
              style={styles.thumbnail}
              resizeMode="cover"
              accessible
              accessibilityRole="image"
              accessibilityLabel={`Photo ${index + 1}`}
            />
            <TouchableOpacity
              testID={`report-problem-remove-photo-${index + 1}`}
              style={[styles.removeButton, disabled && styles.disabled]}
              onPress={() => onRemove(photo.uri)}
              disabled={disabled}
              accessibilityRole="button"
              accessibilityLabel={`Remove photo ${index + 1}`}
              accessibilityState={{ disabled }}
            >
              <View style={styles.removeBadge}>
                <Ionicons name="close" size={16} color="#FFFFFF" />
              </View>
            </TouchableOpacity>
          </View>
        ))}
        {/* Hidden at the cap; off while a photo is prepared or the report
            sends, so the row keeps its shape under Send. */}
        {photos.length < PROBLEM_REPORT_MAX_PHOTOS ? (
          <TouchableOpacity
            testID="report-problem-add-photo"
            style={[
              styles.tile,
              styles.addTile,
              addDisabled && styles.disabled,
            ]}
            onPress={onAdd}
            disabled={addDisabled}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel={PROBLEM_REPORT_LABELS.ADD_PHOTO}
            accessibilityHint={PROBLEM_REPORT_LABELS.PHOTOS_HINT}
            accessibilityState={{ disabled: addDisabled, busy: adding }}
          >
            {adding ? (
              <ActivityIndicator color={colors.primary} />
            ) : (
              <Ionicons
                name="camera-outline"
                size={24}
                color={colors.primary}
              />
            )}
            <Text style={styles.addText} numberOfLines={2}>
              {PROBLEM_REPORT_LABELS.ADD_PHOTO}
            </Text>
          </TouchableOpacity>
        ) : null}
      </View>
      <Text style={styles.hint}>{PROBLEM_REPORT_LABELS.PHOTOS_HINT}</Text>
    </View>
  );
}

const useStyles = createStyles((colors) => ({
  section: {
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  label: {
    fontSize: fontSize.sm,
    fontWeight: "500",
    color: colors.foregroundSecondary,
  },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
  },
  tile: {
    width: TILE_SIZE,
    height: TILE_SIZE,
  },
  thumbnail: {
    width: TILE_SIZE,
    height: TILE_SIZE,
    borderRadius: borderRadius.lg,
    backgroundColor: colors.backgroundTertiary,
  },
  // A 44pt target inside the thumbnail's corner: a target reaching past the
  // tile would not receive touches on Android.
  removeButton: {
    position: "absolute",
    top: 0,
    right: 0,
    width: 44,
    height: 44,
    alignItems: "flex-end",
    justifyContent: "flex-start",
    padding: spacing.xs,
  },
  // Dark enough that the white cross keeps 3:1 over a white photo.
  removeBadge: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,0.6)",
  },
  addTile: {
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.xs,
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: colors.gray300,
    borderRadius: borderRadius.lg,
    backgroundColor: colors.background,
    paddingHorizontal: spacing.xs,
  },
  addText: {
    fontSize: fontSize.xs,
    fontWeight: "500",
    color: colors.primaryText,
    textAlign: "center",
  },
  hint: {
    fontSize: fontSize.xs,
    lineHeight: 16,
    color: colors.muted,
  },
  disabled: {
    opacity: 0.5,
  },
}));
