import {
  archivedAssetsRefusal,
  BOOKING_PSEUDO_STATUS_LABELS,
  BOOKING_RESERVE_BLOCKED_LABELS,
  DELETE_CONSEQUENCE_LABELS,
  EXPLICIT_REQUIREMENT_LABELS,
} from "@shelf/labels";
import { useState, useCallback, useEffect, useMemo, useRef } from "react";
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  RefreshControl,
  Alert,
  Platform,
  ActionSheetIOS,
  Modal,
  type AccessibilityActionEvent,
  type LayoutChangeEvent,
} from "react-native";
import * as Haptics from "expo-haptics";
import { Image } from "expo-image";
import { useLocalSearchParams, useRouter, useFocusEffect } from "expo-router";
import {
  approveBookingBody,
  bookingApprovalView,
} from "@/lib/booking-approval-view";
import { pushIntoTab } from "@/lib/navigation";
import { formatPersonName } from "@/lib/person-name";
import { TagChip } from "@/components/tag-chip";
import {
  consumeBookingDirty,
  markBookingsListDirty,
  checkoutSelectionStillOffered,
  shouldRefetchBookingOnFocus,
} from "@/lib/booking-refresh";
import { assetChangeVersion } from "@/lib/asset-refresh";
import { Ionicons } from "@expo/vector-icons";
import {
  api,
  type BookingDetail,
  type BookingDetailResponse,
  type AdjustBookingSourcesInput,
  type BookingAsset,
  type BookingAssetSlice,
  type CheckoutDisposition,
  type CheckoutSourceQuestion,
  type CheckinDisposition,
} from "@/lib/api";
import { useOrg } from "@/lib/org-context";
import { useAuth } from "@/lib/auth-context";
import { userHasPermission } from "@/lib/permissions";
import { isArchivedAsset } from "@/lib/archived-assets";
import {
  activeOutOfServiceMembers,
  assetStateWords,
  bookingOutOfServiceRefusal,
  fullCheckoutButton,
  progressiveCheckoutView,
} from "@/lib/out-of-service";
import { duplicateLeftOutNote } from "@/lib/booking-duplicate-note";
import {
  MODEL_SHORTFALL_NOTICE,
  modelShortfallLabel,
  shortfallsByModelId,
} from "@/lib/model-reservation-shortfall";
import {
  canAddItemsToBooking,
  canRemoveItemsFromBooking,
  canWriteBooking,
} from "@/lib/role-access";
import { useRoleAccess } from "@/hooks/use-role-access";
import { createLatestRequest, runNewest } from "@/lib/latest-request";
import { detailScreenView, recordLoadedHere } from "@/lib/refresh-on-refusal";
import { fontSize, spacing, borderRadius, formatStatus } from "@/lib/constants";
import { FORM_MAX_WIDTH } from "@/lib/content-column";
import { useDateFormatter } from "@/lib/use-date-formatter";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { BookingDetailSkeleton } from "@/components/skeleton-loader";
import { QuantityInputSheet } from "@/components/quantity-input-sheet";
import { QuantityBadge } from "@/components/quantity-badge";
import { AssetStatusBadge } from "@/components/asset-status-badge";
import { StatusPill } from "@/components/status-pill";
import {
  CheckinDispositionSheet,
  type CheckinDispositionValue,
} from "@/components/checkin-disposition-sheet";
import { announce } from "@/lib/a11y";
import { submitFromSheet } from "@/lib/sheet-submit";
import { maybeAskForReview } from "@/lib/review-prompt";
import { canOfferQuickCheckout } from "@/lib/booking-quick-actions";
import {
  canOfferDiscardDraft,
  discardOutcome,
} from "@/lib/booking-discard-draft";
import { buildExtendPayload, canOfferExtend } from "@/lib/booking-extend";
import { BOOKING_METHOD } from "@/lib/booking-method";
import {
  bookingScanHref,
  takeScannerOpening,
  type BookingScanAction,
} from "@/lib/booking-scan-route";
import { CheckoutSourceSheet } from "@/components/checkout-source-sheet";
import ConfirmDeleteSheet from "@/components/confirm-delete-sheet";
import { ExtendBookingSheet } from "@/components/bookings/extend-booking-sheet";
import { questionsForCheckouts } from "@/lib/custody-source-options";
import {
  AUTO_SOURCES,
  adjustSheetSources,
  describeSourcesForA11y,
  sliceSourceLine,
  sourceLineText,
  standaloneSlice,
} from "@/lib/booking-sources";
import {
  hasAssetsLeftToCheckOut,
  unassignedCheckoutConfirm,
} from "@/lib/booking-reservation-checkout";
import { BookingAssetsSearch } from "@/components/bookings/booking-assets-search";
import { BookingKitHeader } from "@/components/bookings/booking-kit-header";
import { LinkedParagraph } from "@/components/links/linked-paragraph";
import { ReloadErrorBanner } from "@/components/shared/reload-error-banner";
import {
  bookingRowKey,
  buildBookingRows,
  countSelection,
  describeBatch,
  describeBatchConfirm,
  describeBatchResult,
  describeBookingRows,
  describeSelection,
  isBookingAssetSelectable,
  keepSelectableSelection,
  getBookingAssetState,
  hasRowsSelectableForCheckout,
  resolveBookingKitBadge,
  resolveKitSelectionState,
  selectableKitMembers,
  splitRemovalSelection,
  unitsStillOut,
  type BookingRow,
  type SelectionCounts,
} from "@/lib/booking-kit-rows";
import { filterBookingAssets } from "@/lib/booking-search";
import {
  bookingQuantityCap,
  canEditBookedQuantity,
} from "@/lib/booking-quantity";

/**
 * Segment colours for the booking lifecycle progress bar. Fixed hues matched to
 * the web `BookingLifecycleProgress` component so the bar reads identically on
 * both platforms: booked = grey, partial = amber, fully out = violet,
 * returned = green.
 */
const LIFECYCLE_COLORS = {
  booked: "#D1D5DB",
  partial: "#F59E0B",
  out: "#7C3AED",
  returned: "#22C55E",
} as const;

/**
 * The facts the shared booking write rule (`canWriteBooking`) reads from a
 * booking.
 *
 * @param booking - The booking as the detail endpoint sends it
 * @returns Its status, creator and custodian
 */
function writeFactsOf(booking: BookingDetail) {
  return {
    status: booking.status,
    creatorId: booking.creator.id,
    custodianUserId: booking.custodianUser?.id,
    custodianTeamMember: booking.custodianTeamMember
      ? { userId: booking.custodianTeamMember.userId ?? null }
      : null,
  };
}

/**
 * The booking detail route.
 *
 * A link or navigate to another booking while this one is on top of the stack
 * reuses this route with a new `id`, and the screen below holds data,
 * selections and open sheets for one booking. Keying it by `id` gives every
 * booking its own instance, so nothing from the previous one carries over and
 * a reply still in flight for it lands nowhere.
 */
export default function BookingDetailRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <BookingDetailScreen key={id} id={id} />;
}

/**
 * The booking detail screen: the booking's details, the actions its status and
 * the caller's role allow, its reserved models, and its assets and kits, which
 * can be searched, grouped under their kits, and selected for check-in,
 * check-out or removal.
 *
 * @param props.id - the booking to show
 */
function BookingDetailScreen({ id }: { id: string }) {
  const router = useRouter();
  const { currentOrg } = useOrg();
  // Current auth user — the booking's creator/custodian ids are compared
  // against it to mirror the server's ownership gate for restricted roles.
  const { user } = useAuth();
  const { colors, bookingStatusBadge } = useTheme();
  const styles = useStyles();
  const { formatDateTime, prefs } = useDateFormatter();

  const [booking, setBooking] = useState<BookingDetail | null>(null);
  // The workspace the booking on screen was loaded in. After a workspace
  // switch the booking counts as loaded only once a reload in the new
  // workspace answers, so a failed reload never leaves the other workspace's
  // booking on screen.
  const [bookingOrgId, setBookingOrgId] = useState<string | null>(null);
  const [checkedInAssetIds, setCheckedInAssetIds] = useState<string[]>([]);
  // Which assets this booking sent out, from the per-slice check-out markers.
  // Empty when the server does not send the field — an older one does not — and
  // a kit badge reads that as "no record either way" rather than "nothing left".
  const [checkedOutAssetIds, setCheckedOutAssetIds] = useState<string[]>([]);
  const [canCheckout, setCanCheckout] = useState(false);
  const [canCheckin, setCanCheckin] = useState(false);
  // Whether the quick "Check In All" is offered. Separate from `canCheckin`,
  // which gates the scan and select paths: those submit to
  // `partialCheckinBooking` and need units actually out, while this one
  // completes the booking whatever went out. The workspace's explicit-check-in
  // policy is already folded in by the server.
  const [canCheckinAll, setCanCheckinAll] = useState(false);
  // Whether the workspace allows this role the quick check-in at all. Kept
  // apart from `canCheckinAll` (which also folds in the booking's state and
  // the permission) so the screen can say WHY "Check In All" is missing when
  // it is the workspace's explicit-check-in rule that hides it. An older
  // server omits the flag; read that as allowed, like `canCheckinAll` does.
  const [canQuickCheckin, setCanQuickCheckin] = useState(true);
  // The check-out twin: false hides "Check Out All Assets". Read through
  // canOfferQuickCheckout, which keeps the button for servers without the flag.
  const [canQuickCheckout, setCanQuickCheckout] = useState(true);
  // Pools this booking must ask "Where do the units come from?" about before
  // they go out (kept at two or more locations). Empty when nothing needs
  // asking, which is also what an older server means by not sending it.
  const [sourceQuestions, setSourceQuestions] = useState<
    CheckoutSourceQuestion[]
  >([]);
  // The question sheet, when open: which pools it asks about and what to do
  // with the answers. The sheet stays open until the server accepts.
  const [sourcePrompt, setSourcePrompt] = useState<{
    questions: CheckoutSourceQuestion[];
    onConfirm: (sourceLocations: Record<string, string | null>) => void;
  } | null>(null);
  // Per-booking lifecycle-action availability (extend/cancel/archive/duplicate/delete),
  // computed server-side mirroring the web ActionsDropdown gating.
  const [bookingActions, setBookingActions] = useState<
    BookingDetailResponse["bookingActions"]
  >({
    canCancel: false,
    canArchive: false,
    canDiscardDraft: false,
    canDuplicate: false,
    canDelete: false,
  });
  // Android overflow-menu visibility (iOS uses the native ActionSheetIOS).
  const [showActionsMenu, setShowActionsMenu] = useState(false);
  // The typed-name delete confirmation (see ConfirmDeleteSheet).
  const [showDeleteSheet, setShowDeleteSheet] = useState(false);
  // The new-end picker (see ExtendBookingSheet).
  const [showExtendSheet, setShowExtendSheet] = useState(false);
  // One Date per stored end: the sheet hands it to the native picker as its
  // floor, and a fresh object on every render would re-key that picker.
  const bookingEnd = useMemo(
    () => (booking?.to ? new Date(booking.to) : null),
    [booking?.to]
  );

  /**
   * The member's access; booking item rules below read
   * `canAddItemsToBooking` / `canRemoveItemsFromBooking`, the same rules the
   * server applies.
   */
  const access = useRoleAccess();
  // Decides how an out-of-service refusal tells the member to move on.
  const canManageService = userHasPermission({
    roles: currentOrg?.roles,
    workspace: currentOrg,
    entity: "asset",
    action: "out-of-service",
  });
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isActioning, setIsActioning] = useState(false);
  /**
   * The quantity-tracked row whose booked quantity is being changed (null =
   * sheet closed). `max` is what the booking's window still has free with this
   * booking excluded — the same cap the web "Adjust quantity" dialog uses.
   * `sources` is the standalone slice's current split and whether it may be
   * handed back to Shelf.
   */
  const [qtyEdit, setQtyEdit] = useState<{
    assetId: string;
    title: string;
    current: number;
    max: number;
    unitOfMeasure: string | null;
    sources: ReturnType<typeof adjustSheetSources>;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The asset ids picked in the current selection mode. A kit enters as the
  // members its header picked; a member's own row never adds itself.
  const [selectedAssetIds, setSelectedAssetIds] = useState<Set<string>>(
    new Set()
  );
  // Selection mode picks a subset of assets to act on. "checkin" selects
  // checked-out assets to return; "checkout" selects not-yet-out assets to take.
  // null = not selecting.
  const [selectMode, setSelectMode] = useState<
    "checkin" | "checkout" | "remove" | null
  >(null);
  const isSelectMode = selectMode !== null;
  // The mode a reload reads to keep the selection, and the caller's reach it
  // reads to tell whether they may still check out, without making
  // `fetchBooking` change on every mode switch or render.
  const selectModeRef = useRef(selectMode);
  useEffect(() => {
    selectModeRef.current = selectMode;
  }, [selectMode]);
  const callerRef = useRef({ access, userId: user?.id });
  useEffect(() => {
    callerRef.current = { access, userId: user?.id };
  }, [access, user?.id]);
  // Kits open collapsed, as on the website: a booking of several kits should
  // read as a short list of cases, not as every asset inside them. Only the
  // user opens a kit; entering a selection mode leaves them as they are.
  const [expandedKitIds, setExpandedKitIds] = useState<Set<string>>(new Set());
  // What the user typed into the assets search. It narrows what the list shows
  // and nothing else: the selection, the select modes and the counts above the
  // list all keep reading the whole booking.
  const [searchTerm, setSearchTerm] = useState("");
  const isSearching = searchTerm.trim().length > 0;
  const listRef = useRef<FlatList<BookingRow>>(null);
  // The search box's offset from the top of the list's content. The box sits
  // directly in the list header, which starts the content, so its layout `y`
  // is that offset.
  const searchBoxY = useRef(0);

  // Sequential quantity picker for checking out QUANTITY_TRACKED assets: the
  // user selects the rows, then we walk each QT asset asking "how many units?"
  // (defaulting to all remaining), collect the dispositions, then submit.
  // `batch` is the selection counted when the walk starts, for the success
  // message the submit ends in. `pendingQuantity` is the last asset's answer
  // while the source sheet is open for it: closing that sheet reopens the last
  // asset on the number already typed, with the earlier answers in `collected`.
  const [checkoutQueue, setCheckoutQueue] = useState<{
    queue: BookingAsset[];
    index: number;
    collected: CheckoutDisposition[];
    individualIds: string[];
    batch: SelectionCounts;
    pendingQuantity?: number;
  } | null>(null);

  // Sequential disposition picker for checking IN quantity-tracked assets:
  // walk each QT asset asking returned/consumed/lost/damaged, then submit.
  const [checkinQueue, setCheckinQueue] = useState<{
    queue: BookingAsset[];
    index: number;
    collected: CheckinDisposition[];
    individualIds: string[];
    batch: SelectionCounts;
  } | null>(null);

  const lastFetchedAt = useRef(0);
  // The asset change version the loaded booking reflects (see
  // lib/asset-refresh.ts). Recorded only once a load succeeds, so a failed
  // refetch after an asset change is retried on the next focus.
  const seenAssetVersion = useRef(assetChangeVersion());

  /**
   * Held while a check-in or check-out request runs, so a second tap cannot
   * send it twice. A ref rather than state: a state flag cannot block a tap
   * delivered in the same tick.
   */
  const bookingSubmitLock = useRef(false);

  // Loads overlap (a focus reload, a pull, the reloads after a refused action,
  // a workspace switch) and can answer in any order. Each new load abandons
  // the one in flight, so only the newest writes the screen's state.
  const bookingRequest = useRef(createLatestRequest()).current;

  /**
   * Loads the booking.
   *
   * @returns True when this load was the newest and answered (with the
   *   booking or an error), so the caller may end its spinner; false when a
   *   newer load overtook it or it was cancelled
   */
  const fetchBooking = useCallback(async (): Promise<boolean> => {
    if (!id || !currentOrg) return false;
    const assetVersion = assetChangeVersion();
    const {
      newest,
      value: { data, error: fetchErr },
    } = await runNewest(bookingRequest, (signal) =>
      api.booking(id, currentOrg.id, { signal })
    );
    if (!newest) return false;
    // Request cancelled (navigation): ignore
    if (!data && !fetchErr) return false;
    // The newest load to answer ends the skeleton, whichever path started
    // it: a reload after an action can overtake the focus load.
    setIsLoading(false);
    if (fetchErr || !data) {
      setError(fetchErr || "Failed to load booking");
      return true;
    }
    setError(null);
    setBooking(data.booking);
    setBookingOrgId(currentOrg.id);
    setCheckedInAssetIds(data.checkedInAssetIds);
    setCheckedOutAssetIds(data.checkedOutAssetIds ?? []);
    setCanCheckout(data.canCheckout);
    setCanCheckin(data.canCheckin);
    // An older server gates the quick check-in on `canCheckin` too, so read
    // its absence as that server's own answer rather than hiding the button.
    setCanCheckinAll(
      data.canCheckinAll ?? (data.canCheckin && data.canQuickCheckin)
    );
    setCanQuickCheckin(data.canQuickCheckin ?? true);
    setCanQuickCheckout(canOfferQuickCheckout(data));
    setBookingActions(data.bookingActions);
    setSourceQuestions(data.checkoutSourceQuestions ?? []);
    // A booking that no longer offers progressive check-out (a request pending
    // approval again, a status change, nothing left to go out) leaves
    // check-out selection, whose toggle the screen no longer shows. An
    // out-of-service row alone does not: keepSelectableSelection drops it.
    const mode =
      selectModeRef.current === "checkout" &&
      !checkoutSelectionStillOffered({
        mayCheckOut:
          userHasPermission({
            roles: currentOrg.roles,
            workspace: currentOrg,
            entity: "booking",
            action: "checkout",
          }) &&
          canWriteBooking({
            ...callerRef.current,
            booking: writeFactsOf(data.booking),
          }),
        status: data.booking.status,
        mayCheckOutNow: bookingApprovalView(data.booking).mayCheckOutNow,
        hasUnitsLeftToCheckOut: hasAssetsLeftToCheckOut(
          data.booking.assets,
          new Set(data.checkedInAssetIds)
        ),
      })
        ? null
        : // Removal mode ends the same way once the reloaded booking no longer
        // lets this member remove items (a status change, a lost write right).
        selectModeRef.current === "remove" &&
          !(
            canWriteBooking({
              ...callerRef.current,
              booking: writeFactsOf(data.booking),
            }) &&
            canRemoveItemsFromBooking(
              callerRef.current.access,
              data.booking.status,
              currentOrg.roles
            )
          )
        ? null
        : // Check-in mode ends once the server no longer offers check-in.
        selectModeRef.current === "checkin" && !data.canCheckin
        ? null
        : selectModeRef.current;
    if (mode !== selectModeRef.current) setSelectMode(mode);
    // Keep what the operator picked, minus rows that can no longer be acted
    // on, so a reload after a change elsewhere or a refusal does not wipe a
    // selection in progress.
    setSelectedAssetIds((prev) =>
      keepSelectableSelection(
        prev,
        data.booking.assets,
        mode,
        data.checkedInAssetIds
      )
    );
    lastFetchedAt.current = Date.now();
    seenAssetVersion.current = assetVersion;
    return true;
  }, [id, currentOrg, bookingRequest]);

  /**
   * The booking's model reservations as they stand right now, for a
   * confirmation that is about to name them.
   *
   * Deliberately does NOT apply the response to the screen. `fetchBooking`
   * reconciles the selection with the reloaded rows (it drops rows that can
   * no longer be acted on), and the selection is what a "Select to Check Out"
   * confirm is built from: applying a reload while the confirm is being
   * prepared could change what the operator is checking out under them. A
   * failed read answers `null` and the caller falls back to what the screen
   * already holds.
   *
   * @returns The reservations, or `null` when the read failed.
   */
  const readModelRequestsNow = useCallback(async () => {
    if (!id || !currentOrg) return null;
    const { data } = await api.booking(id, currentOrg.id);
    return data?.booking.modelRequests ?? null;
  }, [id, currentOrg]);

  // Whether the booking held is one of the workspace now selected. After a
  // workspace switch it is not, so the focus reload always runs and the
  // screen shows nothing from the other workspace (lib/refresh-on-refusal.ts).
  const heldBooking = {
    hasRecord: booking !== null,
    recordOrgId: bookingOrgId,
    currentOrgId: currentOrg?.id,
  };
  const bookingLoadedHere = recordLoadedHere(heldBooking);

  // Every workspace switch, back to the booking's own workspace included,
  // drops the load error (it answered for the workspace left behind) and
  // marks the booking stale, so the focus reload below always runs for the
  // workspace now selected. Declared before that reload on purpose: React
  // runs effects in declaration order.
  const currentOrgId = currentOrg?.id;
  const lastOrgId = useRef(currentOrgId);
  useEffect(() => {
    if (lastOrgId.current === currentOrgId) return;
    lastOrgId.current = currentOrgId;
    setError(null);
    lastFetchedAt.current = 0;
  }, [currentOrgId]);

  // Stale-while-revalidate on focus. The rules (dirty flag, asset changed
  // elsewhere, age) live in lib/booking-refresh.ts.
  useFocusEffect(
    useCallback(() => {
      const refetch = shouldRefetchBookingOnFocus({
        loaded: bookingLoadedHere,
        dirty: consumeBookingDirty(id),
        ageMs: Date.now() - lastFetchedAt.current,
        assetChanged: assetChangeVersion() !== seenAssetVersion.current,
      });
      if (!refetch) return;
      // The skeleton shows only while no booking of this workspace is held.
      setIsLoading(!bookingLoadedHere);
      // The newest load to answer ends the skeleton (see fetchBooking), so an
      // overtaken one never drops it while the newer answer is on its way.
      void fetchBooking();
    }, [fetchBooking, bookingLoadedHere, id])
  );

  // True while a push to the booking scanner is in flight, so a second fast
  // tap on a Scan button is ignored instead of stacking a second scanner.
  // Cleared whenever this screen gains focus again.
  const scannerOpening = useRef(false);
  useFocusEffect(
    useCallback(() => {
      scannerOpening.current = false;
    }, [])
  );
  const openBookingScanner = (action: BookingScanAction) => {
    if (!booking || !takeScannerOpening(scannerOpening)) return;
    try {
      router.push(bookingScanHref(booking, action));
    } catch (error) {
      // A push that never leaves this screen would never clear the gate.
      scannerOpening.current = false;
      throw error;
    }
  };

  const onRefresh = async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setIsRefreshing(true);
    await fetchBooking();
    setIsRefreshing(false);
    announce("Content refreshed");
  };

  /**
   * The DEVICE zone, deliberately — not the user's preference zone.
   *
   * The booking action endpoints take this as a client HINT, standing in for
   * the `CH-time-zone` cookie a native client cannot set. Web fills the same
   * field from `getClientHint(request)`, which is also the device. Sending the
   * preference zone here would make the two platforms disagree on one request
   * field for no gain.
   *
   * The booking FORM screens are the opposite case and use `prefs.timeZone`:
   * there the zone is not a hint, it is the encoding of a wall-clock string
   * the user typed. Don't unify the two.
   */
  const getTimeZone = () => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  };

  const handleCheckout = async () => {
    if (!booking || !currentOrg) return;

    const submit = async (sourceLocations?: Record<string, string | null>) => {
      // The same synchronous lock the partial paths hold: a second tap on the
      // source sheet's Confirm before the first request settles must not send
      // the check-out twice (the service accepts a rerun and duplicates events).
      if (bookingSubmitLock.current) return;
      bookingSubmitLock.current = true;
      setIsActioning(true);
      let err: string | null = null;
      try {
        ({ error: err } = await api.checkoutBooking(
          currentOrg.id,
          booking.id,
          getTimeZone(),
          sourceLocations
        ));
      } catch {
        err = "Something went wrong";
      } finally {
        bookingSubmitLock.current = false;
        setIsActioning(false);
      }
      if (err) {
        // A refusal keeps the source sheet (if any) open with its answers. The
        // reload shows the rows as the server's sentence describes them.
        Alert.alert("Error", err);
        void fetchBooking();
        return;
      }
      setSourcePrompt(null);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      // Mutation changed this booking — force the list to refetch.
      markBookingsListDirty();
      Alert.alert("Checked Out", `"${booking.name}" is now ongoing.`, [
        { text: "OK", onPress: () => fetchBooking() },
      ]);
    };
    // A booking holding a pool kept at two or more locations is asked where
    // the units leave from first; the answers ride on the same request.
    const run = () => {
      if (sourceQuestions.length > 0) {
        setSourcePrompt({
          questions: sourceQuestions,
          onConfirm: (sourceLocations) => void submit(sourceLocations),
        });
        return;
      }
      void submit();
    };

    // Reserved units nobody has assigned yet don't stop the check-out; they
    // stay open on the booking. This confirm stands in for the plain one, so
    // the operator agrees to both in a single step.
    //
    // Named from a read taken now: the screen's copy can be up to a minute old
    // (see the focus effect), and a reservation someone else added in that
    // window would otherwise go unmentioned.
    setIsActioning(true);
    const freshRequests = await readModelRequestsNow();
    setIsActioning(false);
    const unassignedConfirm = unassignedCheckoutConfirm(
      freshRequests ?? booking.modelRequests ?? []
    );
    if (unassignedConfirm) {
      Alert.alert(unassignedConfirm.title, unassignedConfirm.message, [
        { text: "Cancel", style: "cancel" },
        { text: unassignedConfirm.confirmLabel, onPress: run },
      ]);
      return;
    }

    Alert.alert(
      "Check Out",
      `Check out "${booking.name}"?\n\nAll ${booking.assetCount} assets will be marked as checked out.`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Check Out", onPress: run },
      ]
    );
  };

  const handleFullCheckin = () => {
    if (!booking || !currentOrg) return;
    Alert.alert(
      "Check In All",
      `Check in all assets for "${booking.name}"?\n\nAll remaining units will be returned and the booking completed.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Check In All",
          onPress: async () => {
            setIsActioning(true);
            const { error: err } = await api.checkinBooking(
              currentOrg.id,
              booking.id,
              getTimeZone()
            );
            setIsActioning(false);
            if (err) {
              Alert.alert("Error", err);
              return;
            }
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            // Mutation changed this booking — force the list to refetch.
            markBookingsListDirty();
            Alert.alert("Complete", `"${booking.name}" is now complete.`, [
              {
                text: "OK",
                onPress: () => {
                  fetchBooking();
                  // Fully checking a booking back in is a natural success
                  // moment — ask for a review (throttled, OS-gated).
                  void maybeAskForReview();
                },
              },
            ]);
          },
        },
      ]
    );
  };

  // Send the check-in. `assetIds` = INDIVIDUAL rows (a bare QT id would default
  // to all-remaining server-side); `checkins` = per-QT-asset dispositions;
  // `batch` = the selection as the confirm and the button counted it, which the
  // success message names. `closeSheet` runs only once the server accepts, so a
  // refused check-in keeps the disposition sheet open with every collected
  // disposition intact.
  const submitCheckin = async (
    assetIds: string[],
    checkins: CheckinDisposition[],
    batch: SelectionCounts,
    closeSheet?: () => void
  ) => {
    if (!booking || !currentOrg) return;
    const orgId = currentOrg.id;
    const bookingId = booking.id;
    const bookingName = booking.name;
    await submitFromSheet({
      lock: bookingSubmitLock,
      request: () =>
        api.partialCheckinBooking(
          orgId,
          bookingId,
          assetIds,
          getTimeZone(),
          checkins.length > 0 ? checkins : undefined,
          // Rows ticked in this screen's list, never scanned.
          BOOKING_METHOD.selected
        ),
      onAccepted: ({ data }) => {
        closeSheet?.();
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        // Mutation changed this booking — force the list to refetch.
        markBookingsListDirty();
        const msg = describeBatchResult({
          direction: "checkin",
          counts: batch,
          isComplete: data?.isComplete,
          bookingName,
        });
        Alert.alert("Checked In", msg, [
          {
            text: "OK",
            onPress: () => {
              setSelectedAssetIds(new Set());
              setSelectMode(null);
              fetchBooking();
            },
          },
        ]);
      },
      setSubmitting: setIsActioning,
      showError: (message) => Alert.alert("Error", message),
    });
  };

  const handlePartialCheckin = () => {
    if (!booking || !currentOrg || selectedAssetIds.size === 0) return;
    const selected = booking.assets.filter((a) => selectedAssetIds.has(a.id));
    // QT assets get a returned/consumed/lost/damaged split; INDIVIDUAL rows
    // just flip back to available. Checkinable = units this booking sent out
    // that are not back yet, the same rule the rows were offered by.
    const qtAssets = selected.filter(
      (a) => a.type === "QUANTITY_TRACKED" && unitsStillOut(a) > 0
    );
    const individualIds = selected
      .filter((a) => a.type !== "QUANTITY_TRACKED")
      .map((a) => a.id);
    // Counted now, from the selection: the request carries member asset ids,
    // so the server's reply cannot tell a picked kit from its assets.
    const batch = selectionCounts;
    if (qtAssets.length === 0) {
      // No disposition to collect (INDIVIDUAL-only, or the server didn't send
      // QT metadata) — keep the simple confirm + bare send.
      Alert.alert(
        "Check In Selected",
        describeBatchConfirm({ direction: "checkin", counts: batch }),
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Check In",
            onPress: () => void submitCheckin(individualIds, [], batch),
          },
        ]
      );
      return;
    }
    // Walk each QT asset through the disposition picker before submitting.
    setCheckinQueue({
      queue: qtAssets,
      index: 0,
      collected: [],
      individualIds,
      batch,
    });
  };

  // Send the check-out. `assetIds` = INDIVIDUAL rows (implicit 1 unit);
  // `checkouts` = per-QT-asset quantities the picker collected; `batch` = the
  // selection as the confirm and the button counted it, which the success
  // message names. `closeSheet` runs only once the server accepts, so a refused
  // check-out keeps the quantity sheet open with every collected quantity
  // intact.
  const submitCheckout = async (
    assetIds: string[],
    checkouts: CheckoutDisposition[],
    batch: SelectionCounts,
    closeSheet?: () => void,
    sourceLocations?: Record<string, string | null>
  ) => {
    if (!booking || !currentOrg) return;
    const orgId = currentOrg.id;
    const bookingId = booking.id;
    const bookingName = booking.name;
    await submitFromSheet({
      lock: bookingSubmitLock,
      request: () =>
        api.partialCheckoutBooking(
          orgId,
          bookingId,
          assetIds,
          getTimeZone(),
          checkouts.length > 0 ? checkouts : undefined,
          sourceLocations,
          // Rows ticked in this screen's list, never scanned.
          BOOKING_METHOD.selected
        ),
      onAccepted: ({ data }) => {
        closeSheet?.();
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        // Mutation changed this booking — force the list to refetch.
        markBookingsListDirty();
        const msg = describeBatchResult({
          direction: "checkout",
          counts: batch,
          isComplete: data?.isComplete,
          bookingName,
          // The server skips an asset another check-out already took; this
          // lets the message say so rather than claim the whole batch moved.
          assets:
            data?.checkedOutCount === undefined
              ? undefined
              : {
                  sent: new Set([
                    ...assetIds,
                    ...checkouts.map((c) => c.assetId),
                  ]).size,
                  moved: data.checkedOutCount,
                },
        });
        Alert.alert("Checked Out", msg, [
          {
            text: "OK",
            onPress: () => {
              setSelectedAssetIds(new Set());
              setSelectMode(null);
              fetchBooking();
            },
          },
        ]);
      },
      setSubmitting: setIsActioning,
      showError: (message) => {
        Alert.alert("Error", message);
        // The rows behind the alert show what the refusal describes; the
        // selection keeps every row still selectable.
        void fetchBooking();
      },
    });
  };

  const handlePartialCheckout = async () => {
    if (!booking || !currentOrg || selectedAssetIds.size === 0) return;
    const selected = booking.assets.filter((a) => selectedAssetIds.has(a.id));
    // QT assets need an explicit quantity; INDIVIDUAL rows are implicit 1 unit.
    const qtAssets = selected.filter(
      (a) => a.type === "QUANTITY_TRACKED" && (a.remainingToCheckOut ?? 0) > 0
    );
    const individualIds = selected
      .filter((a) => a.type !== "QUANTITY_TRACKED")
      .map((a) => a.id);
    // Counted now, from the selection: the request carries member asset ids,
    // so the server's reply cannot tell a picked kit from its assets.
    const batch = selectionCounts;

    // Walk each QT asset through the quantity picker before submitting.
    const startQuantityPicker = () =>
      setCheckoutQueue({
        queue: qtAssets,
        index: 0,
        collected: [],
        individualIds,
        batch,
      });

    // The selection that takes a RESERVED booking out is the one that leaves
    // its unassigned reservations open, so that is where the operator confirms
    // it; an ongoing booking already went out with them open. The confirm
    // stands in for the plain one, then the check-out carries on as usual.
    // Named from a read taken now, for the same reason as the full check-out
    // above. Only a RESERVED booking asks: an ongoing one already went out with
    // its reservations open.
    let unassignedConfirm = null;
    if (booking.status === "RESERVED") {
      setIsActioning(true);
      const freshRequests = await readModelRequestsNow();
      setIsActioning(false);
      unassignedConfirm = unassignedCheckoutConfirm(
        freshRequests ?? booking.modelRequests ?? []
      );
    }
    if (unassignedConfirm) {
      Alert.alert(unassignedConfirm.title, unassignedConfirm.message, [
        { text: "Cancel", style: "cancel" },
        {
          text: unassignedConfirm.confirmLabel,
          onPress: () => {
            if (qtAssets.length === 0) {
              void submitCheckout(individualIds, [], batch);
            } else {
              startQuantityPicker();
            }
          },
        },
      ]);
      return;
    }

    if (qtAssets.length === 0) {
      // No quantity to pick (INDIVIDUAL-only, or the server didn't send QT
      // metadata) — keep the simple confirm + bare send.
      Alert.alert(
        "Check Out Selected",
        describeBatchConfirm({ direction: "checkout", counts: batch }),
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Check Out",
            onPress: () => void submitCheckout(individualIds, [], batch),
          },
        ]
      );
      return;
    }
    startQuantityPicker();
  };

  // A reservation that will wait for approval is a request, and the prompt,
  // the button and the success message must say so; otherwise the pending
  // state that follows reads as a failure.
  const approvalView = bookingApprovalView(booking);
  const { reservationIsRequest } = approvalView;

  const handleReserve = () => {
    if (!booking || !currentOrg) return;
    Alert.alert(
      reservationIsRequest ? "Request Reservation" : "Reserve Booking",
      reservationIsRequest
        ? `Request "${booking.name}"? The items are held while an administrator or manager reviews the request. You will be notified by email.`
        : `Reserve "${booking.name}"? This confirms the booking and checks for conflicts.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: reservationIsRequest ? "Request" : "Reserve",
          onPress: async () => {
            setIsActioning(true);
            const { data: reserved, error: err } = await api.reserveBooking(
              currentOrg.id,
              booking.id,
              getTimeZone()
            );
            setIsActioning(false);
            if (err) {
              Alert.alert("Couldn't reserve", err);
              void fetchBooking();
              return;
            }
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            // Mutation changed this booking: force the list to refetch.
            markBookingsListDirty();
            // What the reservation became, from the server's write; the
            // prediction made when the booking loaded is only the fallback
            // for an older server.
            const becameRequest =
              reserved?.isPendingApproval ?? reservationIsRequest;
            Alert.alert(
              becameRequest ? "Request sent" : "Reserved",
              becameRequest
                ? `"${booking.name}" is waiting for approval. You will receive an email once it has been reviewed.`
                : `"${booking.name}" is now reserved.`,
              [{ text: "OK", onPress: () => fetchBooking() }]
            );
          },
        },
      ]
    );
  };

  const handleRemoveAssets = () => {
    if (!booking || !currentOrg || selectedAssetIds.size === 0) return;
    // A kit whose whole membership is on this booking and fully selected is
    // removed as a kit, which is what writes the kit-level note. Everything
    // else goes by asset id, and `standaloneAssetIds` tells the server which of
    // those ids were ticked as rows of their own rather than pulled in by a kit.
    const { assetIds, kitIds, standaloneAssetIds } = splitRemovalSelection({
      rows,
      selectedAssetIds,
    });
    Alert.alert(
      "Remove Selected",
      `Remove ${describeBatch({
        assetCount: assetIds.length,
        kitCount: kitIds.length,
      })} from "${booking.name}"?`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: async () => {
            setIsActioning(true);
            const { error: err } = await api.removeAssets(
              currentOrg.id,
              booking.id,
              assetIds,
              kitIds,
              standaloneAssetIds
            );
            setIsActioning(false);
            if (err) {
              Alert.alert("Couldn't remove", err);
              return;
            }
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            // Mutation changed this booking — force the list to refetch.
            markBookingsListDirty();
            setSelectedAssetIds(new Set());
            setSelectMode(null);
            fetchBooking();
          },
        },
      ]
    );
  };

  // ── Lifecycle actions (extend / cancel / archive / delete / duplicate) ──
  // Each is permission/status-gated server-side AND only offered when the
  // detail endpoint's `bookingActions` flag says this role/status may use it.

  // Approve a pending reservation request. Offered only when the detail
  // endpoint says this caller may decide it (`canApprove`), which is the same
  // `booking:approve` answer the web button and the endpoint enforce.
  const handleApprove = () => {
    if (!booking || !currentOrg) return;
    Alert.alert(
      "Approve booking request",
      `Approve "${booking.name}"? The custodian will be notified by email and the booking can then be checked out.`,
      [
        { text: "Not now", style: "cancel" },
        {
          text: "Approve",
          onPress: async () => {
            const body = approveBookingBody(booking);
            if (!body) {
              // Approve is only offered with a version; reload to get one.
              Alert.alert(
                "Couldn't approve",
                "Reload the booking and try again."
              );
              fetchBooking();
              return;
            }
            setIsActioning(true);
            const { error: err } = await api.approveBooking(
              currentOrg.id,
              body
            );
            setIsActioning(false);
            if (err) {
              Alert.alert("Couldn't approve", err);
              // Show the booking as the server has it: it may already be
              // approved by someone else.
              fetchBooking();
              return;
            }
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            markBookingsListDirty();
            fetchBooking();
          },
        },
      ]
    );
  };

  const handleCancel = () => {
    if (!booking || !currentOrg) return;
    Alert.alert(
      "Cancel Booking",
      `Cancel "${booking.name}"? This releases its assets and can't be undone.`,
      [
        { text: "Keep booking", style: "cancel" },
        {
          text: "Cancel booking",
          style: "destructive",
          onPress: async () => {
            setIsActioning(true);
            const { error: err } = await api.cancelBooking(
              currentOrg.id,
              booking.id
            );
            setIsActioning(false);
            if (err) {
              Alert.alert("Couldn't cancel", err);
              return;
            }
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            // Mutation changed this booking — force the list to refetch.
            markBookingsListDirty();
            fetchBooking();
          },
        },
      ]
    );
  };

  const handleArchive = () => {
    if (!booking || !currentOrg) return;
    Alert.alert(
      "Archive Booking",
      `Archive "${booking.name}"? It moves to your archived bookings.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Archive",
          onPress: async () => {
            setIsActioning(true);
            const { error: err } = await api.archiveBooking(
              currentOrg.id,
              booking.id
            );
            setIsActioning(false);
            if (err) {
              Alert.alert("Couldn't archive", err);
              return;
            }
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            // Mutation changed this booking — force the list to refetch.
            markBookingsListDirty();
            fetchBooking();
          },
        },
      ]
    );
  };

  // Discarding a draft archives it: it leaves the caller's list but stays in
  // the workspace history, so a plain confirm is enough.
  const handleDiscardDraft = () => {
    if (!booking || !currentOrg) return;
    Alert.alert(
      "Discard Draft",
      `Discard "${booking.name}"? It moves to your archived bookings.`,
      [
        { text: "Keep draft", style: "cancel" },
        {
          text: "Discard",
          style: "destructive",
          onPress: async () => {
            setIsActioning(true);
            const { error: err } = await api.discardDraftBooking(
              currentOrg.id,
              booking.id
            );
            // An error can still mean the discard landed (a timed-out
            // response), so re-read the booking before reporting a failure.
            const outcome = err
              ? discardOutcome(
                  (await api.booking(booking.id, currentOrg.id)).data
                    ?.booking ?? null
                )
              : "landed";
            setIsActioning(false);
            // Either way the booking may have changed: refresh list and detail.
            markBookingsListDirty();
            fetchBooking();
            if (outcome === "unknown") {
              Alert.alert(
                "Discard status unknown",
                "We couldn't confirm whether the draft was discarded. Pull to refresh to check its status."
              );
              return;
            }
            if (outcome === "not-landed") {
              Alert.alert("Couldn't discard", err ?? "Please try again.");
              return;
            }
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          },
        },
      ]
    );
  };

  // A permanent delete asks for the booking's name to be typed first, the
  // same rule as the webapp's delete dialog.
  const handleDelete = () => {
    if (!booking || !currentOrg) return;
    setShowDeleteSheet(true);
  };

  const performDelete = async (confirmation: string) => {
    if (!booking || !currentOrg) return;
    setIsActioning(true);
    const { error: err } = await api.deleteBooking(
      currentOrg.id,
      booking.id,
      confirmation
    );
    setIsActioning(false);
    setShowDeleteSheet(false);
    if (err) {
      Alert.alert("Couldn't delete", err);
      return;
    }
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    // Mutation changed this booking: force the list to refetch.
    markBookingsListDirty();
    // The booking no longer exists: leave the detail screen.
    router.back();
  };

  /**
   * Sends the end picked in the extend sheet. The wall clock travels with the
   * preference zone the sheet's picker edits in, as on the booking forms.
   *
   * @param newEnd - The end the user confirmed
   * @returns The server's refusal, or `null` once the booking is extended
   */
  const performExtend = async (newEnd: Date): Promise<string | null> => {
    if (!booking || !currentOrg) return "Please try again.";
    const { data, error: err } = await api.extendBooking(
      currentOrg.id,
      buildExtendPayload(booking.id, newEnd, prefs.timeZone)
    );
    if (err || !data) return err || "Please try again.";
    setShowExtendSheet(false);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    // Mutation changed this booking: force the list to refetch.
    markBookingsListDirty();
    Alert.alert(
      "Booking extended",
      `"${booking.name}" now ends ${formatDateTime(
        new Date(data.booking.to)
      )}.`,
      [{ text: "OK", onPress: () => fetchBooking() }]
    );
    return null;
  };

  const handleDuplicate = () => {
    if (!booking || !currentOrg) return;
    Alert.alert(
      "Duplicate Booking",
      `Create a copy of "${booking.name}" as a new draft you can edit?`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Duplicate",
          onPress: async () => {
            setIsActioning(true);
            const { data: dup, error: err } = await api.duplicateBooking(
              currentOrg.id,
              booking.id
            );
            setIsActioning(false);
            if (err || !dup) {
              Alert.alert("Couldn't duplicate", err || "Please try again.");
              return;
            }
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            // Mutation changed this booking — force the list to refetch.
            markBookingsListDirty();
            // Open the new draft's edit screen so the user can adjust dates etc.
            router.push(`/(tabs)/bookings/edit?id=${dup.booking.id}`);
            // Archived assets cannot be booked, and model reservations are
            // capped at what the dates have free, so the copy can leave things
            // out. Say so, as the web does, instead of letting it look complete.
            const leftOutNote = duplicateLeftOutNote(dup);
            if (leftOutNote) Alert.alert("Booking duplicated", leftOutNote);
          },
        },
      ]
    );
  };

  // Build the available lifecycle actions for the overflow menu. Order: the
  // non-destructive Extend and Duplicate first, destructive ones last.
  const lifecycleActions: {
    key: string;
    label: string;
    icon: keyof typeof Ionicons.glyphMap;
    destructive: boolean;
    onPress: () => void;
  }[] = [];
  if (canOfferExtend(bookingActions))
    lifecycleActions.push({
      key: "extend",
      label: "Extend booking",
      icon: "time-outline",
      destructive: false,
      onPress: () => setShowExtendSheet(true),
    });
  if (bookingActions.canDuplicate)
    lifecycleActions.push({
      key: "duplicate",
      label: "Duplicate booking",
      icon: "copy-outline",
      destructive: false,
      onPress: handleDuplicate,
    });
  if (bookingActions.canArchive)
    lifecycleActions.push({
      key: "archive",
      label: "Archive booking",
      icon: "archive-outline",
      destructive: false,
      onPress: handleArchive,
    });
  if (canOfferDiscardDraft(bookingActions))
    lifecycleActions.push({
      key: "discardDraft",
      label: "Discard draft",
      icon: "archive-outline",
      destructive: true,
      onPress: handleDiscardDraft,
    });
  if (bookingActions.canCancel)
    lifecycleActions.push({
      key: "cancel",
      label: "Cancel booking",
      icon: "close-circle-outline",
      destructive: true,
      onPress: handleCancel,
    });
  if (bookingActions.canDelete)
    lifecycleActions.push({
      key: "delete",
      label: "Delete booking",
      icon: "trash-outline",
      destructive: true,
      onPress: handleDelete,
    });

  // Open the lifecycle overflow menu: native ActionSheet on iOS, custom modal
  // on Android (mirrors the asset detail's quick-actions overflow pattern).
  const openActionsMenu = () => {
    if (lifecycleActions.length === 0) return;
    if (Platform.OS === "ios") {
      const labels = lifecycleActions.map((a) => a.label);
      const destructiveButtonIndex = lifecycleActions
        .map((a, i) => (a.destructive ? i : -1))
        .filter((i) => i >= 0);
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: [...labels, "Cancel"],
          cancelButtonIndex: labels.length,
          destructiveButtonIndex,
          title: booking?.name,
        },
        (idx) => {
          if (idx < lifecycleActions.length) lifecycleActions[idx].onPress();
        }
      );
    } else {
      setShowActionsMenu(true);
    }
  };

  const toggleAssetSelection = useCallback((assetId: string) => {
    setSelectedAssetIds((prev) => {
      const next = new Set(prev);
      if (next.has(assetId)) next.delete(assetId);
      else next.add(assetId);
      return next;
    });
  }, []);

  /**
   * Open the booked-quantity sheet for a quantity-tracked row. Asks the
   * server for the cap first so the sheet never offers more than the booking
   * may take; the current amount is the fallback when that read fails.
   */
  const openQtyEdit = useCallback(
    async (item: BookingAsset) => {
      if (!booking || !currentOrg) return;
      const current = item.quantity ?? 1;
      const { data } = await api.bookingAssetAvailability(
        currentOrg.id,
        booking.id,
        [item.id]
      );
      const facts = data?.availability?.[0];
      setQtyEdit({
        assetId: item.id,
        title: item.title,
        current,
        max: Math.max(
          1,
          bookingQuantityCap({
            available: facts?.bookable,
            booked: current,
            pool: current,
          })
        ),
        unitOfMeasure: item.unitOfMeasure ?? null,
        sources: adjustSheetSources(standaloneSlice(item)),
      });
    },
    [booking, currentOrg]
  );

  /**
   * Save the booked quantity. `sources` set to Auto also hands the slice's
   * hand-set split back to Shelf; left out, the split is not touched.
   */
  const handleQtyEditSubmit = async (
    quantity: number,
    sources?: AdjustBookingSourcesInput
  ) => {
    if (!qtyEdit || !booking || !currentOrg) return;
    const target = qtyEdit;
    if (quantity === target.current && !sources) {
      setQtyEdit(null);
      return;
    }
    // The sheet stays open while saving and after a refusal, so the entered
    // quantity survives an error; it closes only once the server accepts.
    setIsActioning(true);
    const { error: err } = await api.adjustBookingAssetQuantity(
      currentOrg.id,
      booking.id,
      target.assetId,
      quantity,
      sources
    );
    setIsActioning(false);
    if (err) {
      Alert.alert("Couldn't change quantity", err);
      return;
    }
    setQtyEdit(null);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    markBookingsListDirty();
    fetchBooking();
  };

  /**
   * The whole booking as rows: one header per kit, its members beneath when
   * open, and every ungrouped asset where the server put it.
   *
   * Everything that acts on the selection reads these rows, never the searched
   * ones. A selection made before a search can hold assets the search hides,
   * and `splitRemovalSelection` has to see all of them to tell a whole kit from
   * a standalone row.
   */
  const rows = useMemo(
    () =>
      buildBookingRows({
        assets: booking?.assets ?? [],
        kits: booking?.kits,
        expandedKitIds,
      }),
    [booking?.assets, booking?.kits, expandedKitIds]
  );

  /**
   * The rows the list shows: the whole booking, or what the search found. A
   * search returns kits whole, so a kit header here counts, badges and selects
   * the same members it does in `rows`.
   */
  const visibleRows = useMemo(() => {
    const allAssets = booking?.assets ?? [];
    const found = filterBookingAssets(allAssets, booking?.kits, searchTerm);
    if (found === allAssets) return rows;
    return buildBookingRows({
      assets: found,
      kits: booking?.kits,
      expandedKitIds,
    });
  }, [booking?.assets, booking?.kits, expandedKitIds, rows, searchTerm]);

  /**
   * Scrolls the search box to the top of the list, so the rows it finds fill
   * the space above the keyboard rather than sitting behind it.
   */
  const revealSearchResults = useCallback(() => {
    listRef.current?.scrollToOffset({
      offset: Math.max(0, searchBoxY.current - spacing.sm),
      animated: true,
    });
  }, []);

  /** Keeps `searchBoxY` in step with where the search box is laid out. */
  const recordSearchBoxY = useCallback((event: LayoutChangeEvent) => {
    searchBoxY.current = event.nativeEvent.layout.y;
  }, []);

  const toggleKitExpansion = useCallback((kitId: string) => {
    setExpandedKitIds((prev) => {
      const next = new Set(prev);
      if (next.has(kitId)) next.delete(kitId);
      else next.add(kitId);
      return next;
    });
  }, []);

  /**
   * Picks or drops a kit's members in one tap. This is the only way a member
   * enters a selection: a kit is picked as one unit, as on the website, so no
   * one checks out or removes part of a kit by accident.
   *
   * Only the members the current mode can act on move, so a header in check-in
   * mode leaves an already-returned member alone rather than selecting
   * something the submit would drop. A kit holding an out-of-service member
   * still to go out offers nothing for check-out.
   */
  const toggleKitSelection = useCallback(
    (members: BookingAsset[]) => {
      const selectable = selectableKitMembers(
        members,
        selectMode,
        checkedInAssetIds
      );
      if (selectable.length === 0) return;
      setSelectedAssetIds((prev) => {
        const next = new Set(prev);
        const allPicked = selectable.every((member) => next.has(member.id));
        for (const member of selectable) {
          if (allPicked) next.delete(member.id);
          else next.add(member.id);
        }
        return next;
      });
    },
    [selectMode, checkedInAssetIds]
  );

  /**
   * Enters or leaves a selection mode, starting from an empty selection.
   *
   * Kits stay open or closed as the user left them: a kit is picked from its
   * header, so nothing inside it has to be on screen to be selected.
   */
  const toggleSelectMode = useCallback(
    (mode: "checkin" | "checkout" | "remove") => {
      setSelectMode((prev) => (prev === mode ? null : mode));
      setSelectedAssetIds(new Set());
    },
    []
  );

  /** What the selection holds, for the floating action button's label. */
  const selectionCounts = useMemo(
    () =>
      countSelection({
        rows,
        selectedAssetIds,
        selectMode,
        checkedInAssetIds,
      }),
    [rows, selectedAssetIds, selectMode, checkedInAssetIds]
  );

  /**
   * Whether the server lets the caller write this booking: the shared booking
   * write rule (`canWriteBooking`), which every mobile booking write endpoint
   * asks. Gates check-out, the booked-quantity edit and the item changes.
   */
  const mayWriteThisBooking =
    !!booking &&
    canWriteBooking({
      access,
      userId: user?.id,
      booking: writeFactsOf(booking),
    });

  const renderAsset = useCallback(
    (item: BookingAsset, inKit: boolean) => {
      // QUANTITY_TRACKED rows get a booking-scoped state (reserved / N out /
      // returned) instead of the asset's global status, which is meaningless on
      // a booking. INDIVIDUAL rows show the asset's own status badge.
      const qtState =
        item.type === "QUANTITY_TRACKED"
          ? getBookingAssetState({
              booked: item.quantity ?? 0,
              remOut: item.remainingToCheckOut,
              remIn: item.remainingToCheckIn,
              dispatched: item.dispatchedUnitsTotal,
              dispositioned: item.dispositionedUnitsTotal,
              bookingStatus: booking?.status ?? "",
            })
          : null;
      // An archived row reads "Archived" whatever its type: it is frozen,
      // which matters more here than any booking-scoped state. Otherwise the
      // shared display rule names it, out of service included.
      const bookingState = isArchivedAsset(item) ? null : qtState;
      const stateLabel = bookingState
        ? bookingState.label
        : assetStateWords(item).join(", ");
      const isCheckedIn = checkedInAssetIds.includes(item.id);
      // A member of a picked kit reads as selected too, which shows what the
      // kit's one tick covers — in check-in mode, only the members still out.
      const isSelected = selectedAssetIds.has(item.id);
      // A kit member has no checkbox of its own: its kit is picked as one unit,
      // from the header. A standalone row is offered by the same rule the header
      // applies to its members, so an asset in a given state is selectable or
      // not wherever it sits.
      const selectable =
        !inKit && isBookingAssetSelectable(item, selectMode, checkedInAssetIds);

      // Web parity: the booked amount of a standalone quantity-tracked slice
      // that has not gone out can be changed under the same rule that lets
      // items be added. See `canEditBookedQuantity` for the row rules.
      const canEditQuantity =
        canEditBookedQuantity(item) &&
        !selectMode &&
        !inKit &&
        !!booking &&
        mayWriteThisBooking &&
        canAddItemsToBooking(access, booking.status, currentOrg?.roles);

      return (
        <TouchableOpacity
          style={[
            styles.assetCard,
            inKit && styles.assetCardInKit,
            isSelected && styles.assetCardSelected,
            isCheckedIn && styles.assetCardCheckedIn,
          ]}
          activeOpacity={selectable ? 0.6 : 1}
          // In a selection mode a row either toggles itself or does nothing,
          // so a tap meant for the selection never navigates away. Disabling
          // the inert ones lets a screen reader say so.
          disabled={isSelectMode && !selectable}
          onPress={() => {
            if (selectable) {
              toggleAssetSelection(item.id);
            } else if (!isSelectMode) {
              pushIntoTab("/(tabs)/assets", `/(tabs)/assets/${item.id}`);
            }
          }}
          accessibilityLabel={`${item.title}${
            item.location ? `, at ${item.location.name}` : ""
          }${describeSourcesForA11y(item)}, ${stateLabel}${
            item.type === "QUANTITY_TRACKED" && item.quantity != null
              ? `, ${item.quantity} ${item.unitOfMeasure || "units"} booked`
              : ""
          }${isCheckedIn ? ", checked in" : ""}${
            isSelected ? ", selected" : ""
          }${selectable ? ". Tap to select" : ""}`}
          accessibilityRole="button"
          // The card is one accessibility element, so the nested "change
          // quantity" button below is unreachable by a screen reader; expose
          // it as a custom action on the card instead.
          {...(canEditQuantity
            ? {
                accessibilityActions: [
                  { name: "changeQuantity", label: "Change booked quantity" },
                ],
                onAccessibilityAction: (event: AccessibilityActionEvent) => {
                  if (event.nativeEvent.actionName === "changeQuantity") {
                    void openQtyEdit(item);
                  }
                },
              }
            : {})}
        >
          {selectable && (
            <View
              style={[styles.checkbox, isSelected && styles.checkboxChecked]}
            >
              {isSelected && (
                <Ionicons
                  name="checkmark"
                  size={14}
                  color={colors.primaryForeground}
                />
              )}
            </View>
          )}

          {isCheckedIn && (
            <Ionicons
              name="checkmark-circle"
              size={20}
              color={colors.success}
            />
          )}

          {item.mainImage ? (
            <Image
              source={{ uri: item.mainImage }}
              style={styles.assetImage}
              contentFit="cover"
            />
          ) : (
            <View style={[styles.assetImage, styles.assetImagePlaceholder]}>
              <Ionicons name="cube-outline" size={18} color={colors.gray300} />
            </View>
          )}

          <View style={styles.assetInfo}>
            <Text style={styles.assetTitle} numberOfLines={1}>
              {item.title}
            </Text>
            {item.type === "QUANTITY_TRACKED" &&
            item.slices &&
            item.slices.length > 1 ? (
              <View style={styles.sliceList}>
                {item.slices.map((slice) => {
                  const sourceLine = sliceSourceLine(slice);
                  return (
                    <View key={slice.bookingAssetId}>
                      <View style={styles.sliceRow}>
                        <QuantityBadge
                          value={slice.quantity}
                          unitOfMeasure={item.unitOfMeasure}
                          label="booked"
                        />
                        <Text
                          style={styles.assetKit}
                          // A source summary can list several locations, so
                          // it wraps; every other label stays on one line.
                          numberOfLines={
                            sourceLine && !slice.kit ? undefined : 1
                          }
                        >
                          {slice.kit
                            ? `Kit: ${slice.kit.name}`
                            : sourceLine
                            ? `Standalone · ${sourceLine.text}`
                            : slice.sourceLocation
                            ? `Standalone · from ${slice.sourceLocation.name}`
                            : "Standalone"}
                        </Text>
                      </View>
                      {sourceLine?.warnings.map((warning) => (
                        <Text key={warning} style={styles.sourceWarning}>
                          {warning}
                        </Text>
                      ))}
                    </View>
                  );
                })}
              </View>
            ) : (
              <>
                {item.type === "QUANTITY_TRACKED" && (
                  <View style={styles.qtyRow}>
                    <QuantityBadge
                      value={item.quantity}
                      unitOfMeasure={item.unitOfMeasure}
                      label="booked"
                    />
                    {canEditQuantity ? (
                      <TouchableOpacity
                        testID={`adjust-booked-quantity-${item.id}`}
                        onPress={() => void openQtyEdit(item)}
                        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                        accessibilityRole="button"
                        accessibilityLabel={`Change booked quantity of ${
                          item.title
                        }, currently ${item.quantity ?? 0}`}
                      >
                        <Ionicons
                          name="create-outline"
                          size={16}
                          color={colors.primary}
                        />
                      </TouchableOpacity>
                    ) : null}
                  </View>
                )}
                {/* Where the pool's units come from, as the web booking row
                    shows it: the planned sources of a slice planned by
                    source, else the location a checked-out pool's units
                    left from (only a pool kept at two or more locations has
                    one). */}
                {item.type === "QUANTITY_TRACKED" &&
                item.slices?.length === 1 ? (
                  <SliceSourceLines slice={item.slices[0]} />
                ) : null}
                {/* Under a kit header the name is already on screen; naming
                    it again on every member is noise. */}
                {item.kit && !inKit && (
                  <Text style={styles.assetKit} numberOfLines={1}>
                    Kit: {item.kit.name}
                  </Text>
                )}
              </>
            )}
            {item.category && (
              <Text style={styles.assetCategory} numberOfLines={1}>
                {item.category.name}
              </Text>
            )}
            {/* Kit members carry their own location too, as on the website.
                An older server sends none, and the row then has no line. */}
            {item.location ? (
              <View style={styles.assetLocationRow}>
                <Ionicons
                  name="location-outline"
                  size={11}
                  color={colors.mutedLight}
                />
                <Text style={styles.assetLocation} numberOfLines={1}>
                  {item.location.name}
                </Text>
              </View>
            ) : null}
          </View>

          {bookingState ? (
            <StatusPill
              variant="row"
              leading="dot"
              colors={
                bookingStatusBadge[bookingState.key] ?? {
                  bg: colors.backgroundTertiary,
                  text: colors.muted,
                }
              }
              label={bookingState.label}
            />
          ) : (
            <AssetStatusBadge
              variant="row"
              asset={{
                status: item.status,
                archivedAt: item.archivedAt,
                outOfServiceAt: item.outOfServiceAt,
              }}
            />
          )}
        </TouchableOpacity>
      );
    },
    // why: toggleAssetSelection is stable (defined via useCallback in this component)
    // and intentionally not listed; adding it would cause unnecessary row re-renders
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      checkedInAssetIds,
      selectMode,
      selectedAssetIds,
      router,
      colors,
      bookingStatusBadge,
      booking?.status,
      access,
      currentOrg?.roles,
      mayWriteThisBooking,
      openQtyEdit,
      styles,
    ]
  );

  const renderKit = useCallback(
    (row: Extract<BookingRow, { type: "kit" }>) => (
      <BookingKitHeader
        kit={row.kit}
        name={row.name}
        memberCount={row.members.length}
        hasOutOfServiceMember={
          activeOutOfServiceMembers(row.members).length > 0
        }
        badge={resolveBookingKitBadge({
          kit: row.kit,
          members: row.members,
          bookingStatus: booking?.status ?? "",
          checkedInAssetIds,
          checkedOutAssetIds,
        })}
        expanded={expandedKitIds.has(row.kitId)}
        selectionState={
          selectMode === null
            ? null
            : resolveKitSelectionState({
                members: row.members,
                selectMode,
                selectedAssetIds,
                checkedInAssetIds,
              })
        }
        onToggleExpand={() => toggleKitExpansion(row.kitId)}
        onToggleSelection={() => toggleKitSelection(row.members)}
      />
    ),
    [
      booking?.status,
      checkedInAssetIds,
      checkedOutAssetIds,
      expandedKitIds,
      selectMode,
      selectedAssetIds,
      toggleKitExpansion,
      toggleKitSelection,
    ]
  );

  const renderRow = useCallback(
    ({ item: row }: { item: BookingRow }) => {
      switch (row.type) {
        case "kit":
          return renderKit(row);
        case "kit-end":
          return <View style={styles.kitEndBand} />;
        default:
          return renderAsset(row.item, row.inKit);
      }
    },
    [renderKit, renderAsset, styles]
  );

  if (isLoading) {
    return <BookingDetailSkeleton />;
  }

  // A failed reload keeps a loaded booking (and its selection) on screen, with
  // the error in a banner over it; a booking of another workspace is never
  // shown (lib/refresh-on-refusal.ts, `detailScreenView`).
  const screenView = detailScreenView({ ...heldBooking, error });
  if (screenView === "skeleton") {
    return <BookingDetailSkeleton />;
  }
  if (screenView === "screen" || !booking) {
    return (
      <View style={styles.centered}>
        <Ionicons name="alert-circle-outline" size={48} color={colors.error} />
        <Text style={styles.emptyText}>{error || "Booking not found"}</Text>
        <TouchableOpacity
          style={styles.retryButton}
          onPress={onRefresh}
          accessibilityLabel="Retry loading booking"
          accessibilityRole="button"
        >
          <Text style={styles.retryText}>Retry</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const bookingBadge = bookingStatusBadge[booking.status] ?? {
    bg: colors.backgroundTertiary,
    text: colors.muted,
  };

  /** How many kit groups the list holds; 0 means nothing is grouped. */
  const kitRowCount = rows.filter((row) => row.type === "kit").length;

  // The floating action names what it acts on, counting a kit as one thing:
  // "Check Out 1 Kit & 1 Asset".
  const selectionActionLabel = `${
    selectMode === "checkout"
      ? "Check Out"
      : selectMode === "remove"
      ? "Remove"
      : "Check In"
  } ${describeSelection(selectionCounts)}`;

  /**
   * Why Reserve is unavailable, or null when it is fine, so the app never
   * offers a tap the server refuses: a booking with neither assets nor model
   * reservations reserves nothing; an archived asset (archived after it was
   * added to this draft) cannot be booked; an asset flagged unavailable is
   * unavailable on either surface; and an asset already booked for this
   * window conflicts on either surface.
   *
   * The first three are decided from rows this screen already holds. The last
   * cannot be: it needs the overlapping-booking query, so the server sends it
   * as a flag. `?? false` reads a server that does not send the flag (rolling
   * deploy) as reporting no conflict, rather than blocking Reserve.
   *
   * An out-of-service asset (taken out after it was added) cannot be
   * reserved either, and the reason names it, kit members under their kit.
   *
   * All five are enforced server-side too: the empty and unavailable rules in
   * `bookings.reserve.ts`, the archived and out-of-service rules by
   * `reserveBooking`'s guards, and the conflict by its race-safe conflict
   * check.
   *
   * `booking` is non-null here: the early return above already handled it.
   */
  const archivedAssetTitles = booking.assets
    .filter(isArchivedAsset)
    .map((asset) => asset.title);
  const reserveOutOfServiceReason = bookingOutOfServiceRefusal({
    assets: booking.assets,
    action: "reserve",
    canPutBack: canManageService,
  });
  const reserveBlockedReason: string | null =
    booking.assetCount === 0 && (booking.modelRequestCount ?? 0) === 0
      ? BOOKING_RESERVE_BLOCKED_LABELS.NOTHING_TO_RESERVE
      : archivedAssetTitles.length > 0
      ? archivedAssetsRefusal({
          titles: archivedAssetTitles,
          fix: "remove-from-booking",
          // Reinstating uses the web's archive grant (admins and owners).
          canReinstate: userHasPermission({
            roles: currentOrg?.roles,
            workspace: currentOrg,
            entity: "asset",
            action: "archive",
          }),
        })
      : reserveOutOfServiceReason
      ? reserveOutOfServiceReason
      : booking.assets.some((a) => a.availableToBook === false)
      ? BOOKING_RESERVE_BLOCKED_LABELS.UNAVAILABLE_ASSETS
      : booking.hasAlreadyBookedAssets ?? false
      ? BOOKING_RESERVE_BLOCKED_LABELS.ALREADY_BOOKED
      : null;

  const creatorName = formatPersonName(booking.creator);

  const custodianName =
    booking.custodianTeamMember?.name ||
    formatPersonName(booking.custodianUser);

  // How many of the booking's assets have been returned. Drives whether the
  // progress card is worth showing at all; the card's own segments come from
  // the server's shared helper further down.
  const checkedInCount = checkedInAssetIds.length;
  // Only show the bar once there's check-out activity — otherwise it's a flat,
  // single-colour bar that adds noise to a freshly-reserved booking.
  const showProgress =
    booking.assetCount > 0 &&
    (booking.checkedOutCount > 0 ||
      checkedInCount > 0 ||
      ["ONGOING", "OVERDUE", "COMPLETE"].includes(booking.status));
  // Segmented lifecycle progress from the server's shared helper (identical
  // numbers to the web bar). Guarded so an older server (field absent) simply
  // omits the card rather than crashing.
  const lp = booking.lifecycleProgress ?? null;

  // Book-by-model reservations still awaiting assignment. Fulfilled rows are
  // hidden here — the concrete assets they became already appear in the
  // assets list, so showing them too would double up. MIRROR of the web
  // predicate `getOutstandingModelRequests` (apps/webapp/app/utils/
  // booking-model-requests.ts): a request is outstanding only while it is
  // unstamped AND has units left, which is also when the server accepts a
  // fulfilment. The `?? []` matches the web guard + this file's cross-version
  // convention: a booking detail from a not-yet-updated server (rolling
  // deploy) omits the field, and an unguarded `.filter` would crash the whole
  // screen to the error boundary.
  const outstandingModelRequests = (booking.modelRequests ?? []).filter(
    (mr) => mr.fulfilledAt === null && mr.fulfilledQuantity < mr.quantity
  );
  // Unassigned reservations never stop a check-out: a booking goes out as soon
  // as one item leaves, and the rest stay open on it. They only decide whether
  // to offer the scan-to-assign CTA below, and a check-out that takes the
  // booking out of RESERVED confirms them before going ahead.
  const hasOutstandingModelRequests = outstandingModelRequests.length > 0;
  // Reservations the dates can no longer fill (sent only while units can
  // still be assigned): one notice for the section, a chip on each short row.
  const shortfallByModelId = shortfallsByModelId(
    booking.modelReservationShortfalls
  );

  // Progressive check-out stays available while the booking is active AND still
  // holds never-checked-out assets. The server (`partialCheckoutBooking`) accepts
  // RESERVED/ONGOING/OVERDUE, but the loader's `canCheckout` is RESERVED-only (it
  // gates the full "Check Out All" button), so this flag is derived separately
  // for the partial path, which must outlive the first batch that flips the
  // booking to ONGOING. Whether anything is left is answered row by row; see
  // `hasAssetsLeftToCheckOut`.
  const hasUnitsLeftToCheckOut = hasAssetsLeftToCheckOut(
    booking.assets,
    new Set(checkedInAssetIds)
  );

  const canPartialCheckout =
    hasUnitsLeftToCheckOut &&
    ["RESERVED", "ONGOING", "OVERDUE"].includes(booking.status);

  /**
   * Why "Check Out All Assets" is off: the booking holds out-of-service
   * assets still to go out, which the server refuses to check out. The rest
   * can still be scanned or selected out; only those assets cannot leave.
   */
  const checkoutOutOfServiceReason = bookingOutOfServiceRefusal({
    assets: booking.assets,
    action: "checkout",
    canPutBack: canManageService,
  });

  /**
   * Whether to offer the progressive check-out affordances (scan and select).
   *
   * Both submit to the same endpoint, so they share one gate. It mirrors what
   * the server will accept: the `booking:checkout` permission, and — for a
   * restricted role, whose writes are scoped to their own bookings — being the
   * booking's creator or its custodian. Offering either to someone the server
   * would reject just trades a visible button for a 403. A pending request is
   * never checked out, by anyone: it is approved first, as on the web.
   */
  const canUseProgressiveCheckout =
    canPartialCheckout &&
    userHasPermission({
      roles: currentOrg?.roles,
      workspace: currentOrg,
      entity: "booking",
      action: "checkout",
    }) &&
    mayWriteThisBooking &&
    approvalView.mayCheckOutNow;

  // "Check Out All Assets": shown blocked with its reason also when the server
  // sends `canCheckout` false because a kit holds an out-of-service member.
  const checkoutButton = fullCheckoutButton({
    status: booking.status,
    canCheckout,
    canQuickCheckout,
    mayCheckOut: canUseProgressiveCheckout,
    outOfServiceReason: checkoutOutOfServiceReason,
  });

  // "Scan to Check Out" and "Select to Check Out", and the out-of-service
  // sentence beside them on an underway booking (web parity).
  const progressiveCheckout = progressiveCheckoutView({
    canUseProgressiveCheckout,
    anyRowSelectable: hasRowsSelectableForCheckout(
      booking.assets,
      checkedInAssetIds
    ),
    selecting: selectMode === "checkout",
    outOfServiceReason: checkoutOutOfServiceReason,
    fullButton: checkoutButton,
  });

  // Item changes (add, remove, model reservations, fulfil) go through endpoints
  // that all ask the booking write rule, then a status rule per direction.
  const canAddItems =
    mayWriteThisBooking &&
    canAddItemsToBooking(access, booking.status, currentOrg?.roles);
  const canRemoveItems =
    mayWriteThisBooking &&
    canRemoveItemsFromBooking(access, booking.status, currentOrg?.roles);

  // Model reservations are item changes, so they share the add gate.
  const canManageModels = canAddItems;

  /**
   * Open the model-reservation manager (the picker's Models tab) for this
   * booking. Editing quantity / adding / removing all live there so the
   * availability cap is computed in one place.
   */
  const openModelManager = () => {
    router.push(
      `/(tabs)/bookings/add-assets?bookingId=${
        booking.id
      }&bookingName=${encodeURIComponent(
        booking.name
      )}&from=${encodeURIComponent(booking.from)}&to=${encodeURIComponent(
        booking.to
      )}&mode=models`
    );
  };

  return (
    <View style={styles.container}>
      {isActioning && (
        <View style={styles.overlay}>
          <ActivityIndicator size="large" color="#fff" />
        </View>
      )}

      {screenView === "banner" ? (
        <ReloadErrorBanner
          message={error ?? ""}
          onRetry={onRefresh}
          retryAccessibilityLabel="Retry loading booking"
          testID="booking-reload-error"
        />
      ) : null}

      <FlatList
        ref={listRef}
        data={visibleRows}
        renderItem={renderRow}
        keyExtractor={bookingRowKey}
        contentContainerStyle={styles.list}
        // With the search keyboard up, the first tap on a row selects it
        // instead of only closing the keyboard; scrolling puts it away. On iOS
        // the keyboard's height is added below the rows, so the search box can
        // scroll to the top even when few rows match. Android resizes the
        // window instead, where a short list may stop short of the top.
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        automaticallyAdjustKeyboardInsets
        removeClippedSubviews
        maxToRenderPerBatch={10}
        windowSize={5}
        initialNumToRender={10}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={onRefresh}
            tintColor={colors.muted}
            accessibilityLabel="Pull to refresh"
          />
        }
        ListEmptyComponent={
          isSearching ? (
            <Text style={styles.searchEmpty}>
              No assets match &ldquo;{searchTerm.trim()}&rdquo;
            </Text>
          ) : undefined
        }
        ListHeaderComponent={
          <View style={styles.header}>
            {/* Booking info card */}
            <View style={styles.infoCard}>
              <View style={styles.infoHeader}>
                <Text style={styles.bookingName}>{booking.name}</Text>
                <View
                  style={[
                    styles.statusBadgeLg,
                    { backgroundColor: bookingBadge.bg },
                  ]}
                >
                  <View
                    style={[
                      styles.statusDot,
                      { backgroundColor: bookingBadge.text },
                    ]}
                  />
                  <Text
                    style={[styles.statusTextLg, { color: bookingBadge.text }]}
                  >
                    {formatStatus(booking.status)}
                  </Text>
                </View>
                {approvalView.isPending ? (
                  // Approval pill: web parity for the derived pending state.
                  // The server also refuses checkout while pending and sends
                  // `canCheckout: false`, so this is display-only.
                  <View
                    style={[
                      styles.statusBadgeLg,
                      { backgroundColor: colors.warningBg },
                    ]}
                  >
                    <Text
                      style={[
                        styles.statusTextLg,
                        { color: colors.warningText },
                      ]}
                    >
                      {BOOKING_PSEUDO_STATUS_LABELS.PENDING_APPROVAL}
                    </Text>
                  </View>
                ) : null}
              </View>

              {booking.description ? (
                <LinkedParagraph
                  key={booking.id}
                  text={booking.description}
                  expandable={{ label: "description", numberOfLines: 3 }}
                  style={styles.description}
                  testID="booking-description"
                />
              ) : null}

              <View style={styles.infoRows}>
                <View style={styles.infoRow}>
                  <Ionicons
                    name="calendar-outline"
                    size={15}
                    color={colors.muted}
                  />
                  <Text style={styles.infoLabel}>Period</Text>
                  <Text style={styles.infoValue}>
                    {formatDateTime(booking.from)} →{" "}
                    {formatDateTime(booking.to)}
                  </Text>
                </View>

                <View style={styles.infoRow}>
                  <Ionicons
                    name="cube-outline"
                    size={15}
                    color={colors.muted}
                  />
                  <Text style={styles.infoLabel}>Assets</Text>
                  <Text style={styles.infoValue}>
                    {booking.assetCount} total
                    {booking.checkedOutCount > 0 &&
                      `, ${booking.checkedOutCount} checked out`}
                    {/* Book-by-model: surface reserved-but-not-yet-assigned
                        units so "0 total" never reads as an empty booking when
                        it actually holds a reservation. */}
                    {booking.outstandingModelUnitCount > 0 &&
                      `, ${booking.outstandingModelUnitCount} reserved`}
                  </Text>
                </View>

                {custodianName && (
                  <View style={styles.infoRow}>
                    <Ionicons
                      name="person-outline"
                      size={15}
                      color={colors.muted}
                    />
                    <Text style={styles.infoLabel}>Custodian</Text>
                    <Text style={styles.infoValue}>{custodianName}</Text>
                  </View>
                )}

                {/* why: web shows who created the booking on this same screen.
                    Custodian and creator are different people often enough
                    that showing only one is misleading. */}
                {creatorName ? (
                  <View style={styles.infoRow}>
                    <Ionicons
                      name="create-outline"
                      size={15}
                      color={colors.muted}
                    />
                    <Text style={styles.infoLabel}>Created by</Text>
                    <Text style={styles.infoValue}>{creatorName}</Text>
                  </View>
                ) : null}
              </View>

              {/* Each chip carries its tag's colour as well as its name, so
                  the phone tells two tags apart the way web does. */}
              {booking.tags?.length ? (
                <View style={styles.tagRow}>
                  {booking.tags.map((tag) => (
                    <TagChip key={tag.id} tag={tag} />
                  ))}
                </View>
              ) : null}
            </View>

            {/* Lifecycle progress: reserved → out → returned (single bar) */}
            {showProgress && lp && (
              <View style={styles.progressCard}>
                <View style={styles.progressLabelRow}>
                  <Text style={styles.progressTitle}>
                    {lp.bookedCount > 0
                      ? "Check-out progress"
                      : "Check-in progress"}
                  </Text>
                  <Text style={styles.progressCount}>
                    {lp.bookedCount > 0
                      ? lp.checkoutProgressCount
                      : lp.checkinProgressCount}{" "}
                    / {lp.totalUnits}
                  </Text>
                </View>
                <View
                  style={styles.progressBar}
                  accessibilityLabel={`${lp.bookedCount} booked, ${lp.partialCount} partial, ${lp.checkedOutCount} fully out, ${lp.returnedCount} returned, of ${lp.totalUnits}`}
                >
                  {lp.bookedCount > 0 && (
                    <View
                      style={{
                        flex: lp.bookedCount,
                        backgroundColor: LIFECYCLE_COLORS.booked,
                      }}
                    />
                  )}
                  {lp.partialCount > 0 && (
                    <View
                      style={{
                        flex: lp.partialCount,
                        backgroundColor: LIFECYCLE_COLORS.partial,
                      }}
                    />
                  )}
                  {lp.checkedOutCount > 0 && (
                    <View
                      style={{
                        flex: lp.checkedOutCount,
                        backgroundColor: LIFECYCLE_COLORS.out,
                      }}
                    />
                  )}
                  {lp.returnedCount > 0 && (
                    <View
                      style={{
                        flex: lp.returnedCount,
                        backgroundColor: LIFECYCLE_COLORS.returned,
                      }}
                    />
                  )}
                </View>
                <View style={styles.progressLegend}>
                  <View style={styles.legendItem}>
                    <View
                      style={[
                        styles.legendDot,
                        { backgroundColor: LIFECYCLE_COLORS.booked },
                      ]}
                    />
                    <Text style={styles.legendText}>
                      Booked {lp.bookedCount}
                    </Text>
                  </View>
                  {lp.partialCount > 0 && (
                    <View style={styles.legendItem}>
                      <View
                        style={[
                          styles.legendDot,
                          { backgroundColor: LIFECYCLE_COLORS.partial },
                        ]}
                      />
                      <Text style={styles.legendText}>
                        Partial {lp.partialCount}
                      </Text>
                    </View>
                  )}
                  <View style={styles.legendItem}>
                    <View
                      style={[
                        styles.legendDot,
                        { backgroundColor: LIFECYCLE_COLORS.out },
                      ]}
                    />
                    <Text style={styles.legendText}>
                      Fully out {lp.checkedOutCount}
                    </Text>
                  </View>
                  <View style={styles.legendItem}>
                    <View
                      style={[
                        styles.legendDot,
                        { backgroundColor: LIFECYCLE_COLORS.returned },
                      ]}
                    />
                    <Text style={styles.legendText}>
                      Returned {lp.returnedCount}
                    </Text>
                  </View>
                </View>
              </View>
            )}
            {/* why visible rather than only in an alert: a disabled button
                  takes no taps, so a reason shown on tap could never appear.
                  Stating it here does not depend on a tap firing, and it is
                  readable before you even reach for the button. */}
            {booking.status === "DRAFT" && reserveBlockedReason ? (
              <Text style={styles.reserveBlockedNote}>
                {reserveBlockedReason}
              </Text>
            ) : null}

            {/* The status action leads: approve a pending request, check out a
                reserved booking, check in one that is out. Item editing follows,
                because on a booking that is ready to move, moving it is what the
                operator came to do. Mirrors the web booking header, where the
                status action is the primary button. */}
            {/* A pending reservation request offers Approve in place of the
                check-out paths: the server refuses check-out until it is
                approved, and `canApprove` is the server's own answer on who
                may decide it. */}
            {approvalView.showApprove && (
              <TouchableOpacity
                style={styles.actionButton}
                onPress={handleApprove}
                disabled={isActioning}
                accessibilityLabel="Approve this booking request"
                accessibilityRole="button"
              >
                <Ionicons
                  name="checkmark-circle-outline"
                  size={18}
                  color={colors.primaryForeground}
                />
                <Text style={styles.actionButtonText}>Approve request</Text>
              </TouchableOpacity>
            )}

            {/* Full check-out is RESERVED-only (web parity); the loader's
                canCheckout reflects that. It is hidden when the workspace
                requires explicit check-out for this role, which leaves
                "Select to Check Out" below as the way to check out.
                Unassigned reservations don't hide it: handleCheckout names
                them and asks before checking out. `fullCheckoutButton`
                decides it, so a kit held back by an out-of-service member
                shows the disabled button with its reason. */}
            {checkoutButton === "blocked" ? (
              <Text
                style={styles.reserveBlockedNote}
                testID="checkout-out-of-service-reason"
              >
                {checkoutOutOfServiceReason}
              </Text>
            ) : null}
            {checkoutButton !== "hidden" && (
              <TouchableOpacity
                style={[
                  styles.actionButton,
                  checkoutOutOfServiceReason
                    ? styles.actionButtonDisabled
                    : null,
                ]}
                onPress={() => void handleCheckout()}
                disabled={!!checkoutOutOfServiceReason}
                accessibilityLabel="Check out all assets in this booking"
                accessibilityHint={checkoutOutOfServiceReason ?? undefined}
                accessibilityRole="button"
                accessibilityState={{ disabled: !!checkoutOutOfServiceReason }}
              >
                <Ionicons
                  name="log-out-outline"
                  size={18}
                  color={colors.primaryForeground}
                />
                <Text style={styles.actionButtonText}>
                  Check Out All Assets
                </Text>
              </TouchableOpacity>
            )}

            {/* The one line that says why the one-tap check-out is missing:
                the workspace's rule for this role. The scan and select paths
                below are how they check out. Same words as the web's settings
                card, from @shelf/labels. */}
            {canCheckout && !canQuickCheckout && (
              <Text style={styles.explicitRequirementHint}>
                {EXPLICIT_REQUIREMENT_LABELS.CHECKOUT.PHONE_HINT}
              </Text>
            )}

            {/* Book-by-model: a RESERVED booking with unfulfilled reservations
                offers the fulfil-and-check-out SCANNER
                (`bookingAction=fulfil`): it shows what's reserved, the
                operator scans the physical units, and on submit the scanned
                units are assigned AND the booking is checked out in one call
                (`fulfilAndCheckOut`) — web parity with the web
                `fulfil-and-checkout` scanner. The scan need not cover every
                reserved unit; whatever it leaves unassigned stays open on the
                booking, and the scanner confirms that before submitting.
                Scan-first IS the point of book-by-model: reserve the count
                now, scan the items when you grab them, no browse picker.
                (Browse to Add below stays for hand-picking.) Gated on adding
                items past DRAFT, like the add/browse affordances below: a
                member who may not add items to a RESERVED booking cannot
                complete the assign and check-out flow, so showing the CTA
                would only lead to a rejected submit. Hidden while the request
                waits for approval too: it is approved first, then checked
                out. */}
            {booking.status === "RESERVED" &&
              canAddItems &&
              approvalView.mayCheckOutNow &&
              hasOutstandingModelRequests && (
                <TouchableOpacity
                  style={styles.actionButton}
                  onPress={() => openBookingScanner("fulfil")}
                  accessibilityLabel={`Scan to assign ${
                    booking.outstandingModelUnitCount
                  } reserved unit${
                    booking.outstandingModelUnitCount === 1 ? "" : "s"
                  } and check out`}
                  accessibilityRole="button"
                >
                  <Ionicons
                    name="scan"
                    size={18}
                    color={colors.primaryForeground}
                  />
                  <Text style={styles.actionButtonText}>
                    Scan to assign & check out
                  </Text>
                </TouchableOpacity>
              )}

            {(canCheckin || canCheckinAll) && (
              <View style={styles.checkinActions}>
                {/* Quick "Check In All" is hidden when the workspace requires
                    explicit check-in for this role — the scan/select paths
                    below remain (they ARE explicit check-in). Mirrors web's
                    CheckinDropdown, which offers this "Quick check-in" (full
                    checkinBooking = return all remaining) on any ongoing
                    booking, partial included — including one whose rows were
                    all added after check-out, which the explicit paths below
                    cannot act on because nothing on it ever left. */}
                {canCheckinAll && (
                  <TouchableOpacity
                    style={styles.actionButton}
                    onPress={handleFullCheckin}
                    accessibilityLabel="Check in all assets"
                    accessibilityRole="button"
                  >
                    <Ionicons
                      name="log-in-outline"
                      size={18}
                      color={colors.primaryForeground}
                    />
                    <Text style={styles.actionButtonText}>Check In All</Text>
                  </TouchableOpacity>
                )}

                {/* The check-in twin of the explicit check-out hint above. */}
                {canCheckin && !canQuickCheckin && (
                  <Text style={styles.explicitRequirementHint}>
                    {EXPLICIT_REQUIREMENT_LABELS.CHECKIN.PHONE_HINT}
                  </Text>
                )}

                {canCheckin && (
                  <>
                    <TouchableOpacity
                      style={styles.actionButtonOutline}
                      onPress={() => openBookingScanner("checkin")}
                      accessibilityLabel="Scan assets to check in"
                      accessibilityRole="button"
                    >
                      <Ionicons
                        name="scan"
                        size={18}
                        color={colors.buttonSecondaryText}
                      />
                      <Text style={styles.actionButtonOutlineText}>
                        Scan to Check In
                      </Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                      style={[
                        styles.actionButtonOutline,
                        selectMode === "checkin" &&
                          styles.actionButtonOutlineActive,
                      ]}
                      onPress={() => {
                        toggleSelectMode("checkin");
                      }}
                      accessibilityLabel={
                        selectMode === "checkin"
                          ? "Cancel selection"
                          : "Select assets to check in"
                      }
                      accessibilityRole="button"
                    >
                      <Ionicons
                        name={
                          selectMode === "checkin"
                            ? "close"
                            : "checkbox-outline"
                        }
                        size={18}
                        color={
                          selectMode === "checkin"
                            ? colors.error
                            : colors.buttonSecondaryText
                        }
                      />
                      <Text
                        style={[
                          styles.actionButtonOutlineText,
                          selectMode === "checkin" && { color: colors.error },
                        ]}
                      >
                        {selectMode === "checkin"
                          ? "Cancel"
                          : "Select to Check In"}
                      </Text>
                    </TouchableOpacity>
                  </>
                )}
              </View>
            )}

            {/* Progressive check-out persists while reserved assets remain, even
                after the booking has gone ONGOING (canPartialCheckout, not
                canCheckout) so the user can keep taking the rest. Scanning is
                the twin of "Scan to Check In" above: one asset at a time,
                batched, submitted to the partial-checkout endpoint. */}
            {progressiveCheckout.reason ? (
              <Text
                style={styles.reserveBlockedNote}
                testID="progressive-checkout-out-of-service-reason"
              >
                {progressiveCheckout.reason}
              </Text>
            ) : null}
            {progressiveCheckout.scan && (
              <TouchableOpacity
                style={styles.actionButtonOutline}
                onPress={() => openBookingScanner("checkout")}
                accessibilityLabel="Scan assets to check out"
                accessibilityRole="button"
              >
                <Ionicons
                  name="scan"
                  size={18}
                  color={colors.buttonSecondaryText}
                />
                <Text style={styles.actionButtonOutlineText}>
                  Scan to Check Out
                </Text>
              </TouchableOpacity>
            )}

            {progressiveCheckout.select && (
              <TouchableOpacity
                style={[
                  styles.actionButtonOutline,
                  selectMode === "checkout" && styles.actionButtonOutlineActive,
                ]}
                onPress={() => {
                  toggleSelectMode("checkout");
                }}
                accessibilityLabel={
                  selectMode === "checkout"
                    ? "Cancel selection"
                    : "Select assets to check out"
                }
                accessibilityRole="button"
              >
                <Ionicons
                  name={
                    selectMode === "checkout" ? "close" : "checkbox-outline"
                  }
                  size={18}
                  color={
                    selectMode === "checkout"
                      ? colors.error
                      : colors.buttonSecondaryText
                  }
                />
                <Text
                  style={[
                    styles.actionButtonOutlineText,
                    selectMode === "checkout" && { color: colors.error },
                  ]}
                >
                  {selectMode === "checkout" ? "Cancel" : "Select to Check Out"}
                </Text>
              </TouchableOpacity>
            )}

            {/* Booking management: edit, lifecycle menu, add and remove items. */}
            {!["COMPLETE", "ARCHIVED", "CANCELLED"].includes(
              booking.status
            ) && (
              <View style={styles.manageRow}>
                {/* Only on a booking this caller writes; a booking the
                    workspace only lets them see offers no edit the save would
                    refuse. Servers without the flag keep offering it. */}
                {bookingActions.canEdit !== false && (
                  <TouchableOpacity
                    style={[styles.actionButtonOutline, styles.manageRowItem]}
                    onPress={() =>
                      router.push(`/(tabs)/bookings/edit?id=${booking.id}`)
                    }
                    accessibilityLabel="Edit booking"
                    accessibilityRole="button"
                  >
                    <Ionicons
                      name="create-outline"
                      size={18}
                      color={colors.buttonSecondaryText}
                    />
                    <Text style={styles.actionButtonOutlineText}>Edit</Text>
                  </TouchableOpacity>
                )}

                {booking.status === "DRAFT" && (
                  <TouchableOpacity
                    style={[
                      styles.actionButton,
                      styles.manageRowItem,
                      reserveBlockedReason ? styles.actionButtonDisabled : null,
                    ]}
                    // why: `disabled` is the real prop. Setting only
                    // `accessibilityState={{ disabled }}` also disables the
                    // touchable (RN's `_createPressabilityConfig` falls back
                    // to it), so an onPress fallback here would never run.
                    // RN copies this prop back into
                    // `accessibilityState`, so screen readers still announce
                    // the disabled state without setting it by hand.
                    disabled={!!reserveBlockedReason}
                    onPress={handleReserve}
                    accessibilityLabel={
                      reservationIsRequest
                        ? "Request a reservation for this booking"
                        : "Reserve this booking"
                    }
                    accessibilityHint={reserveBlockedReason ?? undefined}
                    accessibilityRole="button"
                  >
                    <Ionicons
                      name="checkmark-done-outline"
                      size={18}
                      color={colors.primaryForeground}
                    />
                    <Text style={styles.actionButtonText}>
                      {reservationIsRequest ? "Request reservation" : "Reserve"}
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
            )}

            {/* More lifecycle actions (extend / duplicate / archive / cancel / delete).
                Shows for any status, closed ones included (Archive on
                COMPLETE, Duplicate always), gated by server-computed flags. */}
            {lifecycleActions.length > 0 && (
              <TouchableOpacity
                style={styles.actionButtonOutline}
                onPress={openActionsMenu}
                accessibilityLabel="More booking actions"
                accessibilityRole="button"
              >
                <Ionicons
                  name="ellipsis-horizontal"
                  size={18}
                  color={colors.buttonSecondaryText}
                />
                <Text style={styles.actionButtonOutlineText}>More actions</Text>
              </TouchableOpacity>
            )}

            {canAddItems && (
              <TouchableOpacity
                style={styles.actionButtonOutline}
                onPress={() => openBookingScanner("add")}
                accessibilityLabel="Scan assets or kits to add to this booking"
                accessibilityRole="button"
              >
                <Ionicons
                  name="scan"
                  size={18}
                  color={colors.buttonSecondaryText}
                />
                <Text style={styles.actionButtonOutlineText}>
                  Scan to Add Assets
                </Text>
              </TouchableOpacity>
            )}

            {/* Browse available assets/kits to add (date-aware picker) */}
            {canAddItems && (
              <TouchableOpacity
                style={styles.actionButtonOutline}
                onPress={() =>
                  router.push(
                    `/(tabs)/bookings/add-assets?bookingId=${
                      booking.id
                    }&bookingName=${encodeURIComponent(
                      booking.name
                    )}&from=${encodeURIComponent(
                      booking.from
                    )}&to=${encodeURIComponent(booking.to)}`
                  )
                }
                accessibilityLabel="Browse available assets and kits to add"
                accessibilityRole="button"
              >
                <Ionicons
                  name="search"
                  size={18}
                  color={colors.buttonSecondaryText}
                />
                <Text style={styles.actionButtonOutlineText}>
                  Browse to Add
                </Text>
              </TouchableOpacity>
            )}

            {/* Select assets to remove (editable bookings with assets) */}
            {canRemoveItems && booking.assetCount > 0 && (
              <TouchableOpacity
                style={[
                  styles.actionButtonOutline,
                  selectMode === "remove" && styles.actionButtonOutlineActive,
                ]}
                onPress={() => {
                  toggleSelectMode("remove");
                }}
                accessibilityLabel={
                  selectMode === "remove"
                    ? "Cancel selection"
                    : "Select assets to remove"
                }
                accessibilityRole="button"
              >
                <Ionicons
                  name={selectMode === "remove" ? "close" : "trash-outline"}
                  size={18}
                  color={
                    selectMode === "remove"
                      ? colors.error
                      : colors.buttonSecondaryText
                  }
                />
                <Text
                  style={[
                    styles.actionButtonOutlineText,
                    selectMode === "remove" && { color: colors.error },
                  ]}
                >
                  {selectMode === "remove" ? "Cancel" : "Select to Remove"}
                </Text>
              </TouchableOpacity>
            )}

            {/* Reserved models (book-by-model): outstanding reservations that
                still need assets assigned via scan/browse. Shown above the
                assets list, matching the web booking overview. */}
            {outstandingModelRequests.length > 0 && (
              <View style={styles.modelsSection}>
                <View style={styles.modelsSectionHeader}>
                  <Text style={styles.sectionTitle}>
                    Reserved models ({outstandingModelRequests.length})
                  </Text>
                  {canManageModels && (
                    <TouchableOpacity
                      onPress={openModelManager}
                      accessibilityLabel="Manage reserved models"
                      accessibilityRole="button"
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    >
                      <Text style={styles.modelsManageLink}>Manage</Text>
                    </TouchableOpacity>
                  )}
                </View>
                {booking.outstandingModelUnitCount > 0 && (
                  <Text style={styles.modelsSubtitle}>
                    {booking.outstandingModelUnitCount} unit
                    {booking.outstandingModelUnitCount === 1 ? "" : "s"} still
                    to assign. Scan or browse to add matching assets.
                  </Text>
                )}
                {shortfallByModelId.size > 0 && (
                  <Text style={styles.modelsShortfallNotice}>
                    {MODEL_SHORTFALL_NOTICE}
                  </Text>
                )}
                {outstandingModelRequests.map((mr) => {
                  const remaining = mr.outstandingQuantity;
                  const shortfall = shortfallByModelId.get(mr.assetModelId);
                  const shortfallLabel = shortfall
                    ? modelShortfallLabel(shortfall)
                    : null;
                  const row = (
                    <>
                      <View
                        style={[
                          styles.modelIcon,
                          { backgroundColor: colors.warningBg },
                        ]}
                      >
                        <Ionicons
                          name="cube-outline"
                          size={18}
                          color={colors.warning}
                        />
                      </View>
                      <View style={styles.modelInfo}>
                        <Text style={styles.modelName} numberOfLines={1}>
                          {mr.assetModelName}
                        </Text>
                        <View
                          style={[
                            styles.modelBadge,
                            { backgroundColor: colors.warningBg },
                          ]}
                        >
                          <Text
                            style={[
                              styles.modelBadgeText,
                              { color: colors.warning },
                            ]}
                          >
                            Reserved model
                          </Text>
                        </View>
                        {mr.fulfilledQuantity > 0 && (
                          <Text style={styles.modelProgress}>
                            {mr.fulfilledQuantity} of {mr.quantity} assigned
                          </Text>
                        )}
                        {shortfallLabel ? (
                          <View
                            style={[
                              styles.modelBadge,
                              { backgroundColor: colors.errorBg },
                            ]}
                          >
                            <Text
                              style={[
                                styles.modelBadgeText,
                                { color: colors.errorText },
                              ]}
                            >
                              {shortfallLabel}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      <Text style={styles.modelQty}>× {remaining}</Text>
                      {canManageModels && (
                        <Ionicons
                          name="chevron-forward"
                          size={18}
                          color={colors.muted}
                        />
                      )}
                    </>
                  );
                  return canManageModels ? (
                    <TouchableOpacity
                      key={mr.id}
                      style={styles.modelCard}
                      onPress={openModelManager}
                      accessibilityRole="button"
                      accessibilityLabel={`${
                        mr.assetModelName
                      }, ${remaining} reserved and awaiting assignment${
                        shortfallLabel ? `, ${shortfallLabel}` : ""
                      }. Tap to manage.`}
                    >
                      {row}
                    </TouchableOpacity>
                  ) : (
                    <View
                      key={mr.id}
                      style={styles.modelCard}
                      accessibilityLabel={`${
                        mr.assetModelName
                      }, ${remaining} reserved and awaiting assignment${
                        shortfallLabel ? `, ${shortfallLabel}` : ""
                      }`}
                    >
                      {row}
                    </View>
                  );
                })}
              </View>
            )}

            {/* Assets section header. A booking holding kits counts them
                separately, the way the website's does — the assets figure is
                the ungrouped rows, so expanding a kit never changes it. */}
            {kitRowCount > 0 ? (
              <View>
                <Text style={styles.sectionTitle}>Assets &amp; Kits</Text>
                <Text style={styles.sectionSubtitle}>
                  {describeBookingRows({
                    standaloneAssetCount: booking.assets.filter(
                      (a) => a.kitId == null
                    ).length,
                    kitCount: kitRowCount,
                  })}
                </Text>
              </View>
            ) : (
              <Text style={styles.sectionTitle}>
                Assets ({booking.assetCount})
              </Text>
            )}

            {/* The booking arrives whole, so the search filters the rows the
                screen already holds and fetches nothing. The box stays while a
                term is set, so a term that outlives the last asset can still
                be cleared. */}
            {booking.assets.length > 0 || searchTerm !== "" ? (
              <BookingAssetsSearch
                value={searchTerm}
                onChangeText={setSearchTerm}
                onFocus={revealSearchResults}
                onLayout={recordSearchBoxY}
              />
            ) : null}
          </View>
        }
      />

      {/* Floating progressive check-in / check-out button */}
      {isSelectMode && selectedAssetIds.size > 0 && (
        <View style={styles.floatingAction}>
          <TouchableOpacity
            style={styles.floatingButton}
            onPress={
              selectMode === "checkout"
                ? () => void handlePartialCheckout()
                : selectMode === "remove"
                ? handleRemoveAssets
                : handlePartialCheckin
            }
            accessibilityLabel={selectionActionLabel}
            accessibilityRole="button"
          >
            <Ionicons
              name={
                selectMode === "checkout"
                  ? "log-out-outline"
                  : selectMode === "remove"
                  ? "trash-outline"
                  : "log-in-outline"
              }
              size={20}
              color={colors.primaryForeground}
            />
            <Text style={styles.floatingButtonText}>
              {selectionActionLabel}
            </Text>
          </TouchableOpacity>
        </View>
      )}

      {/* ── Lifecycle actions overflow (Android; iOS uses ActionSheetIOS) ── */}
      <Modal
        visible={showActionsMenu}
        transparent
        animationType="fade"
        onRequestClose={() => setShowActionsMenu(false)}
      >
        <TouchableOpacity
          style={styles.overflowBackdrop}
          activeOpacity={1}
          onPress={() => setShowActionsMenu(false)}
        >
          <View style={styles.overflowMenu} accessibilityViewIsModal={true}>
            {lifecycleActions.map((a) => (
              <TouchableOpacity
                key={a.key}
                style={styles.overflowItem}
                onPress={() => {
                  setShowActionsMenu(false);
                  a.onPress();
                }}
                accessibilityRole="button"
                accessibilityLabel={a.label}
              >
                <Ionicons
                  name={a.icon}
                  size={20}
                  color={a.destructive ? colors.error : colors.foreground}
                />
                <Text
                  style={
                    a.destructive
                      ? styles.overflowItemTextDanger
                      : styles.overflowItemText
                  }
                >
                  {a.label}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        </TouchableOpacity>
      </Modal>

      {/* Booked-quantity editor for one quantity-tracked row */}
      {qtyEdit && (
        <QuantityInputSheet
          key={qtyEdit.assetId}
          visible
          title="Change booked quantity"
          subtitle={`${qtyEdit.title} · ${qtyEdit.max} ${
            qtyEdit.unitOfMeasure || "units"
          } available`}
          max={qtyEdit.max}
          defaultValue={qtyEdit.current}
          unitOfMeasure={qtyEdit.unitOfMeasure}
          info={
            qtyEdit.sources.line
              ? [
                  sourceLineText(qtyEdit.sources.line),
                  ...qtyEdit.sources.line.warnings,
                ]
              : undefined
          }
          secondaryAction={
            qtyEdit.sources.canUseAuto
              ? {
                  label: "Save and let Shelf choose the sources",
                  hint: "Replaces the split set by hand. Change a split by hand on the web.",
                  onPress: (quantity) =>
                    void handleQtyEditSubmit(quantity, AUTO_SOURCES),
                }
              : undefined
          }
          confirmLabel="Save"
          isSubmitting={isActioning}
          onSubmit={(quantity) => void handleQtyEditSubmit(quantity)}
          onClose={() => setQtyEdit(null)}
        />
      )}

      {/* Check-out quantity picker: walks the selected QT assets one at a
          time, defaulting to "all remaining" so one tap takes the whole line.
          Hidden (not cleared) while the source sheet is open, since two page
          sheets cannot stack; closing that sheet brings this one back. */}
      {checkoutQueue && !sourcePrompt && (
        <QuantityInputSheet
          // Remount per asset so the sheet's reset effect (keyed on
          // max/defaultValue) can't reuse the previous asset's typed value when
          // two consecutive queued assets share the same remaining quantity.
          key={checkoutQueue.queue[checkoutQueue.index].id}
          visible
          title="Check out"
          subtitle={`How many of ${
            checkoutQueue.queue[checkoutQueue.index].title
          } are you taking?`}
          max={
            checkoutQueue.queue[checkoutQueue.index].remainingToCheckOut ?? 1
          }
          defaultValue={
            checkoutQueue.pendingQuantity ??
            checkoutQueue.queue[checkoutQueue.index].remainingToCheckOut ??
            1
          }
          unitOfMeasure={checkoutQueue.queue[checkoutQueue.index].unitOfMeasure}
          confirmLabel={
            checkoutQueue.index + 1 < checkoutQueue.queue.length
              ? "Next"
              : "Check out"
          }
          isSubmitting={isActioning}
          onSubmit={(quantity) => {
            const cur = checkoutQueue.queue[checkoutQueue.index];
            const collected = [
              ...checkoutQueue.collected,
              { assetId: cur.id, quantity },
            ];
            if (checkoutQueue.index + 1 < checkoutQueue.queue.length) {
              setCheckoutQueue({
                ...checkoutQueue,
                index: checkoutQueue.index + 1,
                collected,
              });
            } else {
              // A picked pool kept at two or more locations is asked where
              // the units leaving from its slice come from. The queue stays
              // alive behind the source sheet holding the last answer, so
              // closing that sheet returns to this asset with every quantity
              // intact. Both clear only once the server accepts.
              const asked = questionsForCheckouts(sourceQuestions, collected);
              if (asked.length > 0) {
                const { individualIds, batch } = checkoutQueue;
                setCheckoutQueue({
                  ...checkoutQueue,
                  pendingQuantity: quantity,
                });
                setSourcePrompt({
                  questions: asked,
                  onConfirm: (sourceLocations) =>
                    void submitCheckout(
                      individualIds,
                      collected,
                      batch,
                      () => {
                        setSourcePrompt(null);
                        setCheckoutQueue(null);
                      },
                      sourceLocations
                    ),
                });
                return;
              }
              // The last asset submits with the sheet still open. The queue
              // clears only once the server accepts, so a refusal keeps every
              // collected quantity for a retry.
              void submitCheckout(
                checkoutQueue.individualIds,
                collected,
                checkoutQueue.batch,
                () => setCheckoutQueue(null)
              );
            }
          }}
          onClose={() => setCheckoutQueue(null)}
        />
      )}

      <ConfirmDeleteSheet
        visible={showDeleteSheet}
        title="Delete booking"
        message={DELETE_CONSEQUENCE_LABELS.BOOKING}
        expected={booking.name}
        isDeleting={isActioning}
        onConfirm={(confirmation) => void performDelete(confirmation)}
        onClose={() => setShowDeleteSheet(false)}
      />
      {bookingEnd && (
        <ExtendBookingSheet
          visible={showExtendSheet}
          bookingName={booking.name}
          currentEnd={bookingEnd}
          timeZone={prefs.timeZone}
          formatDateTime={formatDateTime}
          onClose={() => setShowExtendSheet(false)}
          onExtend={performExtend}
        />
      )}
      {/* "Where do the units come from?": asked once, at check-out, for pools
          kept at two or more locations. Stays open until the server accepts.
          Closing it during a partial check-out reopens the quantity picker. */}
      <CheckoutSourceSheet
        visible={sourcePrompt != null}
        questions={sourcePrompt?.questions ?? []}
        isSubmitting={isActioning}
        onConfirm={(sourceLocations) =>
          sourcePrompt?.onConfirm(sourceLocations)
        }
        onClose={() => setSourcePrompt(null)}
      />

      {/* Check-in disposition picker — walks the selected QT assets one at a
          time, asking returned / consumed / lost / damaged per asset. */}
      {checkinQueue && (
        <CheckinDispositionSheet
          // Remount per asset so the sheet's reset effect (keyed on
          // remaining/consumptionType) can't carry the previous asset's typed
          // disposition into the next queued asset that shares the same values.
          key={checkinQueue.queue[checkinQueue.index].id}
          visible
          assetTitle={checkinQueue.queue[checkinQueue.index].title}
          // Cap the picker to the units that are actually out — what this
          // booking sent out, less what has come back. Capping at booked units
          // still to reconcile would propose returning units that never left,
          // which the server refuses. A row with nothing out never enters the
          // queue (`handlePartialCheckin` filters on the same helper), so the
          // floor of 1 only keeps the picker renderable and never widens an
          // offer.
          remaining={Math.max(
            1,
            unitsStillOut(checkinQueue.queue[checkinQueue.index])
          )}
          consumptionType={
            checkinQueue.queue[checkinQueue.index].consumptionType
          }
          unitOfMeasure={checkinQueue.queue[checkinQueue.index].unitOfMeasure}
          isLast={checkinQueue.index + 1 >= checkinQueue.queue.length}
          isSubmitting={isActioning}
          onSubmit={(value: CheckinDispositionValue) => {
            const cur = checkinQueue.queue[checkinQueue.index];
            const collected = [
              ...checkinQueue.collected,
              {
                assetId: cur.id,
                returned: value.returned,
                consumed: value.consumed,
                lost: value.lost,
                damaged: value.damaged,
              },
            ];
            if (checkinQueue.index + 1 < checkinQueue.queue.length) {
              setCheckinQueue({
                ...checkinQueue,
                index: checkinQueue.index + 1,
                collected,
              });
            } else {
              // The last asset submits with the sheet still open. The queue
              // clears only once the server accepts, so a refusal keeps every
              // collected disposition for a retry.
              void submitCheckin(
                checkinQueue.individualIds,
                collected,
                checkinQueue.batch,
                () => setCheckinQueue(null)
              );
            }
          }}
          onClose={() => setCheckinQueue(null)}
        />
      )}
    </View>
  );
}

const useStyles = createStyles((colors, shadows) => ({
  container: {
    flex: 1,
    backgroundColor: colors.backgroundSecondary,
  },
  centered: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: spacing.md,
  },
  overlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: colors.overlayDark,
    justifyContent: "center",
    alignItems: "center",
    zIndex: 100,
  },

  // List
  list: {
    paddingHorizontal: spacing.lg,
    paddingBottom: 100,
  },

  // Header section
  header: {
    gap: spacing.md,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
  },

  // Info card
  infoCard: {
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    padding: spacing.lg,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.md,
  },

  // Lifecycle progress bar
  progressCard: {
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    padding: spacing.lg,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  progressLabelRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  progressTitle: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.foreground,
  },
  progressCount: {
    fontSize: fontSize.xs,
    color: colors.muted,
  },
  progressBar: {
    flexDirection: "row",
    height: 8,
    borderRadius: 4,
    overflow: "hidden",
    backgroundColor: colors.backgroundTertiary,
  },
  progressLegend: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.md,
  },
  legendItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  legendDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  legendText: {
    fontSize: fontSize.xs,
    color: colors.muted,
  },
  infoHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: spacing.sm,
  },
  bookingName: {
    flex: 1,
    fontSize: fontSize.xl,
    fontWeight: "700",
    color: colors.foreground,
  },
  description: {
    fontSize: fontSize.base,
    color: colors.muted,
    lineHeight: 20,
  },
  tagRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.xs,
    marginTop: spacing.sm,
  },
  infoRows: {
    gap: spacing.sm,
  },
  infoRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  infoLabel: {
    fontSize: fontSize.sm,
    color: colors.muted,
    width: 70,
  },
  infoValue: {
    flex: 1,
    fontSize: fontSize.sm,
    color: colors.foreground,
    fontWeight: "500",
  },

  // Status badges
  statusBadgeLg: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: borderRadius.pill,
    gap: 5,
  },
  statusTextLg: {
    fontSize: fontSize.sm,
    fontWeight: "600",
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },

  // Action buttons
  actionButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.primary,
    paddingVertical: 12,
    borderRadius: borderRadius.lg,
    gap: spacing.sm,
    ...shadows.sm,
  },
  actionButtonText: {
    fontSize: fontSize.md,
    fontWeight: "600",
    color: colors.primaryForeground,
  },
  checkinActions: {
    gap: spacing.sm,
  },
  // Why a one-tap button is missing, under the place it would have been.
  explicitRequirementHint: {
    fontSize: fontSize.sm,
    color: colors.muted,
    textAlign: "center",
    paddingHorizontal: spacing.md,
  },
  // Lifecycle actions overflow menu (Android)
  overflowBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.3)",
    justifyContent: "center",
    alignItems: "center",
  },
  overflowMenu: {
    backgroundColor: colors.white,
    borderRadius: borderRadius.xl,
    width: "75%",
    // The modal sits outside the content column, so 75% is of the whole
    // window; the cap keeps a tablet's menu narrower than the column behind it.
    maxWidth: FORM_MAX_WIDTH,
    overflow: "hidden",
    ...shadows.lg,
  },
  overflowItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  overflowItemText: {
    fontSize: fontSize.lg,
    fontWeight: "600",
    color: colors.foreground,
  },
  overflowItemTextDanger: {
    fontSize: fontSize.lg,
    fontWeight: "600",
    color: colors.error,
  },
  manageRow: {
    flexDirection: "row",
    gap: spacing.sm,
  },
  // The blocking reason is the ONLY thing that tells the user why Reserve is
  // greyed out, so it is styled as a warning callout rather than as incidental
  // metadata. `warningText` is the token picked for WCAG AA contrast on light
  // surfaces (see theme-colors.ts); `muted` at xs read as a caption nobody
  // looked at.
  reserveBlockedNote: {
    fontSize: fontSize.sm,
    color: colors.warningText,
    backgroundColor: colors.warningBg,
    borderRadius: 8,
    padding: spacing.sm,
    marginTop: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingTop: spacing.sm,
    lineHeight: 16,
  },
  actionButtonDisabled: {
    opacity: 0.45,
  },
  manageRowItem: {
    flex: 1,
  },
  actionButtonOutline: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.white,
    paddingVertical: 12,
    borderRadius: borderRadius.lg,
    borderWidth: 1,
    borderColor: colors.buttonSecondaryBorder,
    gap: spacing.sm,
  },
  actionButtonOutlineActive: {
    borderColor: colors.error,
  },
  actionButtonOutlineText: {
    fontSize: fontSize.md,
    fontWeight: "600",
    color: colors.buttonSecondaryText,
  },

  // Section
  sectionTitle: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
    marginTop: spacing.xs,
  },
  sectionSubtitle: {
    fontSize: fontSize.xs,
    color: colors.muted,
    marginTop: 2,
  },
  searchEmpty: {
    fontSize: fontSize.base,
    color: colors.muted,
    textAlign: "center",
    paddingVertical: spacing.xl,
  },

  // Reserved-models (book-by-model) section
  modelsSection: {
    gap: spacing.sm,
  },
  modelsSectionHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  modelsManageLink: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.primary,
    marginTop: spacing.xs,
  },
  modelsSubtitle: {
    fontSize: fontSize.xs,
    color: colors.muted,
    lineHeight: 16,
  },
  modelsShortfallNotice: {
    fontSize: fontSize.xs,
    fontWeight: "600",
    color: colors.errorText,
    lineHeight: 16,
  },
  modelCard: {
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
  modelIcon: {
    width: 36,
    height: 36,
    borderRadius: borderRadius.sm,
    justifyContent: "center",
    alignItems: "center",
  },
  modelInfo: {
    flex: 1,
    gap: 3,
  },
  modelName: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
  },
  modelBadge: {
    alignSelf: "flex-start",
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: borderRadius.pill,
  },
  modelBadgeText: {
    fontSize: fontSize.xs,
    fontWeight: "600",
  },
  modelProgress: {
    fontSize: fontSize.xs,
    color: colors.muted,
  },
  modelQty: {
    fontSize: fontSize.base,
    fontWeight: "700",
    color: colors.foreground,
  },

  // Asset cards
  assetCard: {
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
  // A member of a kit: the thick left edge is the gutter that ties the card to
  // the header above it, and the softer fill sets the group apart from the
  // ungrouped assets around it.
  assetCardInKit: {
    borderLeftWidth: 8,
    borderLeftColor: colors.backgroundTertiary,
    backgroundColor: colors.backgroundSecondary,
  },
  // Closes an expanded kit, so the last member and the next ungrouped asset
  // are not simply two cards in a row.
  kitEndBand: {
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.backgroundTertiary,
    marginBottom: spacing.sm,
  },
  assetCardSelected: {
    borderColor: colors.primary,
    // A kit member sets its own left edge colour, which wins over borderColor.
    borderLeftColor: colors.primary,
    backgroundColor: colors.primaryBg,
  },
  assetCardCheckedIn: {
    opacity: 0.6,
  },
  assetImage: {
    width: 36,
    height: 36,
    borderRadius: borderRadius.sm,
  },
  assetImagePlaceholder: {
    backgroundColor: colors.backgroundTertiary,
    justifyContent: "center",
    alignItems: "center",
  },
  assetInfo: {
    flex: 1,
    gap: 2,
  },
  assetTitle: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
  },
  qtyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
  },
  assetKit: {
    fontSize: fontSize.xs,
    color: colors.checkedOut,
  },
  sliceList: {
    gap: 2,
  },
  sliceRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  sourceWarning: {
    fontSize: fontSize.xs,
    color: colors.warningText,
  },
  assetCategory: {
    fontSize: fontSize.xs,
    color: colors.muted,
  },
  // The location line matches the kit header's, so a kit and the assets under
  // it name their locations the same way.
  assetLocationRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  assetLocation: {
    fontSize: fontSize.xs,
    color: colors.mutedLight,
    // Shrinks beside the icon, so a long name truncates inside the card.
    flexShrink: 1,
  },

  // Checkbox for selection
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

  // Floating action
  floatingAction: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    padding: spacing.lg,
    paddingBottom: spacing.xxxl,
    backgroundColor: colors.white,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    ...shadows.md,
  },
  floatingButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.primary,
    paddingVertical: 14,
    borderRadius: borderRadius.lg,
    gap: spacing.sm,
  },
  floatingButtonText: {
    fontSize: fontSize.md,
    fontWeight: "600",
    color: colors.primaryForeground,
  },

  // Empty / error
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
    marginTop: spacing.sm,
  },
  retryText: {
    color: colors.primaryForeground,
    fontWeight: "600",
    fontSize: fontSize.base,
  },
}));

/**
 * Where one standalone pool slice's units come from, under the row's
 * quantity: its planned sources ("From Demo Warehouse 8 · Unplaced 7", with a
 * "Short at" line per short source) when the slice is planned by source,
 * else the location its units left from at check-out. Nothing for a slice
 * with neither. A plan with no place to leave from ("Needs a location",
 * "Unknown") prints its label alone, in the warning style.
 *
 * @param props.slice - The row's only slice
 */
function SliceSourceLines({ slice }: { slice: BookingAssetSlice }) {
  const styles = useStyles();
  const line = sliceSourceLine(slice);
  if (line) {
    return (
      <>
        <Text style={line.placed ? styles.assetKit : styles.sourceWarning}>
          {sourceLineText(line)}
        </Text>
        {line.warnings.map((warning) => (
          <Text key={warning} style={styles.sourceWarning}>
            {warning}
          </Text>
        ))}
      </>
    );
  }
  if (!slice.sourceLocation) return null;
  return (
    <Text style={styles.assetKit} numberOfLines={1}>
      From {slice.sourceLocation.name}
    </Text>
  );
}
