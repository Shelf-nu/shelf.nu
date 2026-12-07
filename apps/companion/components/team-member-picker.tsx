import { useState, useEffect, useCallback, useRef } from "react";
import {
  View,
  Text,
  Modal,
  Platform,
  FlatList,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { api, type TeamMember } from "@/lib/api";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { useSheetColumnStyle } from "@/lib/use-content-gutter";
import {
  createSelectAfterDismiss,
  type SelectAfterDismiss,
} from "@/lib/select-after-dismiss";

type Props = {
  visible: boolean;
  orgId: string;
  /**
   * Receives the picked member once the sheet has fully closed, so it may
   * open an alert or another sheet straight away. The picker closes itself
   * (through `onClose`) when a member is tapped.
   */
  onSelect: (member: TeamMember) => void;
  /** Hides the picker: the caller sets `visible` to false. */
  onClose: () => void;
};

/** Rows per page; the list pages through all members, so this is not a cap. */
const MEMBER_PAGE_SIZE = 50;

const memberKeyExtractor = (item: TeamMember) => item.id;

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
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.lg,
  },
  footerLoading: {
    paddingVertical: spacing.lg,
    alignItems: "center",
  },
  footerRetryText: {
    fontSize: fontSize.sm,
    color: colors.muted,
  },
  memberRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderLight,
    gap: spacing.md,
  },
  avatar: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.gray700,
    justifyContent: "center",
    alignItems: "center",
  },
  avatarText: {
    color: "#FFFFFF",
    fontSize: fontSize.sm,
    fontWeight: "600",
  },
  memberInfo: {
    flex: 1,
    gap: 2,
  },
  memberName: {
    fontSize: fontSize.lg,
    fontWeight: "600",
    color: colors.foreground,
  },
  memberRole: {
    fontSize: fontSize.sm,
    color: colors.muted,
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

export function TeamMemberPicker({ visible, orgId, onSelect, onClose }: Props) {
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  /**
   * Failures while appending a page are tracked separately from `error`. The
   * render path shows a FULL-SCREEN error whenever `error` is set, so reusing
   * it for a load-more failure would throw away the members already on screen
   * and force a full reload — a transient blip should only fail the footer.
   */
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const { colors } = useTheme();
  const styles = useStyles();
  const sheetColumn = useSheetColumnStyle();

  /** Latest `onSelect`, read when a held pick is delivered after the close. */
  const onSelectRef = useRef(onSelect);
  useEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);
  const selectionRef = useRef<SelectAfterDismiss<TeamMember> | null>(null);
  if (!selectionRef.current) {
    selectionRef.current = createSelectAfterDismiss<TeamMember>({
      // React Native reports the end of a Modal's close on iOS only.
      waitForDismiss: Platform.OS === "ios",
      deliver: (member) => onSelectRef.current(member),
    });
  }
  const selection = selectionRef.current;
  useEffect(() => () => selection.cancel(), [selection]);

  const handleMemberPress = (member: TeamMember) => {
    selection.select(member);
    onClose();
  };

  // Debounce search
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);

  /** Highest page held, so `loadMore` knows what to request next. */
  const pageRef = useRef(1);
  /**
   * Generation counter so a slow earlier run (older search) can't overwrite
   * fresher state when it resolves late.
   */
  const requestGenerationRef = useRef(0);

  /**
   * Fetch one page of team members.
   *
   * Paginated because custody must be assignable to ANY colleague. The
   * endpoint used to hard-cap at 50 with no way to reach past it, so an org
   * larger than that simply could not hand an asset to the people who sorted
   * after the cut.
   */
  const fetchMembersPage = useCallback(
    async (targetPage: number, append: boolean) => {
      if (!orgId) return;
      const generation = ++requestGenerationRef.current;
      if (append) {
        setIsLoadingMore(true);
        setLoadMoreError(null);
      } else {
        setIsLoading(true);
        setError(null);
        setLoadMoreError(null);
      }

      const { data, error: fetchErr } = await api.teamMembers(
        orgId,
        debouncedSearch || undefined,
        { page: targetPage, perPage: MEMBER_PAGE_SIZE }
      );

      // Superseded by a newer fetch — drop this result entirely.
      if (generation !== requestGenerationRef.current) return;

      if (fetchErr || !data) {
        // Keep the loaded list on an append failure; only the footer fails.
        if (append) setLoadMoreError(fetchErr || "Couldn't load more");
        else setError(fetchErr || "Failed to load team members");
      } else {
        setMembers((prev) =>
          append ? [...prev, ...data.teamMembers] : data.teamMembers
        );
        setHasMore(targetPage < (data.totalPages ?? 1));
        pageRef.current = targetPage;
      }
      setIsLoading(false);
      setIsLoadingMore(false);
    },
    [orgId, debouncedSearch]
  );

  const fetchMembers = useCallback(async () => {
    pageRef.current = 1;
    setHasMore(false);
    await fetchMembersPage(1, false);
  }, [fetchMembersPage]);

  /** Pull the next page in when the list nears its end. */
  const loadMore = useCallback(() => {
    if (isLoading || isLoadingMore || !hasMore) return;
    void fetchMembersPage(pageRef.current + 1, true);
  }, [isLoading, isLoadingMore, hasMore, fetchMembersPage]);

  // Track when the initial (non-search) data was last fetched
  const lastFetchedAt = useRef(0);
  const PICKER_CACHE_TTL = 5 * 60_000; // 5 minutes

  useEffect(() => {
    if (visible) {
      // Always fetch when searching; cache only the initial load
      if (debouncedSearch) {
        fetchMembers();
      } else {
        const isStale = Date.now() - lastFetchedAt.current > PICKER_CACHE_TTL;
        if (members.length === 0 || isStale) {
          fetchMembers().then(() => {
            lastFetchedAt.current = Date.now();
          });
        }
      }
    } else {
      // Reset search but keep members cached for fast re-open
      setSearch("");
      setDebouncedSearch("");
    }
    // why: PICKER_CACHE_TTL is a module constant; debouncedSearch and members.length
    // are read only inside the visibility branch and listing them would re-fire the
    // effect on every keystroke
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, fetchMembers]);

  const getDisplayName = (member: TeamMember) => {
    if (member.user) {
      const { firstName, lastName } = member.user;
      const fullName = [firstName, lastName].filter(Boolean).join(" ");
      return fullName || member.name;
    }
    return member.name;
  };

  const getInitials = (member: TeamMember) => {
    if (member.user?.firstName) {
      return (
        (member.user.firstName[0] || "") + (member.user.lastName?.[0] || "")
      ).toUpperCase();
    }
    return (member.name?.[0] || "?").toUpperCase();
  };

  const renderMember = ({ item }: { item: TeamMember }) => (
    <TouchableOpacity
      style={styles.memberRow}
      onPress={() => handleMemberPress(item)}
      activeOpacity={0.7}
      accessibilityLabel={`Select ${getDisplayName(item)}`}
      accessibilityRole="button"
    >
      <View style={styles.avatar}>
        <Text style={styles.avatarText}>{getInitials(item)}</Text>
      </View>
      <View style={styles.memberInfo}>
        <Text style={styles.memberName}>{getDisplayName(item)}</Text>
        {item.user && item.name !== getDisplayName(item) && (
          <Text style={styles.memberRole}>{item.name}</Text>
        )}
      </View>
      <Ionicons name="chevron-forward" size={18} color={colors.mutedLight} />
    </TouchableOpacity>
  );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
      onDismiss={selection.dismissed}
    >
      <SafeAreaView
        style={[styles.container, sheetColumn]}
        accessibilityViewIsModal={true}
      >
        {/* Header */}
        <View style={styles.header}>
          <Text style={styles.headerTitle}>Select Team Member</Text>
          <TouchableOpacity
            onPress={onClose}
            style={styles.closeButton}
            accessibilityLabel="Close team member picker"
            accessibilityRole="button"
          >
            <Ionicons name="close" size={24} color={colors.foreground} />
          </TouchableOpacity>
        </View>

        {/* Search */}
        <View style={styles.searchContainer}>
          <Ionicons name="search" size={18} color={colors.mutedLight} />
          <TextInput
            style={styles.searchInput}
            value={search}
            onChangeText={setSearch}
            placeholder="Search team members..."
            placeholderTextColor={colors.placeholderText}
            autoCorrect={false}
            autoFocus
            accessibilityLabel="Search team members"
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
              onPress={fetchMembers}
              accessibilityLabel="Retry loading team members"
              accessibilityRole="button"
            >
              <Text style={styles.retryText}>Retry</Text>
            </TouchableOpacity>
          </View>
        ) : isLoading ? (
          <View style={styles.centered}>
            <ActivityIndicator size="large" color={colors.muted} />
          </View>
        ) : members.length === 0 ? (
          <View style={styles.centered}>
            <Ionicons
              name="people-outline"
              size={48}
              color={colors.mutedLight}
            />
            <Text style={styles.emptyText}>
              {debouncedSearch
                ? "No team members match your search"
                : "No team members found"}
            </Text>
          </View>
        ) : (
          <FlatList
            data={members}
            renderItem={renderMember}
            keyExtractor={memberKeyExtractor}
            removeClippedSubviews
            initialNumToRender={15}
            contentContainerStyle={styles.list}
            keyboardShouldPersistTaps="handled"
            onEndReached={loadMore}
            onEndReachedThreshold={0.4}
            ListFooterComponent={
              isLoadingMore ? (
                <View style={styles.footerLoading}>
                  <ActivityIndicator size="small" color={colors.muted} />
                </View>
              ) : loadMoreError ? (
                <TouchableOpacity
                  style={styles.footerLoading}
                  onPress={loadMore}
                  accessibilityRole="button"
                  accessibilityLabel="Retry loading more team members"
                >
                  <Text style={styles.footerRetryText}>
                    {loadMoreError}. Tap to retry.
                  </Text>
                </TouchableOpacity>
              ) : undefined
            }
          />
        )}
      </SafeAreaView>
    </Modal>
  );
}
