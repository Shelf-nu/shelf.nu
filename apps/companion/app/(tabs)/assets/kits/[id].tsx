/**
 * Kit detail screen: full-bleed hero image, title + status, a details card
 * (category, location, custodian, total value, dates), the kit's QR code, and
 * the contained assets (each row navigates to the asset detail screen).
 *
 * Harmonised with the asset detail screen: shared `InfoRow`, matching hero +
 * title + status layout, and the same section/card styling. Custody and
 * location change here through `useKitActions`; create/edit stays web-first.
 *
 * @see {@link file://../[id].tsx} the asset twin of this screen
 * @see {@link file://../../../../lib/api/kits.ts} data source
 */
import {
  isOutOfService,
  kitsWithOutOfServiceAssetsRefusal,
} from "@shelf/labels";
import { useState, useCallback, useMemo, useRef } from "react";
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
import { LoadErrorBanner } from "@/components/shared/load-error-banner";
import { useKitActions } from "@/hooks/use-kit-actions";
import { loadErrorPlacement } from "@/lib/refresh-on-refusal";
import { userHasPermission } from "@/lib/permissions";
import { addCodeAccess } from "@/lib/add-barcode";
import { kitChangeVersion, subscribeKitChanged } from "@/lib/kit-refresh";
import {
  AssetStatusBadge,
  KitStatusBadge,
} from "@/components/asset-status-badge";
import {
  isArchivedAsset,
  kitAssignCustodyBlockedReason,
} from "@/lib/archived-assets";
import { activeOutOfServiceMembers } from "@/lib/out-of-service";
import { createLatestRequest, runNewest } from "@/lib/latest-request";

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
  const { colors } = useTheme();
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
  // Decides how an out-of-service refusal tells the member to move on.
  const canManageService = userHasPermission({
    roles,
    workspace: currentOrg,
    entity: "asset",
    action: "out-of-service",
  });

  // The kit last loaded, with the kit id and workspace it was loaded for. It
  // shows only while both still match, so after a workspace switch a failed
  // load shows its error instead of the other workspace's kit and actions.
  const [loadedKit, setLoadedKit] = useState<{
    key: string;
    kit: KitDetail;
  } | null>(null);
  const kitKey = `${currentOrg?.id ?? ""}:${id ?? ""}`;
  const kit = loadedKit?.key === kitKey ? loadedKit.kit : null;
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showImageZoom, setShowImageZoom] = useState(false);
  const [showCustodyPicker, setShowCustodyPicker] = useState(false);
  const [showLocationPicker, setShowLocationPicker] = useState(false);

  // The kit-change version (see lib/kit-refresh.ts) this screen's data
  // reflects. Each load reads the version before its request starts and
  // marks it seen only on success, so a change saved while a request runs,
  // or a refetch that failed, still triggers a refetch.
  const seenChangeVersion = useRef(id ? kitChangeVersion(id) : 0);
  // Loads overlap (a focus reload, a pull to refresh, the refresh after a
  // custody or location change, a refetch after another screen changed the
  // kit) and can answer in any order. Each new load abandons the one in
  // flight, so only the newest writes the screen's state.
  const kitRequest = useRef(createLatestRequest()).current;

  /**
   * Loads the kit. `initial` swaps the screen for the spinner while it runs,
   * `refresh` shows the pull-to-refresh spinner, and `focus` reloads in place,
   * so the spinner shows only while no kit is on screen yet. A failed load
   * keeps a kit already on screen (see `loadErrorPlacement`).
   *
   * Only the newest load writes its answer, error and spinners, so an older
   * response that arrives late never replaces newer data.
   *
   * @returns true once its kit is applied, false when it was the newest load
   * and failed, null when it was overtaken or cancelled (see `ReloadResult`)
   */
  const fetchKit = useCallback(
    async (
      mode: "initial" | "refresh" | "focus" = "initial"
    ): Promise<boolean | null> => {
      if (!id || !currentOrg) return null;
      const version = kitChangeVersion(id);
      if (mode === "initial") setIsLoading(true);
      if (mode === "refresh") setIsRefreshing(true);
      setError(null);

      const {
        newest,
        value: { data, error: fetchErr },
      } = await runNewest(kitRequest, (signal) =>
        api.kit(id, currentOrg.id, { signal })
      );
      if (!newest) return null;
      // Request cancelled (navigation): ignore
      if (!data && !fetchErr) return null;
      const loaded = !fetchErr && !!data;
      if (!loaded) {
        setError(fetchErr || "Failed to load kit");
      } else {
        seenChangeVersion.current = version;
        setLoadedKit({ key: `${currentOrg.id}:${id}`, kit: data.kit });
      }
      // The newest load ends every spinner: the one it started, and one left
      // by a load it overtook.
      setIsLoading(false);
      setIsRefreshing(false);
      return loaded;
    },
    [id, currentOrg, kitRequest]
  );

  // Loads each time the screen comes into view. It stays mounted under a
  // member's asset screen, where the member can be taken out of service or
  // put back, which changes what the kit allows. The first focus is the
  // first load, so no mount effect fetches it twice.
  //
  // While the screen stays focused, a change another screen marks on this
  // kit (adding a code) refetches it in place, which covers a save that
  // finishes after the user has already come back.
  useFocusEffect(
    useCallback(() => {
      void fetchKit("focus");
      if (!id) return;
      const unsubscribe = subscribeKitChanged(id, () => {
        if (kitChangeVersion(id) === seenChangeVersion.current) return;
        void fetchKit("focus");
      });
      return unsubscribe;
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

  // Archived members are frozen: listed apart, counted nowhere.
  const members = kit?.assets ?? [];
  const activeMembers = members.filter((asset) => !isArchivedAsset(asset));
  const archivedMembers = members.filter(isArchivedAsset);
  // An active member that is out of service refuses the whole kit for custody
  // and bookings; the kit has no state of its own, so the badge carries a chip
  // and Assign Custody says which member holds it up.
  const outOfServiceMembers = activeOutOfServiceMembers(members);
  const assignBlockedReason =
    kitAssignCustodyBlockedReason(members) ??
    (kit && outOfServiceMembers.length > 0
      ? kitsWithOutOfServiceAssetsRefusal({
          kits: [
            {
              name: kit.name,
              outOfServiceTitles: outOfServiceMembers.map(
                (member) => member.title
              ),
            },
          ],
          action: "custody",
          canPutBack: canManageService,
        })
      : undefined);

  // A failed reload keeps the kit on screen with the error in a banner over
  // it; the full error view is only for a kit that never loaded.
  const errorPlacement = loadErrorPlacement(error, kit !== null);

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ title: kit?.name ?? "Kit Details" }} />

      {errorPlacement === "banner" ? (
        <LoadErrorBanner
          variant="detail"
          message={error ?? ""}
          onRetry={() => fetchKit("refresh")}
          retryAccessibilityLabel="Retry loading kit"
          testID="kit-reload-error"
        />
      ) : null}

      {errorPlacement === "screen" ? (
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
              onRefresh={() => void fetchKit("refresh")}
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
            <KitStatusBadge
              variant="header"
              kit={kit}
              outOfServiceAssets={outOfServiceMembers}
            />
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
            assignBlockedReason={assignBlockedReason}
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
 * badge ("Archived" for an archived member, "Out of service" for one that is
 * out of service). Tapping opens the asset.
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
  const { colors } = useTheme();
  const styles = useStyles();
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
        isArchivedAsset(asset)
          ? ", archived"
          : isOutOfService(asset)
          ? ", out of service"
          : ""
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
      <AssetStatusBadge
        variant="header"
        leading="none"
        asset={{
          status: asset.status,
          archivedAt: asset.archivedAt,
          outOfServiceAt: asset.outOfServiceAt,
        }}
      />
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
