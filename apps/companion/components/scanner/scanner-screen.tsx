/**
 * The camera scanner screen: scan actions (view, assign, release, location,
 * batch modes) and the booking flows (check in, check out, add, fulfil).
 *
 * Two thin routes render it: the Scan tab (`app/(tabs)/scanner.tsx`) with no
 * booking, and the booking scanner (`app/(tabs)/bookings/scan.tsx`) with one.
 * It reads no route params itself; the booking arrives as a prop.
 *
 * @see {@link file://../../lib/booking-scan-route.ts} the booking scanner route
 */
import {
  useState,
  useCallback,
  useRef,
  useMemo,
  useEffect,
  useLayoutEffect,
} from "react";
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  Animated,
  ScrollView,
  Alert,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { useRouter, useIsFocused, useNavigation } from "expo-router";
import { CameraView, useCameraPermissions } from "expo-camera";
import { Ionicons } from "@expo/vector-icons";
import { markAssetChanged } from "@/lib/asset-refresh";
import { markKitChanged } from "@/lib/kit-refresh";
import { api, getApiBaseUrl } from "@/lib/api";
import { BOOKING_METHOD } from "@/lib/booking-method";
import { useDiscardGuard } from "@/hooks/use-discard-guard";
import {
  BOOKING_SCAN_SENT,
  bookingScanGuard,
  type BookingScanContext,
  type BookingScanLeaveState,
} from "@/lib/booking-scan-route";
import { useOrg } from "@/lib/org-context";
import {
  CAMERA_SETTINGS_FALLBACK,
  openAppSettings,
} from "@/lib/open-app-settings";
import { pushIntoTab, returnToBooking } from "@/lib/navigation";
import { openQrWebPage } from "@/lib/deep-links";
import { resolveSelfTeamMember } from "@/lib/self-team-member";
import { TeamMemberPicker } from "@/components/team-member-picker";
import { LocationPicker } from "@/components/location-picker";
import { QuantityInputSheet } from "@/components/quantity-input-sheet";
import { CheckoutSourceSheet } from "@/components/checkout-source-sheet";
import { questionsForCheckouts } from "@/lib/custody-source-options";
import type {
  AssetQuantityFields,
  TeamMember,
  Location as LocationType,
} from "@/lib/api";
import type {
  AssetType,
  BookingAsset,
  BookingDetailResponse,
  CheckoutSourceQuestion,
  QrResolveFailureReason,
  ScannedKit,
} from "@/lib/api/types";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { useTheme } from "@/lib/theme-context";
import { useTabScreenInsets } from "@/lib/use-safe-edges";
import { createStyles } from "@/lib/create-styles";
import {
  claimableQrId,
  isAlreadyScannedQr,
  planScan,
  runScanPlan,
  scanMissFeedback,
} from "@/lib/qr-utils";
import {
  isWorkspaceInactiveRefusal,
  workspaceInactiveScanResult,
} from "@/lib/workspace-access";
import { getActiveServer, getKnownServerUrls } from "@/lib/server";
import { primeScanLocation, getScanCoordinates } from "@/lib/scan-location";
import { announce } from "@/lib/a11y";
import { playScanSound } from "@/lib/scan-sound";
import { userHasPermission } from "@/lib/permissions";
import {
  archivedIdsFromError,
  archivedLeftOutNote,
  archivedScanNote,
  markArchivedRows,
} from "@/lib/archived-assets";
import {
  assetStateWords,
  flagOutOfServiceRefusal,
  markOutOfServiceRows,
  outOfServiceIdsFromError,
  outOfServiceScanNote,
  scanRowStateWords,
  type OutOfServiceScanAction,
} from "@/lib/out-of-service";
import {
  rowsLeftAfterLocationSave,
  savedPartNotice,
  sendLocationParts,
} from "@/lib/location-save";
import {
  computeBlockers,
  blockedQrIds,
  assetBlockerFacts,
  kitBlockerFacts,
  type BatchScanAction,
  type BlockerGroup,
} from "@/lib/batch-blockers";
import {
  buildQuantityFacts,
  bulkAssetRequest,
  chosenQuantity,
  describeCustodyConfirm,
  planCustodySubmit,
  summarizeCustodySubmit,
  unitsFor,
  type CustodyAudience,
  type CustodyScanMode,
  type CustodySubmitPlan,
  type ScanQuantityFacts,
} from "@/lib/custody-scan-quantities";
import { formatQuantity } from "@/lib/quantity-format";
import { markBookingDirty, markBookingsListDirty } from "@/lib/booking-refresh";
import {
  countBookingBatch,
  describeBatch,
  describeBatchConfirm,
  describeBatchResult,
  describeSelection,
  type SelectionCounts,
} from "@/lib/booking-kit-rows";
import {
  checkoutBlockerAfterReread,
  eligibleKitMembersAfterReread,
} from "@/lib/booking-scan-eligibility";
import { createContextWrites } from "@/lib/context-writes";
import { canOfferQuickCheckout } from "@/lib/booking-quick-actions";
import {
  canFulfilCheckOut,
  describeFulfilCheckout,
  hasAssetsLeftToCheckOut,
  matchScansToReservations,
  toOutstandingReservations,
  unassignedCheckoutConfirm,
  type OutstandingReservation,
} from "@/lib/booking-reservation-checkout";
import { ScannerErrorBoundary } from "@/components/scanner-error-boundary";
import { useScanLineAnimation } from "@/hooks/use-scan-line-animation";
import { useInactivityTimer } from "@/hooks/use-inactivity-timer";
import { useRoleAccess } from "@/hooks/use-role-access";
import { useScanCooldown } from "@/hooks/use-scan-cooldown";
import { endScan, tryBeginScan } from "@/lib/scan-lock";
import { CONTROL_ROW_GAP, SCAN_FRAME_SIZE } from "@/lib/scanner-geometry";
import { useScannerGestures } from "@/hooks/use-scanner-gestures";
import { useScanProcessing } from "@/hooks/use-scan-processing";
import { useCameraScanHandler } from "@/hooks/use-camera-scan-handler";
import {
  HardwareScanCatcher,
  ScanScreenRoot,
  useHardwareScanQueue,
  useRefusalHold,
} from "@/components/scanner/hardware-scan-catcher";
import {
  createTouchSignal,
  type HardwareScanQueue,
  type ScanSource,
} from "@/lib/hardware-scanner";
import {
  bookingScannerCanTakeScan,
  bookingScannerCatcherActive,
  bookingSubmitRefusal,
  editedRowListed,
  CUT_SCAN,
  scanListTaps,
  submitListChanged,
  submitRefusalAlert,
  createBookingLoad,
  createLabelMemory,
  readBookingForScanner,
  refreshFailedMessage,
  runPostSendRefresh,
  untilClosed,
  type AlertHold,
  type BookingReadResult,
} from "@/lib/hardware-scan-gates";
import { ScanFrame } from "@/components/scanner/scan-frame";
import { ScanResultCard } from "@/components/scanner/scan-result-card";
import type { IoniconName } from "@/components/scanner/scan-result-card";
import { ActionPills, ModeDots } from "@/components/scanner/action-pills";
import { ActionPillsCoachmark } from "@/components/scanner/action-pills-coachmark";
import { BatchDrawer } from "@/components/scanner/batch-drawer";
import {
  bookingQuantityCap,
  bookingQuantityDefault,
} from "@/lib/booking-quantity";

// ── Action Types ────────────────────────────────────────

type ScannerAction =
  | "view"
  | "assign_custody"
  | "release_custody"
  | "update_location";

type PermissionRequirement = {
  entity: "asset";
  action: "read" | "custody" | "update";
};

const SCANNER_ACTIONS: {
  key: ScannerAction;
  label: string;
  icon: string;
  permission: PermissionRequirement;
}[] = [
  {
    key: "view",
    label: "View",
    icon: "eye-outline",
    permission: { entity: "asset", action: "read" },
  },
  {
    key: "assign_custody",
    label: "Assign",
    icon: "person-add-outline",
    permission: { entity: "asset", action: "custody" },
  },
  {
    key: "release_custody",
    label: "Release",
    icon: "person-remove-outline",
    permission: { entity: "asset", action: "custody" },
  },
  {
    key: "update_location",
    label: "Location",
    icon: "location-outline",
    permission: { entity: "asset", action: "update" },
  },
];

const isBatchAction = (a: ScannerAction) => a !== "view";

// ── Scanned Item Type ───────────────────────────────────

type ScannedItem = {
  /** Entity kind — kits batch alongside assets, mirroring the web scanner. */
  type: "asset" | "kit";
  qrId: string;
  /** Asset id for type=asset, kit id for type=kit. */
  targetId: string;
  title: string;
  status: string;
  mainImage: string | null;
  category: string | null;
  /** Assets only: set when the asset belongs to a kit (part-of-kit blocker). */
  kitId: string | null;
  /** Assets only: false when the asset is marked unavailable to book. */
  availableToBook?: boolean;
  /**
   * Assets only: the asset is archived (read-only, cannot be booked). The row
   * shows "Archived" and raises the "asset-archived" blocker.
   */
  archived?: boolean;
  /**
   * Assets only: the asset is out of service. The row says so, and in the
   * modes that start something (assign, add to a booking, fulfil) raises the
   * "asset-out-of-service" blocker.
   */
  outOfService?: boolean;
  /**
   * Assets only: the model this asset belongs to, or null. Fulfil mode matches
   * it against the booking's outstanding reservations, so progress counts only
   * units that genuinely fulfil one instead of counting every scan.
   */
  assetModelId?: string | null;
  /** Kits only: true when any contained asset is unavailable to book. */
  hasUnavailableAssets?: boolean;
  /** Kits only: number of active members (shown in the drawer row). */
  assetCount?: number;
  /**
   * Kits only: archived members, left out of `assetCount`. A kit with some
   * and no active member raises the "kit-only-archived" blocker.
   */
  archivedAssetCount?: number;
  /** Kits only: true when any contained asset is individually in custody. */
  hasAssetsInCustody?: boolean;
  /**
   * Kits only: an active member is out of service, which raises the
   * "kit-has-out-of-service-assets" blocker when assigning or adding.
   */
  hasOutOfServiceAssets?: boolean;
  /** Assets only: the asset's type. Absent on servers that predate it. */
  assetType?: AssetType;
  /**
   * Quantity-tracked assets in the custody modes: the units this row can move
   * and who holds them. The row submits a number of units, never the asset.
   */
  quantityFacts?: ScanQuantityFacts;
  /** Quantity rows: the units the operator set. Absent means the default. */
  chosenQuantity?: number;
  /** Why the last submit did not move this row, as the server said it. */
  submitError?: string;
  /**
   * Booking add mode, quantity-tracked assets: the units to book, chosen in
   * the quantity sheet and capped at `bookingQuantityMax`, what the booking's
   * window still has free with this booking excluded (the web scan drawer's
   * per-row quantity input).
   */
  bookingQuantity?: number;
  bookingQuantityMax?: number;
  /**
   * Booking add mode: what the booking's standalone slice already holds of
   * the asset. `bookingQuantity` replaces it, so the sheet opens on it.
   */
  bookingQuantityHeld?: number;
  unitOfMeasure?: string | null;
};

/** The custody mode for an action, or null for the other scanner actions. */
function custodyModeOf(action: ScannerAction): CustodyScanMode | null {
  return action === "assign_custody" || action === "release_custody"
    ? action
    : null;
}

// ── Scanner Content ─────────────────────────────────────

function ScannerContent({ booking }: ScannerScreenProps) {
  const router = useRouter();
  // This screen's own navigation: the booking scanner leaves through it, so
  // going back always removes this screen, whichever tab is in front.
  const navigation = useNavigation();
  const bookingId = booking?.bookingId;
  const bookingAction = booking?.action;
  const isFocused = useIsFocused();
  const { currentOrg, organizations, setCurrentOrg } = useOrg();
  const { colors } = useTheme();
  const styles = useStyles();
  const [permission, requestPermission] = useCameraPermissions();

  /**
   * Prime scan geolocation on scanner use: lazily requests location
   * permission (once per session — see scan-location.ts) and warms a
   * background position fix so scans can attach coordinates without waiting
   * on GPS. Gated on camera permission so the location prompt never stacks
   * on top of the camera prompt during first run; granting camera re-runs
   * this effect. Never gates scanning — denied simply means scans are
   * recorded without coordinates.
   */
  useEffect(() => {
    if (isFocused && permission?.granted) primeScanLocation();
  }, [isFocused, permission?.granted]);

  // Booking check-in mode
  const isBookingMode = !!bookingId;
  // Fulfil-and-check-out flow (book-by-model): the booking reserved N units of
  // a model up front; the operator scans the concrete units to assign them and
  // check the booking out in one atomic motion (web parity — see the web
  // `fulfil-and-checkout` scanner). It scans exactly like add mode; it only
  // differs on submit (assign + checkout instead of add) and in its labels.
  const isBookingFulfilMode = isBookingMode && bookingAction === "fulfil";
  // Scan-to-build flow: same booking header, but scans ADD items (assets and
  // kits) to the booking instead of checking them in. Fulfil mode is a
  // superset — it too captures scans into the add list, then checks out — so
  // all the add-mode scan capture / blockers / list rendering apply to both.
  const isBookingAddMode =
    isBookingMode && (bookingAction === "add" || bookingAction === "fulfil");
  // Only a plain add books a NUMBER of units of a quantity-tracked asset.
  // Fulfil assigns each scanned unit to a reservation and sends no quantity,
  // so it never asks for one.
  const isBookingQuantityMode = isBookingMode && bookingAction === "add";
  // Progressive check-out flow: the twin of check-in. Assets already on the
  // booking are scanned one at a time to take them out, batched into the same
  // list, and submitted to the partial-checkout endpoint. Available on
  // RESERVED, ONGOING and OVERDUE bookings, so an operator can keep taking the
  // rest after a first batch has flipped the booking to ONGOING.
  const isBookingCheckoutMode = isBookingMode && bookingAction === "checkout";

  // Filter scanner actions based on the user's role in the current org
  const availableActions = useMemo(
    () =>
      SCANNER_ACTIONS.filter(({ permission: perm }) =>
        userHasPermission({
          roles: currentOrg?.roles,
          workspace: currentOrg,
          entity: perm.entity,
          action: perm.action,
        })
      ),
    [currentOrg]
  );

  const access = useRoleAccess();
  // Custody this member may only take for themselves: no picker (mirrors the
  // web scanner, which pre-selects self and disables the custodian picker).
  const takesCustodyForSelfOnly = access.custody.assign === "self";

  // Native claim / link-existing is gated on qr:update: ADMIN/OWNER (the
  // server short-circuits those roles to allow-all), and MANAGER when the
  // workspace switches on managersCanEditAssets. Everyone else keeps the web
  // bridge.
  const canManageQrCodes = userHasPermission({
    roles: currentOrg?.roles,
    workspace: currentOrg,
    entity: "qr",
    action: "update",
  });

  // Decides how an out-of-service refusal tells the member to move on.
  const canManageService = userHasPermission({
    roles: currentOrg?.roles,
    workspace: currentOrg,
    entity: "asset",
    action: "out-of-service",
  });

  // Action state
  const [action, setAction] = useState<ScannerAction>("view");

  // Batch state (for assign/release/location modes)
  const [scannedItems, setScannedItems] = useState<ScannedItem[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Blockers: items in the list that make the batch ineligible for the
  // current action. The bulk services are all-or-nothing, so submit stays
  // disabled until these are resolved (web-scanner parity).
  const blockers = useMemo<BlockerGroup[]>(
    () =>
      isBatchAction(action)
        ? computeBlockers(action as BatchScanAction, scannedItems)
        : [],
    [action, scannedItems]
  );

  const resolveBlocker = useCallback((group: BlockerGroup) => {
    setScannedItems((prev) =>
      prev.filter((i) => !group.qrIds.includes(i.qrId))
    );
  }, []);

  const resolveAllBlockers = useCallback(() => {
    const blocked = blockedQrIds(blockers);
    setScannedItems((prev) => prev.filter((i) => !blocked.has(i.qrId)));
  }, [blockers]);

  /**
   * Measured height of the open drawer. The overlay itself never resizes (see
   * the bottom-section comment). While a drawer is open, the scan status
   * (lookup spinner, result card) moves to a host just above it, and the idle
   * hint is not shown.
   */
  const [drawerHeight, setDrawerHeight] = useState(0);
  /**
   * Distance from the top of the screen to the bottom of the mode pills and
   * camera controls. The status host above an open drawer starts below it, so
   * a tall result card can never cover the controls.
   */
  const [controlsBottom, setControlsBottom] = useState(0);
  /**
   * Top of the overlay's bottom strip, and the offset inside it where the
   * scan status sits (under the mode dots). Together they place the status
   * host under the frame while no drawer is open.
   */
  const [bottomStripTop, setBottomStripTop] = useState(0);
  const [statusSlotTop, setStatusSlotTop] = useState(0);

  // Pickers
  const [showCustodyPicker, setShowCustodyPicker] = useState(false);
  const [showLocationPicker, setShowLocationPicker] = useState(false);
  // The scan-list row whose quantity sheet is open (by qrId), or null.
  const [quantityEditQrId, setQuantityEditQrId] = useState<string | null>(null);

  // Booking check-in items (separate from batch scan)
  const [bookingCheckinItems, setBookingCheckinItems] = useState<ScannedItem[]>(
    []
  );
  const [isBookingSubmitting, setIsBookingSubmitting] = useState(false);
  // The booking scanner is a stack screen: back, the back swipe, Android back
  // and a Bookings tab re-tap remove it, and its scan list with it. For those
  // (BOOKING_SCAN_BACK_ACTIONS) it stays put with a notice while a request is
  // pending and asks first while the list holds anything not yet sent; the
  // rules are in bookingScanGuard. Removals the app starts (sign-in redirect,
  // push notification) pass. A finished flow leaves through leaveAfterSubmit
  // below, so it never asks.
  const bookingLeaveRef = useRef<BookingScanLeaveState>(BOOKING_SCAN_SENT);
  useEffect(() => {
    bookingLeaveRef.current = {
      submitting: isBookingSubmitting,
      itemCount: bookingCheckinItems.length,
    };
  }, [isBookingSubmitting, bookingCheckinItems]);
  // The guard only reads the ref, so one config serves every render.
  const bookingLeaveGuard = useMemo(
    () => bookingScanGuard(() => bookingLeaveRef.current),
    []
  );
  useDiscardGuard({
    active:
      isBookingMode && (isBookingSubmitting || bookingCheckinItems.length > 0),
    // The state is read at the moment of leaving: a finished flow empties the
    // list just before it goes back, possibly before the guard's update lands.
    ...bookingLeaveGuard,
  });
  /** The screen's hardware scan queue, for leaveAfterSubmit (created later). */
  const hardwareQueueRef = useRef<HardwareScanQueue | null>(null);
  /** True from a post-send refresh until its booking is applied. */
  const bookingRefreshPendingRef = useRef(false);
  /**
   * Set when the post-send refresh itself has applied its booking. Only then
   * may the hold lift: another booking read (the screen's first one, a
   * check-out's fresh read) landing during the hold carries an older booking.
   */
  const postSendBookingAppliedRef = useRef(false);
  /**
   * The open booking result alert: its OK clears the list, so a hardware scan
   * taken in between would be added and then lost.
   */
  const ackPendingRef: AlertHold = useRef(null);
  /**
   * The open confirm of a booking submit. The camera reads nothing while it is
   * up: the operator is answering it, not scanning.
   */
  const confirmOpenRef: AlertHold = useRef(null);
  /** What each label read in booking mode stands for. */
  const [listedLabels] = useState(createLabelMemory);
  /** Shows "Refreshing booking..." while that refresh runs. */
  const [refreshingBooking, setRefreshingBooking] = useState(false);
  /** False once the scanner has unmounted, for continuations that outlive it. */
  const scannerMountedRef = useRef(true);
  useEffect(() => {
    // Set here too: React can run this again while the scanner stays mounted.
    scannerMountedRef.current = true;
    return () => {
      scannerMountedRef.current = false;
    };
  }, []);
  /**
   * Returns to the booking after a flow sent its scans. The guard's ref is
   * set here, synchronously: the effect above only follows state after a
   * commit, which can land after the next frame's back, and then the guard
   * would ask to discard scans that are already on the booking.
   *
   * Scanner codes typed during the send may still be waiting: then the
   * scanner stays and refreshes the booking, and the codes wait until the
   * refreshed booking is applied, so they are judged against what the send
   * changed. If the refresh fails the operator tries again or goes back to
   * the booking; the waiting codes are never judged against the old booking.
   */
  const leaveAfterSubmit = () => {
    const queue = hardwareQueueRef.current;
    // On before the check: a code still settling after its Enter counts below,
    // and must wait for the refreshed booking like the ones already waiting.
    bookingRefreshPendingRef.current = true;
    if (queue && queue.backlog() > 0) {
      refreshAfterSend();
      return;
    }
    bookingRefreshPendingRef.current = false;
    bookingLeaveRef.current = BOOKING_SCAN_SENT;
    returnToBooking(navigation);

    /**
     * Reads the booking again with scanner input and submits held, and lets
     * the waiting codes run once it is applied (the effect on `bookingCtx`
     * releases the hold). If the read fails the operator retries or goes
     * back: the scanner never stays open on the booking from before the send.
     */
    function refreshAfterSend() {
      const originOrgId = activeOrgIdRef.current;
      runPostSendRefresh({
        read: () => {
          postSendBookingAppliedRef.current = false;
          // Marked in the same turn as the booking is set, so the effect on
          // bookingCtx that lifts the hold sees it in the commit that shows
          // that booking.
          const onApply = () => {
            postSendBookingAppliedRef.current = true;
          };
          return fetchBookingCtx({ onApply });
        },
        hold: (on) => {
          bookingRefreshPendingRef.current = on;
        },
        setRefreshing: setRefreshingBooking,
        stillMounted: () => scannerMountedRef.current,
        workspaceChanged: () => activeOrgIdRef.current !== originOrgId,
        ask: (retry) =>
          Alert.alert(
            "Could not refresh the booking",
            refreshFailedMessage(bookingLeaveRef.current.itemCount),
            [
              {
                text: "Back to booking",
                style: "destructive",
                onPress: () => {
                  bookingLeaveRef.current = BOOKING_SCAN_SENT;
                  returnToBooking(navigation);
                },
              },
              { text: "Try again", onPress: retry },
            ],
            // Android: Back or a tap outside must not close it without a
            // choice, or scanner input would stay held (also React Native's
            // default; stated so it cannot change unnoticed).
            { cancelable: false }
          ),
      });
    }
  };
  /**
   * The quantity sheet for a scanned quantity-tracked asset. `editing` means
   * the row is already in the list and the amount is being changed (a
   * re-scan or a tap on the drawer chip); otherwise confirming adds the row.
   */
  const [qtyPrompt, setQtyPrompt] = useState<{
    item: ScannedItem;
    max: number;
    editing: boolean;
    /**
     * A hardware scan opened the sheet (first scan or re-scan): its units
     * field is not focused, so the next trigger press cannot type into it.
     */
    fromHardware: boolean;
  } | null>(null);
  // Synchronous twin of `isBookingSubmitting` for the check-out sends: a
  // second tap on the source sheet's Confirm lands before the state re-render
  // disables it, and the check-out must not go out twice.
  const bookingSubmitLock = useRef(false);
  // "Where do the units come from?", when open: the pools it asks about and
  // the send its answers ride on. Stays open until the server accepts, or
  // refuses rows by name (archived or out of service), which must go first.
  const [sourcePrompt, setSourcePrompt] = useState<{
    questions: CheckoutSourceQuestion[];
    onConfirm: (sourceLocations: Record<string, string | null>) => void;
  } | null>(null);

  /**
   * Clear the measured height once no drawer can be showing. The drawer host
   * unmounts on close, so its `onLayout` never fires again; without this the
   * scan status stays floating at the old offset over empty space.
   *
   * Mirrors the `show*Drawer` predicates further down (which sit past an early
   * return, so a hook can't read them) rather than only checking the item
   * lists: the drawer also disappears when `action` or booking mode changes.
   */
  const anyDrawerVisible =
    (!isBookingMode && isBatchAction(action) && scannedItems.length > 0) ||
    (isBookingMode && bookingCheckinItems.length > 0);
  useEffect(() => {
    if (!anyDrawerVisible) setDrawerHeight(0);
  }, [anyDrawerVisible]);

  const insets = useSafeAreaInsets();
  /**
   * Insets the overlay's controls keep clear of: an iPhone Duo's status-bar
   * rail or a turned foldable's camera cutout on the sides, each side its own,
   * and the home indicator once the tab bar has moved to a sidebar. The
   * sidebar already covers the left side when it is showing.
   */
  const screenInsets = useTabScreenInsets();
  const sideInsetStyle = { left: screenInsets.left, right: screenInsets.right };

  // Booking context for both booking modes. Add mode uses bookedAssetIds +
  // bookingStatus for its blockers (web parity); check-in mode uses the
  // full asset rows for membership gates and kit→member expansion, plus
  // checkedInAssetIds to reject already-returned assets at scan time.
  const [bookingCtx, setBookingCtx] = useState<{
    // The booking's name as the server has it, for the header and the
    // confirmations. Never taken from the route: a link could name anything.
    name: string;
    bookedAssetIds: Set<string>;
    bookingStatus: string;
    bookedAssets: BookingAsset[];
    checkedInAssetIds: Set<string>;
    // Book-by-model reservations still awaiting concrete units, so fulfil mode
    // can tell the operator exactly what (and how many) to scan, and every
    // check-out can name the units it leaves unassigned.
    outstandingModelRequests: OutstandingReservation[];
    // True when the workspace requires explicit check-out for this operator's
    // role: only scanned units go out, so a check-out needs at least one scan.
    requireExplicitCheckout: boolean;
    // Pools on the booking kept at two or more locations that have not gone
    // out yet: a check-out reaching one asks where its units come from. Empty
    // when nothing needs asking, or from a server that does not send it.
    checkoutSourceQuestions: CheckoutSourceQuestion[];
  } | null>(null);
  const bookingName = bookingCtx?.name;
  // Decides which booking read may be stored: one that started after the last
  // stored read and after the last local patch (what a submit just sent out,
  // checked in or saw refused). See `applyBookingCtx`.
  const bookingCtxWrites = useRef(createContextWrites()).current;
  const patchBookingCtx: typeof setBookingCtx = (update) => {
    bookingCtxWrites.write();
    setBookingCtx(update);
  };

  /**
   * Store a booking payload as this screen's scan-time context.
   *
   * Shared by the mount fetch and by the read the fulfil submit makes, so one
   * response both answers that submit and refreshes what is on screen.
   *
   * @param data A booking detail response for the booking this screen is on.
   * @param originOrgId The workspace the request was made for: a response that
   *   outlived its workspace must not replace the current context.
   * @param ticket `bookingCtxWrites.begin()` when the request started: a
   *   response that a newer stored read or a later patch overtook is not
   *   stored.
   * @returns The stored context, or null when it was not stored (another
   *   workspace, or overtaken): the caller then keeps what it had
   */
  const applyBookingCtx = useCallback(
    (data: BookingDetailResponse, originOrgId: string, ticket: number) => {
      if (activeOrgIdRef.current !== originOrgId) return null;
      const ctx: NonNullable<typeof bookingCtx> = {
        name: data.booking.name,
        bookedAssetIds: new Set(data.booking.assets.map((a) => a.id)),
        bookingStatus: data.booking.status,
        bookedAssets: data.booking.assets,
        checkedInAssetIds: new Set(data.checkedInAssetIds),
        outstandingModelRequests: toOutstandingReservations(
          data.booking.modelRequests
        ),
        requireExplicitCheckout: !canOfferQuickCheckout(data),
        checkoutSourceQuestions: data.checkoutSourceQuestions ?? [],
      };
      if (!bookingCtxWrites.accept(ticket)) return null;
      setBookingCtx(ctx);
      return ctx;
    },
    [bookingCtxWrites]
  );

  /** Whether the newest booking read is still on its way or failed. */
  const [bookingLoad] = useState(createBookingLoad);

  /**
   * Reads the booking and applies it.
   *
   * Also called from the scan paths when a code arrives before the first
   * fetch lands (or after it failed): a scan while loading retries it. A
   * response for another booking cannot land here, because the whole
   * component remounts on a booking change (see the keyed default export), so
   * this closure and its state setter belong to one booking's mount.
   *
   * @returns "applied" when this read replaced the booking context,
   *   "superseded" when a newer read or a local patch overtook it, "failed"
   *   when not in booking mode, on a failed read, or when the workspace
   *   changed meanwhile.
   * @param options.onApply - Runs when the answer is set, before the commit
   *   that shows it.
   */
  const fetchBookingCtx = useCallback(
    (options?: { onApply?: () => void }): Promise<BookingReadResult> => {
      if (!isBookingMode || !bookingId || !currentOrg) {
        return Promise.resolve("failed");
      }
      const originOrgId = currentOrg.id;
      const ticket = bookingCtxWrites.begin();
      const read = readBookingForScanner({
        read: () => api.booking(bookingId, originOrgId),
        workspaceChanged: () => activeOrgIdRef.current !== originOrgId,
        apply: (data) => {
          if (!applyBookingCtx(data, originOrgId, ticket)) return false;
          options?.onApply?.();
          return true;
        },
      });
      bookingLoad.track(read);
      return read;
    },
    [
      isBookingMode,
      bookingId,
      currentOrg,
      applyBookingCtx,
      bookingCtxWrites,
      bookingLoad,
    ]
  );

  useEffect(() => {
    fetchBookingCtx();
  }, [fetchBookingCtx]);

  // One reread at a time: scans that arrive while it runs share its answer.
  const bookingCtxReread = useRef<Promise<NonNullable<
    typeof bookingCtx
  > | null> | null>(null);
  /**
   * Reads the booking context again and stores it, for a check-out scan
   * refused as out of service (see `checkoutBlockerAfterReread`).
   *
   * @returns The stored context, or null when the read failed, answered for a
   *   workspace left behind, or was overtaken by a newer read or a patch: the
   *   scan then keeps its refusal
   */
  const rereadBookingCtx = useCallback(() => {
    if (!bookingId || !currentOrg) return Promise.resolve(null);
    if (bookingCtxReread.current) return bookingCtxReread.current;
    const originOrgId = currentOrg.id;
    const ticket = bookingCtxWrites.begin();
    const reread = api
      .booking(bookingId, originOrgId)
      .then(({ data }) =>
        data ? applyBookingCtx(data, originOrgId, ticket) : null
      )
      .catch(() => null)
      .finally(() => {
        bookingCtxReread.current = null;
      });
    bookingCtxReread.current = reread;
    return reread;
  }, [bookingId, currentOrg, applyBookingCtx, bookingCtxWrites]);

  /** {@link rereadBookingCtx} as a check-out scan judges it, with the put-back right. */
  const rereadCheckoutCtx = useCallback(async () => {
    const fresh = await rereadBookingCtx();
    return fresh && { ...fresh, canPutBack: canManageService };
  }, [rereadBookingCtx, canManageService]);

  // Blockers for the add-to-booking list (the check-in flow has its own
  // eligibility rule at scan time and no blockers). Computed before the
  // booking loads too: an archived row is blocked without it.
  const bookingBlockers = useMemo<BlockerGroup[]>(
    () =>
      isBookingAddMode
        ? computeBlockers(
            isBookingFulfilMode ? "booking_fulfil" : "booking_add",
            bookingCheckinItems,
            bookingCtx ?? undefined
          )
        : [],
    [isBookingAddMode, isBookingFulfilMode, bookingCtx, bookingCheckinItems]
  );

  const resolveBookingBlocker = useCallback((group: BlockerGroup) => {
    setBookingCheckinItems((prev) =>
      prev.filter((i) => !group.qrIds.includes(i.qrId))
    );
  }, []);

  const resolveAllBookingBlockers = useCallback(() => {
    const blocked = blockedQrIds(bookingBlockers);
    setBookingCheckinItems((prev) => prev.filter((i) => !blocked.has(i.qrId)));
  }, [bookingBlockers]);

  // Manual code entry (the `devScan` prefix keeps the e2e testIDs stable)
  const [devScanInput, setDevScanInput] = useState("");
  const [devScanVisible, setDevScanVisible] = useState(false);

  // Cooldown (shared hook)
  const {
    startCooldown,
    lastScanRef,
    cleanup: cancelCooldown,
  } = useScanCooldown();

  // Scan processing state (extracted hook) -- created first so
  // its setIsPaused can be referenced by the inactivity callback.
  const setIsPausedRef = useRef<(v: boolean) => void>(() => {});
  /**
   * Live mirror of the active org id, written by the org-change effect.
   * Async continuations (claim → navigate) compare their originating org
   * against this to detect a mid-flight workspace switch.
   */
  const activeOrgIdRef = useRef<string | undefined>(undefined);
  const onInactivityTimeout = useCallback(
    () => setIsPausedRef.current(true),
    []
  );

  // Placeholder resetTimer -- will be replaced after useInactivityTimer
  const resetTimerRef = useRef<() => void>(() => {});
  const scanProcessing = useScanProcessing({
    resetTimer: () => resetTimerRef.current(),
  });

  const {
    isProcessing,
    setIsProcessing,
    isProcessingRef,
    scanResult,
    setScanResult,
    clearResultAfter,
    frameHighlight,
    flashFrame,
    isPaused,
    togglePause,
    torchEnabled,
    toggleTorch,
    dismissResult: dismissResultBase,
  } = scanProcessing;

  // Wire up the ref so inactivity timeout can call setIsPaused
  setIsPausedRef.current = scanProcessing.setIsPaused;

  // Inactivity auto-pause (shared hook)
  const { resetTimer: resetInactivityTimer } = useInactivityTimer({
    isFocused,
    isPaused,
    onTimeout: onInactivityTimeout,
  });

  // Wire up the resetTimer ref so useScanProcessing.togglePause can call it
  resetTimerRef.current = resetInactivityTimer;

  const dismissResult = useCallback(() => {
    dismissResultBase();
    lastScanRef.current = "";
  }, [dismissResultBase, lastScanRef]);

  // The scan list and booking context are reset by remounting the whole
  // ScannerContent on any SCAN-CONTEXT change: `ScannerScreen` keys the
  // error boundary on the booking id and flow. No reset-in-effect is
  // needed for that axis (and react-doctor forbids that pattern anyway).
  //
  // A workspace switch is a separate axis: the org is deliberately NOT part of
  // that key (it would remount mid-flow on every org change), so the component
  // stays mounted across one and the effect below still has to invalidate what
  // the switch makes stale.

  /**
   * A workspace switch invalidates any on-screen result card: the scanner
   * keeps its state while unfocused, and the card's action closures captured
   * the org active at SCAN time — most dangerously the Unclaimed Code card,
   * whose claim would land in the PREVIOUS workspace (permanently, there is
   * no unclaim) while the card copy promises "this workspace". Clearing the
   * card and the scan-dedup memory on org change means every action the user
   * can see always targets the workspace they see.
   *
   * The batch and booking lists go for the same reason, and their failure is
   * quieter: their rows were resolved under the previous org while every
   * submit handler reads `currentOrg.id` live, and the bulk endpoints narrow
   * to `{ id: { in: ids }, organizationId }` — so a batch carried across a
   * switch matches no rows, commits nothing, and still answers success, which
   * the app would report as "Assigned 3 assets" before clearing the evidence.
   */
  useEffect(() => {
    setScanResult(null);
    lastScanRef.current = "";
    setScannedItems([]);
    setBookingCheckinItems([]);
    // The booking belongs to the workspace that was open. Its refetch bails
    // on failure, so without this a stale context would survive the switch.
    // Not counted as a write: a read made for the workspace left behind is
    // dropped by `applyBookingCtx`'s workspace check, and after switching back
    // the new read started later, so it wins over an older one.
    setBookingCtx(null);
    // A quantity sheet open for the previous workspace's asset closes with it.
    setQtyPrompt(null);
    setQuantityEditQrId(null);
    // A post-send hold belongs to the previous workspace's booking.
    bookingRefreshPendingRef.current = false;
    postSendBookingAppliedRef.current = false;
    setRefreshingBooking(false);
    // So does an alert about it, and what its labels stand for.
    ackPendingRef.current = null;
    confirmOpenRef.current = null;
    listedLabels.forget();
    // Also invalidates any in-flight claim continuation: claimQrAndProceed
    // compares its originating org against this ref after its awaits and
    // drops the follow-up navigation when they differ (the claim itself may
    // have landed in the old org — irreversible — but we must not open the
    // create/link flow under the newly active workspace).
    activeOrgIdRef.current = currentOrg?.id;
    // setScanResult / lastScanRef / the two setState identities are stable, so
    // this effectively runs only when the active org changes (the mount run
    // is a no-op — the card starts null and both lists empty).
  }, [currentOrg?.id, setScanResult, lastScanRef, listedLabels]);

  // A kit member can be put back in service on another screen: back here, its
  // kit's label is looked up again.
  useEffect(() => {
    if (isFocused) listedLabels.forget();
  }, [isFocused, listedLabels]);

  // Animation for scan line (shared hook)
  const scanLineAnim = useScanLineAnimation(isFocused, isPaused);

  // Clear batch items when switching actions
  const handleActionChange = useCallback(
    (newAction: ScannerAction) => {
      if (scannedItems.length > 0 && newAction !== action) {
        Alert.alert(
          "Switch Action?",
          `You have ${scannedItems.length} scanned item${
            scannedItems.length > 1 ? "s" : ""
          }. Switching will clear them.`,
          [
            { text: "Cancel", style: "cancel" },
            {
              text: "Switch",
              style: "destructive",
              onPress: () => {
                setScannedItems([]);
                setScanResult(null);
                lastScanRef.current = "";
                setAction(newAction);
              },
            },
          ]
        );
      } else {
        setAction(newAction);
      }
    },
    [action, scannedItems.length, setScanResult, lastScanRef]
  );

  // Swipe gestures (extracted hook)
  const { panResponder, swipeTranslateX, swipeOpacity } = useScannerGestures({
    availableActions,
    action,
    handleActionChange,
    isBookingMode,
    isPaused,
    isProcessing,
    isSubmitting,
    scannedItemsCount: scannedItems.length,
  });

  /** Release the processing lock and start the cooldown timer */
  const finalizeScan = () => {
    endScan(isProcessingRef);
    setIsProcessing(false);
    startCooldown();
  };

  /**
   * Opens a scanned item's page once its success card could be read. Leaving
   * the scanner drops waiting scanner codes, so when the operator has already
   * scanned the next label the scanner stays and runs that one.
   *
   * @param detailPath - The item's page in the Assets tab.
   */
  const openAfterCard = (
    detailPath: `/(tabs)/assets/${string}` | `/(tabs)/assets/kits/${string}`
  ) => {
    setTimeout(() => {
      if (!hardwareQueueRef.current?.backlog()) {
        // Cross-surface nav must go through pushIntoTab so the Assets tab is
        // rooted at its list and "back" works (see navigation.ts).
        pushIntoTab("/(tabs)/assets", detailPath);
      }
      setScanResult(null);
      finalizeScan();
    }, 950);
  };

  /**
   * Claim an unclaimed QR into the current workspace, then continue into the
   * chosen follow-up: create a new asset (the create form links the QR on
   * submit) or pick an existing asset to link. Mirrors the web
   * claim → new / claim → link flow; mobile always claims into the ACTIVE
   * workspace — the server refuses any body-supplied org.
   *
   * A failed claim re-resolves the code once before erroring: a
   * timed-out-but-landed claim (the request isn't retried — see
   * `api.claimQr`) or a teammate claiming the same label seconds earlier both
   * leave the code claimed by this org and unlinked, in which case the flow
   * proceeds as if our claim had succeeded. Any other failure (someone else's
   * org won the race, permission revoked) surfaces as an error card.
   *
   * @param claimQrId - The unclaimed QR id (from the resolve error payload).
   */
  const claimQrAndProceed = useCallback(
    async (claimQrId: string) => {
      // Same lock discipline as handleBarCodeScanned: the result card's two
      // buttons are plain touchables, so a rapid double-tap (or one tap on
      // each) would otherwise start two concurrent claim flows and stack two
      // navigations — the second claim 403s, its recovery re-resolve
      // "succeeds", and both invocations navigate.
      if (!currentOrg || isProcessingRef.current) return;

      // Take the processing lock so further camera scans are ignored and the
      // spinner shows while the claim is in flight.
      isProcessingRef.current = true;
      setIsProcessing(true);
      setScanResult(null);

      // Pin the originating org: if the user switches workspaces while the
      // claim is in flight, the continuation below must not run (the claim
      // may have landed in this org, but navigating would open the
      // create/link flow under the NEW org, where createAsset silently mints
      // a different QR and strands the scanned label unlinked).
      const originOrgId = currentOrg.id;

      const { error: claimError } = await api.claimQr(currentOrg.id, claimQrId);

      let claimed = !claimError;
      if (claimError) {
        // Recovery resolve — the server's claim 403 is deliberately generic
        // ("already claimed or not allowed"), so the fresh resolve is the
        // source of truth for whether the code ended up ours and unlinked.
        // Non-recording resolve: this is an internal identify step, not a
        // real field scan, so it must not write scan provenance (the normal
        // claim-success path records nothing either).
        const { data: recheck } = await api.getScannedItem(
          claimQrId,
          currentOrg.id
        );
        claimed = Boolean(
          recheck?.qr &&
            recheck.qr.organizationId === currentOrg.id &&
            !recheck.qr.assetId &&
            !recheck.qr.kitId
        );
      }

      finalizeScan();

      // Workspace switched while the claim was in flight — drop the
      // continuation. The org-change effect has already cleared the card;
      // showing a stale success/error for the previous workspace (or worse,
      // navigating) would act on a workspace the user no longer sees.
      if (activeOrgIdRef.current !== originOrgId) return;

      if (!claimed) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        setScanResult({
          type: "error",
          title: "Couldn't Claim Code",
          message:
            claimError ||
            "This QR code could not be claimed into your workspace.",
        });
        return;
      }

      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      // Clear the result card + dedup memory so returning to the scanner is
      // a clean slate (and re-scanning the same label resolves fresh).
      dismissResult();
      pushIntoTab("/(tabs)/assets", {
        pathname: "/(tabs)/assets/new",
        params: { qrId: claimQrId },
      });
    },
    // why: finalizeScan, isProcessingRef, setIsProcessing, and setScanResult
    // are stable across renders (refs / setState identities) or plain
    // functions over refs; intentionally excluded to match the scan handler
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [currentOrg, dismissResult]
  );

  // ── Scan Handler ────────────────────────────────────

  const handleBarCodeScanned = useCallback(
    async ({
      data,
      source = "camera",
    }: {
      data: string;
      source?: ScanSource;
    }) => {
      // During the post-send refresh the booking in hand is the one from
      // before the send, so camera frames are dropped until it is applied
      // (scanner codes wait in the queue, a typed code stays in its field).
      if (bookingRefreshPendingRef.current) return;
      // Nothing the camera sees while a submit is confirmed is a new scan.
      if (source === "camera" && confirmOpenRef.current !== null) return;
      if (!tryBeginScan(isProcessingRef, lastScanRef, data)) return;

      setIsProcessing(true);
      setScanResult(null);
      resetInactivityTimer();
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);

      // The workspace this scan belongs to. Lookups run against a 20s timeout
      // and the tab keeps its state while the user is elsewhere, so a resolve
      // can land after they have switched — and everything below appends to
      // lists and cards the switch has already emptied. `claimQrAndProceed`
      // pins its origin the same way.
      const originOrgId = currentOrg?.id;
      const isStaleScan = () => activeOrgIdRef.current !== originOrgId;

      try {
        // Which lookups this value goes to, and in what order, is decided in
        // one place: see planScan.
        const servers = {
          active: getActiveServer().baseUrl,
          known: getKnownServerUrls(),
        };
        const plan = planScan(data, servers, {
          barcodes: Boolean(currentOrg?.barcodesEnabled),
          // SAM ids are unique per workspace, so they need one selected.
          sequentialIds: Boolean(currentOrg),
        });
        let codeId: string;
        let codeOrgId: string | null;
        let asset:
          | ({
              id: string;
              title: string;
              status: string;
              mainImage: string | null;
              // The kit the ASSET belongs to (distinct from the `kitId` local
              // below, which is the kit a kit-linked QR points at directly).
              kitId: string | null;
              availableToBook: boolean;
              /** Set when the asset is archived. Absent on older servers. */
              archivedAt?: string | null;
              /**
               * Set when the asset is out of service. Absent from a server
               * without the state, and then read as in service.
               */
              outOfServiceAt?: string | null;
              /**
               * Model this asset belongs to, or null. Fulfil mode matches it
               * against the booking's outstanding reservations so progress counts
               * only units that actually fulfil one. Optional: an older server
               * omits it, and the client then treats the match as unknown rather
               * than claiming false progress.
               */
              assetModelId?: string | null;
              category: { name: string } | null;
              location: { name: string } | null;
            } & AssetQuantityFields)
          | null;
        // The kit a kit-linked code resolves to (full object for batch ops).
        let kit: ScannedKit | null = null;
        // A QR can be asset-less but still linked to a kit. We track kitId
        // separately because the create-asset flow must not be offered for
        // kit-linked QRs (see the !asset branch below for the full rationale).
        let kitId: string | null = null;

        // Early batch dedup by code id (saves a network call)
        if (
          isBatchAction(action) &&
          isAlreadyScannedQr(
            plan,
            scannedItems.map((item) => item.qrId)
          )
        ) {
          flashFrame("duplicate");
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          setScanResult({
            type: "duplicate",
            title: "Already Scanned",
            message: "This item is already in your scan list.",
          });
          finalizeScan();
          return;
        }

        /** The listed assets of a kit, which joins the list as its members. */
        const listedMemberIds = (ofKit: string) =>
          bookingCheckinItems
            .filter((item) => item.kitId === ofKit)
            .map((item) => item.targetId);

        /** Answers a scan whose rows are all in the booking list already. */
        const answerListed = (rows: ScannedItem[]) => {
          const [row] = rows;
          // A quantity-tracked asset books ONE number, so scanning it again
          // is not another unit: reopen the amount instead of refusing.
          if (isBookingQuantityMode && row.assetType === "QUANTITY_TRACKED") {
            qtyPromptOpeningRef.current = true;
            setQtyPrompt({
              item: row,
              max: row.bookingQuantityMax ?? row.bookingQuantity ?? 1,
              editing: true,
              fromHardware: source === "hardware",
            });
            finalizeScan();
            return;
          }
          const subject =
            rows.length > 1
              ? "These assets are"
              : row.type === "kit"
              ? "This kit is"
              : "This asset is";
          const list = isBookingAddMode
            ? "list"
            : isBookingCheckoutMode
            ? "check-out list"
            : "check-in list";
          flashFrame("duplicate");
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          setScanResult({
            type: "duplicate",
            title: "Already Scanned",
            message: `${subject} already in your ${list}.`,
          });
          finalizeScan();
        };

        // The camera reads a listed label again while it is pointed at it:
        // answered without a lookup, which would refuse a submit tapped
        // meanwhile. A trigger press is deliberate and is looked up.
        const listedRows =
          source === "camera" && isBookingMode
            ? listedLabels.rowsOf(data, bookingCheckinItems)
            : null;
        if (listedRows) {
          answerListed(listedRows);
          return;
        }

        const outcome = await runScanPlan(plan, data, {
          qr: async (lookupId) => {
            // Best-effort scan geolocation (web parity). Cached / last-known
            // position only, bounded to ~1.5s worst case and usually instant:
            // never a fresh GPS fix in the scan hot path (see
            // scan-location.ts). Null (no permission / no recent fix /
            // timeout) simply means the scan is recorded without coordinates.
            const coordinates = await getScanCoordinates();
            // orgId is only consumed by the server's SAM branch; on the QR
            // path the org is derived from the QR record and this is ignored.
            return api.qr(lookupId, currentOrg?.id, coordinates);
          },
          barcode: (value) =>
            // why: planScan plans a barcode lookup only for a workspace that
            // can resolve barcodes, so currentOrg is always set when this
            // runs. The null branch exists for the type checker only.
            currentOrg
              ? api.barcode(value, currentOrg.id)
              : Promise.resolve({
                  data: null,
                  error: "No workspace selected.",
                }),
        });

        // Landed after a workspace switch: this answer describes a workspace
        // the user has left, so it may not touch their lists or their card.
        if (isStaleScan()) {
          finalizeScan();
          return;
        }

        // A barcode scanned where barcodes cannot be resolved, or an outside
        // link that resolved to nothing: no lookup answer to render.
        if (
          outcome.kind === "barcodes-unavailable" ||
          outcome.kind === "outside-link-miss"
        ) {
          const feedback = scanMissFeedback(outcome, {
            hasWorkspace: Boolean(currentOrg),
          });
          flashFrame("error");
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
          announce(feedback.announcement);
          setScanResult({
            type: feedback.tone,
            title: feedback.title,
            message: feedback.message,
          });
          finalizeScan();
          return;
        }

        // The claim and link flows below key on this: see claimableQrId.
        const qrId = claimableQrId(plan, outcome);

        if (outcome.kind === "qr") {
          // ── Shelf QR / SAM path ──
          const { data: qrData, error, errorDetails } = outcome.answer;

          if (error || !qrData) {
            flashFrame("error");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);

            // Unclaimed QR codes carry the structured `reason` discriminator
            // (never branch on the message text — it is not the contract).
            // Plain not-found / wrong-org failures carry no reason and MUST
            // keep the generic error below: claiming is not an option there.
            // `satisfies` ties the literal to the wire contract type, so a
            // typo (or a server-side rename) fails to compile.
            const unclaimedQrId =
              errorDetails?.reason ===
              ("unclaimed" satisfies QrResolveFailureReason)
                ? errorDetails.qrId ?? qrId
                : null;

            if (unclaimedQrId && canManageQrCodes) {
              // Holds `qr:update`: native takeover of the web claim flow. The two
              // actions claim at DIFFERENT points, deliberately: "Create New
              // Asset" claims up front (the create form needs an owned code),
              // while "Link Existing Asset" does not claim at all here — the
              // link endpoint claims inline, so abandoning the picker leaves
              // the label unclaimed for anyone. See each action below.
              setScanResult({
                type: "not_found",
                title: "Unclaimed Code",
                message:
                  "This QR code isn't claimed yet. Claim it into this workspace by creating a new asset or linking an existing one.",
                action: {
                  label: "Create New Asset",
                  icon: "add-circle-outline",
                  onPress: () => {
                    void claimQrAndProceed(unclaimedQrId);
                  },
                },
                secondaryAction: {
                  label: "Link Existing Asset",
                  icon: "link-outline",
                  // No claim step: the link-asset endpoint delegates to
                  // relinkAssetQrCode, which claims an unclaimed code inline
                  // as part of the link. Navigating directly also means an
                  // abandoned picker leaves the label unclaimed for anyone.
                  onPress: () => {
                    dismissResult();
                    pushIntoTab("/(tabs)/assets", {
                      pathname: "/(tabs)/assets/link-qr",
                      params: { qrId: unclaimedQrId },
                    });
                  },
                },
              });
            } else if (unclaimedQrId) {
              // Without `qr:update`, their role may not claim, so they keep
              // the web bridge, in the in-app browser via openQrWebPage, never
              // Linking.openURL (claimed App Link).
              setScanResult({
                type: "not_found",
                title: "No Asset Linked",
                message:
                  "This QR code is not linked to any asset. Open the web app to link it.",
                action: {
                  label: "Link in Browser",
                  icon: "open-outline",
                  onPress: () => {
                    openQrWebPage(
                      `${getApiBaseUrl()}/qr/${unclaimedQrId}`,
                      unclaimedQrId
                    );
                    dismissResult();
                  },
                },
              });
            } else if (isWorkspaceInactiveRefusal(errorDetails)) {
              const inactive = workspaceInactiveScanResult(error);
              announce(inactive.announcement);
              setScanResult({
                type: "error",
                title: inactive.title,
                message: inactive.message,
              });
            } else {
              setScanResult({
                type: "error",
                title: "Lookup Failed",
                message: error || "Could not look up this QR code.",
              });
            }
            finalizeScan();
            return;
          }

          codeId = outcome.lookupId;
          codeOrgId = qrData.qr?.organizationId ?? null;
          asset = qrData.qr?.asset ?? null;
          kit = qrData.qr?.kit ?? null;
          kitId = qrData.qr?.kitId ?? null;
        } else {
          // ── Barcode path ──
          const {
            data: barcodeData,
            error: barcodeError,
            errorDetails: barcodeErrorDetails,
          } = outcome.answer;

          if (barcodeError || !barcodeData) {
            flashFrame("error");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
            // The code was found, in a workspace of the person's that is
            // inactive: say so, rather than that it is unknown.
            if (isWorkspaceInactiveRefusal(barcodeErrorDetails)) {
              const inactive = workspaceInactiveScanResult(barcodeError);
              announce(inactive.announcement);
              setScanResult({
                type: "error",
                title: inactive.title,
                message: inactive.message,
              });
            } else {
              announce("Code not recognized");
              setScanResult({
                type: "not_found",
                title: "Code Not Recognized",
                message:
                  barcodeError || "This code was not found in your workspace.",
              });
            }
            finalizeScan();
            return;
          }

          codeId = barcodeData.barcode.id;
          codeOrgId = barcodeData.barcode.organizationId;
          asset = barcodeData.barcode.asset;
          kit = barcodeData.barcode.kit ?? null;
          kitId = barcodeData.barcode.kitId ?? null;
        }

        // ── Shared processing (QR and barcode paths converge here) ──

        // Cross-org check. The resolver only returns a payload for codes in
        // workspaces the user belongs to (foreign codes 403 server-side), so
        // the owning workspace is in `organizations` and the card can offer
        // the jump instead of describing it.
        if (currentOrg && codeOrgId && codeOrgId !== currentOrg.id) {
          const ownerOrg = organizations.find((org) => org.id === codeOrgId);
          const itemName = asset?.title ?? kit?.name ?? null;
          const targetHref = asset
            ? (`/(tabs)/assets/${asset.id}` as const)
            : kit
            ? (`/(tabs)/assets/kits/${kit.id}` as const)
            : null;
          // Paired in one object so the "can we offer the jump?" test and the
          // values the jump needs cannot drift apart — and so both narrow.
          const jump =
            ownerOrg && targetHref ? { org: ownerOrg, href: targetHref } : null;
          // Amber, not red: a code that lives in another of the user's own
          // workspaces is a routine hit with a one-tap resolution below, not a
          // failed scan. Red is reserved for scans that cannot go anywhere.
          // Where the jump is NOT on offer — an unknown workspace, or a code
          // with nothing to open — there is no next step, so it stays red.
          flashFrame(jump ? "advisory" : "error");
          Haptics.notificationAsync(
            jump
              ? Haptics.NotificationFeedbackType.Warning
              : Haptics.NotificationFeedbackType.Error
          );
          setScanResult({
            // Same `jump` test as the frame and the haptic above, so the card
            // cannot say "failure" while the frame says "here is the fix".
            type: jump ? "advisory" : "error",
            title: itemName ?? "Different Workspace",
            message: ownerOrg
              ? `This ${asset ? "asset" : kit ? "kit" : "code"} lives in ${
                  ownerOrg.name
                }.`
              : "This code belongs to a different workspace.",
            action: jump
              ? {
                  label: "Switch & view",
                  icon: "swap-horizontal",
                  onPress: () => {
                    setCurrentOrg(jump.org);
                    setScanResult(null);
                    // Anchored nav so "back" lands on the list, not the
                    // scanner (see pushIntoTab).
                    pushIntoTab("/(tabs)/assets", jump.href);
                  },
                }
              : undefined,
          });
          finalizeScan();
          return;
        }

        // ── KIT-LINKED code (full kit object resolved) ──
        if (!asset && kit) {
          // BOOKING CHECK-IN: a kit QR expands to the kit's member assets
          // that are in THIS booking and not yet checked in — mirroring the
          // web partial-check-in drawer (kits are never checked in as a
          // unit; partially-in-booking kits are allowed).
          if (isBookingMode && !isBookingAddMode) {
            if (!bookingCtx) {
              // Context fetch still in flight (sub-second) — ask for a rescan
              // rather than guessing membership.
              fetchBookingCtx(); // self-heal if the initial fetch failed
              flashFrame("error");
              Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Warning
              );
              setScanResult({
                type: "error",
                title: "Booking Still Loading",
                message: "One moment — scan the kit again.",
              });
              finalizeScan();
              return;
            }

            // BOOKING CHECK-OUT: a kit contributes the members of it that are
            // on this booking and still takeable; the kit itself is never a
            // list row (web parity).
            if (isBookingCheckoutMode) {
              // An out-of-service refusal reads the booking once more, as a
              // single asset's does.
              const { eligible, reason } = await eligibleKitMembersAfterReread(
                {
                  id: kit.id,
                  name: kit.name,
                  assets: kit.assets,
                  outOfServiceAssets: kit.outOfServiceAssets,
                },
                { ...bookingCtx, canPutBack: canManageService },
                new Set(bookingCheckinItems.map((item) => item.targetId)),
                rereadCheckoutCtx
              );
              if (isStaleScan()) {
                finalizeScan();
                return;
              }

              listedLabels.remember(data, [
                ...eligible.map((a) => a.id),
                ...listedMemberIds(kit.id),
              ]);

              if (reason) {
                flashFrame("error");
                Haptics.notificationAsync(
                  Haptics.NotificationFeedbackType.Warning
                );
                setScanResult({ type: "error", ...reason });
                finalizeScan();
                return;
              }

              const kitMemberItems: ScannedItem[] = eligible.map((a) => ({
                type: "asset",
                qrId: `${codeId}:${a.id}`,
                targetId: a.id,
                title: a.title,
                status: a.status,
                mainImage: a.mainImage,
                category: a.category?.name ?? null,
                kitId: a.kitId,
              }));

              setBookingCheckinItems((prev) => [...kitMemberItems, ...prev]);
              flashFrame("success");
              Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Success
              );
              playScanSound();
              setScanResult({
                type: "success",
                title: kit.name,
                message: `Added ${eligible.length} kit asset${
                  eligible.length === 1 ? "" : "s"
                } (${bookingCheckinItems.length + eligible.length} items)`,
              });

              clearResultAfter(1200);
              finalizeScan();
              return;
            }

            const members = bookingCtx.bookedAssets.filter(
              (a) => a.kitId === kit!.id
            );
            if (members.length === 0) {
              flashFrame("error");
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
              setScanResult({
                type: "error",
                title: "Not in This Booking",
                message: `None of "${kit.name}"'s assets are part of this booking.`,
              });
              finalizeScan();
              return;
            }

            // Only assets currently checked out for this booking are eligible
            // to check in — mirror the single-asset gate (line ~933). A kit
            // member that was never checked out (e.g. skipped during a
            // progressive check-out) would otherwise be submitted and
            // 400-rejected by partialCheckinBooking's progressive-checkout
            // guard, failing the entire batch including its checked-out peers.
            const checkedOutMembers = members.filter(
              (a) => a.status === "CHECKED_OUT"
            );
            const eligible = checkedOutMembers.filter(
              (a) =>
                !bookingCtx.checkedInAssetIds.has(a.id) &&
                !bookingCheckinItems.some((item) => item.targetId === a.id)
            );
            listedLabels.remember(data, [
              ...eligible.map((a) => a.id),
              ...listedMemberIds(kit.id),
            ]);
            if (eligible.length === 0) {
              // Distinguish "none are checked out" from "all already covered".
              const reason =
                checkedOutMembers.length === 0
                  ? {
                      title: "Not Checked Out",
                      message: `None of "${kit.name}"'s assets in this booking are checked out.`,
                    }
                  : {
                      title: "Already Covered",
                      message: `All of "${kit.name}"'s checked-out assets are already checked in or scanned.`,
                    };
              flashFrame("error");
              Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Warning
              );
              setScanResult({ type: "error", ...reason });
              finalizeScan();
              return;
            }

            const kitMemberItems: ScannedItem[] = eligible.map((a) => ({
              type: "asset",
              qrId: `${codeId}:${a.id}`,
              targetId: a.id,
              title: a.title,
              status: a.status,
              mainImage: a.mainImage,
              category: a.category?.name ?? null,
              kitId: a.kitId,
            }));

            setBookingCheckinItems((prev) => [...kitMemberItems, ...prev]);
            flashFrame("success");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            playScanSound();
            setScanResult({
              type: "success",
              title: kit.name,
              message: `Added ${eligible.length} kit asset${
                eligible.length === 1 ? "" : "s"
              } (${bookingCheckinItems.length + eligible.length} items)`,
            });

            clearResultAfter(1200);
            finalizeScan();
            return;
          }

          // BOOKING-ADD mode: dedupe by kit id, add to the booking list
          if (isBookingAddMode) {
            // Fulfil matches scans against the booking's model lines, and
            // kits have no model line — a kit scan can never fulfil
            // anything, so saying so beats a green card that goes nowhere.
            if (isBookingFulfilMode) {
              flashFrame("error");
              Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Warning
              );
              setScanResult({
                type: "error",
                title: kit.name,
                message:
                  "Kits aren't matched when fulfilling reservations. Scan the kit's individual assets.",
              });
              finalizeScan();
              return;
            }
            listedLabels.remember(data, [kit.id]);
            const existingKit = bookingCheckinItems.find(
              (item) => item.type === "kit" && item.targetId === kit!.id
            );
            if (existingKit) {
              answerListed([existingKit]);
              return;
            }

            const kitItem: ScannedItem = {
              type: "kit",
              qrId: codeId,
              targetId: kit.id,
              title: kit.name,
              status: kit.status,
              mainImage: kit.image,
              category: null,
              kitId: null,
              ...kitBlockerFacts(kit),
            };

            setBookingCheckinItems((prev) => [kitItem, ...prev]);
            flashFrame("success");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            playScanSound();
            setScanResult({
              type: "success",
              title: kit.name,
              message: `Added to list (${
                bookingCheckinItems.length + 1
              } items)`,
            });

            clearResultAfter(1200);
            finalizeScan();
            return;
          }

          if (action === "view") {
            flashFrame("success");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            playScanSound();
            announce("Kit scanned successfully");
            setScanResult({
              type: "success",
              title: kit.name,
              message: `Kit • ${kit._count.assets} asset${
                kit._count.assets === 1 ? "" : "s"
              }`,
            });

            openAfterCard(`/(tabs)/assets/kits/${kit.id}`);
            return;
          }

          // BATCH mode: dedupe by kit id, then add to the list
          if (
            scannedItems.some(
              (item) => item.type === "kit" && item.targetId === kit!.id
            )
          ) {
            flashFrame("duplicate");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
            setScanResult({
              type: "duplicate",
              title: "Already Scanned",
              message: "This kit is already in your scan list.",
            });
            finalizeScan();
            return;
          }

          const newKitItem: ScannedItem = {
            type: "kit",
            qrId: codeId,
            targetId: kit.id,
            title: kit.name,
            status: kit.status,
            mainImage: kit.image,
            category: null,
            kitId: null,
            ...kitBlockerFacts(kit),
          };

          setScannedItems((prev) => [newKitItem, ...prev]);
          flashFrame("success");
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          playScanSound();
          setScanResult({
            type: "success",
            title: kit.name,
            message: `Added to list (${scannedItems.length + 1} items)`,
          });

          clearResultAfter(1200);
          finalizeScan();
          return;
        }

        if (!asset) {
          flashFrame("error");
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);

          // For Shelf QR codes, offer a path forward for the unlinked code:
          // - If claimed to current org → in-app asset creation and/or
          //   linking an existing asset (`qr:update`), with no claim step
          // - Otherwise → bridge to web
          // Barcodes don't have an external link flow, so no action for those
          type UnlinkedQrAction = {
            label: string;
            icon: IoniconName;
            onPress: () => void;
          };
          let unlinkedQrAction: UnlinkedQrAction | undefined;
          let unlinkedQrSecondaryAction: UnlinkedQrAction | undefined;
          let unlinkedQrTertiaryAction: UnlinkedQrAction | undefined;

          const canCreateAsset = userHasPermission({
            roles: currentOrg?.roles,
            workspace: currentOrg,
            entity: "asset",
            action: "create",
          });

          // A QR linked to a kit (kitId set, asset null) must NOT offer in-app
          // "Create Asset". createAsset only attaches a passed QR when both its
          // assetId AND kitId are null; for a kit-linked QR it silently mints a
          // *different* QR and leaves the scanned kit QR untouched, breaking
          // the "this QR will be linked" promise. The card opens the kit's own
          // screen instead, or offers nothing when the lookup did not return
          // the kit (deleted, or not visible to this person).
          const isKitLinked = Boolean(kitId);

          // Claimed to the current org, truly unlinked, and the caller can
          // act on it in-app. Create and qr:update usually travel together,
          // but each action is gated on its own permission.
          const canActOnUnlinked =
            codeOrgId === currentOrg?.id &&
            (canCreateAsset || canManageQrCodes);

          if (qrId && kitId && kit) {
            // The kit is in this workspace (another workspace's code was
            // handled above), and the app has its screen. A kit the lookup
            // could not return (deleted, or not visible to this person)
            // gets no button: its screen would only say "not found".
            const linkedKitId = kitId;
            unlinkedQrAction = {
              label: "View Kit",
              icon: "cube-outline",
              onPress: () => {
                pushIntoTab(
                  "/(tabs)/assets",
                  `/(tabs)/assets/kits/${linkedKitId}`
                );
                dismissResult();
              },
            };
          } else if (qrId && canActOnUnlinked && !isKitLinked) {
            // Already claimed by this org — the claim step is skipped; the
            // create form / link picker attach this exact QR directly.
            const createAction: UnlinkedQrAction | undefined = canCreateAsset
              ? {
                  label: "Create Asset",
                  icon: "add-circle-outline",
                  onPress: () => {
                    pushIntoTab("/(tabs)/assets", {
                      pathname: "/(tabs)/assets/new",
                      params: { qrId },
                    });
                    dismissResult();
                  },
                }
              : undefined;
            const linkAction: UnlinkedQrAction | undefined = canManageQrCodes
              ? {
                  label: "Link Existing Asset",
                  icon: "link-outline",
                  onPress: () => {
                    pushIntoTab("/(tabs)/assets", {
                      pathname: "/(tabs)/assets/link-qr",
                      params: { qrId },
                    });
                    dismissResult();
                  },
                }
              : undefined;
            // The web bridge stays on the card even when the in-app actions
            // are available: linking this QR to a KIT has no native picker
            // yet, so the browser is the only exit for a kit label.
            const bridgeAction: UnlinkedQrAction = {
              label: "Link in Browser",
              icon: "open-outline",
              onPress: () => {
                openQrWebPage(`${getApiBaseUrl()}/qr/${qrId}`, qrId);
                dismissResult();
              },
            };
            const offered = [createAction, linkAction, bridgeAction].filter(
              (a): a is UnlinkedQrAction => a !== undefined
            );
            unlinkedQrAction = offered[0];
            unlinkedQrSecondaryAction = offered[1];
            unlinkedQrTertiaryAction = offered[2];
          } else if (qrId && !isKitLinked) {
            // Unclaimed (for roles without the native claim flow) or claimed
            // by this org while the caller can't act — bridge to web
            unlinkedQrAction = {
              label: "Link in Browser",
              icon: "open-outline",
              onPress: () => {
                openQrWebPage(`${getApiBaseUrl()}/qr/${qrId}`, qrId);
                dismissResult();
              },
            };
          }

          setScanResult({
            type: "not_found",
            title: isKitLinked ? "Linked to a Kit" : "No Asset Linked",
            message: qrId
              ? isKitLinked
                ? "This QR code is linked to a kit, not an asset."
                : canActOnUnlinked
                ? "This QR code is not linked to any asset. Create a new asset, link an existing one, or link it to a kit in the browser."
                : "This QR code is not linked to any asset. Open the web app to link it."
              : "This code exists but is not linked to any asset.",
            action: unlinkedQrAction,
            secondaryAction: unlinkedQrSecondaryAction,
            tertiaryAction: unlinkedQrTertiaryAction,
          });
          finalizeScan();
          return;
        }

        // ── BOOKING modes (check-in / scan-to-add) ──
        if (isBookingMode) {
          listedLabels.remember(data, [asset.id]);
          // Check duplicate
          const existingItem = bookingCheckinItems.find(
            (item) => item.targetId === asset.id
          );
          if (existingItem) {
            answerListed([existingItem]);
            return;
          }

          const newItem: ScannedItem = {
            type: "asset",
            qrId: codeId,
            targetId: asset.id,
            title: asset.title,
            status: asset.status,
            mainImage: asset.mainImage,
            category: asset.category?.name || null,
            kitId: asset.kitId ?? null,
            availableToBook: asset.availableToBook,
            ...assetBlockerFacts(asset),
            assetModelId: asset.assetModelId ?? null,
            assetType: asset.type,
            unitOfMeasure: asset.unitOfMeasure ?? null,
          };

          // ADD mode: no scan-time eligibility gate — the blockers handle
          // ineligible items with one-tap fixes (web parity).
          if (isBookingAddMode) {
            // Quantity-tracked: ask how many, capped at what this booking's
            // window still has free (web parity: the scan drawer's per-row
            // quantity input, capped at `pickerMeta.maxAllowed`). The row joins
            // the list only when the sheet is confirmed. An archived or
            // out-of-service one skips the sheet and joins flagged.
            if (
              isBookingQuantityMode &&
              newItem.assetType === "QUANTITY_TRACKED" &&
              !newItem.archived &&
              !newItem.outOfService
            ) {
              finalizeScan();
              void promptQuantityForScan(
                newItem,
                asset.quantity ?? null,
                source === "hardware"
              );
              return;
            }
            setBookingCheckinItems((prev) => [newItem, ...prev]);
            // An archived or out-of-service asset joins the list flagged, so
            // the card says so now rather than "added" and leaving the blocker
            // to explain. Archived wins, as on the badge.
            if (newItem.archived || newItem.outOfService) {
              const listAction = isBookingFulfilMode
                ? "booking_fulfil"
                : "booking_add";
              flashFrame("error");
              Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Warning
              );
              setScanResult({
                type: "error",
                title: asset.title,
                message: newItem.archived
                  ? archivedScanNote(listAction)
                  : outOfServiceScanNote(listAction),
              });
              clearResultAfter(1800);
              finalizeScan();
              return;
            }
            flashFrame("success");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            playScanSound();
            setScanResult({
              type: "success",
              title: asset.title,
              message: `Added to list (${
                bookingCheckinItems.length + 1
              } items)`,
            });

            clearResultAfter(1200);
            finalizeScan();
            return;
          }

          // CHECK-IN mode scan-time gates (web parity — the web drawer
          // surfaces these as blockers; mobile rejects at scan time for
          // instant feedback). Membership can't be judged before the
          // booking context arrives, so scans during that window are
          // rejected with a retry prompt — falling through to the status
          // gate would accept assets from OTHER bookings (they are
          // CHECKED_OUT too). The e2e caught exactly that race.
          if (!bookingCtx) {
            fetchBookingCtx(); // self-heal if the initial fetch failed
            flashFrame("error");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
            setScanResult({
              type: "error",
              title: "Booking Still Loading",
              message: "One moment — scan again.",
            });
            finalizeScan();
            return;
          }

          // CHECK-OUT mode has its own gates: the booking's own row carries
          // the quantity counts a scanned QR does not, so eligibility is
          // decided there rather than on the asset's global status alone.
          if (isBookingCheckoutMode) {
            // An out-of-service refusal (the asset or a kit sibling) reads the
            // booking once more: it may be back in service since it loaded.
            const checked = await checkoutBlockerAfterReread(
              asset,
              { ...bookingCtx, canPutBack: canManageService },
              rereadCheckoutCtx
            );
            // The reread may have outlived its workspace.
            if (isStaleScan()) {
              finalizeScan();
              return;
            }
            const blocker = checked.blocker;
            if (blocker) {
              flashFrame("error");
              Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Warning
              );
              setScanResult({ type: "error", ...blocker });
              finalizeScan();
              return;
            }

            const row = checked.ctx.bookedAssets.find((a) => a.id === asset.id);
            // Submitting a bare id takes every remaining unit, so name the
            // count that implies.
            const unitSuffix =
              row?.type === "QUANTITY_TRACKED" &&
              typeof row.remainingToCheckOut === "number"
                ? ` — all ${row.remainingToCheckOut} ${
                    row.unitOfMeasure ?? "units"
                  }`
                : "";

            setBookingCheckinItems((prev) => [newItem, ...prev]);
            flashFrame("success");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            playScanSound();
            setScanResult({
              type: "success",
              title: asset.title,
              message: `Added to check-out (${
                bookingCheckinItems.length + 1
              } items)${unitSuffix}`,
            });

            clearResultAfter(1200);
            finalizeScan();
            return;
          }

          if (!bookingCtx.bookedAssetIds.has(asset.id)) {
            flashFrame("error");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
            setScanResult({
              type: "error",
              title: "Not in This Booking",
              message: `"${asset.title}" is not part of this booking.`,
            });
            finalizeScan();
            return;
          }

          if (bookingCtx.checkedInAssetIds.has(asset.id)) {
            flashFrame("error");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
            setScanResult({
              type: "error",
              title: "Already Checked In",
              message: `"${asset.title}" has already been checked in for this booking.`,
            });
            finalizeScan();
            return;
          }

          if (asset.status !== "CHECKED_OUT") {
            flashFrame("error");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
            setScanResult({
              type: "error",
              title: "Not Checked Out",
              message: `"${asset.title}" is ${assetStateWords(asset)
                .join(", ")
                .toLowerCase()}, not checked out.`,
            });
            finalizeScan();
            return;
          }

          setBookingCheckinItems((prev) => [newItem, ...prev]);
          flashFrame("success");
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          playScanSound();
          setScanResult({
            type: "success",
            title: asset.title,
            message: `Added to check-in (${
              bookingCheckinItems.length + 1
            } items)`,
          });

          clearResultAfter(1200);
          finalizeScan();
          return;
        }

        // ── VIEW mode: navigate to detail ──
        if (action === "view") {
          // The state in the words of the screen it opens 950ms later, from
          // the shared display rule: "Archived", "Out of service", or the
          // status with "Out of service" beside it. A local spelling would
          // flash one word here and another there.
          const statusLabel = assetStateWords(asset).join(" \u2022 ");

          flashFrame("success");
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          playScanSound();
          announce("Code scanned successfully");
          setScanResult({
            type: "success",
            title: asset.title,
            message: `${asset.category?.name || "Asset"} \u2022 ${statusLabel}`,
          });

          openAfterCard(`/(tabs)/assets/${asset.id}`);
          return;
        }

        // ── BATCH mode: add to list ──
        if (
          scannedItems.some(
            (item) => item.type === "asset" && item.targetId === asset!.id
          )
        ) {
          flashFrame("duplicate");
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          setScanResult({
            type: "duplicate",
            title: "Already Scanned",
            message: "This asset is already in your scan list.",
          });
          finalizeScan();
          return;
        }

        // In the custody modes a quantity-tracked row moves a number of units,
        // so it carries what it can move. Assign reads the free count from the
        // asset detail (the asset screen's own cap); release reads the holders
        // the resolve already sent.
        let quantityFacts: ScanQuantityFacts | undefined;
        const custodyMode = custodyModeOf(action);
        if (custodyMode && asset.type === "QUANTITY_TRACKED") {
          let detail = null;
          if (custodyMode === "assign_custody" && currentOrg) {
            const { data: detailData } = await api.asset(
              asset.id,
              currentOrg.id
            );
            if (isStaleScan()) {
              finalizeScan();
              return;
            }
            detail = detailData?.asset ?? null;
          }
          quantityFacts = buildQuantityFacts({ scanned: asset, detail });
        }

        const newItem: ScannedItem = {
          type: "asset",
          qrId: codeId,
          targetId: asset.id,
          title: asset.title,
          status: asset.status,
          mainImage: asset.mainImage,
          category: asset.category?.name || null,
          kitId: asset.kitId ?? null,
          ...assetBlockerFacts(asset),
          assetType: asset.type,
          quantityFacts,
        };

        setScannedItems((prev) => [newItem, ...prev]);
        // An archived asset joins the list flagged by its blocker, and so does
        // an out-of-service one when assigning custody (release and moves
        // take it); the card says why at once instead of "added".
        const refusedOutOfService =
          action === "assign_custody" && newItem.outOfService;
        if (
          (newItem.archived || refusedOutOfService) &&
          isBatchAction(action)
        ) {
          flashFrame("error");
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          setScanResult({
            type: "error",
            title: asset.title,
            message: newItem.archived
              ? archivedScanNote(action as BatchScanAction)
              : outOfServiceScanNote(action as OutOfServiceScanAction),
          });
          clearResultAfter(1800);
          finalizeScan();
          return;
        }
        flashFrame("success");
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        playScanSound();
        setScanResult({
          type: "success",
          title: asset.title,
          message: `Added to list (${scannedItems.length + 1} items)`,
        });

        clearResultAfter(1200);

        finalizeScan();
      } catch (err) {
        if (__DEV__) console.error("[Scanner] Error:", err);
        flashFrame("error");
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        setScanResult({
          type: "error",
          title: "Error",
          message: "Something went wrong while scanning.",
        });
        finalizeScan();
      }
    },
    // why: finalizeScan, openAfterCard, isProcessingRef, lastScanRef,
    // setIsProcessing and setScanResult are stable across renders (refs and setState identities) or
    // would cause render storms if listed; intentionally excluded. setCurrentOrg is
    // likewise stable (a useCallback with no deps in OrgProvider). `organizations`
    // IS listed: refreshing the org list hands over a new array without changing
    // currentOrg, and a callback holding the old one cannot find the workspace a
    // freshly-joined code belongs to — the cross-workspace card would then lose its
    // Switch & view action.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      router,
      action,
      currentOrg,
      organizations,
      canManageQrCodes,
      canManageService,
      claimQrAndProceed,
      scannedItems,
      isBookingMode,
      bookingCheckinItems,
      bookingCtx,
      fetchBookingCtx,
      flashFrame,
      resetInactivityTimer,
    ]
  );

  /**
   * The camera's frame callback. A View-mode result card holds the camera
   * until it is dismissed, so frames are dropped while one is up, and while
   * the check-out source sheet is open; a running lookup is already refused
   * by the handler's processing lock.
   */
  const handleCameraScan = useCameraScanHandler(
    handleBarCodeScanned,
    Boolean(scanResult && action === "view" && !isBookingMode) ||
      sourcePrompt !== null
  );

  /**
   * How many units sheets for scanned quantity assets are being prepared: the
   * scan has released the processing lock, but its sheet is not open yet. A
   * count, because two camera scans can each start one.
   */
  const qtyPromptLookupsRef = useRef(0);
  /**
   * True from a scan's setQtyPrompt until that render commits: the lookup
   * counter and the processing lock are already released then, but the
   * screen does not yet know a sheet is opening.
   */
  const qtyPromptOpeningRef = useRef(false);
  /** True while a scanned quantity asset's units sheet is on screen. */
  const qtyPromptShownRef = useRef(false);
  useLayoutEffect(() => {
    qtyPromptOpeningRef.current = false;
    qtyPromptShownRef.current = qtyPrompt !== null;
  }, [qtyPrompt]);

  /**
   * True while a batch or booking request is being sent: a scan added now
   * would not be in the request, so hardware scans wait for it to finish.
   */
  const sendingRef = useRef(false);
  // A layout effect: it runs in the commit that starts the send, before any
  // timer, so a waiting scanner code cannot start in between.
  useLayoutEffect(() => {
    sendingRef.current = isSubmitting || isBookingSubmitting;
  }, [isSubmitting, isBookingSubmitting]);

  /**
   * True while a check-in or check-out has no booking on screen to judge a
   * scan against. A layout effect: it turns false in the commit that hands
   * the queue the scan handler with that booking.
   */
  const bookingMissingRef = useRef(false);
  useLayoutEffect(() => {
    bookingMissingRef.current =
      isBookingMode && !isBookingAddMode && bookingCtx === null;
  }, [isBookingMode, isBookingAddMode, bookingCtx]);

  /**
   * True just after a scan was refused (an item already in the list too), so
   * its card can be read.
   */
  const refusalShown = useRefusalHold(
    scanResult && scanResult.type !== "success" ? scanResult : null
  );

  /** Whether a hardware scan may start now (see useHardwareScanQueue). */
  const canTakeHardwareScan = useCallback(
    () =>
      bookingScannerCanTakeScan({
        processing: isProcessingRef.current,
        qtyLookups: qtyPromptLookupsRef.current,
        qtyPromptOpening: qtyPromptOpeningRef.current,
        ackPending: ackPendingRef.current !== null,
        sending: sendingRef.current,
        refreshPending: bookingRefreshPendingRef.current,
        bookingLoading: bookingMissingRef.current && bookingLoad.onItsWay(),
        refusalShown: refusalShown(),
      }),
    [isProcessingRef, bookingLoad, refusalShown]
  );

  /** A hardware scan goes through the same handler as the camera. */
  const handleHardwareScan = useCallback(
    (code: string) => handleBarCodeScanned({ data: code, source: "hardware" }),
    [handleBarCodeScanned]
  );

  /** A scanner label that did not arrive whole: the operator scans it again. */
  const showCutScan = useCallback(() => {
    flashFrame("error");
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    announce(`${CUT_SCAN.title}. ${CUT_SCAN.message}`);
    setScanResult({ type: "error", ...CUT_SCAN });
    clearResultAfter(1800);
  }, [flashFrame, setScanResult, clearResultAfter]);

  /**
   * The screen catches hardware scans while nothing else is asking for input.
   * The units sheets catch them themselves while open; pickers and the
   * check-out source sheet are typed in or tapped, so scans wait. The "Enter
   * code" field counts only while it is on screen: a result card hides it.
   */
  const hardwareScanActive = bookingScannerCatcherActive({
    isFocused,
    manualEntryShown: devScanVisible && !scanResult,
    showCustodyPicker,
    showLocationPicker,
    qtyPromptOpen: qtyPrompt !== null,
    // Only while its row is still listed: a row that leaves the list (a
    // workspace switch, a save) hides the sheet without closing it.
    quantityEditOpen: editedRowListed(quantityEditQrId, scannedItems),
    sourcePromptOpen: sourcePrompt !== null,
  });

  // A row that leaves the list (a save, a removal) hides its units sheet
  // without closing it: the sheet is closed for good then, so scanning that
  // code again later starts a new row instead of reopening the old sheet.
  useEffect(() => {
    // Setting null when no sheet is open changes nothing.
    if (!editedRowListed(quantityEditQrId, scannedItems)) {
      setQuantityEditQrId(null);
    }
  }, [quantityEditQrId, scannedItems]);

  /** Workspace and action: a code typed in one never runs in another. */
  const hardwareScanScope = `${currentOrg?.id ?? ""}:${action}`;

  const sameCodeMemory = useMemo(
    () => ({ lastScanRef, cancel: cancelCooldown }),
    [lastScanRef, cancelCooldown]
  );
  const hardwareScans = useHardwareScanQueue({
    active: hardwareScanActive,
    screenFocused: isFocused,
    canScan: canTakeHardwareScan,
    onScan: handleHardwareScan,
    onCutScan: showCutScan,
    scope: hardwareScanScope,
    sameCode: sameCodeMemory,
  });

  /** Touches on the screen, so the hidden field tells them from Tab or D-pad. */
  const [hardwareTouches] = useState(createTouchSignal);

  /** The booking list as last committed, for the confirm-time check. */
  const bookingItemsRef = useRef(bookingCheckinItems);
  useLayoutEffect(() => {
    bookingItemsRef.current = bookingCheckinItems;
  }, [bookingCheckinItems]);

  /**
   * Refuses a booking submit while a scan is still being looked up, its units
   * sheet is open or a scanner code is waiting, and at confirm time when the
   * list changed after the submit was tapped. The request is built from the
   * list the confirm named; a row added behind the dialog would be left out,
   * and the success OK clears the list, so that row would be dropped unsent. Checked when the
   * drawer's submit is tapped (no `shown`) and again when it is confirmed.
   *
   * @param shown - The list the confirm dialog was built from.
   * @returns True when the submit must not start.
   */
  const refuseWhileScanning = (shown?: readonly ScannedItem[]) => {
    // Waiting codes stay held while "Enter code" is open: close it, or the
    // submit would be refused until the operator did.
    if (hardwareScans.backlog() > 0) setDevScanVisible(false);
    const refusal = bookingSubmitRefusal({
      refreshPending: bookingRefreshPendingRef.current,
      processing: isProcessingRef.current,
      qtyLookups: qtyPromptLookupsRef.current,
      unitsSheetOpen: qtyPromptOpeningRef.current || qtyPromptShownRef.current,
      backlog: hardwareScans.backlog(),
      listChanged:
        shown !== undefined &&
        submitListChanged(shown, bookingItemsRef.current),
    });
    if (refusal === null) return false;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    const { title, message } = submitRefusalAlert(refusal);
    Alert.alert(title, message);
    return true;
  };

  // leaveAfterSubmit (above) reads the queue through this ref: the queue is
  // created after it.
  useEffect(() => {
    hardwareQueueRef.current = hardwareScans;
  }, [hardwareScans]);

  // A post-send refresh is applied once this commit has the new booking (and
  // the queue's scan handler with it): codes waiting for it may run now.
  useEffect(() => {
    if (!postSendBookingAppliedRef.current) return;
    postSendBookingAppliedRef.current = false;
    bookingRefreshPendingRef.current = false;
  }, [bookingCtx]);

  // ── Batch Actions ──────────────────────────────────

  const removeItem = (qrId: string) => {
    setScannedItems((prev) => prev.filter((i) => i.qrId !== qrId));
  };

  const clearAll = () => {
    setScannedItems([]);
    lastScanRef.current = "";
  };

  /** Split the scan list into asset and kit id arrays for the fan-out calls. */
  const splitScannedIds = () => ({
    assetIds: scannedItems
      .filter((i) => i.type === "asset")
      .map((i) => i.targetId),
    kitIds: scannedItems.filter((i) => i.type === "kit").map((i) => i.targetId),
  });

  /** Human label for the current batch: `"Tripod"` / `3 assets and 2 kits`. */
  const batchLabel = () => {
    if (scannedItems.length === 1) return `"${scannedItems[0].title}"`;
    const assetCount = scannedItems.filter((i) => i.type === "asset").length;
    const kitCount = scannedItems.length - assetCount;
    const parts: string[] = [];
    if (assetCount > 0)
      parts.push(`${assetCount} asset${assetCount > 1 ? "s" : ""}`);
    if (kitCount > 0) parts.push(`${kitCount} kit${kitCount > 1 ? "s" : ""}`);
    return parts.join(" and ");
  };

  const handleBatchSubmit = () => {
    // The drawer disables submit while blockers exist; this guard is
    // belt-and-braces so a clean list is an invariant of every perform* call.
    if (scannedItems.length === 0 || blockers.length > 0) return;

    if (action === "assign_custody") {
      if (takesCustodyForSelfOnly) {
        // Self-only custody: no picker; resolve own team-member record and assign.
        void assignCustodyToSelf();
      } else {
        setShowCustodyPicker(true);
      }
    } else if (action === "release_custody") {
      // Blockers guarantee every whole asset and kit here is in custody, and
      // every quantity row has exactly one holder with units to give back.
      const plan = planCustodySubmit("release_custody", scannedItems);
      const audience: CustodyAudience = {
        isSelfService: takesCustodyForSelfOnly,
      };
      const confirm = describeCustodyConfirm("release_custody", plan, audience);
      Alert.alert(confirm.title, confirm.message, [
        { text: "Cancel", style: "cancel" },
        {
          text: confirm.confirmLabel,
          style: "destructive",
          onPress: () =>
            void runCustodySubmit("release_custody", plan, audience),
        },
      ]);
    } else if (action === "update_location") {
      setShowLocationPicker(true);
    }
  };

  /**
   * Self-only custody assignment: the mobile team-members endpoint returns
   * only the caller's own record when their custody scope is self, so resolve
   * it and go straight to the confirm dialog, with no picker.
   */
  const assignCustodyToSelf = async () => {
    if (!currentOrg) return;
    setIsSubmitting(true);
    const { member, error } = await resolveSelfTeamMember(currentOrg.id);
    setIsSubmitting(false);
    if (!member) {
      Alert.alert("Error", error ?? "Something went wrong.");
      return;
    }
    performBulkAssign(member);
  };

  const performBulkAssign = (member: TeamMember) => {
    setShowCustodyPicker(false);
    if (!currentOrg) return;

    const displayName = member.user
      ? [member.user.firstName, member.user.lastName]
          .filter(Boolean)
          .join(" ") || member.name
      : member.name;

    const plan = planCustodySubmit("assign_custody", scannedItems);
    const audience: CustodyAudience = {
      custodianName: displayName,
      isSelfService: takesCustodyForSelfOnly,
    };
    const confirm = describeCustodyConfirm("assign_custody", plan, audience);
    Alert.alert(confirm.title, confirm.message, [
      { text: "Cancel", style: "cancel" },
      {
        text: confirm.confirmLabel,
        onPress: () =>
          void runCustodySubmit("assign_custody", plan, audience, member.id),
      },
    ]);
  };

  /**
   * Sends a custody submit and reports it.
   *
   * One asset request carries the whole assets and the quantity rows (their
   * units in `quantities`); the server checks every unit count before it
   * writes anything, so it moves all of them or none. Kits go in their own
   * request (web parity). Rows the server accepted leave the list; rows it
   * refused stay, showing its reason, so the operator can fix them and submit
   * again.
   *
   * @param mode - Assign or release.
   * @param plan - The split built when the operator confirmed.
   * @param audience - Who receives the custody, for the wording.
   * @param custodianId - Assign only: the chosen team member.
   */
  const runCustodySubmit = async (
    mode: CustodyScanMode,
    plan: CustodySubmitPlan,
    audience: CustodyAudience,
    custodianId?: string
  ) => {
    if (!currentOrg) return;
    if (mode === "assign_custody" && !custodianId) return;
    const orgId = currentOrg.id;
    const { assetIds, quantities } = bulkAssetRequest(plan);
    const kitIds = plan.kits.map((row) => row.targetId);

    setIsSubmitting(true);
    const [assetResult, kitResult] = await Promise.all([
      assetIds.length === 0
        ? Promise.resolve({ data: null, error: null })
        : mode === "assign_custody"
        ? api.bulkAssignCustody(orgId, assetIds, custodianId!, quantities)
        : api.bulkReleaseCustody(orgId, assetIds, quantities),
      kitIds.length === 0
        ? Promise.resolve({ error: null })
        : mode === "assign_custody"
        ? api.bulkAssignKitCustody(orgId, kitIds, custodianId!)
        : api.bulkReleaseKitCustody(orgId, kitIds),
    ]);
    setIsSubmitting(false);

    // Assets the server refused because they are archived or out of service,
    // and kits refused for an out-of-service member: only these rows are
    // marked, and they now read so and raise their blocker.
    const assetErrorDetails =
      "errorDetails" in assetResult ? assetResult.errorDetails : null;
    const archivedAssetIds = archivedIdsFromError(assetErrorDetails);
    const archivedSet = new Set(archivedAssetIds);
    const outOfServiceAssets = outOfServiceIdsFromError(assetErrorDetails);
    const outOfServiceKits = outOfServiceIdsFromError(
      "errorDetails" in kitResult ? kitResult.errorDetails : null
    );
    const outOfServiceAssetSet = new Set(outOfServiceAssets.assetIds);
    const outOfServiceKitSet = new Set(outOfServiceKits.kitIds);
    // A refusal means those assets or kits changed elsewhere (taken out of
    // service): screens that show them reload on return, including the
    // out-of-service members the kit refusal names.
    for (const assetId of [
      ...outOfServiceAssets.assetIds,
      ...outOfServiceKits.assetIds,
    ]) {
      markAssetChanged(assetId);
    }
    for (const kitId of outOfServiceKitSet) markKitChanged(kitId);

    const summary = summarizeCustodySubmit(
      mode,
      plan,
      {
        assetError: assetResult.error,
        kitError: kitResult.error,
        skippedQuantityTracked: assetResult.data?.skippedQuantityTracked ?? 0,
        refusedQuantities: assetResult.data?.refusedQuantities,
        movedQuantityAssetIds: assetResult.data?.movedQuantityAssetIds,
        archivedAssetIds,
        outOfServiceAssetIds: outOfServiceAssets.assetIds,
        outOfServiceKitIds: outOfServiceKits.kitIds,
      },
      audience
    );

    if (summary.succeededQrIds.length > 0) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      playScanSound();
    } else {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    }
    Alert.alert(summary.title, summary.message);

    // This submit's errors replace the last one's on every row left: a row
    // it did not fault (one only waiting on an archived row) reads clean.
    const succeeded = new Set(summary.succeededQrIds);
    setScannedItems((prev) =>
      prev
        .filter((item) => !succeeded.has(item.qrId))
        .map((item) =>
          flagOutOfServiceRefusal(
            {
              ...item,
              submitError: summary.rowErrors[item.qrId],
              archived:
                item.archived ||
                (item.type === "asset" && archivedSet.has(item.targetId)),
            },
            { assetIds: outOfServiceAssetSet, kitIds: outOfServiceKitSet }
          )
        )
    );
    lastScanRef.current = "";
  };

  /** Stores the operator's quantity for a row and clears its old error. */
  const setRowQuantity = (qrId: string, quantity: number) => {
    setScannedItems((prev) =>
      prev.map((item) =>
        item.qrId === qrId
          ? { ...item, chosenQuantity: quantity, submitError: undefined }
          : item
      )
    );
  };

  const performBulkUpdateLocation = async (location: LocationType) => {
    setShowLocationPicker(false);
    if (!currentOrg) return;

    const moveLabel = batchLabel();
    Alert.alert("Update Location", `Move ${moveLabel} to ${location.name}?`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Move",
        onPress: async () => {
          setIsSubmitting(true);
          // The workspace this save belongs to. A switch while it is in
          // flight clears this screen, so nothing below may then touch it.
          const originOrgId = currentOrg.id;
          const isCurrent = () => activeOrgIdRef.current === originOrgId;
          // What this save sends. Rows scanned while it is in flight are not
          // part of it, and are settled by these ids, never by their type.
          const submitted = splitScannedIds();
          const { assetIds, kitIds } = submitted;
          // Assets first, then kits, as the web scanner does. Each part's
          // answer is kept, so a list that only partly moved keeps exactly
          // the rows that still need moving.
          const saved = await sendLocationParts({
            isCurrent,
            sendAssets:
              assetIds.length > 0
                ? () =>
                    api.bulkUpdateLocation(currentOrg.id, assetIds, location.id)
                : null,
            sendKits:
              kitIds.length > 0
                ? () =>
                    api.bulkUpdateKitLocation(
                      currentOrg.id,
                      kitIds,
                      location.id
                    )
                : null,
          });
          setIsSubmitting(false);
          // The operator left the workspace: its list is gone, and the result
          // belongs to a screen they are no longer on.
          if (!saved || !isCurrent()) return;

          if (saved.error) {
            // An archived refusal names its rows: mark those, so the operator
            // removes them and moves the rest. Rows of a part that did move
            // leave the list, so a retry does not send them again.
            const archivedAssetIds = archivedIdsFromError(
              saved.assetErrorDetails
            );
            setScannedItems((prev) =>
              markArchivedRows(
                rowsLeftAfterLocationSave(prev, submitted, saved.parts),
                archivedAssetIds
              )
            );
            const notice = savedPartNotice(saved.parts);
            Alert.alert(
              "Error",
              notice ? `${saved.error}\n\n${notice}` : saved.error
            );
          } else {
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            playScanSound();
            Alert.alert("Done", `Moved ${moveLabel} to ${location.name}.`);
            // Only what was sent leaves: a row scanned while the save was in
            // flight has not moved and stays for the next one.
            setScannedItems((prev) =>
              rowsLeftAfterLocationSave(prev, submitted, saved.parts)
            );
            lastScanRef.current = "";
          }
        },
      },
    ]);
  };

  // ── Booking Check-in Actions ────────────────────────

  /**
   * Open the quantity sheet for a freshly scanned quantity-tracked asset.
   * The cap comes from the server so the sheet cannot offer units the add
   * call would refuse; the pool size is the fallback for an older server.
   * The number chosen becomes the booking's total for the asset, so an asset
   * the booking already holds opens on what it holds.
   */
  const promptQuantityForScan = async (
    item: ScannedItem,
    poolQuantity: number | null,
    fromHardware: boolean
  ) => {
    if (!currentOrg || !bookingId) return;
    const originOrgId = currentOrg.id;
    qtyPromptLookupsRef.current += 1;
    const { data } = await api
      .bookingAssetAvailability(currentOrg.id, bookingId, [item.targetId])
      .finally(() => {
        qtyPromptLookupsRef.current -= 1;
      });
    // The workspace changed while this was in flight: the asset belongs to
    // the one that was open, so it must not reach the new one's list.
    if (activeOrgIdRef.current !== originOrgId) return;
    const facts = data?.availability?.[0];
    const held = facts?.bookedQuantity ?? undefined;
    const cap = bookingQuantityCap({
      available: facts?.bookable,
      booked: held,
      pool: poolQuantity,
    });
    if (cap <= 0) {
      flashFrame("error");
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      setScanResult({
        type: "error",
        title: item.title,
        message: "No units are free for this booking's dates.",
      });
      return;
    }
    qtyPromptOpeningRef.current = true;
    setQtyPrompt({
      item: { ...item, bookingQuantityMax: cap, bookingQuantityHeld: held },
      max: cap,
      editing: false,
      fromHardware,
    });
  };

  /** Confirm from the quantity sheet: add the row, or change its amount. */
  const handleQtyPromptSubmit = (quantity: number) => {
    if (!qtyPrompt) return;
    const { item, editing } = qtyPrompt;
    setQtyPrompt(null);
    if (editing) {
      setBookingCheckinItems((prev) =>
        prev.map((i) =>
          i.targetId === item.targetId ? { ...i, bookingQuantity: quantity } : i
        )
      );
      return;
    }
    const added: ScannedItem = { ...item, bookingQuantity: quantity };
    setBookingCheckinItems((prev) => [added, ...prev]);
    flashFrame("success");
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    playScanSound();
    setScanResult({
      type: "success",
      title: item.title,
      message: item.bookingQuantityHeld
        ? `Booking will hold ${quantity} ${item.unitOfMeasure || "units"}`
        : `Added ${quantity} ${item.unitOfMeasure || "units"} to list`,
    });
    clearResultAfter(1200);
  };

  /** Drawer chip tap: reopen the sheet for a row already in the list. */
  const editBookingItemQuantity = (targetId: string) => {
    const item = bookingCheckinItems.find((i) => i.targetId === targetId);
    if (item?.assetType !== "QUANTITY_TRACKED") return;
    setQtyPrompt({
      item,
      max: item.bookingQuantityMax ?? item.bookingQuantity ?? 1,
      editing: true,
      fromHardware: false,
    });
  };

  const removeBookingItem = (targetId: string) => {
    setBookingCheckinItems((prev) =>
      prev.filter((i) => i.targetId !== targetId)
    );
  };

  const clearBookingItems = () => {
    setBookingCheckinItems([]);
    lastScanRef.current = "";
  };

  /** Submit the scan-to-add list: assets + kits join the booking. */
  const handleBookingAdd = () => {
    if (refuseWhileScanning()) return;
    if (
      !bookingId ||
      !currentOrg ||
      bookingCheckinItems.length === 0 ||
      // Block submit until the booking context has loaded — until then
      // bookingBlockers is empty (not "no blockers"), so a submit here would
      // bypass the not-bookable / part-of-kit / already-in-booking checks.
      !bookingCtx ||
      bookingBlockers.length > 0
    ) {
      return;
    }

    const assetIds = bookingCheckinItems
      .filter((i) => i.type === "asset")
      .map((i) => i.targetId);
    const kitIds = bookingCheckinItems
      .filter((i) => i.type === "kit")
      .map((i) => i.targetId);
    const count = bookingCheckinItems.length;

    Alert.alert(
      "Add to Booking",
      `Add ${count} item${count === 1 ? "" : "s"} to "${
        bookingName || "this booking"
      }"?`,
      ...untilClosed(confirmOpenRef, [
        { text: "Cancel", style: "cancel" },
        {
          text: "Add",
          onPress: async () => {
            if (refuseWhileScanning(bookingCheckinItems)) return;
            setIsBookingSubmitting(true);
            // Units per quantity-tracked asset; anything absent books one.
            const quantities = Object.fromEntries(
              bookingCheckinItems
                .filter((i) => i.type === "asset" && i.bookingQuantity != null)
                .map((i) => [i.targetId, i.bookingQuantity as number])
            );
            const { data, error, errorDetails } = await api.addScannedToBooking(
              currentOrg.id,
              bookingId,
              assetIds,
              kitIds,
              quantities
            );
            setIsBookingSubmitting(false);

            if (error) {
              // An archived or out-of-service refusal names its rows: mark
              // those (the server's sentence on each out-of-service one), so
              // the operator removes them and adds the rest.
              const archivedAssetIds = archivedIdsFromError(errorDetails);
              const outOfService = outOfServiceIdsFromError(errorDetails);
              setBookingCheckinItems((prev) =>
                markOutOfServiceRows(
                  markArchivedRows(prev, archivedAssetIds),
                  outOfService,
                  error
                )
              );
              // The booking screen behind reloads on return.
              markBookingDirty(bookingId);
              Alert.alert("Error", error);
              return;
            }

            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            playScanSound();
            // A kit is booked with its active members; say how many archived
            // ones stayed out, as the web does, so the count does not look short.
            const leftOutNote = archivedLeftOutNote(
              data?.archivedKitMembersLeftOut
            );
            Alert.alert(
              "Done",
              `Added ${count} item${count === 1 ? "" : "s"} to "${
                bookingName || "the booking"
              }".${leftOutNote ? ` ${leftOutNote}` : ""}`,
              ...untilClosed(ackPendingRef, [
                {
                  text: "OK",
                  onPress: () => {
                    setBookingCheckinItems([]);
                    lastScanRef.current = "";
                    // The dirty flag forces the detail to refetch past its
                    // 60s freshness gate (router params don't reach an
                    // already-mounted screen, so a ?refresh token can't).
                    markBookingDirty(bookingId);
                    leaveAfterSubmit();
                  },
                },
              ])
            );
          },
        },
      ])
    );
  };

  /**
   * Run a check-out send, first asking "Where do the units come from?" when
   * `questions` is non-empty. The answers ride on the send; the sheet stays
   * open until the send succeeds (the send closes it), so a refusal keeps
   * every answer for a retry. A refusal that names rows (archived or out of
   * service) closes it too: the same list would be refused again until those
   * rows are removed. So does a caller that does not send because a scan is
   * pending or the list changed: the operator checks the list and submits
   * again. No other sheet is open here: both callers run from the drawer's
   * submit, through an Alert.
   *
   * @param questions The source questions this check-out reaches.
   * @param send The request, given the sheet's answers when it asked.
   */
  const askSourcesThen = (
    questions: CheckoutSourceQuestion[],
    send: (sourceLocations?: Record<string, string | null>) => unknown
  ) => {
    if (questions.length === 0) {
      void send();
      return;
    }
    setSourcePrompt({
      questions,
      onConfirm: (sourceLocations) => void send(sourceLocations),
    });
  };

  /**
   * Send a confirmed fulfil-and-check-out, report what went out, and return to
   * the booking.
   *
   * @param assetIds Scanned assets: units that assign a reservation, plus extras
   *   that join the booking and go out alongside them.
   * @param kitIds Scanned kits.
   * @param assigned How many of `assetIds` assign a reserved unit, measured
   *   against the reservations as they stood when the operator confirmed. The
   *   rest are extras, and the report names the two separately.
   * @param sourceLocations The source sheet's answers, when it asked.
   */
  const submitBookingFulfil = async (
    assetIds: string[],
    kitIds: string[],
    assigned: number,
    sourceLocations?: Record<string, string | null>
  ) => {
    if (!bookingId || !currentOrg) return;
    if (bookingSubmitLock.current) return;
    if (refuseWhileScanning()) return;
    bookingSubmitLock.current = true;

    setIsBookingSubmitting(true);
    const timeZone = (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      } catch {
        return "UTC";
      }
    })();

    const { data, error, errorDetails } = await api
      .fulfilAndCheckoutBooking(
        currentOrg.id,
        bookingId,
        assetIds,
        kitIds,
        timeZone,
        sourceLocations,
        // Every unit here was scanned.
        BOOKING_METHOD.scanned
      )
      .finally(() => {
        bookingSubmitLock.current = false;
        setIsBookingSubmitting(false);
      });

    if (error) {
      // A refusal after the assignment step leaves the scanned units on the
      // booking. Re-reading the booking lets the add blockers flag them as
      // already in this booking. The source sheet, if open, keeps its answers
      // for any refusal that names no rows.
      fetchBookingCtx();
      // An archived or out-of-service refusal names its rows: mark those, so
      // the operator removes them and checks out the rest.
      const archivedAssetIds = archivedIdsFromError(errorDetails);
      const outOfService = outOfServiceIdsFromError(errorDetails);
      setBookingCheckinItems((prev) =>
        markOutOfServiceRows(
          markArchivedRows(prev, archivedAssetIds),
          outOfService,
          error
        )
      );
      // The source sheet would send the same refused list again: it closes.
      if (
        archivedAssetIds.length > 0 ||
        outOfService.assetIds.length > 0 ||
        outOfService.kitIds.length > 0
      ) {
        setSourcePrompt(null);
      }
      // The booking screen behind may show rows this refusal just described;
      // it reloads on return.
      markBookingDirty(bookingId);
      Alert.alert("Couldn't check out", error);
      return;
    }

    setSourcePrompt(null);

    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    playScanSound();
    // Under the explicit check-out requirement only the scanned units go out,
    // and the server says how many booked assets remain. Asset rows only: a
    // kit row is not a unit the server assigns.
    const message = describeFulfilCheckout({
      assigned,
      extras: Math.max(0, assetIds.length - assigned),
      remaining: data?.remainingCount ?? 0,
      bookingName: bookingName || "",
    });
    Alert.alert(
      "Checked out",
      message,
      ...untilClosed(ackPendingRef, [
        {
          text: "OK",
          onPress: () => {
            setBookingCheckinItems([]);
            lastScanRef.current = "";
            markBookingDirty(bookingId);
            leaveAfterSubmit();
          },
        },
      ])
    );
  };

  /**
   * Submit the fulfil-and-check-out list. The server assigns the scanned units
   * to the booking's outstanding model reservations and checks out either the
   * whole booking or, under the workspace's explicit check-out requirement,
   * only the scanned units. Mirrors the web `fulfil-and-checkout` scanner.
   *
   * Reserved units the scan leaves unassigned never hold the check-out back:
   * they stay open on the booking, to be scanned later or released. The
   * operator confirms that first, against the reservations as they stand now.
   */
  const handleBookingFulfil = async () => {
    if (refuseWhileScanning()) return;
    if (
      !bookingId ||
      !currentOrg ||
      bookingCheckinItems.length === 0 ||
      // Same guard as add: don't submit before the booking context has loaded
      // (blockers are empty until then, which would bypass the eligibility
      // checks) or while any blocker is unresolved.
      !bookingCtx ||
      bookingBlockers.length > 0
    ) {
      return;
    }

    const assetIds = bookingCheckinItems
      .filter((i) => i.type === "asset")
      .map((i) => i.targetId);
    const kitIds = bookingCheckinItems
      .filter((i) => i.type === "kit")
      .map((i) => i.targetId);
    const count = assetIds.length;

    // The one condition on the check-out: something goes out.
    if (
      !canFulfilCheckOut({
        scannedAssetCount: count,
        hasBookedAssetsLeftToCheckOut: hasAssetsLeftToCheckOut(
          bookingCtx.bookedAssets,
          bookingCtx.checkedInAssetIds
        ),
        requireExplicitCheckout: bookingCtx.requireExplicitCheckout,
      })
    ) {
      Alert.alert(
        "Nothing to check out",
        "Scan at least one unit to check out."
      );
      return;
    }

    /**
     * `fulfilMatch` reads the booking context captured when this screen opened,
     * and reservations can be added, raised or assigned by someone else while
     * this operator scans. So the match is re-run against a read taken now: it
     * decides which units the confirm names as staying unassigned, and how many
     * of the scans the report counts as assigned. A failed read falls back to
     * the snapshot, and the response also refreshes what is on screen.
     */
    setIsBookingSubmitting(true);
    const ticket = bookingCtxWrites.begin();
    const { data: fresh } = await api.booking(bookingId, currentOrg.id);
    setIsBookingSubmitting(false);

    let match = fulfilMatch;
    if (fresh) {
      match = matchScansToReservations(
        bookingCheckinItems,
        toOutstandingReservations(fresh.booking.modelRequests)
      );
      applyBookingCtx(fresh, currentOrg.id, ticket);
    }

    // The "From location" questions this check-out reaches, mirroring the web
    // fulfil drawer: every pool on the booking when the whole booking goes
    // out, only the scanned ones when only scanned units leave. Read from the
    // fresh response when it arrived, since `bookingCtx` here is this render's.
    const allQuestions = fresh
      ? fresh.checkoutSourceQuestions ?? []
      : bookingCtx.checkoutSourceQuestions;
    const scannedOnly = fresh
      ? !canOfferQuickCheckout(fresh)
      : bookingCtx.requireExplicitCheckout;
    const questions = scannedOnly
      ? questionsForCheckouts(
          allQuestions,
          assetIds.map((assetId) => ({ assetId }))
        )
      : allQuestions;
    // The list this confirm names: the send refuses if it changed behind
    // the dialog or the source sheet.
    const shown = bookingCheckinItems;
    const send = () => {
      if (refuseWhileScanning(shown)) return;
      askSourcesThen(questions, (sourceLocations) => {
        // Back to the list the operator has to check again.
        if (refuseWhileScanning(shown)) {
          setSourcePrompt(null);
          return;
        }
        void submitBookingFulfil(
          assetIds,
          kitIds,
          match.matched,
          sourceLocations
        );
      });
    };

    const unassignedConfirm = unassignedCheckoutConfirm(match.unassigned);
    if (unassignedConfirm) {
      Alert.alert(
        unassignedConfirm.title,
        unassignedConfirm.message,
        ...untilClosed(confirmOpenRef, [
          { text: "Cancel", style: "cancel" },
          { text: unassignedConfirm.confirmLabel, onPress: send },
        ])
      );
      return;
    }

    Alert.alert(
      "Assign & check out",
      `Assign and check out the ${count} scanned unit${
        count === 1 ? "" : "s"
      } on "${bookingName || "this booking"}"?`,
      ...untilClosed(confirmOpenRef, [
        { text: "Cancel", style: "cancel" },
        { text: "Check out", onPress: send },
      ])
    );
  };

  /**
   * Fulfil-mode progress, computed against the RESERVATIONS rather than by
   * counting scans. A scanned asset counts only when it assigns a unit of an
   * outstanding reservation for its model, capped at that reservation's
   * outstanding quantity, which is how the server assigns units: a camera
   * scanned against a "Tablecloth ×2" reservation assigns nothing, and a third
   * tablecloth is an extra.
   */
  const fulfilMatch = useMemo(
    () =>
      matchScansToReservations(
        bookingCheckinItems,
        bookingCtx?.outstandingModelRequests ?? []
      ),
    [bookingCheckinItems, bookingCtx]
  );

  /**
   * Scanned ASSETS that don't fulfil any reservation. They ride along on submit
   * (the service adds them to the booking and checks them out, same as web), so
   * the CTA names them separately rather than folding them into the assigned
   * total.
   *
   * Counted from asset rows only. A scanned KIT is forwarded via `kitIds` and
   * `fulfilModelRequestsAndCheckout` merely flips its status to CHECKED_OUT — it
   * does NOT add the kit's members as booking assets — so a kit contributes no
   * "added" unit and must not inflate this count. `matched` is always assets, so
   * subtracting it from the asset-row count never goes negative.
   */
  const fulfilExtras = Math.max(
    0,
    bookingCheckinItems.filter((i) => i.type === "asset").length -
      fulfilMatch.matched
  );

  /**
   * The check-out or check-in list, counted the way the booking screen counts
   * the same selection: a kit is one thing once every member of it the batch
   * can move is in the list. A scanned kit enters the list as its member
   * assets, so a count of rows would name each member.
   *
   * Only the check-out and check-in modes read it. Their lists hold asset rows
   * alone, and they are only filled once the booking context has loaded.
   */
  const bookingBatchCounts = useMemo(
    () =>
      countBookingBatch({
        assets: bookingCtx?.bookedAssets ?? [],
        assetIds: bookingCheckinItems.map((item) => item.targetId),
        selectMode: isBookingCheckoutMode ? "checkout" : "checkin",
        checkedInAssetIds: [...(bookingCtx?.checkedInAssetIds ?? [])],
      }),
    [bookingCtx, bookingCheckinItems, isBookingCheckoutMode]
  );

  const handleBookingCheckin = () => {
    if (refuseWhileScanning()) return;
    if (!bookingId || !currentOrg || bookingCheckinItems.length === 0) return;

    // Counted now, from the list: the request carries member asset ids, so the
    // server's reply cannot tell a scanned kit from its assets.
    const batch = bookingBatchCounts;
    Alert.alert(
      "Check In Assets",
      describeBatchConfirm({
        direction: "checkin",
        counts: batch,
        bookingName,
      }),
      ...untilClosed(confirmOpenRef, [
        { text: "Cancel", style: "cancel" },
        {
          text: "Check In",
          onPress: async () => {
            if (refuseWhileScanning(bookingCheckinItems)) return;
            setIsBookingSubmitting(true);
            const assetIds = bookingCheckinItems.map((i) => i.targetId);
            const timeZone = (() => {
              try {
                return (
                  Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
                );
              } catch {
                return "UTC";
              }
            })();

            const { data: result, error } = await api.partialCheckinBooking(
              currentOrg.id,
              bookingId,
              assetIds,
              timeZone,
              undefined,
              // Every row here was scanned.
              BOOKING_METHOD.scanned
            );
            setIsBookingSubmitting(false);

            if (error) {
              Alert.alert("Error", error);
              return;
            }

            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            playScanSound();
            // Keep the scan-time gates honest for follow-up scans: the
            // assets just submitted are now checked in, but the fetched
            // context predates the submit.
            patchBookingCtx((prev) =>
              prev
                ? {
                    ...prev,
                    checkedInAssetIds: new Set([
                      ...prev.checkedInAssetIds,
                      ...assetIds,
                    ]),
                  }
                : prev
            );
            const msg = describeBatchResult({
              direction: "checkin",
              counts: batch,
              isComplete: result?.isComplete,
              bookingName,
            });
            Alert.alert(
              "Checked In",
              msg,
              ...untilClosed(ackPendingRef, [
                {
                  text: "OK",
                  onPress: () => {
                    setBookingCheckinItems([]);
                    lastScanRef.current = "";
                    // The check-in mutated the booking: flag the detail to
                    // refetch past its freshness gate on next focus.
                    markBookingDirty(bookingId);
                    if (result?.isComplete) leaveAfterSubmit();
                  },
                },
              ])
            );
          },
        },
      ])
    );
  };

  /**
   * Send a confirmed scan-to-check-out batch and report what went out.
   *
   * @param batch What the drawer and its confirm named, counted from the list
   *   before the submit: the request carries member asset ids, so the server's
   *   reply cannot tell a scanned kit from its assets.
   * @param assetIds The scanned asset ids, as the confirm named them.
   * @param sourceLocations The source sheet's answers, when it asked.
   */
  const submitBookingCheckout = async (
    batch: SelectionCounts,
    assetIds: string[],
    sourceLocations?: Record<string, string | null>
  ) => {
    if (!bookingId || !currentOrg || assetIds.length === 0) return;
    if (bookingSubmitLock.current) return;
    if (refuseWhileScanning()) return;
    bookingSubmitLock.current = true;

    setIsBookingSubmitting(true);
    const timeZone = (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      } catch {
        return "UTC";
      }
    })();

    // No per-asset quantities: a bare id checks out every remaining unit of a
    // quantity-tracked asset, which is the default the scanner offers. Picking
    // a smaller count is the booking screen's "Select to Check Out" flow.
    const {
      data: result,
      error,
      errorDetails,
    } = await api
      .partialCheckoutBooking(
        currentOrg.id,
        bookingId,
        assetIds,
        timeZone,
        undefined,
        sourceLocations,
        // Every row here was scanned.
        BOOKING_METHOD.scanned
      )
      .finally(() => {
        bookingSubmitLock.current = false;
        setIsBookingSubmitting(false);
      });

    if (error) {
      // The source sheet, if open, stays up with its answers for a retry of
      // any other refusal. An out-of-service refusal names its rows: mark
      // those, so the operator removes them and checks out the rest, as the
      // add and fulfil paths do.
      const refused = outOfServiceIdsFromError(errorDetails);
      setBookingCheckinItems((prev) =>
        markOutOfServiceRows(prev, refused, error)
      );
      // The source sheet would send the same refused list again: it closes,
      // and the marked rows must go before the next check-out.
      if (refused.assetIds.length > 0 || refused.kitIds.length > 0) {
        setSourcePrompt(null);
      }
      // A scan of a refused asset, or of its kit's other members, is refused
      // at scan time from now on.
      const refusedIds = new Set(refused.assetIds);
      const refusedAt = new Date().toISOString();
      if (refusedIds.size > 0) {
        patchBookingCtx((prev) =>
          prev
            ? {
                ...prev,
                bookedAssets: prev.bookedAssets.map((a) =>
                  refusedIds.has(a.id) && !a.outOfServiceAt
                    ? { ...a, outOfServiceAt: refusedAt }
                    : a
                ),
              }
            : prev
        );
      }
      // The booking screen behind may show rows this refusal just described;
      // it reloads on return.
      markBookingDirty(bookingId);
      Alert.alert("Error", error);
      return;
    }

    setSourcePrompt(null);

    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    playScanSound();
    // Keep the scan-time gates honest for follow-up scans: the assets just
    // submitted are now out, and the booking may have left RESERVED, but the
    // fetched context predates the submit.
    const submittedIds = new Set(assetIds);
    patchBookingCtx((prev) =>
      prev
        ? {
            ...prev,
            bookingStatus: result?.booking.status ?? prev.bookingStatus,
            bookedAssets: prev.bookedAssets.map((a) =>
              submittedIds.has(a.id)
                ? {
                    ...a,
                    status: "CHECKED_OUT",
                    checkedOutOnBooking: true,
                    ...(a.type === "QUANTITY_TRACKED"
                      ? { remainingToCheckOut: 0 }
                      : {}),
                  }
                : a
            ),
            // A bare id sends every remaining unit, so these pools' questions
            // are answered and must not be asked again by the next batch.
            checkoutSourceQuestions: prev.checkoutSourceQuestions.filter(
              (question) => !submittedIds.has(question.assetId)
            ),
          }
        : prev
    );
    // The batch is named as the drawer and its confirm named it; only the
    // server can say whether anything is left to check out, and whether it
    // skipped an asset another check-out already took.
    Alert.alert(
      "Checked Out",
      describeBatchResult({
        direction: "checkout",
        counts: batch,
        isComplete: result?.isComplete,
        bookingName,
        assets:
          result?.checkedOutCount === undefined
            ? undefined
            : { sent: submittedIds.size, moved: result.checkedOutCount },
      }),
      ...untilClosed(ackPendingRef, [
        {
          text: "OK",
          onPress: () => {
            setBookingCheckinItems([]);
            lastScanRef.current = "";
            markBookingDirty(bookingId);
            // The first batch flips RESERVED → ONGOING, so the list's own
            // freshness gate has to be bypassed too.
            markBookingsListDirty();
            if (result?.remainingCount === 0) {
              // Nothing left to scan.
              leaveAfterSubmit();
            }
          },
        },
      ])
    );
  };

  const handleBookingCheckout = async () => {
    if (refuseWhileScanning()) return;
    if (!bookingId || !currentOrg || bookingCheckinItems.length === 0) return;
    // Rows the server refused as out of service stay marked until removed:
    // the same list would be refused again.
    const refusedRow = bookingCheckinItems.find((item) => item.submitError);
    if (refusedRow) {
      Alert.alert("Remove the marked rows", refusedRow.submitError);
      return;
    }

    // Counted now, from the list: the request carries member asset ids, so the
    // server's reply cannot tell a scanned kit from its assets.
    const batch = bookingBatchCounts;

    // The batch that takes a RESERVED booking out is the one that leaves its
    // unassigned reservations open, so that is where the operator confirms
    // it. Later batches find the booking already out with them open.
    //
    // Named from a read taken now: the context was captured when this screen
    // opened, and a scanning session runs for minutes. The response also
    // refreshes the scan-time gates, the way the fulfil submit does.
    let unassignedConfirm = null;
    // The source questions the send reads: this render's context, replaced by
    // the fresh read below when one is taken.
    let allQuestions = bookingCtx?.checkoutSourceQuestions ?? [];
    if (bookingCtx?.bookingStatus === "RESERVED") {
      setIsBookingSubmitting(true);
      const ticket = bookingCtxWrites.begin();
      const { data: fresh } = await api.booking(bookingId, currentOrg.id);
      setIsBookingSubmitting(false);
      if (fresh) {
        applyBookingCtx(fresh, currentOrg.id, ticket);
        allQuestions = fresh.checkoutSourceQuestions ?? [];
      }
      unassignedConfirm = unassignedCheckoutConfirm(
        fresh
          ? toOutstandingReservations(fresh.booking.modelRequests)
          : bookingCtx.outstandingModelRequests
      );
    }

    // Bare ids: each scanned pool sends every unit it still has to go out, so
    // a pool kept at two or more locations is asked where they come from
    // after the confirm and before the send.
    const assetIds = bookingCheckinItems.map((i) => i.targetId);
    const questions = questionsForCheckouts(
      allQuestions,
      assetIds.map((assetId) => ({ assetId }))
    );
    // The list this confirm names: the send refuses if it changed behind
    // the dialog or the source sheet.
    const shown = bookingCheckinItems;
    const send = () => {
      if (refuseWhileScanning(shown)) return;
      askSourcesThen(questions, (sourceLocations) => {
        // Back to the list the operator has to check again.
        if (refuseWhileScanning(shown)) {
          setSourcePrompt(null);
          return;
        }
        void submitBookingCheckout(batch, assetIds, sourceLocations);
      });
    };

    if (unassignedConfirm) {
      Alert.alert(
        unassignedConfirm.title,
        unassignedConfirm.message,
        ...untilClosed(confirmOpenRef, [
          { text: "Cancel", style: "cancel" },
          { text: unassignedConfirm.confirmLabel, onPress: send },
        ])
      );
      return;
    }

    Alert.alert(
      "Check Out Assets",
      describeBatchConfirm({
        direction: "checkout",
        counts: batch,
        bookingName,
      }),
      ...untilClosed(confirmOpenRef, [
        { text: "Cancel", style: "cancel" },
        { text: "Check Out", onPress: send },
      ])
    );
  };

  // ── Permission states ───────────────────────────────

  if (!permission) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator size="large" color={colors.muted} />
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View style={styles.centered}>
        <Ionicons name="camera-outline" size={64} color={colors.mutedLight} />
        <Text style={styles.messageTitle}>Camera Access Needed</Text>
        <Text style={styles.messageBody}>
          Shelf needs camera access to scan QR codes and barcodes on your
          assets.
        </Text>
        {permission.canAskAgain ? (
          <TouchableOpacity
            style={styles.actionButton}
            onPress={requestPermission}
          >
            <Text style={styles.actionButtonText}>Grant Permission</Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity
            style={styles.actionButton}
            onPress={() => void openAppSettings(CAMERA_SETTINGS_FALLBACK)}
          >
            <Text style={styles.actionButtonText}>Open Settings</Text>
          </TouchableOpacity>
        )}
      </View>
    );
  }

  // ── Camera view ──────────────────────────────────────

  const showBatchDrawer =
    !isBookingMode && isBatchAction(action) && scannedItems.length > 0;

  // Rows as the batch drawer shows them: a quantity row in a custody mode
  // carries its units and cap, and any row the last submit refused carries
  // the server's reason.
  const custodyMode = custodyModeOf(action);
  const batchDrawerItems = scannedItems.map((item) => {
    const facts = item.quantityFacts;
    const cap = custodyMode && facts ? unitsFor(custodyMode, facts) : 0;
    return {
      ...item,
      // The row's state as its badge would say it: "Archived", "Out of
      // service", or the status. Blockers read the raw `status` on
      // `scannedItems`, never these words.
      statusLabel: scanRowStateWords(item).join(" \u2022 "),
      quantity:
        custodyMode && facts && cap > 0
          ? {
              value: chosenQuantity(custodyMode, facts, item.chosenQuantity),
              max: cap,
              unitOfMeasure: facts.unitOfMeasure,
            }
          : undefined,
      error: item.submitError,
    };
  });

  // The row whose quantity sheet is open, with its cap and current value.
  const quantityEditItem = quantityEditQrId
    ? batchDrawerItems.find((item) => item.qrId === quantityEditQrId) ?? null
    : null;
  const showBookingDrawer = isBookingMode && bookingCheckinItems.length > 0;
  // The booking list as its drawer shows it: an archived or out-of-service
  // row says so, a row the last submit refused carries the reason, and a
  // quantity-tracked row being added carries its units and cap.
  const bookingDrawerItems = bookingCheckinItems.map((item) => ({
    ...item,
    statusLabel: scanRowStateWords(item).join(" \u2022 "),
    quantity:
      isBookingQuantityMode && item.bookingQuantity != null
        ? {
            value: item.bookingQuantity,
            max: item.bookingQuantityMax ?? item.bookingQuantity,
            unitOfMeasure: item.unitOfMeasure ?? null,
          }
        : undefined,
    error: item.submitError,
  }));

  // Instruction text
  const instructionMap: Record<ScannerAction, string> = {
    view: "Scan to view an asset or kit",
    assign_custody: "Scan assets or kits to assign custody",
    release_custody: "Scan assets or kits to release custody",
    update_location: "Scan assets or kits to update location",
  };

  // Submit button label
  const submitLabelMap: Record<ScannerAction, string> = {
    view: "",
    // Self-service users can only take custody themselves — no picker step.
    assign_custody: takesCustodyForSelfOnly
      ? "Take Custody"
      : "Choose Custodian",
    release_custody: "Release All",
    update_location: "Choose Location",
  };

  /** The lookup spinner or the result card; null while idle. */
  const scanStatus =
    refreshingBooking && !scanResult ? (
      <View style={styles.statusRow}>
        <ActivityIndicator size="small" color="#fff" />
        <Text style={styles.instructionText}>Refreshing booking...</Text>
      </View>
    ) : isProcessing && !scanResult ? (
      <View style={styles.statusRow}>
        <ActivityIndicator size="small" color="#fff" />
        <Text style={styles.instructionText}>Looking up asset...</Text>
      </View>
    ) : scanResult ? (
      <ScanResultCard result={scanResult} onDismiss={dismissResult} />
    ) : null;
  /** The swipe transition shared by the status in either position. */
  const statusMotion = {
    transform: [{ translateX: swipeTranslateX }],
    opacity: swipeOpacity,
  };

  /** Submits the typed code through the camera's resolution pipeline. */
  const submitManualCode = () => {
    // The scan handler takes nothing until the booking is refreshed: the
    // typed code stays in the field for the next tap.
    if (bookingRefreshPendingRef.current) return;
    if (devScanInput.trim()) {
      handleBarCodeScanned({ data: devScanInput.trim() });
      setDevScanInput("");
    }
  };

  /**
   * Camera controls: manual code entry, pause and torch in one right-aligned
   * row under the mode pills (or the booking header). The drawers rise from
   * the bottom and are capped below this row, so no list length can cover it.
   * The open code field takes the closed pill's place in the row, above the
   * scan frame and clear of the keyboard.
   *
   * Manual entry is hidden while a result card is up: the card answers the
   * last code and is dismissed before the next one.
   *
   * NOTE: testIDs and state keep the `dev-scan`/`devScan` prefix from the
   * control's origin so the existing e2e flows stay stable. Web parity: every
   * web scan surface exposes a manual code-entry input
   * (apps/webapp/app/components/scanner/code-scanner.tsx).
   */
  const cameraControls = (
    <View
      style={styles.controlRow}
      pointerEvents="box-none"
      testID="camera-controls"
    >
      {!scanResult &&
        (devScanVisible ? (
          <View style={styles.devScanRow} testID="manual-entry-container">
            <TextInput
              testID="dev-scan-input"
              style={styles.devScanInput}
              value={devScanInput}
              onChangeText={setDevScanInput}
              // Opens the keyboard as soon as the field appears, so one tap
              // on "Enter code" is enough to start typing.
              autoFocus
              placeholder="Enter QR, barcode, or SAM ID"
              placeholderTextColor="rgba(255,255,255,0.4)"
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="go"
              onSubmitEditing={submitManualCode}
            />
            <TouchableOpacity
              testID="dev-scan-submit"
              style={styles.devScanButton}
              onPress={submitManualCode}
              accessibilityLabel="Look up code"
              accessibilityRole="button"
            >
              <Ionicons name="arrow-forward" size={16} color="#fff" />
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.devScanClose}
              onPress={() => setDevScanVisible(false)}
              accessibilityLabel="Close manual entry"
              accessibilityRole="button"
            >
              <Ionicons name="close" size={16} color="#fff" />
            </TouchableOpacity>
          </View>
        ) : (
          <TouchableOpacity
            testID="dev-scan-toggle"
            style={styles.devScanToggle}
            onPress={() => setDevScanVisible(true)}
            accessibilityLabel="Enter a code manually"
            accessibilityRole="button"
            activeOpacity={0.7}
          >
            <Ionicons name="keypad-outline" size={16} color="#fff" />
            <Text style={styles.devScanToggleText}>Enter code</Text>
          </TouchableOpacity>
        ))}
      <TouchableOpacity
        testID="camera-pause"
        style={[styles.controlButton, isPaused && styles.controlButtonActive]}
        onPress={togglePause}
        accessibilityLabel={isPaused ? "Resume camera" : "Pause camera"}
        accessibilityRole="button"
        activeOpacity={0.7}
      >
        <Ionicons name={isPaused ? "play" : "pause"} size={20} color="#fff" />
      </TouchableOpacity>
      <TouchableOpacity
        testID="camera-torch"
        style={[
          styles.controlButton,
          torchEnabled && styles.controlButtonActive,
        ]}
        onPress={toggleTorch}
        accessibilityLabel={
          torchEnabled ? "Turn off flashlight" : "Turn on flashlight"
        }
        accessibilityRole="button"
        accessibilityState={{ selected: torchEnabled }}
        activeOpacity={0.7}
      >
        <Ionicons
          name={torchEnabled ? "flash" : "flash-outline"}
          size={20}
          color={torchEnabled ? "#FFD600" : "#fff"}
        />
      </TouchableOpacity>
    </View>
  );

  return (
    <ScanScreenRoot
      fieldActive={hardwareScanActive}
      style={styles.container}
      onTouchStartCapture={hardwareTouches.touched}
    >
      <HardwareScanCatcher
        active={hardwareScanActive}
        queue={hardwareScans}
        touches={hardwareTouches}
        // A cleared result card: take focus back for the next scan.
        reclaimKey={scanResult === null}
        // A code typed before a workspace or action switch never runs after.
        resetKey={hardwareScanScope}
      />
      {isFocused && !isPaused && (
        <CameraView
          style={StyleSheet.absoluteFill}
          facing="back"
          enableTorch={torchEnabled}
          barcodeScannerSettings={{
            barcodeTypes: ["qr", "code128", "code39", "datamatrix", "ean13"],
          }}
          // Always a function: swapping it for undefined reconfigures the
          // iOS capture session and switches the torch off. The gate drops
          // frames instead (see lib/camera-frame-gate.ts).
          onBarcodeScanned={handleCameraScan}
        />
      )}

      {/* Paused overlay (inspired by Scandit freeze-frame pattern) */}
      {isPaused && (
        <TouchableOpacity
          style={styles.pausedOverlay}
          onPress={togglePause}
          activeOpacity={0.9}
          accessibilityLabel="Camera paused. Tap to resume scanning"
          accessibilityRole="button"
        >
          <Ionicons
            name="play-circle-outline"
            size={64}
            color="rgba(255,255,255,0.8)"
          />
          <Text style={styles.pausedTitle}>Camera Paused</Text>
          <Text style={styles.pausedSubtitle}>
            Tap anywhere to resume scanning
          </Text>
        </TouchableOpacity>
      )}

      {/* Overlay with cutout.
          `box-none` on the overlay and its strips: only real controls inside
          them are touch targets, so a tap on an empty area falls through to
          the paused layer beneath, which is what "tap anywhere to resume"
          relies on. */}
      <View style={styles.overlay} pointerEvents="box-none">
        {/* Top - Action picker or Booking header */}
        <View style={styles.overlaySection} pointerEvents="box-none">
          <View
            // Bounded by the safe area on top, so on the shortest phones a
            // tall booking header shrinks (see bookingModeHeader) instead of
            // sliding under the status bar.
            style={[
              styles.actionPickerContainer,
              sideInsetStyle,
              { top: insets.top },
            ]}
            pointerEvents="box-none"
            onLayout={(e) => {
              const { y, height } = e.nativeEvent.layout;
              const bottom = Math.round(y + height);
              // Guarded like the drawer height: onLayout re-fires on relayout.
              setControlsBottom((prev) => (prev === bottom ? prev : bottom));
            }}
          >
            {isBookingMode ? (
              <View style={styles.bookingModeHeader} pointerEvents="box-none">
                <TouchableOpacity
                  onPress={() => returnToBooking(navigation)}
                  accessibilityLabel="Go back"
                  accessibilityRole="button"
                >
                  <Ionicons name="arrow-back" size={22} color="#fff" />
                </TouchableOpacity>
                {/* Labels only: touches pass through to the paused layer. */}
                <View style={styles.bookingModeInfo} pointerEvents="none">
                  <Text style={styles.bookingModeLabel}>
                    {isBookingFulfilMode
                      ? "Fulfil & Check Out"
                      : isBookingAddMode
                      ? "Add to Booking"
                      : isBookingCheckoutMode
                      ? "Booking Check-Out"
                      : "Booking Check-In"}
                  </Text>
                  <Text style={styles.bookingModeName} numberOfLines={1}>
                    {/* The name arrives with the booking; until then the
                        line says what to scan. */}
                    {bookingName ||
                      (isBookingFulfilMode
                        ? "Scan the reserved units to assign"
                        : isBookingAddMode
                        ? "Scan assets or kits to add"
                        : isBookingCheckoutMode
                        ? "Scan assets to check out"
                        : "Scan assets to check in")}
                  </Text>
                  {isBookingFulfilMode &&
                    bookingCtx &&
                    bookingCtx.outstandingModelRequests.length > 0 && (
                      <Text style={styles.bookingFulfilHint} numberOfLines={2}>
                        {`Reserved: ${bookingCtx.outstandingModelRequests
                          .map(
                            (r) =>
                              `${r.assetModelName} ×${r.outstandingQuantity}`
                          )
                          .join(", ")}  ·  ${fulfilMatch.matched}/${
                          fulfilMatch.required
                        } assigned`}
                      </Text>
                    )}
                </View>
              </View>
            ) : (
              <ActionPills
                actions={availableActions}
                currentAction={action}
                onActionChange={handleActionChange}
              />
            )}
            {cameraControls}
          </View>
        </View>

        {/* Middle row -- swipe gesture target. Switched off while paused so
            the tap lands on the paused layer instead of the swipe surface. */}
        <View
          style={styles.middleRow}
          pointerEvents={isPaused ? "none" : "auto"}
          {...panResponder.panHandlers}
        >
          <View style={styles.overlaySection} />
          <ScanFrame
            scanLineAnim={scanLineAnim}
            frameHighlight={frameHighlight}
            showScanLine={!scanResult && !isPaused}
          />
          <View style={styles.overlaySection} />
        </View>

        {/* Bottom */}
        <View
          /**
           * The overlay must NOT reflow when a drawer opens.
           *
           * The top and bottom sections share the free height equally, which
           * centres the scan frame. The camera is a static `absoluteFill`
           * layer underneath, so resizing either section would slide the
           * cutout over a still picture and read as "the camera jumped". The
           * drawer is an absolutely-positioned sibling at `bottom: 0` and
           * needs no room from the overlay.
           */
          style={[
            styles.overlaySection,
            styles.bottomSection,
            {
              paddingLeft: screenInsets.left,
              paddingRight: screenInsets.right,
            },
          ]}
          pointerEvents="box-none"
          onLayout={(e) => {
            const top = Math.round(e.nativeEvent.layout.y);
            setBottomStripTop((prev) => (prev === top ? prev : top));
          }}
        >
          {/* Mode indicator dots */}
          {!isBookingMode && (
            <View pointerEvents="none">
              <ModeDots actions={availableActions} currentAction={action} />
            </View>
          )}
          {/* One-time hint, beside the mode dots under the frame: the top
              strip above the frame has no spare height on short phones. */}
          {!isBookingMode && (
            <ActionPillsCoachmark
              enabled={availableActions.length > 1}
              currentAction={action}
              hidden={scanStatus !== null || drawerHeight > 0}
            />
          )}

          {/* Where the scan status host starts while no drawer is open. */}
          <View
            pointerEvents="none"
            onLayout={(e) => {
              const top = Math.round(e.nativeEvent.layout.y);
              setStatusSlotTop((prev) => (prev === top ? prev : top));
            }}
          />

          {/* Idle instruction text, animated for swipe transitions. A lookup
              or a result replaces it in the status host (below), and an open
              drawer replaces it too: the drawer's title and submit button say
              what the scans are for. */}
          {drawerHeight === 0 && !scanStatus && (
            <Animated.View
              style={[styles.instructionContainer, statusMotion]}
              pointerEvents="none"
            >
              <Text style={styles.instructionText}>
                {isBookingMode
                  ? isBookingFulfilMode
                    ? "Scan the reserved units to assign"
                    : isBookingAddMode
                    ? "Scan assets or kits to add"
                    : isBookingCheckoutMode
                    ? "Scan assets to check out"
                    : "Scan assets to check in"
                  : instructionMap[action]}
              </Text>
            </Animated.View>
          )}
        </View>
      </View>

      {/* ── Scan status host ───────────────────────────
          One screen-level host for the lookup spinner and the result card.
          With no drawer it sits under the frame, below the mode dots; with a
          drawer open it fills the gap between the camera controls and the
          drawer's top edge, bottom-aligned. Only its position changes, so a
          showing card stays mounted when the drawer opens or closes. It is
          never drawn under the list or over the controls, and it stays inside
          its own bounds (on Android a touch outside them is not delivered).
          A card taller than the space scrolls. */}
      {scanStatus && (
        <View
          style={[
            styles.statusHost,
            sideInsetStyle,
            drawerHeight > 0
              ? {
                  top: controlsBottom + spacing.sm,
                  bottom: drawerHeight + spacing.sm,
                  justifyContent: "flex-end",
                }
              : {
                  top: bottomStripTop + statusSlotTop,
                  bottom: spacing.sm,
                  justifyContent: "flex-start",
                },
          ]}
          pointerEvents="box-none"
        >
          <ScrollView
            style={styles.statusScroll}
            // Taps reach the controls while the hidden field may be focused.
            keyboardShouldPersistTaps={scanListTaps(hardwareScanActive)}
            bounces={false}
            pointerEvents={scanResult ? "auto" : "none"}
          >
            <Animated.View style={[styles.instructionContainer, statusMotion]}>
              {scanStatus}
            </Animated.View>
          </ScrollView>
        </View>
      )}

      {/* ── Drawers ─────────────────────────────────────
          Hosted OUTSIDE the overlay view as a sibling ABOVE the paused
          overlay: RN zIndex only competes between siblings, so nesting the
          drawer inside the overlay left its buttons dead whenever the
          camera auto-paused (the paused layer won the hit test). */}
      {(showBatchDrawer || showBookingDrawer) && (
        <View
          style={[styles.drawerHost, sideInsetStyle]}
          pointerEvents="box-none"
          onLayout={(e) => {
            const h = Math.round(e.nativeEvent.layout.height);
            // Guard the setState: onLayout re-fires on every relayout, and an
            // unconditional set would loop.
            setDrawerHeight((prev) => (prev === h ? prev : h));
          }}
        >
          {/* ── Batch Drawer ──────────────────────────── */}
          {showBatchDrawer && (
            <BatchDrawer
              items={batchDrawerItems}
              keyField="qrId"
              title={`${scannedItems.length} item${
                scannedItems.length > 1 ? "s" : ""
              } scanned`}
              submitLabel={submitLabelMap[action]}
              submitIcon={
                SCANNER_ACTIONS.find((a) => a.key === action)?.icon ||
                "checkmark"
              }
              isSubmitting={isSubmitting}
              onRemove={removeItem}
              onClear={clearAll}
              onSubmit={handleBatchSubmit}
              showStatus
              blockers={blockers}
              onResolveBlocker={resolveBlocker}
              onResolveAllBlockers={resolveAllBlockers}
              onEditQuantity={setQuantityEditQrId}
            />
          )}

          {/* ── Booking Drawer (check-in / scan-to-add) ── */}
          {showBookingDrawer && (
            <BatchDrawer
              items={bookingDrawerItems}
              keyField="targetId"
              onEditQuantity={
                isBookingQuantityMode ? editBookingItemQuantity : undefined
              }
              title={
                isBookingAddMode
                  ? `${bookingCheckinItems.length} unit${
                      bookingCheckinItems.length > 1 ? "s" : ""
                    } scanned`
                  : isBookingCheckoutMode
                  ? `${describeBatch(bookingBatchCounts)} to check out`
                  : `${describeBatch(bookingBatchCounts)} to check in`
              }
              submitLabel={
                isBookingFulfilMode
                  ? // Name the two halves separately. The submit sends the
                    // WHOLE list: matched units assign a reservation, and
                    // anything else is added to the booking and checked out
                    // alongside (deliberate, mirrors web), so a single total
                    // would hide that a unit was never reserved. Reserved
                    // units still unassigned don't hold the check-out back:
                    // the header counts them and the submit confirms them.
                    fulfilMatch.matched === 0
                    ? `Add ${fulfilExtras} · check out`
                    : fulfilExtras > 0
                    ? `Assign ${fulfilMatch.matched} · add ${fulfilExtras} · check out`
                    : `Assign & check out ${fulfilMatch.matched} unit${
                        fulfilMatch.matched === 1 ? "" : "s"
                      }`
                  : isBookingAddMode
                  ? "Add to Booking"
                  : isBookingCheckoutMode
                  ? `Check Out ${describeSelection(bookingBatchCounts)}`
                  : `Check In ${describeSelection(bookingBatchCounts)}`
              }
              submitIcon={
                isBookingFulfilMode
                  ? "log-out-outline"
                  : isBookingAddMode
                  ? "add-circle-outline"
                  : isBookingCheckoutMode
                  ? "log-out-outline"
                  : "log-in-outline"
              }
              isSubmitting={isBookingSubmitting}
              onRemove={removeBookingItem}
              onClear={clearBookingItems}
              onSubmit={
                isBookingFulfilMode
                  ? handleBookingFulfil
                  : isBookingAddMode
                  ? handleBookingAdd
                  : isBookingCheckoutMode
                  ? () => void handleBookingCheckout()
                  : handleBookingCheckin
              }
              showStatus={isBookingAddMode}
              blockers={isBookingAddMode ? bookingBlockers : []}
              onResolveBlocker={resolveBookingBlocker}
              onResolveAllBlockers={resolveAllBookingBlockers}
            />
          )}
          {/* Below a tab sidebar nothing covers the home indicator: extend
              the drawer's white under it so its buttons stay clear. */}
          {screenInsets.bottom > 0 ? (
            <View
              style={{
                height: screenInsets.bottom,
                backgroundColor: colors.white,
              }}
            />
          ) : null}
        </View>
      )}

      {/* ── Pickers (modals) ──────────────────────────── */}
      {currentOrg && (
        <>
          <TeamMemberPicker
            visible={showCustodyPicker}
            orgId={currentOrg.id}
            onSelect={performBulkAssign}
            onClose={() => setShowCustodyPicker(false)}
          />
          <LocationPicker
            visible={showLocationPicker}
            orgId={currentOrg.id}
            onSelect={performBulkUpdateLocation}
            onClose={() => setShowLocationPicker(false)}
          />

          {/* Quantity sheet for a quantity-tracked asset scanned into a booking */}
          {qtyPrompt && (
            <QuantityInputSheet
              key={`${qtyPrompt.item.targetId}-${
                qtyPrompt.editing ? "edit" : "add"
              }`}
              visible
              // The number is the booking's new total, so an asset it already
              // holds opens on that amount and says so.
              title={
                qtyPrompt.item.bookingQuantityHeld
                  ? "Units on this booking"
                  : qtyPrompt.editing
                  ? "Change quantity"
                  : "How many to book?"
              }
              subtitle={`${qtyPrompt.item.title} · ${
                qtyPrompt.item.bookingQuantityHeld
                  ? `${qtyPrompt.item.bookingQuantityHeld} booked now, up to `
                  : ""
              }${qtyPrompt.max} ${
                qtyPrompt.item.unitOfMeasure || "units"
              } available`}
              max={qtyPrompt.max}
              defaultValue={
                qtyPrompt.item.bookingQuantity ??
                bookingQuantityDefault({
                  booked: qtyPrompt.item.bookingQuantityHeld,
                })
              }
              unitOfMeasure={qtyPrompt.item.unitOfMeasure ?? null}
              confirmLabel={qtyPrompt.editing ? "Update" : "Add"}
              // A hardware scan opened it: the next trigger press must not
              // type the label into the units field.
              focusOnOpen={!qtyPrompt.fromHardware}
              hardwareScanQueue={hardwareScans}
              hardwareScanScope={hardwareScanScope}
              onSubmit={handleQtyPromptSubmit}
              onClose={() => setQtyPrompt(null)}
            />
          )}
        </>
      )}

      {/* Units for one quantity row. Setting a number only edits the list;
          nothing is sent until the drawer's submit. */}
      <QuantityInputSheet
        visible={quantityEditItem?.quantity != null}
        title={
          custodyMode === "release_custody"
            ? "Units to release"
            : "Units to assign"
        }
        // The holder is not named: the scan payload is not filtered by the
        // caller's custody visibility, so names stay off this screen.
        subtitle={
          quantityEditItem?.quantity
            ? `"${quantityEditItem.title}": ${formatQuantity(
                quantityEditItem.quantity.max,
                quantityEditItem.quantity.unitOfMeasure
              )} ${custodyMode === "release_custody" ? "held" : "free"}`
            : undefined
        }
        max={quantityEditItem?.quantity?.max ?? 1}
        defaultValue={quantityEditItem?.quantity?.value}
        unitOfMeasure={quantityEditItem?.quantity?.unitOfMeasure}
        confirmLabel="Set"
        hardwareScanQueue={hardwareScans}
        hardwareScanScope={hardwareScanScope}
        onSubmit={(quantity) => {
          if (quantityEditQrId) setRowQuantity(quantityEditQrId, quantity);
          setQuantityEditQrId(null);
        }}
        onClose={() => setQuantityEditQrId(null)}
      />

      {/* "Where do the units come from?": asked after the check-out confirm
          for scanned pools kept at two or more locations. Stays open until
          the server accepts, or refuses rows by name. */}
      <CheckoutSourceSheet
        visible={sourcePrompt != null}
        questions={sourcePrompt?.questions ?? []}
        isSubmitting={isBookingSubmitting}
        onConfirm={(sourceLocations) =>
          sourcePrompt?.onConfirm(sourceLocations)
        }
        onClose={() => setSourcePrompt(null)}
      />
    </ScanScreenRoot>
  );
}

// ── Screens ──────────────────────────────────────────────

/** Props of {@link ScannerScreen}. */
export type ScannerScreenProps = {
  /**
   * The booking this scanner serves, or null for the plain scanner. Only the
   * booking scanner route (`app/(tabs)/bookings/scan.tsx`) passes one.
   */
  booking: BookingScanContext | null;
};

/**
 * The camera scanner, wrapped in its error boundary. The Scan tab renders it
 * plain; the Bookings stack renders it for one booking and flow.
 *
 * Keying the boundary on the booking and flow remounts the scanner when they
 * change, so React resets the scanned-items list and cached booking context
 * with them (no reset-in-effect, and no window where a scan matches another
 * booking's reservations). The key sits on the boundary, not on
 * ScannerContent, so a caught error's fallback clears with it too.
 *
 * @param props - {@link ScannerScreenProps}
 * @returns the scanner screen
 */
export function ScannerScreen({ booking }: ScannerScreenProps) {
  return (
    <ScannerErrorBoundary
      key={`${booking?.bookingId ?? ""}:${booking?.action ?? ""}`}
      label="Scanner"
    >
      <ScannerContent booking={booking} />
    </ScannerErrorBoundary>
  );
}

// ── Styles ────────────────────────────────────────────────

/** Touch target edge for the camera controls (Apple HIG minimum). */
const CONTROL_SIZE = 44;

const useStyles = createStyles((colors) => ({
  container: {
    flex: 1,
    backgroundColor: "#000",
  },
  centered: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: colors.background,
    padding: spacing.xxl,
    gap: spacing.md,
  },
  messageTitle: {
    fontSize: fontSize.xxl,
    fontWeight: "700",
    color: colors.foreground,
    textAlign: "center",
  },
  messageBody: {
    fontSize: fontSize.lg,
    color: colors.muted,
    textAlign: "center",
    lineHeight: 22,
    paddingHorizontal: spacing.lg,
  },
  actionButton: {
    backgroundColor: colors.primary,
    paddingHorizontal: spacing.xxl,
    paddingVertical: 12,
    borderRadius: borderRadius.lg,
    marginTop: spacing.sm,
  },
  actionButtonText: {
    color: colors.primaryForeground,
    fontWeight: "600",
    fontSize: fontSize.xl,
  },

  // Hosts the drawers as a sibling ABOVE the paused overlay (zIndex 5) so
  // their buttons stay tappable while the camera is auto-paused.
  // `left` and `right` come from the side insets at render time.
  drawerHost: {
    position: "absolute",
    bottom: 0,
    zIndex: 10,
  },
  // Paused overlay
  pausedOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0,0,0,0.8)",
    justifyContent: "center",
    alignItems: "center",
    gap: spacing.md,
    // why: no zIndex — the action pills / batch drawer (later siblings) must
    // win hit-testing, otherwise this full-screen touchable swallows the
    // first tap aimed at them while paused. It still covers the camera area.
    // The overlay strips above it are `box-none` (and the swipe row `none`
    // while paused), so a tap on anything that is not a control reaches this
    // layer and resumes the camera.
  },
  pausedTitle: {
    color: "#fff",
    fontSize: fontSize.xxl,
    fontWeight: "700",
    marginTop: spacing.sm,
  },
  pausedSubtitle: {
    color: "rgba(255,255,255,0.6)",
    fontSize: fontSize.base,
  },

  // Overlay
  overlay: {
    ...StyleSheet.absoluteFill,
  },
  controlRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    marginTop: spacing.sm,
  },
  controlButton: {
    width: CONTROL_SIZE,
    height: CONTROL_SIZE,
    borderRadius: CONTROL_SIZE / 2,
    backgroundColor: "rgba(0,0,0,0.5)",
    justifyContent: "center",
    alignItems: "center",
  },
  controlButtonActive: {
    backgroundColor: "rgba(255,255,255,0.25)",
  },
  overlaySection: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.55)",
  },

  // Action picker
  // `left` and `right` come from the side insets at render time.
  actionPickerContainer: {
    position: "absolute",
    bottom: CONTROL_ROW_GAP,
    // Content sits on the bottom edge, just above the frame.
    justifyContent: "flex-end",
  },
  bookingModeHeader: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: spacing.lg,
    gap: spacing.md,
    // When the strip above the frame is shorter than header plus controls
    // (568pt phones with a two-line reservation hint), the header gives up
    // height and the controls row keeps its 44pt targets.
    flexShrink: 1,
    overflow: "hidden",
  },
  bookingModeInfo: {
    flex: 1,
    alignSelf: "stretch",
    // Bottom-aligned, so a squeezed header loses its small mode label first
    // and keeps the booking name and the reservation hint.
    justifyContent: "flex-end",
    overflow: "hidden",
  },
  bookingModeLabel: {
    fontSize: fontSize.xs,
    color: "rgba(255,255,255,0.6)",
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
  bookingModeName: {
    fontSize: fontSize.lg,
    color: "#fff",
    fontWeight: "700",
  },
  bookingFulfilHint: {
    marginTop: 2,
    fontSize: fontSize.xs,
    color: "rgba(255,255,255,0.85)",
    fontWeight: "600",
  },
  middleRow: {
    flexDirection: "row",
    height: SCAN_FRAME_SIZE,
  },
  bottomSection: {
    justifyContent: "flex-start",
    paddingTop: spacing.lg,
  },

  // Instructions / results
  instructionContainer: {
    alignItems: "center",
    paddingHorizontal: spacing.xxl,
  },
  // `left`, `right`, `top`, `bottom` and the alignment come from the drawer
  // state and side insets at render time.
  statusHost: {
    position: "absolute",
    // Same layer as the drawer host, above the paused overlay.
    zIndex: 10,
  },
  statusScroll: {
    flexGrow: 0,
    flexShrink: 1,
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  instructionText: {
    color: "#fff",
    fontSize: fontSize.lg,
    fontWeight: "600",
    textAlign: "center",
    textShadowColor: "rgba(0,0,0,0.5)",
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 3,
  },

  // ── Manual code entry (in the camera control row) ───
  devScanRow: {
    flex: 1,
    flexDirection: "row" as const,
    alignItems: "center" as const,
    minHeight: CONTROL_SIZE,
    backgroundColor: "rgba(0,0,0,0.85)",
    borderRadius: borderRadius.md,
    padding: spacing.xs,
    gap: spacing.xs,
  },
  devScanInput: {
    flex: 1,
    color: "#fff",
    fontSize: fontSize.sm,
    backgroundColor: "rgba(255,255,255,0.1)",
    borderRadius: borderRadius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  devScanButton: {
    backgroundColor: colors.primary,
    borderRadius: borderRadius.sm,
    padding: spacing.sm,
  },
  devScanClose: {
    padding: spacing.xs,
  },
  devScanToggle: {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    height: CONTROL_SIZE,
    backgroundColor: "rgba(0,0,0,0.5)",
    borderRadius: CONTROL_SIZE / 2,
    paddingHorizontal: spacing.md,
    gap: spacing.xs,
  },
  devScanToggleText: {
    color: "rgba(255,255,255,0.9)",
    fontSize: fontSize.xs,
    fontWeight: "600" as const,
    letterSpacing: 0.2,
  },
}));
