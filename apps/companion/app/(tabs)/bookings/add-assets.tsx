/**
 * Availability-aware asset/kit picker for a booking.
 *
 * Browses the assets (and kits) that are AVAILABLE for the booking's date
 * window and lets the user multi-select and add them. The availability filter
 * is computed server-side (`available-assets` / `available-kits` reuse the web
 * date-overlap where-clause), so items already reserved / in custody / checked
 * out for the window never appear. Selected items are added via the existing
 * `add-scanned-assets` endpoint (kits expand to their assets server-side).
 *
 * Quantity-tracked assets book a NUMBER of units, not a scan per unit — the
 * web picker's rule. Selecting one opens the quantity sheet, capped at the
 * units the booking's window has free (`availableQuantity`, this booking
 * excluded), opening on what the booking already holds or else 1. The chosen
 * amounts travel with the add call as `quantities`, each one the booking's new
 * total; the server re-checks them. A quantity-tracked row with nothing free
 * is shown but cannot be selected.
 *
 * Out-of-service assets, and kits holding one, stay in the lists (the server
 * sends them, `hideUnavailable` included) but are shown disabled with a red
 * chip and the reason, as on the web pickers: nothing new may start on them,
 * and the server refuses them either way.
 *
 * The non-availability path (scan a physical label) lives on the scanner; this
 * is the "browse and pick" complement. Reached via
 * `/(tabs)/bookings/add-assets?bookingId=...&bookingName=...&from=...&to=...`.
 *
 * @see {@link file://./[id].tsx} the booking detail that launches this.
 */

import { useState, useEffect, useCallback, useRef } from "react";
import {
  View,
  Text,
  TextInput,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  Platform,
} from "react-native";
import { Image } from "expo-image";
import * as Haptics from "expo-haptics";
import { useRouter, useLocalSearchParams } from "expo-router";
import {
  SafeAreaProvider,
  SafeAreaView,
  type Edge,
} from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import {
  api,
  type AvailableAsset,
  type AvailableKit,
  type AvailableModel,
  type AvailableModelExistingRequest,
} from "@/lib/api";
import { useOrg } from "@/lib/org-context";
import { markBookingDirty } from "@/lib/booking-refresh";
import { archivedLeftOutNote } from "@/lib/archived-assets";
import { modelLateUnitsNote } from "@/lib/model-units-not-returned";
import {
  ASSET_CHIP_LABELS,
  isOutOfService,
  outOfServiceMemberNames,
} from "@shelf/labels";
import { OutOfServiceChip } from "@/components/asset-status-badge";
import {
  heldBackInPicker,
  kitOutOfServiceAssets,
  kitStateWords,
} from "@/lib/out-of-service";
import { fontSize, spacing, borderRadius, hitSlop } from "@/lib/constants";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { QuantityInputSheet } from "@/components/quantity-input-sheet";
import {
  bookingQuantityCap,
  bookingQuantityDefault,
} from "@/lib/booking-quantity";
import {
  canCancelModelReservation,
  modelReservationBounds,
} from "@/lib/booking-model-reservation";
import { submitFromSheet } from "@/lib/sheet-submit";

type Mode = "assets" | "kits" | "models";

const assetKeyExtractor = (item: AvailableAsset) => item.id;
/**
 * Rows fetched per page. Every tab pages through the whole list, so this is a
 * latency/-payload tradeoff, not a cap: nothing is unreachable at any size.
 */
const PICKER_PAGE_SIZE = 50;

/**
 * Side edges this modal pads for itself: only on iOS, where it sits outside
 * the content column. On Android it sits inside the column, which already
 * pads both sides.
 */
const MODAL_SIDE_EDGES: readonly Edge[] =
  Platform.OS === "ios" ? ["left", "right"] : [];

const kitKeyExtractor = (item: AvailableKit) => item.id;
const modelKeyExtractor = (item: AvailableModel) => item.id;

/** True for a row that books a NUMBER of units rather than one unit. */
const isQuantityTracked = (item: AvailableAsset) =>
  item.type === "QUANTITY_TRACKED";

/**
 * The most units the booking may hold of a row; 0 when it can take none.
 * See {@link bookingQuantityCap}.
 */
const qtyCap = (item: AvailableAsset) =>
  bookingQuantityCap({
    available: item.availableQuantity,
    booked: item.bookedQuantity,
    pool: item.quantity,
  });

/**
 * The picker screen itself: three tabs over one paginated loader.
 *
 * Assets and Kits multi-select and add in one call; Models reserves a count
 * against an `AssetModel` instead, so its rows write straight through rather
 * than joining the selection. All three page through their whole result set —
 * a capped list would hide inventory the operator has to be able to reach.
 *
 * Route params carry the booking and its window: everything shown is filtered
 * to what is available for those dates, so `from` and `to` are what make the
 * lists mean anything. Opened without them, the screen shows its error state —
 * no retry can supply a window the route never carried.
 *
 * @returns The picker for the booking named in the route params.
 */
export default function AddBookingAssetsScreen() {
  const router = useRouter();
  const {
    bookingId,
    from,
    to,
    mode: initialMode,
  } = useLocalSearchParams<{
    bookingId: string;
    bookingName?: string;
    from: string;
    to: string;
    /** When "models", open straight to the book-by-model tab (from detail). */
    mode?: string;
  }>();
  const { currentOrg } = useOrg();
  /**
   * Whether the route arrived without the booking's window.
   *
   * Derived, not state: route params are fixed for the life of a mounted
   * screen, so there is nothing to keep in sync. It marks the one error on
   * this screen that no retry can clear.
   */
  const isMissingBookingWindow = !from || !to;
  const { colors } = useTheme();
  const styles = useStyles();

  const [mode, setMode] = useState<Mode>(
    initialMode === "models" ? "models" : "assets"
  );
  const [assets, setAssets] = useState<AvailableAsset[]>([]);
  const [kits, setKits] = useState<AvailableKit[]>([]);
  const [models, setModels] = useState<AvailableModel[]>([]);
  // This booking's existing model reservations, keyed by model id, so each row
  // knows its current reserved amount and fulfilled count.
  const [modelRequestsById, setModelRequestsById] = useState<
    Record<string, AvailableModelExistingRequest>
  >({});
  // The model whose quantity sheet is open (null = closed).
  const [activeModel, setActiveModel] = useState<AvailableModel | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  /** True while a "load more" page is in flight (footer spinner only). */
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  /** Whether the active tab has further pages to pull in. */
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");

  const [selectedAssetIds, setSelectedAssetIds] = useState<Set<string>>(
    new Set()
  );
  const [selectedKitIds, setSelectedKitIds] = useState<Set<string>>(new Set());
  /**
   * Units to book per selected quantity-tracked asset. Only ids that are
   * selected AND quantity-tracked ever appear here; the add call sends this
   * map and the server books 1 for anything missing from it.
   */
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  /** The quantity-tracked asset whose quantity sheet is open (null = closed). */
  const [activeQtyAsset, setActiveQtyAsset] = useState<AvailableAsset | null>(
    null
  );
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Debounce search (mirrors the list screens)
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchInput.trim()), 400);
    return () => clearTimeout(t);
  }, [searchInput]);

  // Monotonic id so a slow earlier fetch (e.g. an old search/mode) can't
  // overwrite the newest results with stale availability.
  const requestIdRef = useRef(0);
  /** Highest page currently held, so `loadMore` knows what to ask for next. */
  const pageRef = useRef(1);
  /**
   * Whether a page is in flight, as a ref rather than the `isLoading` state.
   *
   * `loadMore` runs from `onEndReached`, which the list fires while it is still
   * laying out — in the same tick as the reset effect that starts page 1. The
   * state it would read there is the state from the render it closed over, so
   * `isLoading` is still false and a second page goes out beside the first.
   * That is fatal rather than merely wasteful: each request bumps
   * `requestIdRef`, so the newer page-2 response makes the guard below discard
   * page 1 — the tab then shows nothing at all until something forces a reload.
   * A ref settles before the next line runs, which is what the guard needs.
   */
  const isFetchingRef = useRef(false);

  /**
   * Fetch one page for the active tab.
   *
   * Every tab is paginated: the operator must be able to reach EVERY asset,
   * kit and model that is valid for this booking, not just the first page.
   * A capped list silently hides inventory — a workspace whose first page is
   * all one category looks like it owns nothing else.
   *
   * `append` distinguishes "load more" (concatenate) from a fresh load after a
   * tab switch or a new search (replace). The request-id guard makes a slow
   * earlier page lose to a newer one rather than clobber it.
   */
  const fetchPage = useCallback(
    async (targetPage: number, append: boolean) => {
      // A missing booking window is terminal, not transient: every list here
      // is filtered to those dates, so there is nothing to fall back to. Report
      // it, or the initial `isLoading` spinner stays up with nothing behind it.
      if (isMissingBookingWindow) {
        setError(
          "This picker needs the booking's dates. Open it from the booking."
        );
        setIsLoading(false);
        return;
      }
      if (!currentOrg) return;
      const reqId = ++requestIdRef.current;
      isFetchingRef.current = true;
      if (append) {
        setIsLoadingMore(true);
      } else {
        setIsLoading(true);
        setError(null);
      }

      if (mode === "assets") {
        const { data, error: err } = await api.availableAssets(currentOrg.id, {
          bookingFrom: from,
          bookingTo: to,
          // Keep THIS booking's own assets selectable when editing (otherwise they
          // filter out as "unavailable" against their own reservation).
          unhideBookingId: bookingId,
          search: debouncedSearch || undefined,
          page: targetPage,
          perPage: PICKER_PAGE_SIZE,
        });
        if (reqId !== requestIdRef.current) return; // superseded by a newer load
        if (err) setError(err);
        else if (data) {
          setAssets((prev) =>
            append ? [...prev, ...data.assets] : data.assets
          );
          setHasMore(targetPage < (data.totalPages ?? 1));
          pageRef.current = targetPage;
        }
      } else if (mode === "kits") {
        const { data, error: err } = await api.availableKits(currentOrg.id, {
          bookingFrom: from,
          bookingTo: to,
          // REQUIRED: enables the kit conflict filter (else already-booked kits
          // show as available) and keeps this booking's own kits selectable.
          currentBookingId: bookingId,
          search: debouncedSearch || undefined,
          page: targetPage,
          perPage: PICKER_PAGE_SIZE,
        });
        if (reqId !== requestIdRef.current) return; // superseded by a newer load
        if (err) setError(err);
        else if (data) {
          setKits((prev) => (append ? [...prev, ...data.kits] : data.kits));
          setHasMore(targetPage < (data.totalPages ?? 1));
          pageRef.current = targetPage;
        }
      } else {
        // Book-by-model: availability is computed server-side over the booking's
        // window, and so is search. Paginated like the other tabs so a model
        // sorting past the first page is still reachable by scrolling.
        const { data, error: err } = await api.availableModels(
          currentOrg.id,
          bookingId,
          debouncedSearch || undefined,
          { page: targetPage, perPage: PICKER_PAGE_SIZE }
        );
        if (reqId !== requestIdRef.current) return; // superseded by a newer load
        if (err) setError(err);
        else if (data) {
          const rows = data.assetModels ?? [];
          setModels((prev) => (append ? [...prev, ...rows] : rows));
          setHasMore(targetPage < (data.totalPages ?? 1));
          pageRef.current = targetPage;
          // Reservations are the same on every page — only seed them once, so a
          // "load more" can't clobber edits made since the first page landed.
          if (!append) {
            setModelRequestsById(
              Object.fromEntries(
                (data.modelRequests ?? []).map((mr) => [mr.assetModelId, mr])
              )
            );
          }
        }
      }
      if (reqId === requestIdRef.current) {
        isFetchingRef.current = false;
        setIsLoading(false);
        setIsLoadingMore(false);
      }
    },
    [
      currentOrg,
      from,
      to,
      isMissingBookingWindow,
      mode,
      debouncedSearch,
      bookingId,
    ]
  );

  // Reset to page 1 whenever the tab, search or booking window changes.
  // `fetchPage`'s identity already tracks exactly those inputs.
  useEffect(() => {
    pageRef.current = 1;
    setHasMore(false);
    void fetchPage(1, false);
  }, [fetchPage]);

  /**
   * Pull the next page in when the list nears its end.
   *
   * The lists pass this to `onEndReached` only while they hold rows: a list
   * with no rows has no next page, and RN fires that callback from its
   * content-size change even when it is empty.
   */
  const loadMore = useCallback(() => {
    if (isFetchingRef.current || !hasMore) return;
    void fetchPage(pageRef.current + 1, true);
  }, [hasMore, fetchPage]);

  /**
   * Reload the active tab from page 1. Used after a mutation (reserving or
   * clearing a model) and by the error retry — both invalidate availability,
   * so any pages already held are stale and must be dropped, not appended to.
   */
  const reload = useCallback(() => {
    pageRef.current = 1;
    setHasMore(false);
    void fetchPage(1, false);
  }, [fetchPage]);

  /**
   * Footer shared by all three tabs: a spinner while the next page loads.
   * Deliberately renders nothing once everything is loaded — reaching the end
   * of a fully-loaded list needs no explanation, whereas the old "showing 50
   * of N, search to find the rest" copy existed only to excuse a hard cap.
   */
  const listFooter = isLoadingMore ? (
    <View style={styles.listFooter}>
      <ActivityIndicator size="small" color={colors.muted} />
    </View>
  ) : undefined;

  const toggleAsset = useCallback(
    (item: AvailableAsset) => {
      if (selectedAssetIds.has(item.id)) {
        setSelectedAssetIds((prev) => {
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
        setQuantities((prev) => {
          if (!(item.id in prev)) return prev;
          const { [item.id]: _dropped, ...rest } = prev;
          return rest;
        });
        return;
      }
      // An out-of-service row is shown disabled; this only guards a stale tap.
      if (isOutOfService(item)) return;
      // A quantity-tracked asset is selected THROUGH the sheet: the amount is
      // part of the choice, so the row only joins the selection on confirm.
      if (isQuantityTracked(item)) {
        if (qtyCap(item) > 0) setActiveQtyAsset(item);
        return;
      }
      setSelectedAssetIds((prev) => new Set(prev).add(item.id));
    },
    [selectedAssetIds]
  );

  /** Confirm from the quantity sheet: select the row with that amount. */
  const handleQuantityConfirm = useCallback(
    (quantity: number) => {
      if (!activeQtyAsset) return;
      const id = activeQtyAsset.id;
      setActiveQtyAsset(null);
      setSelectedAssetIds((prev) => new Set(prev).add(id));
      setQuantities((prev) => ({ ...prev, [id]: quantity }));
    },
    [activeQtyAsset]
  );

  const toggleKit = useCallback((kitId: string) => {
    setSelectedKitIds((prev) => {
      const next = new Set(prev);
      if (next.has(kitId)) next.delete(kitId);
      else next.add(kitId);
      return next;
    });
  }, []);

  const totalSelected = selectedAssetIds.size + selectedKitIds.size;

  const handleAdd = async () => {
    if (!currentOrg || !bookingId || totalSelected === 0) return;
    setIsSubmitting(true);
    const selectedQuantities = Object.fromEntries(
      Object.entries(quantities).filter(([id]) => selectedAssetIds.has(id))
    );
    const { data, error: err } = await api.addScannedToBooking(
      currentOrg.id,
      bookingId,
      Array.from(selectedAssetIds),
      Array.from(selectedKitIds),
      selectedQuantities
    );
    setIsSubmitting(false);
    if (err) {
      Alert.alert("Couldn't add to booking", err);
      return;
    }
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    markBookingDirty(bookingId);
    router.back();
    // A kit is booked with its active members; say how many archived ones
    // stayed out, as the web does, so the booking does not look short.
    const leftOutNote = archivedLeftOutNote(data?.archivedKitMembersLeftOut);
    if (leftOutNote) Alert.alert("Added to booking", leftOutNote);
  };

  // ── Book-by-model reserve / edit / remove ────────────────────────────────

  /**
   * How far this model's reservation may be moved — free pool plus the units
   * the booking already holds, floored at what is already assigned. See
   * {@link modelReservationBounds}; the server enforces the same range.
   */
  const reserveBounds = (model: AvailableModel) =>
    modelReservationBounds({
      available: model.available,
      fulfilledQuantity: modelRequestsById[model.id]?.fulfilledQuantity,
      namedNotInCustody: model.namedNotInCustody,
      currentQuantity: modelRequestsById[model.id]?.quantity,
    });

  /**
   * Held while a reservation request runs, so a second tap on Reserve cannot
   * send it twice. A ref rather than state: a state flag cannot block a tap
   * delivered in the same tick.
   */
  const reserveSubmitLock = useRef(false);

  /**
   * Sends the reservation with the sheet still open; the sheet's confirm IS
   * the confirmation step. The sheet closes only once the server accepts, so a
   * refusal — the model's free pool no longer fits the quantity — keeps the
   * entered number on screen to lower and retry.
   */
  const handleReserveSubmit = async (quantity: number) => {
    if (!currentOrg || !bookingId || !activeModel) return;
    const orgId = currentOrg.id;
    const modelId = activeModel.id;
    await submitFromSheet({
      lock: reserveSubmitLock,
      request: () =>
        api.upsertModelRequest(orgId, bookingId, modelId, quantity),
      onAccepted: () => {
        setActiveModel(null);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        markBookingDirty(bookingId);
        reload(); // refresh availability + the reserved amounts
      },
      setSubmitting: setIsSubmitting,
      showError: (message) => Alert.alert("Couldn't reserve model", message),
    });
  };

  // Memoized so `renderModel` (which references it) keeps a stable identity
  // across renders — avoids the FlatList row remount churn the render-stability
  // rule warns about.
  const handleRemoveModel = useCallback(
    (model: AvailableModel) => {
      if (!currentOrg || !bookingId) return;
      Alert.alert(
        "Remove reservation",
        `Remove the reservation for ${model.name}?`,
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Remove",
            style: "destructive",
            onPress: async () => {
              setIsSubmitting(true);
              const { error: err } = await api.removeModelRequest(
                currentOrg.id,
                bookingId,
                model.id
              );
              setIsSubmitting(false);
              if (err) {
                Alert.alert("Couldn't remove reservation", err);
                return;
              }
              Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Success
              );
              markBookingDirty(bookingId);
              reload();
            },
          },
        ]
      );
    },
    [currentOrg, bookingId, reload]
  );

  const renderAsset = useCallback(
    ({ item }: { item: AvailableAsset }) => {
      const selected = selectedAssetIds.has(item.id);
      const qtyTracked = isQuantityTracked(item);
      const bookedQty = qtyTracked ? quantities[item.id] : undefined;
      const unit = item.unitOfMeasure || "units";
      // Out of service: shown with its reason, selected or not, and never
      // selectable. A row picked before it went out of service stays
      // deselectable, and Add then gets the server's refusal naming it.
      const outOfService = isOutOfService(item);
      // Nothing free for these dates and none held: shown, never selectable.
      const noneFree = qtyTracked && !selected && qtyCap(item) <= 0;
      const unavailable = heldBackInPicker({
        selected,
        outOfService,
        noneFree,
      });
      const dimmed = unavailable && styles.dimmed;
      return (
        <TouchableOpacity
          style={[styles.row, selected && styles.rowSelected]}
          onPress={() => toggleAsset(item)}
          disabled={unavailable}
          accessibilityRole="button"
          accessibilityState={{ selected, disabled: unavailable }}
          accessibilityLabel={`${item.title}${
            item.displayCode
              ? `, ${item.displayCode.label} ${item.displayCode.value}`
              : ""
          }${
            qtyTracked
              ? `, quantity tracked, ${item.availableQuantity ?? 0} of ${
                  item.quantity ?? 0
                } ${unit} available${
                  item.bookedQuantity
                    ? `, ${item.bookedQuantity} booked here`
                    : ""
                }`
              : ""
          }${
            selected
              ? `${
                  bookedQty
                    ? `, selected, ${bookedQty} ${unit}, tap to deselect`
                    : ", selected"
                }${outOfService ? ", out of service" : ""}`
              : outOfService
              ? `, out of service${
                  item.outOfServiceReason ? `: ${item.outOfServiceReason}` : ""
                }, cannot be booked`
              : noneFree
              ? ", none free for these dates"
              : qtyTracked
              ? ", tap to choose a quantity"
              : ""
          }`}
          testID={`picker-asset-${item.id}`}
        >
          <View
            style={[
              styles.checkbox,
              selected && styles.checkboxChecked,
              dimmed,
            ]}
          >
            {selected && (
              <Ionicons
                name="checkmark"
                size={14}
                color={colors.primaryForeground}
              />
            )}
          </View>
          {item.mainImage ? (
            <Image
              source={{ uri: item.mainImage }}
              style={[styles.thumb, dimmed]}
              contentFit="cover"
            />
          ) : (
            <View style={[styles.thumb, styles.thumbPlaceholder, dimmed]}>
              <Ionicons name="cube-outline" size={18} color={colors.gray300} />
            </View>
          )}
          <View style={styles.infoAndChip}>
            <View style={styles.infoBesideChip}>
              {/* An out-of-service row shows its whole title and reason: cut
                  short, large text hides which asset it is and why. */}
              <Text
                style={[styles.rowAssetTitle, dimmed]}
                numberOfLines={outOfService ? undefined : 1}
              >
                {item.title}
              </Text>
              {/* The code the operator reads off the physical tag: scan it, or
                  just eyeball this id and toggle the row (web-parity code badge). */}
              {item.displayCode ? (
                <View style={[styles.rowCodeLine, dimmed]}>
                  <Ionicons
                    name="qr-code-outline"
                    size={12}
                    color={colors.muted}
                  />
                  <Text style={styles.rowCode} numberOfLines={1}>
                    {item.displayCode.value}
                  </Text>
                </View>
              ) : null}
              {/* Web parity: the picker row says "Qty tracked · N available" so
                  the operator knows a number is coming, not a unit scan. */}
              {qtyTracked ? (
                <Text
                  style={[styles.modelMeta, !noneFree && dimmed]}
                  numberOfLines={1}
                >
                  {noneFree
                    ? "Qty tracked · none free for these dates"
                    : `Qty tracked · ${item.availableQuantity ?? 0} of ${
                        item.quantity ?? 0
                      } ${unit} available${
                        item.bookedQuantity
                          ? ` · ${item.bookedQuantity} booked here`
                          : ""
                      }`}
                </Text>
              ) : null}
              {outOfService && item.outOfServiceReason ? (
                <Text style={styles.modelMeta}>{item.outOfServiceReason}</Text>
              ) : null}
            </View>
            {outOfService ? (
              <OutOfServiceChip
                variant="row"
                label={ASSET_CHIP_LABELS.OUT_OF_SERVICE}
              />
            ) : null}
            {qtyTracked && selected && bookedQty ? (
              <TouchableOpacity
                style={styles.qtyChip}
                onPress={() => setActiveQtyAsset(item)}
                hitSlop={hitSlop.sm}
                accessibilityRole="button"
                accessibilityLabel={`Change quantity, currently ${bookedQty} ${unit}`}
              >
                <Text style={styles.qtyChipText}>
                  × {bookedQty} {unit}
                </Text>
              </TouchableOpacity>
            ) : null}
          </View>
        </TouchableOpacity>
      );
    },
    [selectedAssetIds, quantities, toggleAsset, colors, styles]
  );

  const renderKit = useCallback(
    ({ item }: { item: AvailableKit }) => {
      const selected = selectedKitIds.has(item.id);
      // A kit is booked whole, so one out-of-service member holds it back.
      const outOfServiceMembers = kitOutOfServiceAssets(item);
      // Shown selected or not; only an unselected kit is held back from a tap.
      const hasOutOfService = outOfServiceMembers.length > 0;
      const blocked = heldBackInPicker({
        selected,
        outOfService: hasOutOfService,
      });
      const dimmed = blocked && styles.dimmed;
      // Said only for a kit with an out-of-service member, before the members'
      // names: "Out of service", or for a held kit its status and "Has
      // out-of-service asset".
      const stateWords = kitStateWords({
        status: item.status,
        hasOutOfServiceMember: hasOutOfService,
      });
      const memberNames = outOfServiceMemberNames(
        outOfServiceMembers.map((member) => member.title)
      );
      return (
        <TouchableOpacity
          style={[styles.row, selected && styles.rowSelected]}
          onPress={() => toggleKit(item.id)}
          disabled={blocked}
          accessibilityRole="button"
          accessibilityState={{ selected, disabled: blocked }}
          accessibilityLabel={`Kit ${item.name}${selected ? ", selected" : ""}${
            hasOutOfService
              ? `, ${stateWords.join(", ")}: ${memberNames}, cannot be booked`
              : ""
          }`}
          testID={`picker-kit-${item.id}`}
        >
          <View
            style={[
              styles.checkbox,
              selected && styles.checkboxChecked,
              dimmed,
            ]}
          >
            {selected && (
              <Ionicons
                name="checkmark"
                size={14}
                color={colors.primaryForeground}
              />
            )}
          </View>
          <View style={[styles.thumb, styles.thumbPlaceholder, dimmed]}>
            <Ionicons name="albums-outline" size={18} color={colors.gray300} />
          </View>
          {hasOutOfService ? (
            // The meta line names the members, so the row says it once and
            // keeps the full width for their names. Neither line is cut short:
            // large text would hide which kit it is and which member is out of
            // service.
            <View style={styles.assetInfo}>
              <Text style={[styles.rowAssetTitle, dimmed]}>{item.name}</Text>
              <Text style={styles.modelMeta}>
                {stateWords.join(" \u2022 ")}: {memberNames}
              </Text>
            </View>
          ) : (
            <Text style={styles.rowTitle} numberOfLines={1}>
              {item.name}
            </Text>
          )}
        </TouchableOpacity>
      );
    },
    [selectedKitIds, toggleKit, colors, styles]
  );

  const renderModel = useCallback(
    ({ item }: { item: AvailableModel }) => {
      const existing = modelRequestsById[item.id];
      const reserved = existing?.quantity ?? 0;
      const assigned = existing?.fulfilledQuantity ?? 0;
      const { max } = modelReservationBounds({
        available: item.available,
        fulfilledQuantity: assigned,
        namedNotInCustody: item.namedNotInCustody,
        currentQuantity: reserved,
      });
      // Nothing free to reserve AND nothing already reserved → can't act.
      const canReserve = max >= 1;
      // Available units that are not back from a late booking yet.
      const lateUnits = modelLateUnitsNote(item, existing);
      return (
        <View style={styles.row}>
          <View style={[styles.thumb, styles.thumbPlaceholder]}>
            <Ionicons name="cube-outline" size={18} color={colors.gray300} />
          </View>
          <View style={styles.modelInfo}>
            <Text style={styles.rowTitle} numberOfLines={1}>
              {item.name}
            </Text>
            <Text style={styles.modelMeta}>
              {item.available} of {item.total} available
              {reserved > 0 ? ` · ${reserved} reserved here` : ""}
              {assigned > 0 ? ` · ${assigned} assigned` : ""}
            </Text>
            {lateUnits ? (
              <Text
                style={[
                  styles.modelMeta,
                  lateUnits.needed && styles.modelLateUnitsNeeded,
                ]}
              >
                {lateUnits.sentence}
              </Text>
            ) : null}
          </View>
          {/* Edit, floored at the assigned count, is the route that works
              once units are on the booking. */}
          {reserved > 0 && canCancelModelReservation(assigned) && (
            <TouchableOpacity
              style={styles.modelRemoveButton}
              onPress={() => handleRemoveModel(item)}
              disabled={isSubmitting}
              hitSlop={hitSlop.sm}
              accessibilityRole="button"
              accessibilityLabel={`Remove ${item.name} reservation`}
            >
              <Ionicons name="trash-outline" size={18} color={colors.error} />
            </TouchableOpacity>
          )}
          <TouchableOpacity
            style={[
              styles.modelReserveButton,
              !canReserve && styles.modelReserveButtonDisabled,
            ]}
            onPress={() => setActiveModel(item)}
            disabled={!canReserve || isSubmitting}
            accessibilityRole="button"
            accessibilityLabel={
              reserved > 0
                ? `Edit ${item.name} reservation, currently ${reserved}`
                : `Reserve units of ${item.name}`
            }
          >
            <Text
              style={[
                styles.modelReserveText,
                !canReserve && styles.modelReserveTextDisabled,
              ]}
            >
              {reserved > 0 ? "Edit" : "Reserve"}
            </Text>
          </TouchableOpacity>
        </View>
      );
    },
    [modelRequestsById, isSubmitting, colors, styles, handleRemoveModel]
  );

  // The reserve sheet repeats the short form for the model it is open on. The
  // row behind it carries the full sentence.
  const activeModelLateUnits = activeModel
    ? modelLateUnitsNote(activeModel, modelRequestsById[activeModel.id])
    : null;

  const screen = (
    <SafeAreaView edges={MODAL_SIDE_EDGES} style={styles.container}>
      {/* Segmented Assets / Kits / Models */}
      <View style={styles.segment}>
        {(["assets", "kits", "models"] as Mode[]).map((m) => {
          const label =
            m === "assets" ? "Assets" : m === "kits" ? "Kits" : "Models";
          return (
            <TouchableOpacity
              key={m}
              style={[
                styles.segmentItem,
                mode === m && styles.segmentItemActive,
              ]}
              onPress={() => setMode(m)}
              accessibilityRole="tab"
              accessibilityState={{ selected: mode === m }}
              accessibilityLabel={label}
            >
              <Text
                style={[
                  styles.segmentText,
                  mode === m && styles.segmentTextActive,
                ]}
              >
                {label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {/* Search */}
      <View style={styles.searchContainer}>
        <Ionicons name="search" size={18} color={colors.mutedLight} />
        <TextInput
          style={styles.searchInput}
          value={searchInput}
          onChangeText={setSearchInput}
          placeholder={`Search available ${mode}...`}
          placeholderTextColor={colors.mutedLight}
          autoCorrect={false}
          autoCapitalize="none"
          returnKeyType="search"
          accessibilityLabel={`Search available ${mode}`}
        />
        {searchInput.length > 0 ? (
          <TouchableOpacity
            onPress={() => setSearchInput("")}
            hitSlop={hitSlop.sm}
            accessibilityLabel="Clear search"
            accessibilityRole="button"
          >
            <Ionicons name="close-circle" size={18} color={colors.mutedLight} />
          </TouchableOpacity>
        ) : null}
      </View>

      {isLoading ? (
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={colors.muted} />
        </View>
      ) : error ? (
        <View style={styles.centered}>
          <Ionicons
            name="alert-circle-outline"
            size={40}
            color={colors.error}
          />
          <Text style={styles.emptyText}>{error}</Text>
          {isMissingBookingWindow ? null : (
            <TouchableOpacity
              style={styles.retryButton}
              onPress={reload}
              accessibilityRole="button"
              accessibilityLabel="Retry"
            >
              <Text style={styles.retryText}>Retry</Text>
            </TouchableOpacity>
          )}
        </View>
      ) : mode === "assets" ? (
        <FlatList
          data={assets}
          renderItem={renderAsset}
          keyExtractor={assetKeyExtractor}
          contentContainerStyle={styles.list}
          keyboardShouldPersistTaps="handled"
          onEndReached={assets.length ? loadMore : undefined}
          onEndReachedThreshold={0.4}
          ListFooterComponent={listFooter}
          ListEmptyComponent={
            <View style={styles.centered}>
              <Ionicons
                name="checkmark-done-outline"
                size={40}
                color={colors.border}
              />
              <Text style={styles.emptyText}>
                No assets available for these dates
              </Text>
            </View>
          }
        />
      ) : mode === "kits" ? (
        <FlatList
          data={kits}
          renderItem={renderKit}
          keyExtractor={kitKeyExtractor}
          contentContainerStyle={styles.list}
          keyboardShouldPersistTaps="handled"
          onEndReached={kits.length ? loadMore : undefined}
          onEndReachedThreshold={0.4}
          ListFooterComponent={listFooter}
          ListEmptyComponent={
            <View style={styles.centered}>
              <Ionicons
                name="checkmark-done-outline"
                size={40}
                color={colors.border}
              />
              <Text style={styles.emptyText}>
                No kits available for these dates
              </Text>
            </View>
          }
        />
      ) : (
        <FlatList
          data={models}
          renderItem={renderModel}
          keyExtractor={modelKeyExtractor}
          contentContainerStyle={styles.list}
          keyboardShouldPersistTaps="handled"
          onEndReached={models.length ? loadMore : undefined}
          onEndReachedThreshold={0.4}
          ListFooterComponent={listFooter}
          ListEmptyComponent={
            <View style={styles.centered}>
              <Ionicons name="cube-outline" size={40} color={colors.border} />
              <Text style={styles.emptyText}>
                {debouncedSearch
                  ? "No models match your search"
                  : "This workspace has no asset models yet"}
              </Text>
            </View>
          }
        />
      )}

      {/* Reserve/edit quantity sheet for book-by-model */}
      <QuantityInputSheet
        visible={activeModel !== null}
        title={
          activeModel && modelRequestsById[activeModel.id]
            ? "Edit reservation"
            : "Reserve model"
        }
        subtitle={activeModel?.name}
        info={activeModelLateUnits ? [activeModelLateUnits.label] : undefined}
        max={activeModel ? reserveBounds(activeModel).max : 1}
        min={activeModel ? reserveBounds(activeModel).min : 1}
        defaultValue={
          activeModel ? modelRequestsById[activeModel.id]?.quantity ?? 1 : 1
        }
        confirmLabel="Reserve"
        isSubmitting={isSubmitting}
        onSubmit={(quantity) => void handleReserveSubmit(quantity)}
        onClose={() => setActiveModel(null)}
      />

      {/* Quantity sheet for a quantity-tracked asset (select or edit) */}
      <QuantityInputSheet
        visible={activeQtyAsset !== null}
        title={
          activeQtyAsset && selectedAssetIds.has(activeQtyAsset.id)
            ? "Change quantity"
            : "How many to book?"
        }
        subtitle={
          activeQtyAsset
            ? `${activeQtyAsset.title} · ${
                activeQtyAsset.availableQuantity ?? 0
              } ${activeQtyAsset.unitOfMeasure || "units"} available`
            : undefined
        }
        max={activeQtyAsset ? Math.max(1, qtyCap(activeQtyAsset)) : 1}
        defaultValue={
          activeQtyAsset
            ? quantities[activeQtyAsset.id] ??
              bookingQuantityDefault({ booked: activeQtyAsset.bookedQuantity })
            : 1
        }
        unitOfMeasure={activeQtyAsset?.unitOfMeasure ?? null}
        confirmLabel={
          activeQtyAsset && selectedAssetIds.has(activeQtyAsset.id)
            ? "Update"
            : "Select"
        }
        onSubmit={handleQuantityConfirm}
        onClose={() => setActiveQtyAsset(null)}
      />

      {/* Add bar. Absolute, so the screen's padding does not move it: the bar
          pads itself for a side rail or cutout, its background running under. */}
      {totalSelected > 0 && (
        <SafeAreaView edges={MODAL_SIDE_EDGES} style={styles.bottomBar}>
          <TouchableOpacity
            style={styles.addButton}
            onPress={handleAdd}
            disabled={isSubmitting}
            accessibilityRole="button"
            accessibilityLabel={`Add ${totalSelected} selected to booking`}
          >
            {isSubmitting ? (
              <ActivityIndicator
                color={colors.primaryForeground}
                size="small"
              />
            ) : (
              <>
                <Ionicons
                  name="add-circle"
                  size={20}
                  color={colors.primaryForeground}
                />
                <Text style={styles.addButtonText}>
                  Add {totalSelected} to Booking
                </Text>
              </>
            )}
          </TouchableOpacity>
        </SafeAreaView>
      )}
    </SafeAreaView>
  );

  // On iOS this modal sits outside the content column, so it keeps clear of a
  // side rail or cutout itself. A provider of its own measures the sheet's
  // overlap with them: a card centred in a wide window touches neither edge,
  // a full-width sheet in a narrow window touches both.
  return Platform.OS === "ios" ? (
    <SafeAreaProvider>{screen}</SafeAreaProvider>
  ) : (
    screen
  );
}

const useStyles = createStyles((colors, shadows) => ({
  container: {
    flex: 1,
    backgroundColor: colors.backgroundSecondary,
  },
  centered: {
    flexGrow: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: spacing.md,
    paddingVertical: spacing.xxxl,
  },
  segment: {
    flexDirection: "row",
    margin: spacing.lg,
    marginBottom: spacing.sm,
    backgroundColor: colors.backgroundTertiary,
    borderRadius: borderRadius.lg,
    padding: 3,
  },
  segmentItem: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 8,
    borderRadius: borderRadius.md,
  },
  segmentItemActive: {
    backgroundColor: colors.white,
    ...shadows.sm,
  },
  segmentText: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.muted,
  },
  segmentTextActive: {
    color: colors.foreground,
  },
  searchContainer: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    paddingHorizontal: 14,
    height: 44,
    borderRadius: borderRadius.lg,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.border,
  },
  searchInput: {
    flex: 1,
    fontSize: fontSize.md,
    color: colors.foreground,
    padding: 0,
  },
  list: {
    paddingHorizontal: spacing.lg,
    paddingBottom: 100,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.white,
    borderRadius: borderRadius.md,
    padding: spacing.md,
    marginBottom: spacing.sm,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  // For the parts of a row that cannot be picked. Not for the row itself: its
  // reason has to stay readable, and a child cannot undo a parent's opacity.
  dimmed: {
    opacity: 0.5,
  },
  rowSelected: {
    borderColor: colors.primary,
    backgroundColor: colors.primaryBg,
  },
  rowTitle: {
    flex: 1,
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
  },
  // Kit row text column: name + the line saying which member is out of service.
  assetInfo: {
    flex: 1,
    gap: 2,
  },
  // Asset row text column with the "Out of service" chip or the quantity button
  // beside it. Either drops under the text when large type leaves the text too
  // little room.
  infoAndChip: {
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacing.sm,
  },
  infoBesideChip: {
    flex: 1,
    // Not `flexBasis`: Yoga reads the basis of a row's only flexible child as
    // 0, and the chip would stay beside a squeezed title.
    minWidth: 120,
    gap: 2,
  },
  rowAssetTitle: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
  },
  rowCodeLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  rowCode: {
    flex: 1,
    fontSize: fontSize.xs,
    color: colors.muted,
    fontVariant: ["tabular-nums"],
  },
  // Book-by-model rows
  modelInfo: {
    flex: 1,
    gap: 2,
  },
  modelMeta: {
    fontSize: fontSize.xs,
    color: colors.muted,
  },
  // The late-units line when the reservation depends on those units.
  modelLateUnitsNeeded: {
    color: colors.warningText,
    fontWeight: "600",
  },
  modelReserveButton: {
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
    borderRadius: borderRadius.md,
    backgroundColor: colors.primaryBg,
  },
  modelReserveButtonDisabled: {
    backgroundColor: colors.backgroundTertiary,
  },
  modelReserveText: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.primary,
  },
  modelReserveTextDisabled: {
    color: colors.muted,
  },
  qtyChip: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: borderRadius.pill,
    backgroundColor: colors.primaryBg,
    marginLeft: spacing.sm,
  },
  qtyChipText: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.primary,
  },
  modelRemoveButton: {
    padding: spacing.xs,
  },
  listFooter: {
    paddingVertical: spacing.lg,
    alignItems: "center",
  },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 4,
    borderWidth: 2,
    borderColor: colors.gray300,
    justifyContent: "center",
    alignItems: "center",
  },
  checkboxChecked: {
    backgroundColor: colors.primary,
    borderColor: colors.primary,
  },
  thumb: {
    width: 36,
    height: 36,
    borderRadius: borderRadius.sm,
  },
  thumbPlaceholder: {
    backgroundColor: colors.backgroundTertiary,
    justifyContent: "center",
    alignItems: "center",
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
    borderRadius: borderRadius.md,
  },
  retryText: {
    color: colors.primaryForeground,
    fontWeight: "600",
    fontSize: fontSize.base,
  },
  bottomBar: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    padding: spacing.lg,
    paddingBottom: spacing.xxxl,
    backgroundColor: colors.white,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    ...shadows.lg,
  },
  addButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.primary,
    paddingVertical: 14,
    borderRadius: borderRadius.md,
    gap: spacing.sm,
  },
  addButtonText: {
    color: colors.primaryForeground,
    fontSize: fontSize.lg,
    fontWeight: "600",
  },
}));
