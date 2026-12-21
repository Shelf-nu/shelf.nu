/**
 * Kits list screen — searchable, status-filterable, infinite-scrolling list
 * of the workspace's kits. Mirrors the Assets list conventions (debounced
 * search, filter pills, pull-to-refresh, themed status badges) and lives in
 * the Assets stack behind the segmented Assets|Kits switcher.
 *
 * @see {@link file://../index.tsx} the asset twin of this screen
 * @see {@link file://../../../../lib/api/kits.ts} data source
 */
import { ASSET_CHIP_LABELS, ASSET_STATUS_LABELS } from "@shelf/labels";
import { useState, useCallback, useEffect, useRef } from "react";
import {
  View,
  Text,
  TextInput,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  ScrollView,
} from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { Image } from "expo-image";
import { api } from "@/lib/api";
import type { KitListItem } from "@/lib/api/types";
import { useOrg } from "@/lib/org-context";
import {
  fontSize,
  spacing,
  borderRadius,
  formatStatus,
  hitSlop,
} from "@/lib/constants";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { KitStatusBadge } from "@/components/asset-status-badge";
import { kitOutOfServiceAssets } from "@/lib/out-of-service";
import { assetChangeVersion } from "@/lib/asset-refresh";
import { listErrorView } from "@/lib/asset-list-refresh";
import {
  FIRST_KIT_PAGE_CURSOR,
  kitsFocusReloadPages,
  mayLoadMoreKits,
  mergeKitPages,
  nextMoreFailed,
  type KitListLoadMode,
} from "@/lib/kit-list-refresh";
import { createLatestRequest } from "@/lib/latest-request";
import { InventorySegment } from "@/components/kits/inventory-segment";

const PAGE_SIZE = 20;

/** Filter pills — status filters plus the special "My custody" filter. */
type KitFilter = { label: string; status: string; myCustody?: boolean };
const FILTERS: KitFilter[] = [
  { label: "All", status: "" },
  // why: sentence case to match the @shelf/labels chips below. Not a status,
  // so it has no package entry.
  { label: "My custody", status: "", myCustody: true },
  // why: read from @shelf/labels, not hand-typed, so a chip spells a status
  // exactly as the status badge on the rows below does (formatStatus).
  { label: ASSET_STATUS_LABELS.AVAILABLE, status: "AVAILABLE" },
  { label: ASSET_STATUS_LABELS.IN_CUSTODY, status: "IN_CUSTODY" },
  { label: ASSET_STATUS_LABELS.CHECKED_OUT, status: "CHECKED_OUT" },
];

const kitKeyExtractor = (item: KitListItem) => item.id;

/**
 * Kits list screen. Renders the workspace's kits with debounced search, status
 * filter pills, pull-to-refresh, and infinite scroll, and routes to a kit's
 * detail on row press. Rendered inside the Assets stack under the Kits segment.
 *
 * @returns The kits list screen element.
 */
export default function KitsListScreen() {
  const router = useRouter();
  const { currentOrg } = useOrg();
  const { colors } = useTheme();
  const styles = useStyles();

  const [kits, setKits] = useState<KitListItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [activeFilter, setActiveFilter] = useState(0);
  const nextPageRef = useRef(FIRST_KIT_PAGE_CURSOR.nextPage);
  const hasMoreRef = useRef(FIRST_KIT_PAGE_CURSOR.hasMore);
  // The rows on screen, for merging a load-more into them.
  const kitsRef = useRef<KitListItem[]>([]);
  // Set when a next page fails, cleared when the operator drags the list,
  // taps Retry or a load succeeds (see `mayLoadMoreKits`).
  const moreFailedRef = useRef(false);
  // Re-entrancy guard for pagination. A ref (not the isLoadingMore state) so
  // the check is always current inside fetchKits without putting the value in
  // the callback's deps (which would re-create it mid-pagination).
  const isLoadingMoreRef = useRef(false);
  // Only the newest load answers. A reload (focus, pull, search, filter or a
  // workspace switch) abandons whatever is in flight, so a late page or an
  // answer about the workspace being left never lands on the new rows.
  const latestRequest = useRef(createLatestRequest()).current;
  // The asset change version the loaded kits reflect (see
  // lib/asset-refresh.ts). A kit's "Has out-of-service asset" chip follows
  // its members, so a member taken out of service or put back elsewhere
  // reloads the list when it comes back into view. Recorded only once a load
  // succeeds, so a failed reload is retried on the next focus.
  const seenAssetVersion = useRef(assetChangeVersion());
  // True while an `initial` load (first load, search or filter change) runs.
  const queryLoadPending = useRef(false);

  // Debounce search input
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchInput.trim()), 400);
    return () => clearTimeout(timer);
  }, [searchInput]);

  /**
   * Loads the kits.
   *
   * - `initial`: page 1 with the full-screen spinner (first load, search or
   *   filter change). A failure clears the rows: they answered another query.
   * - `refresh`: page 1 with the pull-to-refresh spinner.
   * - `quiet`: pages 1 to `pageCount` with no spinner, for a reload on
   *   return, replacing the rows only when every page answers so the list
   *   keeps its depth.
   * - `more`: the next page, appended.
   *
   * `mergeKitPages` decides the rows, error and cursor. A failure leaves the
   * rows of a refresh, quiet reload or load-more on screen, and
   * `listErrorView` shows the error above them; a failed `initial` load also
   * resets the cursor to one page. After a failed load-more the next page
   * waits until the operator drags the list or taps Retry (`mayLoadMoreKits`).
   */
  const fetchKits = useCallback(
    async (mode: KitListLoadMode, pageCount = 1) => {
      if (!currentOrg) return;
      if (mode === "more") {
        if (
          !mayLoadMoreKits({
            hasMore: hasMoreRef.current,
            loadingMore: isLoadingMoreRef.current,
            // A page fetched while a reload is on its way would belong to
            // the rows being replaced.
            resetPending: latestRequest.isResetPending(),
            failedSinceDrag: moreFailedRef.current,
          })
        ) {
          return;
        }
        isLoadingMoreRef.current = true;
        setIsLoadingMore(true);
      }
      if (mode === "initial") setIsLoading(true);
      if (mode === "refresh") setIsRefreshing(true);
      const signal =
        mode === "more" ? latestRequest.begin() : latestRequest.beginReset();
      if (mode === "initial") queryLoadPending.current = true;
      // A load-more keeps the banner of a failed page up until a load
      // succeeds; clearing it here would change the content height and fire
      // the end-reached callback again.
      if (mode !== "more") {
        setError(null);
        moreFailedRef.current = nextMoreFailed("reload-started");
      }

      const pages =
        mode === "more"
          ? [nextPageRef.current]
          : Array.from(
              { length: mode === "quiet" ? pageCount : 1 },
              (_, i) => i + 1
            );
      const assetVersion = assetChangeVersion();
      const filter = FILTERS[activeFilter];
      const answers = await Promise.all(
        pages.map((page) =>
          api.kits(
            currentOrg.id,
            {
              search: debouncedSearch || undefined,
              status: filter.status || undefined,
              myCustody: filter.myCustody || undefined,
              page,
              perPage: PAGE_SIZE,
            },
            { signal }
          )
        )
      );
      if (mode !== "more") latestRequest.endReset(signal);
      // Any page-1 load that answers loads the current query, so a pull that
      // replaced the query load ends the wait too.
      if (mode !== "more" && !signal.aborted) queryLoadPending.current = false;

      const outcome = mergeKitPages({
        mode,
        answers,
        aborted: signal.aborted,
        previous: kitsRef.current,
        cursor: {
          nextPage: nextPageRef.current,
          hasMore: hasMoreRef.current,
        },
      });
      // Abandoned for a newer load: that load owns the rows and the spinners.
      if (outcome.kind === "aborted") {
        if (mode === "more") {
          isLoadingMoreRef.current = false;
          setIsLoadingMore(false);
        }
        return;
      }

      kitsRef.current = outcome.rows;
      setKits(outcome.rows);
      setError(outcome.error);
      nextPageRef.current = outcome.cursor.nextPage;
      hasMoreRef.current = outcome.cursor.hasMore;
      if (outcome.error === null) {
        moreFailedRef.current = nextMoreFailed("load-succeeded");
      } else if (mode === "more") {
        moreFailedRef.current = nextMoreFailed("more-failed");
      }
      if (outcome.fresh) seenAssetVersion.current = assetVersion;

      setIsLoading(false);
      setIsRefreshing(false);
      setIsLoadingMore(false);
      isLoadingMoreRef.current = false;
    },
    [currentOrg, debouncedSearch, activeFilter, latestRequest]
  );

  /**
   * Retries after a failure: the next page when a load-more failed with rows
   * on screen, page 1 otherwise.
   */
  const retry = useCallback(() => {
    if (moreFailedRef.current) {
      moreFailedRef.current = nextMoreFailed("retry");
      void fetchKits("more");
    } else {
      void fetchKits("refresh");
    }
  }, [fetchKits]);

  // Initial load + reload on search/filter change
  useEffect(() => {
    fetchKits("initial");
  }, [fetchKits]);

  // Reload on return, quietly and at the depth on screen, when an asset
  // changed since the last load (lib/kit-list-refresh.ts).
  useFocusEffect(
    useCallback(() => {
      // A search or filter change is loading page 1 already; a quiet reload
      // would abort it and could keep the previous query's rows on failure. A
      // pending pull-to-refresh or quiet reload is the same query, so the
      // newer reload replaces it.
      if (queryLoadPending.current) return;
      const pageCount = kitsFocusReloadPages({
        changeVersion: assetChangeVersion(),
        seenVersion: seenAssetVersion.current,
        loadedPages: nextPageRef.current - 1,
      });
      if (pageCount > 0) void fetchKits("quiet", pageCount);
    }, [fetchKits])
  );

  const errorView = listErrorView(error, kits.length);

  const renderKit = useCallback(
    ({ item }: { item: KitListItem }) => {
      return (
        <TouchableOpacity
          style={styles.row}
          onPress={() => router.push(`/(tabs)/assets/kits/${item.id}`)}
          activeOpacity={0.7}
          accessibilityLabel={`View kit ${item.name}${
            kitOutOfServiceAssets(item).length > 0
              ? `, ${ASSET_CHIP_LABELS.KIT_HAS_OUT_OF_SERVICE_ASSET.toLowerCase()}`
              : ""
          }`}
          accessibilityRole="button"
        >
          {item.image ? (
            <Image
              source={{ uri: item.image }}
              style={styles.rowImage}
              contentFit="cover"
            />
          ) : (
            <View style={[styles.rowImage, styles.rowImagePlaceholder]}>
              <Ionicons name="albums-outline" size={18} color={colors.muted} />
            </View>
          )}
          <View style={styles.rowInfo}>
            <Text style={styles.rowTitle} numberOfLines={1}>
              {item.name}
            </Text>
            <View style={styles.rowMeta}>
              <Text style={styles.rowCount} numberOfLines={1}>
                {item._count.assets} asset
                {item._count.assets === 1 ? "" : "s"}
                {item.category ? ` • ${item.category.name}` : ""}
              </Text>
              {item.location ? (
                <View style={styles.locationRow}>
                  <Ionicons
                    name="location-outline"
                    size={11}
                    color={colors.mutedLight}
                  />
                  <Text style={styles.rowLocation} numberOfLines={1}>
                    {item.location.name}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>
          <KitStatusBadge
            variant="kitList"
            kit={item}
            outOfServiceAssets={kitOutOfServiceAssets(item)}
          />
        </TouchableOpacity>
      );
    },
    [colors, styles, router]
  );

  return (
    <View style={styles.container}>
      {/* Assets | Kits switcher */}
      <InventorySegment active="kits" />

      {/* Search */}
      <View style={styles.searchContainer}>
        <Ionicons name="search" size={18} color={colors.mutedLight} />
        <TextInput
          style={styles.searchInput}
          value={searchInput}
          onChangeText={setSearchInput}
          placeholder="Search kits..."
          placeholderTextColor={colors.placeholderText}
          autoCorrect={false}
          accessibilityLabel="Search kits"
        />
        {searchInput.length > 0 && (
          <TouchableOpacity
            onPress={() => setSearchInput("")}
            accessibilityLabel="Clear search"
            accessibilityRole="button"
          >
            <Ionicons name="close-circle" size={18} color={colors.mutedLight} />
          </TouchableOpacity>
        )}
      </View>

      {/* Status filter pills */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.filterRow}
        contentContainerStyle={styles.filterRowContent}
      >
        {FILTERS.map((f, i) => (
          <TouchableOpacity
            key={f.label}
            style={[
              styles.filterPill,
              activeFilter === i && styles.filterPillActive,
            ]}
            onPress={() => setActiveFilter(i)}
            accessibilityLabel={`Filter: ${f.label}`}
            accessibilityRole="button"
          >
            <Text
              style={[
                styles.filterPillText,
                activeFilter === i && styles.filterPillTextActive,
              ]}
            >
              {f.label}
            </Text>
          </TouchableOpacity>
        ))}
      </ScrollView>

      {/* Content */}
      {errorView === "screen" ? (
        <View style={styles.centered}>
          <Ionicons
            name="alert-circle-outline"
            size={48}
            color={colors.error}
          />
          <Text style={styles.stateText}>{error}</Text>
          <TouchableOpacity
            style={styles.retryButton}
            onPress={() => fetchKits("initial")}
            accessibilityLabel="Retry loading kits"
            accessibilityRole="button"
          >
            <Text style={styles.retryText}>Retry</Text>
          </TouchableOpacity>
        </View>
      ) : isLoading ? (
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={colors.muted} />
        </View>
      ) : kits.length === 0 ? (
        <View style={styles.centered}>
          <Ionicons name="albums-outline" size={48} color={colors.mutedLight} />
          <Text style={styles.stateText}>
            {debouncedSearch
              ? "No kits match your search"
              : FILTERS[activeFilter].myCustody
              ? "No kits in your custody"
              : FILTERS[activeFilter].status
              ? `No ${formatStatus(
                  FILTERS[activeFilter].status
                ).toLowerCase()} kits`
              : "No kits yet. Create kits in the web app to group assets."}
          </Text>
        </View>
      ) : (
        <FlatList
          data={kits}
          renderItem={renderKit}
          keyExtractor={kitKeyExtractor}
          contentContainerStyle={styles.list}
          removeClippedSubviews
          maxToRenderPerBatch={10}
          windowSize={5}
          initialNumToRender={10}
          onEndReached={() => fetchKits("more")}
          // A drag is the operator asking again after a failed page.
          onScrollBeginDrag={() => {
            moreFailedRef.current = nextMoreFailed("drag");
          }}
          onEndReachedThreshold={0.5}
          refreshControl={
            <RefreshControl
              refreshing={isRefreshing}
              onRefresh={() => fetchKits("refresh")}
              tintColor={colors.muted}
            />
          }
          ListHeaderComponent={
            errorView === "banner" ? (
              <View
                style={styles.errorBanner}
                accessibilityRole="alert"
                accessibilityLiveRegion="polite"
              >
                <Ionicons
                  name="alert-circle-outline"
                  size={18}
                  color={colors.error}
                />
                <Text style={styles.errorBannerText}>{error}</Text>
                <TouchableOpacity
                  onPress={retry}
                  hitSlop={hitSlop.md}
                  accessibilityLabel="Retry loading kits"
                  accessibilityRole="button"
                >
                  <Text style={styles.errorBannerRetry}>Retry</Text>
                </TouchableOpacity>
              </View>
            ) : undefined
          }
          ListFooterComponent={
            isLoadingMore ? (
              <ActivityIndicator
                size="small"
                color={colors.muted}
                style={styles.footerSpinner}
              />
            ) : undefined
          }
        />
      )}
    </View>
  );
}

const useStyles = createStyles((colors, shadows) => ({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: borderRadius.md,
    borderWidth: 1,
    borderColor: colors.error,
    backgroundColor: colors.white,
  },
  errorBannerText: {
    flex: 1,
    fontSize: fontSize.sm,
    color: colors.foreground,
  },
  errorBannerRetry: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.primaryText,
  },
  searchContainer: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.white,
    marginHorizontal: spacing.lg,
    marginTop: spacing.md,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: borderRadius.lg,
    borderWidth: 1,
    borderColor: colors.gray300,
    gap: spacing.sm,
    ...shadows.sm,
  },
  searchInput: {
    flex: 1,
    fontSize: fontSize.lg,
    color: colors.foreground,
  },
  filterRow: {
    flexGrow: 0,
    marginTop: spacing.md,
  },
  filterRowContent: {
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
  },
  filterPill: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: borderRadius.pill,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
  },
  filterPillActive: {
    backgroundColor: colors.foreground,
    borderColor: colors.foreground,
  },
  filterPillText: {
    fontSize: fontSize.sm,
    color: colors.foreground,
    fontWeight: "500",
  },
  filterPillTextActive: {
    color: colors.white,
  },
  list: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    gap: spacing.sm,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    padding: spacing.md,
    gap: spacing.md,
    ...shadows.sm,
  },
  rowImage: {
    width: 44,
    height: 44,
    borderRadius: borderRadius.md,
    backgroundColor: colors.backgroundTertiary,
  },
  rowImagePlaceholder: {
    justifyContent: "center",
    alignItems: "center",
  },
  rowInfo: {
    flex: 1,
    gap: 2,
  },
  rowTitle: {
    fontSize: fontSize.lg,
    fontWeight: "600",
    color: colors.foreground,
  },
  rowMeta: {
    gap: 2,
  },
  rowCount: {
    fontSize: fontSize.sm,
    color: colors.muted,
  },
  locationRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  rowLocation: {
    fontSize: fontSize.xs,
    color: colors.mutedLight,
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
  footerSpinner: {
    paddingVertical: spacing.lg,
  },
}));
