import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  View,
  Text,
  Modal,
  FlatList,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { api, type Location } from "@/lib/api";
import { fetchAllPages } from "@/lib/fetch-all-pages";
import { LOCATIONS_LOAD_ERROR } from "@/hooks/use-all-locations";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { useSheetColumnStyle } from "@/lib/use-content-gutter";

/**
 * A choice pinned above the location list that is not itself a location,
 * such as check-in's "ZZ Shelf (where they came from)".
 */
export type LocationPickerLeadingOption = {
  label: string;
  /** Marks the option as the current answer. */
  selected: boolean;
  onPress: () => void;
};

type Props = {
  visible: boolean;
  orgId: string;
  currentLocationId?: string;
  onSelect: (location: Location) => void;
  onClose: () => void;
  /** Header title. Defaults to "Select Location". */
  title?: string;
  /** Badge on the `currentLocationId` row. Defaults to "Current". */
  currentLabel?: string;
  /** A non-location choice listed first, above the search box. */
  leadingOption?: LocationPickerLeadingOption;
};

const locationKeyExtractor = (item: LocationNode) => item.id;

/** Location with depth info for hierarchical rendering */
type LocationNode = Location & {
  depth: number;
  hasChildren: boolean;
};

/**
 * Build a hierarchical tree from a flat list of locations using parentId,
 * then flatten it back with depth information for indented FlatList rendering.
 *
 * When a location's parentId references a location not in the current list
 * (e.g. filtered out by search), it's treated as a root node.
 */
function buildLocationTree(locations: Location[]): LocationNode[] {
  const locationMap = new Map<string, Location>();
  const childrenMap = new Map<string, Location[]>();

  // Index all locations by ID
  for (const loc of locations) {
    locationMap.set(loc.id, loc);
  }

  // Group children under their parents
  for (const loc of locations) {
    if (loc.parentId && locationMap.has(loc.parentId)) {
      const siblings = childrenMap.get(loc.parentId) ?? [];
      siblings.push(loc);
      childrenMap.set(loc.parentId, siblings);
    }
  }

  // Identify root nodes (no parent, or parent not in current list)
  const roots = locations.filter(
    (loc) => !loc.parentId || !locationMap.has(loc.parentId)
  );

  // Recursively flatten tree with depth info
  const result: LocationNode[] = [];

  function walk(nodes: Location[], depth: number) {
    // Sort alphabetically at each level
    const sorted = [...nodes].sort((a, b) => a.name.localeCompare(b.name));
    for (const node of sorted) {
      const children = childrenMap.get(node.id) ?? [];
      result.push({ ...node, depth, hasChildren: children.length > 0 });
      if (children.length > 0) {
        walk(children, depth + 1);
      }
    }
  }

  walk(roots, 0);
  return result;
}

const useStyles = createStyles((colors, shadows) => ({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerTitle: {
    fontSize: fontSize.xl,
    fontWeight: "600",
    color: colors.foreground,
  },
  closeButton: {
    padding: spacing.xs,
  },
  searchContainer: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.white,
    marginHorizontal: spacing.lg,
    marginTop: spacing.md,
    marginBottom: spacing.sm,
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
  list: {
    paddingBottom: spacing.lg,
  },
  locationRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: spacing.md,
    paddingRight: spacing.lg,
    paddingLeft: spacing.lg,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderLight,
    gap: spacing.md,
  },
  leadingRow: {
    borderBottomColor: colors.border,
  },
  locationRowCurrent: {
    backgroundColor: colors.primaryBg,
    borderBottomColor: colors.primaryBg,
  },

  // Depth connector for nested items
  depthConnector: {
    position: "absolute",
    top: 0,
    bottom: 0,
    justifyContent: "center",
  },
  depthLine: {
    fontSize: fontSize.sm,
    color: colors.gray300,
    lineHeight: 20,
  },

  // Icon styles
  iconCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.backgroundTertiary,
    justifyContent: "center",
    alignItems: "center",
  },
  iconCircleCurrent: {
    backgroundColor: colors.iconActive,
  },
  iconCircleChild: {
    width: 30,
    height: 30,
    borderRadius: 15,
  },

  // Location info
  locationInfo: {
    flex: 1,
    gap: 2,
  },
  locationName: {
    fontSize: fontSize.lg,
    fontWeight: "600",
    color: colors.foreground,
  },
  locationNameChild: {
    fontSize: fontSize.base,
    fontWeight: "500",
  },
  locationDescription: {
    fontSize: fontSize.sm,
    color: colors.muted,
  },
  currentBadge: {
    backgroundColor: colors.availableBg,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: borderRadius.md,
  },
  currentBadgeText: {
    fontSize: fontSize.xs,
    fontWeight: "600",
    color: colors.available,
  },
  centered: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: spacing.md,
  },
  errorText: {
    fontSize: fontSize.base,
    color: colors.muted,
    textAlign: "center",
    paddingHorizontal: spacing.xxxl,
  },
  emptyText: {
    fontSize: fontSize.base,
    color: colors.muted,
    textAlign: "center",
    paddingHorizontal: spacing.xxxl,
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

export function LocationPicker({
  visible,
  orgId,
  currentLocationId,
  onSelect,
  onClose,
  title = "Select Location",
  currentLabel = "Current",
  leadingOption,
}: Props) {
  const [locations, setLocations] = useState<Location[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const { colors } = useTheme();
  const styles = useStyles();
  const sheetColumn = useSheetColumnStyle();

  // Debounce search
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);

  /**
   * Load EVERY location, walking the server's pages until the list is whole.
   *
   * Unlike the flat pickers this one cannot lazily page as you scroll:
   * `buildLocationTree` nests rows by `parentId`, and rows are ordered by
   * name, so a child routinely lands on a different page from its parent.
   * Rendering a half-loaded set would show orphaned children at the root —
   * a wrong hierarchy is worse than a slow one.
   *
   * The endpoint used to hard-cap at 50 with no way past it, so a workspace
   * with more locations than that could not place an asset in the ones that
   * sorted after the cut. Locations are a small, bounded entity (rooms,
   * shelves, sites), so completing the set costs one extra request per 100.
   * `fetchAllPages` stops at a hard limit for pathological workspaces rather than
   * looping forever.
   */
  /**
   * Generation counter so a slow earlier run (older search or org) can't
   * overwrite fresher state when it finally resolves. The booking picker
   * already does this; these pickers were missing it.
   */
  const requestGenerationRef = useRef(0);

  const fetchLocations = useCallback(async () => {
    if (!orgId) return;
    const generation = ++requestGenerationRef.current;
    setIsLoading(true);
    setError(null);

    const { rows, error: fetchErr } = await fetchAllPages(
      (page, perPage) =>
        api.locations(orgId, debouncedSearch || undefined, { page, perPage }),
      (data) => data.locations,
      {
        // Stop walking pages as soon as a newer search or workspace takes over.
        isCurrent: () => generation === requestGenerationRef.current,
        fallbackError: LOCATIONS_LOAD_ERROR,
      }
    );

    // Superseded by a newer fetch: drop this result entirely.
    if (generation !== requestGenerationRef.current) return;

    if (fetchErr) {
      setError(fetchErr);
      setIsLoading(false);
      return;
    }

    setLocations(rows);
    setIsLoading(false);
  }, [orgId, debouncedSearch]);

  // Track when the initial (non-search) data was last fetched
  const lastFetchedAt = useRef(0);
  const PICKER_CACHE_TTL = 5 * 60_000; // 5 minutes

  useEffect(() => {
    if (visible) {
      // Always fetch when searching; cache only the initial load
      if (debouncedSearch) {
        fetchLocations();
      } else {
        const isStale = Date.now() - lastFetchedAt.current > PICKER_CACHE_TTL;
        if (locations.length === 0 || isStale) {
          fetchLocations().then(() => {
            lastFetchedAt.current = Date.now();
          });
        }
      }
    } else {
      // Reset search but keep locations cached for fast re-open
      setSearch("");
      setDebouncedSearch("");
    }
    // why: PICKER_CACHE_TTL is a module constant; debouncedSearch and locations.length
    // are read only inside the visibility branch and listing them would re-fire the
    // effect on every keystroke
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, fetchLocations]);

  // Build hierarchy when not searching; keep flat for search results
  const displayLocations = useMemo(() => {
    if (debouncedSearch) {
      // Flat list when searching — results are already filtered by the API
      return locations.map((loc) => ({
        ...loc,
        depth: 0,
        hasChildren: false,
      }));
    }
    return buildLocationTree(locations);
  }, [locations, debouncedSearch]);

  const renderLocation = ({ item }: { item: LocationNode }) => {
    const isCurrent = item.id === currentLocationId;
    const indent = item.depth * 28; // 28px per nesting level

    return (
      <TouchableOpacity
        style={[
          styles.locationRow,
          isCurrent && styles.locationRowCurrent,
          { paddingLeft: spacing.lg + indent },
        ]}
        onPress={() => onSelect(item)}
        activeOpacity={0.7}
        accessibilityLabel={`${item.name}${
          item.depth > 0 ? `, sub-location level ${item.depth}` : ""
        }${isCurrent ? `, ${currentLabel.toLowerCase()}` : ""}`}
        accessibilityRole="button"
      >
        {/* Depth connector line for nested items */}
        {item.depth > 0 && (
          <View
            style={[styles.depthConnector, { left: spacing.lg + indent - 16 }]}
          >
            <Text style={styles.depthLine}>└</Text>
          </View>
        )}

        <View
          style={[
            styles.iconCircle,
            isCurrent && styles.iconCircleCurrent,
            item.depth > 0 && styles.iconCircleChild,
          ]}
        >
          <Ionicons
            name={item.hasChildren ? "folder" : "location"}
            size={item.depth > 0 ? 14 : 18}
            color={isCurrent ? "#fff" : colors.muted}
          />
        </View>
        <View style={styles.locationInfo}>
          <Text
            style={[
              styles.locationName,
              item.depth > 0 && styles.locationNameChild,
            ]}
          >
            {item.name}
          </Text>
          {item.description && (
            <Text style={styles.locationDescription} numberOfLines={1}>
              {item.description}
            </Text>
          )}
        </View>
        {isCurrent ? (
          <View style={styles.currentBadge}>
            <Text style={styles.currentBadgeText}>{currentLabel}</Text>
          </View>
        ) : (
          <Ionicons
            name="chevron-forward"
            size={18}
            color={colors.mutedLight}
          />
        )}
      </TouchableOpacity>
    );
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <SafeAreaView
        style={[styles.container, sheetColumn]}
        accessibilityViewIsModal={true}
      >
        {/* Header */}
        <View style={styles.header}>
          <Text style={styles.headerTitle}>{title}</Text>
          <TouchableOpacity
            onPress={onClose}
            style={styles.closeButton}
            accessibilityLabel="Close location picker"
            accessibilityRole="button"
          >
            <Ionicons name="close" size={24} color={colors.foreground} />
          </TouchableOpacity>
        </View>

        {leadingOption ? (
          <TouchableOpacity
            style={[
              styles.locationRow,
              styles.leadingRow,
              leadingOption.selected && styles.locationRowCurrent,
            ]}
            onPress={leadingOption.onPress}
            activeOpacity={0.7}
            accessibilityLabel={`${leadingOption.label}${
              leadingOption.selected ? `, ${currentLabel.toLowerCase()}` : ""
            }`}
            accessibilityRole="button"
            accessibilityState={{ selected: leadingOption.selected }}
          >
            <View
              style={[
                styles.iconCircle,
                leadingOption.selected && styles.iconCircleCurrent,
              ]}
            >
              <Ionicons
                name="return-down-back"
                size={18}
                color={leadingOption.selected ? "#fff" : colors.muted}
              />
            </View>
            <View style={styles.locationInfo}>
              <Text style={styles.locationName}>{leadingOption.label}</Text>
            </View>
            {leadingOption.selected ? (
              <View style={styles.currentBadge}>
                <Text style={styles.currentBadgeText}>{currentLabel}</Text>
              </View>
            ) : null}
          </TouchableOpacity>
        ) : null}

        {/* Search */}
        <View style={styles.searchContainer}>
          <Ionicons name="search" size={18} color={colors.mutedLight} />
          <TextInput
            style={styles.searchInput}
            value={search}
            onChangeText={setSearch}
            placeholder="Search locations..."
            placeholderTextColor={colors.placeholderText}
            autoCorrect={false}
            autoFocus
            accessibilityLabel="Search locations"
          />
          {search.length > 0 && (
            <TouchableOpacity
              onPress={() => setSearch("")}
              accessibilityLabel="Clear search"
              accessibilityRole="button"
            >
              <Ionicons
                name="close-circle"
                size={18}
                color={colors.mutedLight}
              />
            </TouchableOpacity>
          )}
        </View>

        {/* Content */}
        {error ? (
          <View style={styles.centered}>
            <Ionicons
              name="alert-circle-outline"
              size={48}
              color={colors.error}
            />
            <Text style={styles.errorText}>{error}</Text>
            <TouchableOpacity
              style={styles.retryButton}
              onPress={fetchLocations}
              accessibilityLabel="Retry loading locations"
              accessibilityRole="button"
            >
              <Text style={styles.retryText}>Retry</Text>
            </TouchableOpacity>
          </View>
        ) : isLoading ? (
          <View style={styles.centered}>
            <ActivityIndicator size="large" color={colors.muted} />
          </View>
        ) : displayLocations.length === 0 ? (
          <View style={styles.centered}>
            <Ionicons
              name="location-outline"
              size={48}
              color={colors.mutedLight}
            />
            <Text style={styles.emptyText}>
              {debouncedSearch
                ? "No locations match your search"
                : "No locations found"}
            </Text>
          </View>
        ) : (
          <FlatList
            data={displayLocations}
            renderItem={renderLocation}
            keyExtractor={locationKeyExtractor}
            removeClippedSubviews
            initialNumToRender={15}
            contentContainerStyle={styles.list}
            keyboardShouldPersistTaps="handled"
          />
        )}
      </SafeAreaView>
    </Modal>
  );
}
