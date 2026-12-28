/**
 * QuickActions: the asset screen's action block. A primary custody button
 * (Assign or Take when the asset is available, Release when it is held; for a
 * quantity-tracked asset always Assign), and a secondary row with Move or
 * Placements, Edit, and "More".
 *
 * "More" opens a menu built from `moreActions` (`assetMoreMenu` in
 * `lib/out-of-service.ts`): the out-of-service action for members holding
 * `asset: out-of-service`, and Delete for members holding `asset: delete`. It
 * shows whenever that list is not empty, so a manager, who may not edit or
 * delete, still reaches "Take out of service" here.
 *
 * Every button is cosmetic gating: the server enforces each permission and
 * refuses custody on an archived or out-of-service asset either way.
 *
 * @see {@link file://../../app/(tabs)/assets/[id].tsx} the consumer
 * @see {@link file://../../lib/out-of-service.ts} assetMoreMenu
 */
import { memo } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  ActivityIndicator,
  Platform,
  ActionSheetIOS,
  Alert,
} from "react-native";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import type { AssetDetail } from "@/lib/api";
import { kitMemberCustodyBlock } from "@/lib/kit-member-custody";
import type { AssetMoreMenuItem } from "@/lib/out-of-service";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { fontSize, spacing, borderRadius } from "@/lib/constants";

interface QuickActionsProps {
  asset: AssetDetail;
  onAssignCustody: () => void;
  onReleaseCustody: () => void;
  onLocationPress: () => void;
  onEditPress: () => void;
  /** Called with the entry picked from the "More" menu. */
  onMoreAction: (key: AssetMoreMenuItem["key"]) => void;
  isActionLoading: boolean;
  showOverflowMenu: boolean;
  setShowOverflowMenu: (show: boolean) => void;
  /** Role can change custody (assign/release). Server-enforced; this hides the button. */
  canCustody: boolean;
  /**
   * Whether this member may release the asset's current custody. A member
   * who may only take custody for themselves may only release their own, so
   * the button is withheld on someone else's custody rather than offered and
   * refused. Defaults to true.
   */
  canReleaseCustody?: boolean;
  /**
   * The member may only take custody for themselves
   * (`access.custody.assign === "self"`), so the button says "Take Custody"
   * instead of "Assign Custody" (web parity).
   */
  isSelfService?: boolean;
  /** Role can update the asset (location/edit). */
  canUpdate: boolean;
  /**
   * The "More" menu's entries, in order (`assetMoreMenu`). "More" shows only
   * when there is at least one.
   */
  moreActions: AssetMoreMenuItem[];
  /**
   * QUANTITY_TRACKED rendering. When true the green "Release Custody" primary
   * is never shown (release moves to the per-holder custody rows on the
   * detail screen — the whole-asset release endpoint would drop EVERY
   * custodian's units at once) and "Assign Custody" is offered whenever
   * `canCustody`, disabled with a hint when nothing is assignable.
   * Default false: INDIVIDUAL rendering, byte-identical to before.
   */
  isQtyTracked?: boolean;
  /**
   * Assign cap for QUANTITY_TRACKED assets (breakdown `custodyAvailable`
   * with client-side fallbacks). `<= 0` disables the Assign button.
   * Undefined (older server) leaves it enabled — the server still validates.
   */
  custodyAvailable?: number;
  /**
   * Set when the asset is archived: why it cannot be changed (role-aware, from
   * `lib/archived-assets.ts`). Custody, Move and Edit then render disabled
   * with this as their screen-reader hint; the screen shows it in a notice.
   * More stays live, because an archived asset can still be deleted.
   */
  archivedReason?: string;
  /**
   * Set when the asset is out of service: why it cannot be put in custody (the
   * server's own sentence, from `@shelf/labels`). Assign / Take Custody then
   * renders disabled with this line under it. Release, Move and Edit stay
   * live: anything running may end, and the asset may move and change.
   */
  outOfServiceReason?: string;
}

export const QuickActions = memo(function QuickActions({
  asset,
  onAssignCustody,
  onReleaseCustody,
  onLocationPress,
  onEditPress,
  onMoreAction,
  isActionLoading,
  setShowOverflowMenu,
  canCustody,
  canReleaseCustody = true,
  isSelfService = false,
  canUpdate,
  moreActions,
  isQtyTracked = false,
  custodyAvailable,
  archivedReason,
  outOfServiceReason,
}: QuickActionsProps) {
  const { colors } = useTheme();
  const styles = useStyles();
  // An archived asset is read-only: the server refuses custody, moves and
  // edits, so those render disabled instead of offering a tap that fails.
  const isArchived = archivedReason !== undefined;

  const hasCustody = !!asset.custody;
  const isAvailable = asset.status === "AVAILABLE";
  // QUANTITY_TRACKED: the primary is always Assign (release lives on the
  // per-holder rows), regardless of status — a partially-custodied QT asset
  // can be IN_CUSTODY yet still have units to assign.
  const showPrimary =
    canCustody &&
    (isQtyTracked || (hasCustody ? canReleaseCustody : isAvailable));
  const showMore = moreActions.length > 0;
  const showSecondary = canUpdate || showMore;
  // Archived wins: its notice already says why custody is off.
  const assignOffReason = archivedReason ?? outOfServiceReason;
  const assignOff = assignOffReason !== undefined;
  // Disabled only when the server SENT a cap and it is exhausted; an absent
  // cap (older server) keeps the button live and lets the server validate.
  const assignQtyDisabled =
    isQtyTracked &&
    typeof custodyAvailable === "number" &&
    custodyAvailable <= 0;
  // An individually tracked kit member takes custody through its kit. The
  // button stays tappable so a tap can say why; the server refuses the request
  // either way.
  const kitBlock = kitMemberCustodyBlock(asset);

  if (isActionLoading) {
    return (
      <View style={styles.actionsSection}>
        <View style={styles.actionLoading}>
          <ActivityIndicator size="small" color={colors.muted} />
          <Text style={styles.actionLoadingText}>Updating...</Text>
        </View>
      </View>
    );
  }

  // No permitted actions for this role — render nothing rather than an
  // empty padded box or buttons that 403 server-side.
  if (!showPrimary && !showSecondary) return null;

  return (
    <View style={styles.actionsSection}>
      {/* Primary action — custody assign/release */}
      {showPrimary &&
        (isQtyTracked ? (
          /* QUANTITY_TRACKED: always Assign; per-holder release lives on the
             custody rows. Never routes to the whole-asset release endpoint. */
          <>
            <TouchableOpacity
              style={[
                styles.primaryActionBlack,
                (assignQtyDisabled || isArchived) &&
                  styles.primaryActionDisabled,
              ]}
              onPress={() => {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                onAssignCustody();
              }}
              disabled={assignQtyDisabled || isArchived}
              activeOpacity={0.7}
              accessibilityLabel={
                isSelfService
                  ? "Take custody of asset"
                  : "Assign custody of asset"
              }
              accessibilityHint={archivedReason}
              accessibilityRole="button"
              accessibilityState={{
                disabled: assignQtyDisabled || isArchived,
              }}
            >
              <Ionicons
                name="person-add-outline"
                size={20}
                color={colors.primaryForeground}
              />
              <Text style={styles.primaryActionText}>
                {isSelfService ? "Take Custody" : "Assign Custody"}
              </Text>
            </TouchableOpacity>
            {assignQtyDisabled && !isArchived && (
              <Text style={styles.assignDisabledHint}>
                No units available to assign right now.
              </Text>
            )}
          </>
        ) : hasCustody ? (
          <TouchableOpacity
            style={styles.primaryActionGreen}
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              onReleaseCustody();
            }}
            activeOpacity={0.7}
            accessibilityLabel="Release custody of asset"
            accessibilityRole="button"
          >
            <Ionicons
              name="person-remove-outline"
              size={20}
              color={colors.primaryForeground}
            />
            <Text style={styles.primaryActionText}>Release Custody</Text>
          </TouchableOpacity>
        ) : isAvailable ? (
          <>
            <TouchableOpacity
              style={[
                styles.primaryActionBlack,
                (kitBlock || assignOff) && styles.primaryActionDisabled,
              ]}
              onPress={() => {
                if (kitBlock) {
                  Alert.alert(kitBlock.title, kitBlock.reason);
                  return;
                }
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                onAssignCustody();
              }}
              // Archived and out of service win over the kit block: nothing
              // about the kit makes such an asset assignable, so there is
              // nothing to explain on tap. The line under the button, or the
              // notice above the actions, already says why.
              disabled={assignOff}
              activeOpacity={0.7}
              accessibilityLabel={
                isSelfService
                  ? "Take custody of asset"
                  : "Assign custody of asset"
              }
              accessibilityHint={assignOffReason ?? kitBlock?.reason}
              accessibilityRole="button"
              accessibilityState={{ disabled: !!kitBlock || assignOff }}
            >
              <Ionicons
                name="person-add-outline"
                size={20}
                color={colors.primaryForeground}
              />
              <Text style={styles.primaryActionText}>
                {isSelfService ? "Take Custody" : "Assign Custody"}
              </Text>
            </TouchableOpacity>
            {outOfServiceReason && !isArchived ? (
              <Text
                style={styles.assignDisabledHint}
                testID="assign-out-of-service-reason"
              >
                {outOfServiceReason}
              </Text>
            ) : kitBlock && !isArchived ? (
              <Text style={styles.assignDisabledHint}>{kitBlock.reason}</Text>
            ) : null}
          </>
        ) : null)}

      {/* Secondary actions row */}
      {showSecondary && (
        <View style={styles.secondaryActionsRow}>
          {canUpdate && (
            <TouchableOpacity
              style={[
                styles.secondaryAction,
                isArchived && styles.primaryActionDisabled,
              ]}
              onPress={onLocationPress}
              disabled={isArchived}
              activeOpacity={0.7}
              accessibilityLabel={
                isQtyTracked ? "Manage placements" : "Update location"
              }
              accessibilityHint={archivedReason}
              accessibilityRole="button"
              accessibilityState={{ disabled: isArchived }}
            >
              <Ionicons
                name="location-outline"
                size={18}
                color={colors.foreground}
              />
              {/* QUANTITY_TRACKED opens the placements editor (spread across
                  locations); INDIVIDUAL opens the single-location move flow. */}
              <Text style={styles.secondaryActionText}>
                {isQtyTracked
                  ? "Placements"
                  : asset.location
                  ? "Move"
                  : "Location"}
              </Text>
            </TouchableOpacity>
          )}
          {canUpdate && (
            <TouchableOpacity
              style={[
                styles.secondaryAction,
                isArchived && styles.primaryActionDisabled,
              ]}
              onPress={onEditPress}
              disabled={isArchived}
              activeOpacity={0.7}
              accessibilityLabel="Edit asset"
              accessibilityHint={archivedReason}
              accessibilityRole="button"
              accessibilityState={{ disabled: isArchived }}
            >
              <Ionicons
                name="create-outline"
                size={18}
                color={colors.foreground}
              />
              <Text style={styles.secondaryActionText}>Edit</Text>
            </TouchableOpacity>
          )}
          {showMore && (
            <TouchableOpacity
              style={styles.secondaryAction}
              onPress={() => {
                if (Platform.OS === "ios") {
                  // Index 0 is Cancel, so entry i sits at i + 1.
                  const destructive = moreActions.findIndex(
                    (item) => item.destructive
                  );
                  ActionSheetIOS.showActionSheetWithOptions(
                    {
                      options: [
                        "Cancel",
                        ...moreActions.map((item) => item.label),
                      ],
                      destructiveButtonIndex:
                        destructive >= 0 ? destructive + 1 : undefined,
                      cancelButtonIndex: 0,
                      title: "Asset Actions",
                    },
                    (buttonIndex) => {
                      const picked = moreActions[buttonIndex - 1];
                      if (picked) onMoreAction(picked.key);
                    }
                  );
                } else {
                  setShowOverflowMenu(true);
                }
              }}
              activeOpacity={0.7}
              accessibilityLabel="More actions"
              accessibilityRole="button"
              testID="asset-more-actions"
            >
              <Ionicons
                name="ellipsis-horizontal"
                size={18}
                color={colors.muted}
              />
              <Text style={styles.secondaryActionTextMuted}>More</Text>
            </TouchableOpacity>
          )}
        </View>
      )}
    </View>
  );
});

const useStyles = createStyles((colors, shadows) => ({
  actionsSection: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.xl,
    gap: spacing.sm,
  },
  primaryActionBlack: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.primary,
    borderRadius: borderRadius.lg,
    paddingVertical: 14,
    gap: spacing.sm,
    ...shadows.sm,
  },
  primaryActionGreen: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.available,
    borderRadius: borderRadius.lg,
    paddingVertical: 14,
    gap: spacing.sm,
    ...shadows.sm,
  },
  primaryActionText: {
    color: colors.primaryForeground,
    fontSize: fontSize.lg,
    fontWeight: "600",
  },
  primaryActionDisabled: {
    opacity: 0.5,
  },
  assignDisabledHint: {
    fontSize: fontSize.sm,
    color: colors.muted,
    textAlign: "center",
  },
  secondaryActionsRow: {
    flexDirection: "row",
    gap: spacing.sm,
  },
  secondaryAction: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: colors.gray300,
    gap: 4,
  },
  secondaryActionText: {
    color: colors.gray700,
    fontSize: fontSize.sm,
    fontWeight: "600",
  },
  secondaryActionTextMuted: {
    color: colors.muted,
    fontSize: fontSize.sm,
    fontWeight: "500",
  },
  actionLoading: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.backgroundTertiary,
    borderRadius: borderRadius.lg,
    paddingVertical: 14,
    gap: spacing.sm,
    borderWidth: 1,
    borderColor: colors.border,
  },
  actionLoadingText: { fontSize: fontSize.base, color: colors.muted },
}));
