/**
 * Kit detail screen — full-bleed hero image, title + status, a details card
 * (category, location, custodian, total value, dates), the kit's QR code, and
 * the contained assets (each row navigates to the asset detail screen).
 *
 * Harmonised with the asset detail screen: shared `InfoRow`, matching hero +
 * title + status layout, and the same section/card styling. Custody/location
 * mutations still run through the scanner's batch modes for now; create/edit
 * stays web-first.
 *
 * @see {@link file://../[id].tsx} the asset twin of this screen
 * @see {@link file://../../../../lib/api/kits.ts} data source
 */
import { useState, useCallback, useEffect, useMemo, useRef } from "react";
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
} from "react-native";
import { useLocalSearchParams, useFocusEffect, Stack } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { Image } from "expo-image";
import { api } from "@/lib/api";
import type { KitDetail, KitDetailAsset } from "@/lib/api/types";
import { useOrg } from "@/lib/org-context";
import { useAssetScreenNavigation } from "@/lib/asset-host-stack";
import {
  fontSize,
  spacing,
  borderRadius,
  formatStatus,
  formatCurrency,
} from "@/lib/constants";
import { useDateFormatter } from "@/lib/use-date-formatter";
import { isQuantityTracked, formatQuantity } from "@/lib/quantity-format";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { InfoRow } from "@/components/shared/info-row";
import { ImageZoomModal } from "@/components/shared/image-zoom-modal";
import { CodeSection } from "@/components/shared/code-section";
import { LinkedParagraph } from "@/components/links/linked-paragraph";
import { KitActions } from "@/components/kit-detail/kit-actions";
import { TeamMemberPicker } from "@/components/team-member-picker";
import { LocationPicker } from "@/components/location-picker";
import { useKitActions } from "@/hooks/use-kit-actions";
import { userHasPermission } from "@/lib/permissions";
import { addCodeAccess } from "@/lib/add-barcode";
import { kitChangeVersion, subscribeKitChanged } from "@/lib/kit-refresh";
import {
  assetBadgeStatus,
  isArchivedAsset,
  kitAssignCustodyBlockedReason,
} from "@/lib/archived-assets";

/**
 * Kit detail screen, resolved from the `id` route param scoped to the current
 * workspace. Reached from the kits list or a scanned kit code.
 *
 * @returns The kit detail screen element.
 */
export default function KitDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { currentOrg } = useOrg();
  // Asset rows open in whichever stack mounts this screen (the Assets tab, or
  // the Audits stack when reached from an audit). See lib/asset-routes.ts.
  const assetNavigation = useAssetScreenNavigation();
  const { colors, statusBadge } = useTheme();
  const styles = useStyles();
  const { formatDate } = useDateFormatter();

  // Role-aware UI — the server re-enforces these on every API call.
  const roles = currentOrg?.roles;
  const canCustody = userHasPermission({
    roles,
    workspace: currentOrg,
    entity: "kit",
    action: "custody",
  });
  const canUpdate = userHasPermission({
    roles,
    workspace: currentOrg,
    entity: "kit",
    action: "update",
  });

  const [kit, setKit] = useState<KitDetail | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showImageZoom, setShowImageZoom] = useState(false);
  const [showCustodyPicker, setShowCustodyPicker] = useState(false);
  const [showLocationPicker, setShowLocationPicker] = useState(false);

  // The kit-change version (see lib/kit-refresh.ts) this screen's data
  // reflects. Each load reads the version before its request starts and
  // marks it seen only on success, so a change saved while a request runs,
  // or a refetch that failed, still triggers the next focus refetch.
  const seenChangeVersion = useRef(id ? kitChangeVersion(id) : 0);
  // Counts the loads started. Only the newest one's answer is applied, so a
  // slow earlier answer cannot put an older kit back on screen.
  const latestRequest = useRef(0);
  // Whether a kit is on screen. A quiet failure may only stay quiet when
  // there is something to keep showing.
  const hasKit = useRef(false);

  /**
   * Loads the kit.
   *
   * @param mode - `initial` shows the loading state, `refresh` the pull
   *   spinner; both show the error state on failure. `quiet` shows neither
   *   and, on failure, keeps the kit already on screen; with no kit loaded
   *   yet it shows the error state like the others. An answer that a
   *   newer load has overtaken is dropped, whatever the mode.
   */
  const fetchKit = useCallback(
    async (mode: "initial" | "refresh" | "quiet" = "initial") => {
      if (!id || !currentOrg) return;
      const request = ++latestRequest.current;
      const version = kitChangeVersion(id);
      if (mode === "initial") setIsLoading(true);
      else if (mode === "refresh") setIsRefreshing(true);
      if (mode !== "quiet") setError(null);

      const { data, error: fetchErr } = await api.kit(id, currentOrg.id);
      // A newer load owns the screen, spinners included.
      if (request !== latestRequest.current) return;
      if (fetchErr || !data) {
        if (mode !== "quiet" || !hasKit.current) {
          setError(fetchErr || "Failed to load kit");
        }
      } else {
        seenChangeVersion.current = version;
        hasKit.current = true;
        setKit(data.kit);
        // Fresh data replaces an error left by an earlier load, in any mode.
        setError(null);
      }
      // The newest load ends every spinner: the one it started, and one left
      // by a load it overtook.
      setIsLoading(false);
      setIsRefreshing(false);
    },
    [id, currentOrg]
  );

  useEffect(() => {
    fetchKit("initial");
  }, [fetchKit]);

  // While the screen is focused, a change another screen made to this kit
  // (adding a code) refetches it in place, quietly: the kit on screen stays
  // if the refetch fails, and the next focus tries again. The check runs when
  // focus arrives and again on every change marked while focused, which
  // covers a save that finishes after the user has already come back.
  useFocusEffect(
    useCallback(() => {
      if (!id) return;
      // The number of the quiet refetch this focus started, if any.
      let quietRequest: number | null = null;
      const refetchIfChanged = () => {
        if (kitChangeVersion(id) === seenChangeVersion.current) return;
        void fetchKit("quiet");
        // fetchKit claims its request number before its first await.
        quietRequest = latestRequest.current;
      };
      refetchIfChanged();
      const unsubscribe = subscribeKitChanged(id, refetchIfChanged);
      return () => {
        unsubscribe();
        // Leaving drops a quiet refetch that is still the newest load; the
        // version stays unseen, so the next focus loads again.
        if (quietRequest !== null && latestRequest.current === quietRequest) {
          latestRequest.current += 1;
        }
      };
    }, [id, fetchKit])
  );

  // The code section's "Add code" button, memoized so the memoized
  // CodeSection keeps one prop object between renders.
  const addAccess = addCodeAccess({
    canUpdate,
    barcodesEnabled: Boolean(currentOrg?.barcodesEnabled),
  });
  const addCodeKitId = kit?.id;
  const addCodeKitName = kit?.name ?? "";
  const addCode = useMemo(() => {
    if (addAccess === "hidden" || !addCodeKitId) return undefined;
    return {
      access: addAccess,
      onPress: () =>
        assetNavigation.openAddBarcode({ kitId: addCodeKitId }, addCodeKitName),
    };
  }, [addAccess, addCodeKitId, addCodeKitName, assetNavigation]);

  const {
    isActionLoading,
    handleAssignCustody,
    handleReleaseCustody,
    handleUpdateLocation,
  } = useKitActions({
    kit,
    currentOrg,
    fetchKit: () => fetchKit("refresh"),
  });

  const custodianName = kit?.custody
    ? kit.custody.custodian.user
      ? [
          kit.custody.custodian.user.firstName,
          kit.custody.custodian.user.lastName,
        ]
          .filter(Boolean)
          .join(" ") || kit.custody.custodian.name
      : kit.custody.custodian.name
    : null;

  const badge = kit
    ? statusBadge[kit.status] ?? {
        bg: colors.backgroundTertiary,
        text: colors.muted,
      }
    : null;

  // Archived members are out of service: listed apart, counted nowhere.
  const members = kit?.assets ?? [];
  const activeMembers = members.filter((asset) => !isArchivedAsset(asset));
  const archivedMembers = members.filter(isArchivedAsset);

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ title: kit?.name ?? "Kit Details" }} />

      {error ? (
        <View style={styles.centered}>
          <Ionicons
            name="alert-circle-outline"
            size={48}
            color={colors.error}
          />
          <Text style={styles.stateText}>{error}</Text>
          <TouchableOpacity
            style={styles.retryButton}
            onPress={() => fetchKit("initial")}
            accessibilityLabel="Retry loading kit"
            accessibilityRole="button"
          >
            <Text style={styles.retryText}>Retry</Text>
          </TouchableOpacity>
        </View>
      ) : isLoading || !kit ? (
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={colors.muted} />
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={styles.content}
          refreshControl={
            <RefreshControl
              refreshing={isRefreshing}
              onRefresh={() => fetchKit("refresh")}
              tintColor={colors.muted}
            />
          }
        >
          {/* ── Hero image ─────────────────────────────── */}
          {kit.image ? (
            <TouchableOpacity
              onPress={() => setShowImageZoom(true)}
              activeOpacity={0.9}
              accessibilityLabel="View full-size image"
              accessibilityRole="button"
            >
              <Image
                source={{ uri: kit.image }}
                style={styles.heroImage}
                contentFit="cover"
                accessibilityLabel={`Photo of ${kit.name}`}
              />
            </TouchableOpacity>
          ) : (
            <View
              style={[styles.heroImage, styles.heroPlaceholder]}
              accessible={true}
              accessibilityRole="image"
              accessibilityLabel={`No image for ${kit.name}`}
            >
              <Ionicons name="albums-outline" size={64} color={colors.border} />
            </View>
          )}

          {/* ── Title + Status ─────────────────────────── */}
          <View style={styles.titleSection}>
            <Text style={styles.title}>{kit.name}</Text>
            {badge ? (
              <View style={[styles.statusBadge, { backgroundColor: badge.bg }]}>
                <View
                  style={[styles.statusDot, { backgroundColor: badge.text }]}
                />
                <Text style={[styles.statusText, { color: badge.text }]}>
                  {formatStatus(kit.status)}
                </Text>
              </View>
            ) : null}
          </View>

          {kit.description ? (
            <LinkedParagraph
              text={kit.description}
              style={styles.description}
              containerStyle={styles.descriptionBlock}
            />
          ) : null}

          {/* ── Actions — custody + location ───────────── */}
          <KitActions
            kit={kit}
            onAssignCustody={() => setShowCustodyPicker(true)}
            onReleaseCustody={handleReleaseCustody}
            onLocationPress={() => setShowLocationPicker(true)}
            isActionLoading={isActionLoading}
            canCustody={canCustody}
            canUpdate={canUpdate}
            assignBlockedReason={kitAssignCustodyBlockedReason(members)}
          />

          {/* ── Details ────────────────────────────────── */}
          <View style={styles.infoSection}>
            {kit.category ? (
              <InfoRow
                icon="pricetag-outline"
                label="Category"
                value={kit.category.name}
              />
            ) : null}
            {kit.location ? (
              <InfoRow
                icon="location-outline"
                label="Location"
                value={kit.location.name}
              />
            ) : null}
            {custodianName ? (
              <InfoRow
                icon="person-outline"
                label="In Custody Of"
                value={custodianName}
              />
            ) : null}
            {kit.custody?.custodian.user?.email ? (
              <InfoRow
                icon="mail-outline"
                label="Custodian Email"
                value={kit.custody.custodian.user.email}
              />
            ) : null}
            {kit.custody ? (
              <InfoRow
                icon="time-outline"
                label="Custody Since"
                value={formatDate(kit.custody.createdAt)}
              />
            ) : null}
            {kit.totalValue > 0 ? (
              <InfoRow
                icon="cash-outline"
                label="Total Value"
                value={formatCurrency(
                  kit.totalValue,
                  kit.organization.currency
                )}
              />
            ) : null}
            <InfoRow
              icon="cube-outline"
              label="Assets"
              value={String(activeMembers.length)}
              hint={
                archivedMembers.length > 0
                  ? `${archivedMembers.length} archived, not counted`
                  : undefined
              }
            />
            <InfoRow
              icon="calendar-outline"
              label="Created"
              value={formatDate(kit.createdAt)}
            />
            <InfoRow
              icon="refresh-outline"
              label="Updated"
              value={formatDate(kit.updatedAt)}
            />
          </View>

          {/* ── Codes ──────────────────────────────────── */}
          {/* Same block the asset screen uses: leads with the workspace's
              preferred code, resolved server-side. A workspace preferring SAM
              IDs resolves to the QR here, because kits carry no SAM ID. */}
          <CodeSection
            displayCode={kit.displayCode}
            barcodes={kit.barcodes}
            qrCodes={kit.qrCodes}
            addCode={addCode}
          />

          {/* ── Assets ─────────────────────────────────── */}
          {/* Members still in service, then the archived ones in their own
              group: an archived member stays in the kit but counts toward
              nothing, and the kit is booked and handed over without it. */}
          <View style={styles.sectionContainer}>
            <Text style={styles.sectionTitle}>
              Assets ({activeMembers.length})
            </Text>
            {activeMembers.length === 0 ? (
              <Text style={styles.stateText}>
                {archivedMembers.length > 0
                  ? "Every asset in this kit is archived."
                  : "This kit has no assets yet."}
              </Text>
            ) : (
              <View style={styles.assetList}>
                {activeMembers.map((asset) => (
                  <KitMemberRow
                    key={asset.id}
                    asset={asset}
                    onOpen={assetNavigation.openAsset}
                  />
                ))}
              </View>
            )}
          </View>
          {archivedMembers.length > 0 ? (
            <View style={styles.sectionContainer}>
              <Text style={styles.sectionTitle}>
                Archived ({archivedMembers.length})
              </Text>
              <Text style={styles.archivedNote}>
                Archived assets stay in the kit but are not counted, booked or
                put in custody with it.
              </Text>
              <View style={styles.assetList}>
                {archivedMembers.map((asset) => (
                  <KitMemberRow
                    key={asset.id}
                    asset={asset}
                    onOpen={assetNavigation.openAsset}
                  />
                ))}
              </View>
            </View>
          ) : null}
        </ScrollView>
      )}

      {/* ── Image zoom ─────────────────────────────── */}
      {kit?.image ? (
        <ImageZoomModal
          uri={kit.image}
          visible={showImageZoom}
          onClose={() => setShowImageZoom(false)}
        />
      ) : null}

      {/* ── Custody + Location pickers ───────────────────── */}
      {currentOrg ? (
        <>
          <TeamMemberPicker
            visible={showCustodyPicker}
            orgId={currentOrg.id}
            onSelect={(member) => {
              setShowCustodyPicker(false);
              handleAssignCustody(member);
            }}
            onClose={() => setShowCustodyPicker(false)}
          />
          <LocationPicker
            visible={showLocationPicker}
            orgId={currentOrg.id}
            currentLocationId={kit?.location?.id}
            onSelect={(location) => {
              setShowLocationPicker(false);
              handleUpdateLocation(location);
            }}
            onClose={() => setShowLocationPicker(false)}
          />
        </>
      ) : null}
    </View>
  );
}

/**
 * One kit member row: photo, title, kit units and category, and its status
 * badge ("Archived" for an archived member). Tapping opens the asset.
 *
 * @param props.asset - The kit member
 * @param props.onOpen - Opens the asset's screen in the current stack
 * @returns The row element
 */
function KitMemberRow({
  asset,
  onOpen,
}: {
  asset: KitDetailAsset;
  onOpen: (assetId: string) => void;
}) {
  const { colors, statusBadge } = useTheme();
  const styles = useStyles();
  const memberStatus = assetBadgeStatus(asset);
  const assetBadge = statusBadge[memberStatus] ?? {
    bg: colors.backgroundTertiary,
    text: colors.muted,
  };
  // Only show the "×N" kit-quantity line when we have a formatted value,
  // never a bare "×". Mirrors the assets list/detail screens, which render
  // nothing when formatQuantity returns null (missing/non-finite qty).
  const kitQuantityLabel = isQuantityTracked(asset)
    ? formatQuantity(asset.kitQuantity, asset.unitOfMeasure)
    : null;
  return (
    <TouchableOpacity
      style={styles.assetRow}
      onPress={() => onOpen(asset.id)}
      activeOpacity={0.7}
      accessibilityLabel={`View asset ${asset.title}${
        isArchivedAsset(asset) ? ", archived" : ""
      }`}
      accessibilityRole="button"
    >
      {asset.thumbnailImage || asset.mainImage ? (
        <Image
          source={{
            uri: asset.thumbnailImage || asset.mainImage!,
          }}
          style={styles.assetImage}
          contentFit="cover"
        />
      ) : (
        <View style={[styles.assetImage, styles.assetImagePlaceholder]}>
          <Ionicons name="cube-outline" size={16} color={colors.muted} />
        </View>
      )}
      <View style={styles.assetInfo}>
        <Text style={styles.assetTitle} numberOfLines={1}>
          {asset.title}
        </Text>
        {kitQuantityLabel ? (
          <Text style={styles.assetMeta} numberOfLines={1}>
            {`×${kitQuantityLabel}`}
          </Text>
        ) : null}
        <Text style={styles.assetMeta} numberOfLines={1}>
          {asset.category?.name || "Uncategorized"}
        </Text>
      </View>
      <View style={[styles.statusBadge, { backgroundColor: assetBadge.bg }]}>
        <Text style={[styles.statusText, { color: assetBadge.text }]}>
          {formatStatus(memberStatus)}
        </Text>
      </View>
    </TouchableOpacity>
  );
}

const useStyles = createStyles((colors, shadows) => ({
  container: {
    flex: 1,
    backgroundColor: colors.backgroundSecondary,
  },
  content: { paddingBottom: 40 },
  heroImage: {
    width: "100%",
    height: 220,
    backgroundColor: colors.backgroundTertiary,
  },
  heroPlaceholder: { justifyContent: "center", alignItems: "center" },
  titleSection: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    gap: spacing.md,
  },
  title: {
    fontSize: fontSize.xxxl,
    fontWeight: "700",
    color: colors.foreground,
    flex: 1,
  },
  statusBadge: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: borderRadius.pill,
    gap: 4,
  },
  statusDot: { width: 6, height: 6, borderRadius: 3 },
  statusText: { fontSize: fontSize.xs, fontWeight: "500" },
  description: {
    fontSize: fontSize.lg,
    color: colors.foregroundSecondary,
    lineHeight: 22,
  },
  descriptionBlock: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
  infoSection: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.xl,
    backgroundColor: colors.white,
    borderRadius: borderRadius.xl,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: "hidden",
    ...shadows.sm,
  },
  sectionContainer: { paddingHorizontal: spacing.lg, marginTop: spacing.xl },
  sectionTitle: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.muted,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginBottom: spacing.sm,
  },
  assetList: { gap: spacing.sm },
  assetRow: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    padding: spacing.md,
    gap: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    ...shadows.sm,
  },
  assetImage: {
    width: 40,
    height: 40,
    borderRadius: borderRadius.md,
    backgroundColor: colors.backgroundTertiary,
  },
  assetImagePlaceholder: { justifyContent: "center", alignItems: "center" },
  assetInfo: { flex: 1, gap: 4 },
  assetTitle: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
  },
  assetMeta: {
    fontSize: fontSize.sm,
    color: colors.muted,
  },
  centered: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: spacing.md,
    padding: spacing.xxl,
  },
  stateText: {
    fontSize: fontSize.base,
    color: colors.muted,
    textAlign: "center",
  },
  archivedNote: {
    fontSize: fontSize.sm,
    color: colors.muted,
    marginBottom: spacing.sm,
  },
  retryButton: {
    backgroundColor: colors.primary,
    paddingHorizontal: spacing.xxl,
    paddingVertical: 10,
    borderRadius: borderRadius.lg,
    marginTop: spacing.sm,
  },
  retryText: {
    color: colors.primaryForeground,
    fontWeight: "600",
    fontSize: fontSize.base,
  },
}));
