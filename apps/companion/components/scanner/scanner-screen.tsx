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
  Keyboard,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { useRouter, useIsFocused, useNavigation } from "expo-router";
import { CameraView, useCameraPermissions } from "expo-camera";
import { Ionicons } from "@expo/vector-icons";
import { StatusBar } from "expo-status-bar";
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
import { fontSize, spacing, borderRadius, formatStatus } from "@/lib/constants";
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
  ARCHIVED_BADGE_STATUS,
  archivedIdsFromError,
  archivedLeftOutNote,
  archivedScanNote,
  assetBadgeStatus,
  isArchivedAsset,
  markArchivedRows,
} from "@/lib/archived-assets";
import {
  rowsLeftAfterLocationSave,
  savedPartNotice,
  sendLocationParts,
} from "@/lib/location-save";
import {
  computeBlockers,
  blockedQrIds,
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
import {
  allCountedMessage,
  countAfterScan,
  fillToFull,
  countedScanMessage,
  partialCountLines,
  withPartialLines,
  type CountedRowSummary,
  type FillableCountMode,
  createCameraPresenceGate,
  NOT_IN_WORKSPACE_MESSAGE,
  scanLimitMessage,
  withReadValue,
  type ScanCountStep,
} from "@/lib/scan-count";
import {
  bookingCountRequest,
  bookingScanCap,
  quantityCheckinBlocker,
  rowsAfterCountedSubmit,
} from "@/lib/booking-scan-counts";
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
  checkoutBlocker,
  eligibleKitMembers,
} from "@/lib/booking-scan-eligibility";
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
  useHardwareScanQueue,
} from "@/components/scanner/hardware-scan-catcher";
import type { HardwareScanQueue, ScanSource } from "@/lib/hardware-scanner";
import { ScanFrame } from "@/components/scanner/scan-frame";
import { ScannerReadyView } from "@/components/scanner/scanner-ready-view";
import { ScannerModeBanner } from "@/components/scanner/scanner-mode-banner";
import { useScannerMode } from "@/hooks/use-scanner-mode";
import {
  declineScannerModeOffer,
  noteCameraEvent,
  noteHardwareScan,
  scannerViewOn,
  setScannerMode,
  shouldOfferScannerMode,
} from "@/lib/scanner-mode";
import { ScanResultCard } from "@/components/scanner/scan-result-card";
import type { IoniconName } from "@/components/scanner/scan-result-card";
import { ActionPills, ModeDots } from "@/components/scanner/action-pills";
import { ActionPillsCoachmark } from "@/components/scanner/action-pills-coachmark";
import { BatchDrawer } from "@/components/scanner/batch-drawer";
import { bookingQuantityCap } from "@/lib/booking-quantity";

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
  /**
   * Booking check-out and check-in, quantity-tracked assets: the units this
   * row moves, 1 per scan, and the most the booking can move for it. Absent
   * on a row that is not counted (an INDIVIDUAL asset, or a server that sends
   * no unit counters), which sends a bare id.
   */
  scanCount?: number;
  scanCountMax?: number;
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
   * Scanner mode (see lib/scanner-mode.ts). In the scanner view the camera is
   * not mounted and needs no permission; "Use camera" mounts it for one scan
   * (`oneShotCamera`), after which the scanner view comes back.
   */
  const scannerMode = useScannerMode();
  const [oneShotCamera, setOneShotCamera] = useState(false);
  const cameraMissing = scannerMode.camera === "missing";
  const scannerView =
    scannerMode.loaded &&
    scannerViewOn(scannerMode) &&
    !(oneShotCamera && !cameraMissing);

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
  // Scan-to-check-in: every booking flow that neither adds nor checks out.
  const isBookingCheckinMode =
    isBookingMode && !isBookingAddMode && !isBookingCheckoutMode;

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
  /**
   * Returns to the booking after a flow sent its scans. The guard's ref is
   * set here, synchronously: the effect above only follows state after a
   * commit, which can land after the next frame's back, and then the guard
   * would ask to discard scans that are already on the booking.
   *
   * Scanner codes typed during the send may still be waiting: then the
   * scanner stays and refreshes the booking, and the codes wait until the
   * refreshed booking is applied, so they are judged against what the send
   * changed. If the refresh fails they are dropped with a message: judged
   * against the old booking they could add rows the send already took.
   */
  const hardwareQueueRef = useRef<HardwareScanQueue | null>(null);
  /** True from a post-send refresh until its booking is applied. */
  const bookingRefreshPendingRef = useRef(false);
  /**
   * Set when the post-send refresh itself has applied its booking. Only then
   * may the hold lift: another booking read (the screen's first one, a
   * check-out's fresh read) landing during the hold carries an older booking.
   */
  const postSendBookingAppliedRef = useRef(false);
  /** Shows "Refreshing booking..." while that refresh runs. */
  const [refreshingBooking, setRefreshingBooking] = useState(false);
  /** False once the scanner has unmounted, for continuations that outlive it. */
  const scannerMountedRef = useRef(true);
  useEffect(
    () => () => {
      scannerMountedRef.current = false;
    },
    []
  );
  const leaveAfterSubmit = () => {
    const queue = hardwareQueueRef.current;
    if (queue && queue.backlog() > 0) {
      refreshAfterSend();
      return;
    }
    bookingLeaveRef.current = BOOKING_SCAN_SENT;
    returnToBooking(navigation);

    /**
     * Reads the booking again with scanner input and submits held, and lets
     * the waiting codes run once it is applied (the effect on `bookingCtx`
     * releases the hold). If the read fails the operator retries or goes
     * back: the scanner never stays open on the booking from before the send.
     */
    function refreshAfterSend() {
      bookingRefreshPendingRef.current = true;
      postSendBookingAppliedRef.current = false;
      setRefreshingBooking(true);
      const originOrgId = activeOrgIdRef.current;
      void fetchBookingCtx().then((applied) => {
        // The scanner closed meanwhile: its queue is gone and a message would
        // land on another screen.
        if (!scannerMountedRef.current) return;
        setRefreshingBooking(false);
        if (applied) {
          postSendBookingAppliedRef.current = true;
          return;
        }
        // A workspace switch already emptied the queue and the list; the new
        // workspace's scanning must not stay held.
        if (activeOrgIdRef.current !== originOrgId) {
          bookingRefreshPendingRef.current = false;
          return;
        }
        const unsent = bookingLeaveRef.current.itemCount;
        Alert.alert(
          "Could not refresh the booking",
          `Scans made during the send are waiting and run once it refreshes. Going back discards them${
            unsent > 0
              ? ` and the ${unsent} item${
                  unsent === 1 ? "" : "s"
                } scanned since`
              : ""
          }.`,
          [
            {
              text: "Back to booking",
              style: "destructive",
              onPress: () => {
                bookingLeaveRef.current = BOOKING_SCAN_SENT;
                returnToBooking(navigation);
              },
            },
            { text: "Try again", onPress: refreshAfterSend },
          ],
          // Android: Back or a tap outside must not close it without a
          // choice, or scanner input would stay held (also React Native's
          // default; stated so it cannot change unnoticed).
          { cancelable: false }
        );
      });
    }
  };
  /**
   * The booking list row (by targetId) whose count pad is open, or null. It
   * opens only from a tap on the row's count: scans count without a sheet.
   */
  const [bookingCountEditId, setBookingCountEditId] = useState<string | null>(
    null
  );
  /**
   * The count pad is open only while its row is in the list: a send that
   * removes the row unmounts the pad, and a leftover id must not keep holding
   * the camera and the scanner.
   */
  const bookingPadOpen =
    bookingCountEditId !== null &&
    bookingCheckinItems.some((item) => item.targetId === bookingCountEditId);
  // Synchronous twin of `isBookingSubmitting` for the check-out sends: a
  // second tap on the source sheet's Confirm lands before the state re-render
  // disables it, and the check-out must not go out twice.
  const bookingSubmitLock = useRef(false);
  // "Where do the units come from?", when open: the pools it asks about and
  // the send its answers ride on. Stays open until the server accepts.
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

  // Also called from the scan paths when a code arrives before the first
  // fetch lands (or after it failed) — a scan-while-loading retries it. A
  // cross-booking stale response can't land here because the whole component
  // remounts on a booking change (see the keyed default export), so this
  // closure and its state setter belong to a single booking's mount.
  /**
   * Store a booking payload as this screen's scan-time context.
   *
   * Shared by the mount fetch and by the read the fulfil submit makes, so one
   * response both answers that submit and refreshes what is on screen.
   *
   * @param data A booking detail response for the booking this screen is on.
   * @param originOrgId The workspace the request was made for: a response that
   *   outlived its workspace must not replace the current context.
   */
  const applyBookingCtx = useCallback(
    (data: BookingDetailResponse, originOrgId: string) => {
      if (activeOrgIdRef.current !== originOrgId) return;
      setBookingCtx({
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
      });
    },
    []
  );

  /** Numbers the booking reads: only the newest one's answer is applied. */
  const bookingReadSeqRef = useRef(0);
  /** The newest booking read, which an older one defers to. */
  const latestBookingReadRef = useRef<Promise<boolean>>(Promise.resolve(false));
  /**
   * Pools whose counted send got no answer it could trust: until a booking
   * read succeeds, the units they have left are unknown, so a scan of one is
   * refused rather than counted against the old numbers.
   */
  const unconfirmedPoolsRef = useRef(new Set<string>());
  /**
   * Reads the booking and applies it. Only the newest read is applied: an
   * older read that answers late must not replace a newer one's counts, and
   * it answers with the newer read's result instead.
   *
   * @returns Whether a fresh booking was applied (false when not in booking
   *   mode, on a failed read, or when the workspace changed meanwhile).
   */
  const fetchBookingCtx = useCallback((): Promise<boolean> => {
    if (!isBookingMode || !bookingId || !currentOrg) {
      return Promise.resolve(false);
    }
    const originOrgId = currentOrg.id;
    const seq = ++bookingReadSeqRef.current;
    /** The newer read's result, or false when no newer read started. */
    const deferToNewer = (): Promise<boolean> | boolean => {
      const newer = latestBookingReadRef.current;
      return newer === read ? false : newer;
    };
    const read: Promise<boolean> = api.booking(bookingId, currentOrg.id).then(
      ({ data }) => {
        if (seq !== bookingReadSeqRef.current) return deferToNewer();
        // A failed fetch leaves the previous context in place.
        if (!data) return false;
        if (activeOrgIdRef.current !== originOrgId) return false;
        unconfirmedPoolsRef.current.clear();
        applyBookingCtx(data, originOrgId);
        return true;
      },
      () => (seq !== bookingReadSeqRef.current ? deferToNewer() : false)
    );
    latestBookingReadRef.current = read;
    return read;
  }, [isBookingMode, bookingId, currentOrg, applyBookingCtx]);

  useEffect(() => {
    fetchBookingCtx();
  }, [fetchBookingCtx]);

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
    expireResult,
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
    // The scanner view has no camera to save battery on.
    isFocused: isFocused && !scannerView,
    isPaused,
    onTimeout: onInactivityTimeout,
  });

  // Wire up the resetTimer ref so useScanProcessing.togglePause can call it
  resetTimerRef.current = resetInactivityTimer;

  // A camera paused before the switch to the scanner view must not come back
  // paused under "Use camera", and the paused layer must not sit over the
  // scanner view.
  const setIsPaused = scanProcessing.setIsPaused;
  useEffect(() => {
    if (scannerView) setIsPaused(false);
  }, [scannerView, setIsPaused]);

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
    setBookingCtx(null);
    // A count pad open for the previous workspace's asset closes with it.
    setBookingCountEditId(null);
    // Also invalidates any in-flight claim continuation: claimQrAndProceed
    // compares its originating org against this ref after its awaits and
    // drops the follow-up navigation when they differ (the claim itself may
    // have landed in the old org — irreversible — but we must not open the
    // create/link flow under the newly active workspace).
    activeOrgIdRef.current = currentOrg?.id;
    // setScanResult / lastScanRef / the two setState identities are stable, so
    // this effectively runs only when the active org changes (the mount run
    // is a no-op — the card starts null and both lists empty).
  }, [currentOrg?.id, setScanResult, lastScanRef]);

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
   * The camera's "same label, still in view" memory: a label held in front of
   * the camera counts once, and counts again only after it left the view.
   */
  const [cameraPresence] = useState(() => createCameraPresenceGate());

  /**
   * Shows what one more scan of a counted row did: its new count with the
   * +1, or the limit it has reached. The caller updates the row.
   *
   * @param fillable - The row is counted toward a full amount (check-out,
   *   check-in, release): at it, the card says "All N counted" rather than
   *   naming a limit.
   */
  const showCountStep = (
    title: string,
    step: ScanCountStep,
    unitOfMeasure: string | null | undefined,
    fillable = false
  ) => {
    if (step.kind === "counted") {
      const message = countedScanMessage(step.value, unitOfMeasure);
      flashFrame("success");
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      playScanSound();
      announce(`${title}, ${message}`);
      setScanResult({ type: "success", title, message });
      expireResult(1200);
      return;
    }
    const message = fillable
      ? allCountedMessage(step.max, unitOfMeasure)
      : scanLimitMessage(step.max, unitOfMeasure);
    flashFrame("duplicate");
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    announce(`${title}, ${message}`);
    setScanResult({ type: "duplicate", title, message });
    expireResult(1800);
  };

  /**
   * The two lists as last written. A repeat scan counts from these, not from
   * the scan handler's render: the next scan can start before the screen has
   * rendered the previous count, and counting from the render would write
   * the same +1 twice. A count writes its row here at once; the effects below
   * bring them back in line with state after every render.
   */
  const latestScannedItemsRef = useRef(scannedItems);
  const latestBookingItemsRef = useRef(bookingCheckinItems);
  useLayoutEffect(() => {
    latestScannedItemsRef.current = scannedItems;
  }, [scannedItems]);
  useLayoutEffect(() => {
    latestBookingItemsRef.current = bookingCheckinItems;
  }, [bookingCheckinItems]);

  /**
   * Whether a custody batch row counts its units by scan: a quantity row with
   * units to move. A row with none raises its blocker and is "Already
   * scanned" like any other.
   */
  const isCountedCustodyRow = (row: ScannedItem) => {
    const mode = custodyModeOf(action);
    return (
      mode !== null &&
      row.type === "asset" &&
      row.quantityFacts !== undefined &&
      unitsFor(mode, row.quantityFacts) > 0
    );
  };

  /** One more scan of a quantity row already in the custody batch. */
  const countCustodyRepeat = (scanned: ScannedItem) => {
    const mode = custodyModeOf(action);
    const row =
      latestScannedItemsRef.current.find((i) => i.qrId === scanned.qrId) ??
      scanned;
    const facts = row.quantityFacts;
    if (!mode || !facts) return;
    const step = countAfterScan(
      chosenQuantity(mode, facts, row.chosenQuantity),
      unitsFor(mode, facts)
    );
    if (step.kind === "counted") {
      latestScannedItemsRef.current = latestScannedItemsRef.current.map((i) =>
        i.qrId === row.qrId ? { ...i, chosenQuantity: step.value } : i
      );
      setRowQuantity(row.qrId, step.value);
    }
    showCountStep(
      row.title,
      step,
      facts.unitOfMeasure,
      mode === "release_custody"
    );
  };

  /**
   * Whether a booking list row counts its units by scan: a quantity row
   * being added, or a counted row on a check-out or check-in.
   */
  const isCountedBookingRow = (row: ScannedItem) =>
    isBookingQuantityMode
      ? row.assetType === "QUANTITY_TRACKED" && row.bookingQuantity != null
      : (isBookingCheckoutMode || isBookingCheckinMode) &&
        row.scanCount !== undefined;

  /** Sets a booking list row's units: from a scan or the count pad. */
  const setBookingRowCount = (targetId: string, value: number) => {
    setBookingCheckinItems((prev) =>
      prev.map((item) =>
        item.targetId !== targetId
          ? item
          : isBookingQuantityMode
          ? { ...item, bookingQuantity: value, submitError: undefined }
          : { ...item, scanCount: value, submitError: undefined }
      )
    );
  };

  /** One more scan of a counted row already in the booking list. */
  const countBookingRepeat = (scanned: ScannedItem) => {
    const row =
      latestBookingItemsRef.current.find(
        (i) => i.targetId === scanned.targetId
      ) ?? scanned;
    const step = isBookingQuantityMode
      ? countAfterScan(
          row.bookingQuantity,
          row.bookingQuantityMax ?? row.bookingQuantity ?? 0
        )
      : countAfterScan(row.scanCount, row.scanCountMax ?? row.scanCount ?? 0);
    if (step.kind === "counted") {
      latestBookingItemsRef.current = latestBookingItemsRef.current.map((i) =>
        i.targetId !== row.targetId
          ? i
          : isBookingQuantityMode
          ? { ...i, bookingQuantity: step.value }
          : { ...i, scanCount: step.value }
      );
      setBookingRowCount(row.targetId, step.value);
    }
    showCountStep(row.title, step, row.unitOfMeasure, !isBookingQuantityMode);
  };

  /**
   * The flow whose counted rows can be filled to their full amount in one
   * tap, or null: check-out and check-in on the booking scanner, release on
   * the Scan tab. Assign, booking add and the audit count scans only.
   */
  const fillableMode: FillableCountMode | null = isBookingCheckoutMode
    ? "checkout"
    : isBookingCheckinMode
    ? "checkin"
    : !isBookingMode && action === "release_custody"
    ? "release"
    : null;

  /**
   * Fills counted rows to their full amount: the rows named by key, or all
   * of them. Booking rows are keyed by targetId, custody rows by qrId.
   *
   * @param key - One row's key; omitted for every row.
   */
  const fillRows = (key?: string) => {
    if (fillableMode === "release") {
      const next = fillToFull(
        latestScannedItemsRef.current,
        (item) =>
          item.quantityFacts
            ? unitsFor("release_custody", item.quantityFacts)
            : null,
        (item, value) => ({
          ...item,
          chosenQuantity: value,
          submitError: undefined,
        }),
        key === undefined ? undefined : (item) => item.qrId === key
      );
      latestScannedItemsRef.current = next;
      setScannedItems(next);
      return;
    }
    if (fillableMode === "checkout" || fillableMode === "checkin") {
      const next = fillToFull(
        latestBookingItemsRef.current,
        (item) =>
          item.scanCount === undefined
            ? null
            : item.scanCountMax ?? item.scanCount,
        (item, value) => ({
          ...item,
          scanCount: value,
          submitError: undefined,
        }),
        key === undefined ? undefined : (item) => item.targetId === key
      );
      latestBookingItemsRef.current = next;
      setBookingCheckinItems(next);
    }
  };

  /**
   * The counted rows of the list being confirmed, for the lines that name a
   * row sent below its full amount.
   */
  const countedRowSummaries = (): CountedRowSummary[] => {
    if (fillableMode === "release") {
      return latestScannedItemsRef.current.flatMap((item) =>
        item.quantityFacts
          ? [
              {
                title: item.title,
                value: chosenQuantity(
                  "release_custody",
                  item.quantityFacts,
                  item.chosenQuantity
                ),
                max: unitsFor("release_custody", item.quantityFacts),
                unitOfMeasure: item.quantityFacts.unitOfMeasure,
              },
            ]
          : []
      );
    }
    return latestBookingItemsRef.current.flatMap((item) =>
      item.scanCount !== undefined
        ? [
            {
              title: item.title,
              value: item.scanCount,
              max: item.scanCountMax ?? item.scanCount,
              unitOfMeasure: item.unitOfMeasure,
            },
          ]
        : []
    );
  };

  /**
   * A confirm message with a line for each counted row sent below its full
   * amount ("Checking out 3 of 12 ...; 9 stay on the booking.").
   *
   * @param message - The confirm's own message.
   */
  const withCountedRowLines = (message: string) =>
    fillableMode
      ? withPartialLines(
          message,
          partialCountLines(fillableMode, countedRowSummaries())
        )
      : message;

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
    // `source` tells camera and hardware scans apart for the callers; every
    // scan is handled the same way here.
    async ({ data }: { data: string; source?: ScanSource }) => {
      if (!tryBeginScan(isProcessingRef, lastScanRef, data)) return;
      // Any source: a label a trigger press counted must not be counted
      // again by the camera that also sees it.
      cameraPresence.take(data, Date.now());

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

        // Early batch dedup by code id (saves a network call). A counted
        // quantity row takes the scan as one more unit instead.
        const repeatRow = isBatchAction(action)
          ? scannedItems.find((item) => isAlreadyScannedQr(plan, [item.qrId]))
          : undefined;
        if (repeatRow && isCountedCustodyRow(repeatRow)) {
          countCustodyRepeat(repeatRow);
          finalizeScan();
          return;
        }
        if (repeatRow) {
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
            message:
              feedback.tone === "not_found"
                ? withReadValue(data, feedback.message)
                : feedback.message,
          });
          finalizeScan();
          return;
        }

        // The claim and link flows below key on this: see claimableQrId.
        const qrId = claimableQrId(plan, outcome);

        if (outcome.kind === "qr") {
          // ── Shelf QR / SAM path ──
          const {
            data: qrData,
            error,
            errorDetails,
            status: qrStatus,
          } = outcome.answer;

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
            } else if (qrStatus === 404) {
              announce("Not found");
              setScanResult({
                type: "not_found",
                title: "Not found",
                message: withReadValue(data, NOT_IN_WORKSPACE_MESSAGE),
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
              announce("Not found");
              setScanResult({
                type: "not_found",
                title: "Not found",
                // A barcode lookup that answered with no asset is a code no
                // workspace of this person has; any other failure keeps the
                // server's reason after the value read.
                message: withReadValue(
                  data,
                  barcodeError && outcome.answer.status !== 404
                    ? barcodeError
                    : NOT_IN_WORKSPACE_MESSAGE
                ),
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
              const { eligible, reason } = eligibleKitMembers(
                { id: kit.id, name: kit.name, assets: kit.assets },
                bookingCtx,
                new Set(bookingCheckinItems.map((item) => item.targetId))
              );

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

              expireResult(1200);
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

            expireResult(1200);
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
            if (
              bookingCheckinItems.some(
                (item) => item.type === "kit" && item.targetId === kit!.id
              )
            ) {
              flashFrame("duplicate");
              Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Warning
              );
              setScanResult({
                type: "duplicate",
                title: "Already Scanned",
                message: "This kit is already in your list.",
              });
              finalizeScan();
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

            expireResult(1200);
            finalizeScan();
            return;
          }

          if (action === "view") {
            flashFrame("success");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            playScanSound();
            announce("Kit scanned successfully");
            const kitDetailId = kit.id;
            // The card stays on the scanner; Open goes to the kit, and the
            // next scan replaces the card.
            setScanResult({
              type: "success",
              title: kit.name,
              message: `Kit \u00b7 ${kit._count.assets} asset${
                kit._count.assets === 1 ? "" : "s"
              }`,
              replaceable: true,
              action: {
                label: "Open",
                icon: "open-outline",
                onPress: () => {
                  // Cross-surface nav must go through pushIntoTab so the
                  // Assets stack (which hosts the kits screens) is rooted and
                  // "back" works.
                  pushIntoTab(
                    "/(tabs)/assets",
                    `/(tabs)/assets/kits/${kitDetailId}`
                  );
                  dismissResult();
                },
              },
            });
            finalizeScan();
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

          expireResult(1200);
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
          // Check duplicate
          const existingItem = bookingCheckinItems.find(
            (item) => item.targetId === asset.id
          );
          if (existingItem) {
            // A counted row takes the scan as one more unit.
            if (isCountedBookingRow(existingItem)) {
              countBookingRepeat(existingItem);
              finalizeScan();
              return;
            }
            flashFrame("duplicate");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
            setScanResult({
              type: "duplicate",
              title: "Already Scanned",
              message: isBookingAddMode
                ? "This asset is already in your list."
                : isBookingCheckoutMode
                ? "This asset is already in your check-out list."
                : "This asset is already in your check-in list.",
            });
            finalizeScan();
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
            archived: isArchivedAsset(asset),
            assetModelId: asset.assetModelId ?? null,
            assetType: asset.type,
            unitOfMeasure: asset.unitOfMeasure ?? null,
          };

          // ADD mode: no scan-time eligibility gate — the blockers handle
          // ineligible items with one-tap fixes (web parity).
          if (isBookingAddMode) {
            // Quantity-tracked: joins with one more unit than the booking
            // holds, capped at what this booking's window still has free (web
            // parity: the scan drawer's per-row quantity input, capped at
            // `pickerMeta.maxAllowed`). An archived one joins flagged, like
            // any archived scan. The lookup keeps the scan lock, so a second
            // scan of the same asset waits and then counts on this row.
            if (
              isBookingQuantityMode &&
              newItem.assetType === "QUANTITY_TRACKED" &&
              !newItem.archived
            ) {
              await addBookingQuantityRow(newItem, asset.quantity ?? null);
              finalizeScan();
              return;
            }
            setBookingCheckinItems((prev) => [newItem, ...prev]);
            // An archived asset joins the list flagged, so the card says so
            // now rather than "added" and leaving the blocker to explain.
            if (newItem.archived) {
              flashFrame("error");
              Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Warning
              );
              setScanResult({
                type: "error",
                title: asset.title,
                message: archivedScanNote(
                  isBookingFulfilMode ? "booking_fulfil" : "booking_add"
                ),
              });
              expireResult(1800);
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

            expireResult(1200);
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

          // A pool whose last send may have gone through waits for the
          // booking to be read again before it counts.
          if (unconfirmedPoolsRef.current.has(asset.id)) {
            fetchBookingCtx();
            flashFrame("error");
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
            setScanResult({
              type: "error",
              title: asset.title,
              message: "Checking the booking. Scan again in a moment.",
            });
            finalizeScan();
            return;
          }

          // CHECK-OUT mode has its own gates: the booking's own row carries
          // the quantity counts a scanned QR does not, so eligibility is
          // decided there rather than on the asset's global status alone.
          if (isBookingCheckoutMode) {
            const blocker = checkoutBlocker(asset, bookingCtx);
            if (blocker) {
              flashFrame("error");
              Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Warning
              );
              setScanResult({ type: "error", ...blocker });
              finalizeScan();
              return;
            }

            // A pool counts 1 unit per scan, up to what is left to go out.
            const row = bookingCtx.bookedAssets.find((a) => a.id === asset.id);
            const cap = bookingScanCap("checkout", row);
            if (cap !== null) {
              setBookingCheckinItems((prev) => [
                { ...newItem, scanCount: 1, scanCountMax: cap },
                ...prev,
              ]);
              showCountStep(
                asset.title,
                { kind: "counted", value: 1 },
                newItem.unitOfMeasure
              );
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
              message: `Added to check-out (${
                bookingCheckinItems.length + 1
              } items)`,
            });

            expireResult(1200);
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

          // A pool is judged by the units this booking has out, and counts
          // 1 unit per scan up to them. Its status and the checked-in set
          // are whole-asset facts that say nothing about this booking's units.
          const checkinRow = bookingCtx.bookedAssets.find(
            (a) => a.id === asset.id
          );
          const checkinCap = bookingScanCap("checkin", checkinRow);
          if (checkinCap !== null) {
            const blocker = quantityCheckinBlocker(asset, checkinRow);
            if (blocker) {
              flashFrame("error");
              Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Warning
              );
              setScanResult({ type: "error", ...blocker });
              finalizeScan();
              return;
            }
            setBookingCheckinItems((prev) => [
              { ...newItem, scanCount: 1, scanCountMax: checkinCap },
              ...prev,
            ]);
            showCountStep(
              asset.title,
              { kind: "counted", value: 1 },
              newItem.unitOfMeasure
            );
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
              message: `"${asset.title}" is ${formatStatus(
                asset.status
              ).toLowerCase()}, not checked out.`,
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

          expireResult(1200);
          finalizeScan();
          return;
        }

        // ── VIEW mode: a result card with Open, staying on the scanner ──
        if (action === "view") {
          // The shared status helper, so the card reads as the item screen
          // does. An archived asset reads "Archived".
          const statusLabel = formatStatus(assetBadgeStatus(asset));
          const assetDetailId = asset.id;

          flashFrame("success");
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          playScanSound();
          announce("Code scanned successfully");
          setScanResult({
            type: "success",
            title: asset.title,
            message: [
              asset.category?.name || "Asset",
              statusLabel,
              asset.location?.name,
            ]
              .filter(Boolean)
              .join(" \u00b7 "),
            replaceable: true,
            action: {
              label: "Open",
              icon: "open-outline",
              onPress: () => {
                // Cross-surface nav must go through pushIntoTab so the Assets
                // tab is rooted at its list and "back" works (navigation.ts).
                pushIntoTab(
                  "/(tabs)/assets",
                  `/(tabs)/assets/${assetDetailId}`
                );
                dismissResult();
              },
            },
          });
          finalizeScan();
          return;
        }

        // ── BATCH mode: add to list ──
        const existingBatchRow = scannedItems.find(
          (item) => item.type === "asset" && item.targetId === asset!.id
        );
        if (existingBatchRow && isCountedCustodyRow(existingBatchRow)) {
          countCustodyRepeat(existingBatchRow);
          finalizeScan();
          return;
        }
        if (existingBatchRow) {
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
          archived: isArchivedAsset(asset),
          assetType: asset.type,
          quantityFacts,
          // A quantity row starts at 1 unit; each repeat scan adds 1. A row
          // with nothing to move keeps no count and raises its blocker.
          chosenQuantity:
            custodyMode &&
            quantityFacts &&
            unitsFor(custodyMode, quantityFacts) > 0
              ? 1
              : undefined,
        };

        setScannedItems((prev) => [newItem, ...prev]);
        // An archived asset joins the list flagged by its blocker; the card
        // says why at once instead of "added".
        if (newItem.archived && isBatchAction(action)) {
          flashFrame("error");
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          setScanResult({
            type: "error",
            title: asset.title,
            message: archivedScanNote(action as BatchScanAction),
          });
          expireResult(1800);
          finalizeScan();
          return;
        }
        if (newItem.chosenQuantity !== undefined) {
          showCountStep(
            asset.title,
            { kind: "counted", value: newItem.chosenQuantity },
            quantityFacts?.unitOfMeasure
          );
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

        expireResult(1200);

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
    // why: finalizeScan, isProcessingRef, lastScanRef, setIsProcessing and
    // setScanResult are stable across renders (refs and setState identities) or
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
   * True from a booking result dialog until its OK: that tap clears the list,
   * so a scan taken in between would be added and then lost.
   */
  const ackPendingRef = useRef(false);

  /**
   * True while camera scans wait: a count pad is open over the camera, or a
   * View-mode card asks for a choice (claim, link, switch workspace) until it
   * is dismissed. The item card does not hold the camera; the next scan
   * replaces it.
   */
  const cameraHeld =
    // A list being sent: a unit counted now would not be in the request, and
    // the success OK clears the list.
    isSubmitting ||
    isBookingSubmitting ||
    quantityEditQrId !== null ||
    bookingPadOpen ||
    sourcePrompt !== null ||
    Boolean(
      scanResult &&
        !scanResult.replaceable &&
        action === "view" &&
        !isBookingMode
    );

  /**
   * The camera's frame callback. A label still in view since the screen took
   * it is the same scan (see createCameraPresenceGate). Every frame reaches
   * that memory, held or not, so a label kept in view while a pad is open
   * does not count again when it closes. A running lookup is refused by the
   * handler's processing lock.
   */
  const handleCameraFrame = useCallback(
    (event: { data: string }) => {
      if (cameraPresence.isStillInView(event.data, Date.now())) return;
      // From a send's result dialog until its OK, which clears the list.
      if (cameraHeld || ackPendingRef.current) return;
      // The label left the view and came back: a new scan, so the cooldown's
      // same-code memory must not drop it.
      if (lastScanRef.current === event.data) lastScanRef.current = "";
      // "Use camera" is for one scan: the scanner view comes back.
      if (oneShotCamera) setOneShotCamera(false);
      return handleBarCodeScanned(event);
    },
    [
      cameraPresence,
      cameraHeld,
      handleBarCodeScanned,
      lastScanRef,
      oneShotCamera,
    ]
  );
  // Frames are never dropped before handleCameraFrame: it decides itself, so
  // the presence memory sees every one.
  const handleCameraScan = useCameraScanHandler(handleCameraFrame, false);

  /**
   * True while a batch or booking request is being sent: a scan added now
   * would not be in the request, so hardware scans wait for it to finish.
   */
  const sendingRef = useRef(false);
  useEffect(() => {
    sendingRef.current = isSubmitting || isBookingSubmitting;
  }, [isSubmitting, isBookingSubmitting]);

  /** The scanner view, for callbacks that must not change identity with it. */
  const scannerViewRef = useRef(scannerView);
  useLayoutEffect(() => {
    scannerViewRef.current = scannerView;
  }, [scannerView]);

  /** Whether a hardware scan may start now (see useHardwareScanQueue). */
  const canTakeHardwareScan = useCallback(
    () =>
      !isProcessingRef.current &&
      !ackPendingRef.current &&
      !sendingRef.current &&
      !bookingRefreshPendingRef.current,
    [isProcessingRef]
  );

  /**
   * A hardware scan. Each trigger press is deliberate, so the camera's
   * same-code memory is cleared first: pressing the trigger on the same label
   * again gets an answer instead of silence. The queue drops the same code
   * sent twice within HARDWARE_REPEAT_MS (one press the scanner sent twice).
   */
  const handleHardwareScan = useCallback(
    (code: string) => {
      // The camera's cooldown timer would otherwise clear this scan's code
      // mid-lookup and let a camera frame of the same label straight in.
      cancelCooldown();
      lastScanRef.current = "";
      // A scanner used while the camera shows: the hint to offer scanner mode.
      if (!scannerViewRef.current) noteHardwareScan();
      return handleBarCodeScanned({ data: code, source: "hardware" });
    },
    [handleBarCodeScanned, lastScanRef, cancelCooldown]
  );

  /**
   * The screen catches hardware scans while nothing else is asking for input.
   * The count pads catch them themselves while open; pickers and the
   * check-out source sheet are typed in or tapped, so scans wait.
   */
  const hardwareScanActive =
    isFocused &&
    !devScanVisible &&
    !showCustodyPicker &&
    !showLocationPicker &&
    !bookingPadOpen &&
    quantityEditQrId === null &&
    sourcePrompt === null;

  /** Workspace and action: a code typed in one never runs in another. */
  const hardwareScanScope = `${currentOrg?.id ?? ""}:${action}`;

  const hardwareScans = useHardwareScanQueue({
    active: hardwareScanActive,
    canScan: canTakeHardwareScan,
    onScan: handleHardwareScan,
  });

  /**
   * Whether the hidden scan field holds focus. In the scanner view, when the
   * screen wants scans but the field has lost focus for longer than a
   * refocus takes, the view says "Scanner paused. Tap to resume".
   */
  const [catcherFocused, setCatcherFocused] = useState(true);
  const [scannerPaused, setScannerPaused] = useState(false);
  /** Bumped by "Tap to resume": the catcher takes focus back. */
  const [resumeCount, setResumeCount] = useState(0);
  const wantsScannerFocus = scannerView && hardwareScanActive;
  useEffect(() => {
    if (!wantsScannerFocus || catcherFocused) {
      setScannerPaused(false);
      return;
    }
    // Longer than the catcher's own refocus, so a blur it recovers from by
    // itself never shows the message.
    const timer = setTimeout(() => setScannerPaused(true), 800);
    return () => clearTimeout(timer);
  }, [wantsScannerFocus, catcherFocused]);

  /** "Tap to resume": close whatever keyboard holds focus and take it back. */
  const resumeScanner = useCallback(() => {
    Keyboard.dismiss();
    setResumeCount((count) => count + 1);
  }, []);

  // A waiting code belongs to the workspace and action it was typed in: a
  // switch drops it instead of replaying it elsewhere.
  useEffect(() => {
    hardwareScans.clear();
  }, [currentOrg?.id, action, hardwareScans]);

  /**
   * Refuses a booking submit while a scan is still being looked up. The
   * request takes the list as it is now; the lookup would add its row after,
   * and the success OK clears the list, so that row would be dropped unsent.
   * Checked when the drawer's submit is tapped and again when it is confirmed.
   *
   * @returns True when the submit must not start.
   */
  const refuseWhileScanning = () => {
    if (bookingRefreshPendingRef.current) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      Alert.alert(
        "Refreshing booking",
        "Wait for the booking to refresh, then try again."
      );
      return true;
    }
    // A quantity row's availability lookup holds the scan lock too.
    if (!isProcessingRef.current) return false;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    Alert.alert(
      "Still reading a scan",
      "Wait for the last scan to finish, then try again."
    );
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
    if (refuseWhileScanning()) return;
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
      Alert.alert(confirm.title, withCountedRowLines(confirm.message), [
        { text: "Cancel", style: "cancel" },
        {
          text: confirm.confirmLabel,
          style: "destructive",
          // The list as it is now: a repeat scan may have counted another
          // unit while the confirm was open.
          onPress: () =>
            !refuseWhileScanning() &&
            void runCustodySubmit(
              "release_custody",
              planCustodySubmit(
                "release_custody",
                latestScannedItemsRef.current
              ),
              audience
            ),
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
        // The list as it is now: a repeat scan may have counted another unit
        // while the confirm was open.
        onPress: () =>
          !refuseWhileScanning() &&
          void runCustodySubmit(
            "assign_custody",
            planCustodySubmit("assign_custody", latestScannedItemsRef.current),
            audience,
            member.id
          ),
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

    // Assets the server refused because they are archived: only these rows
    // are marked, and they now read "Archived" and raise their blocker.
    const archivedAssetIds = archivedIdsFromError(
      "errorDetails" in assetResult ? assetResult.errorDetails : null
    );
    const archivedSet = new Set(archivedAssetIds);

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
        .map((item) => ({
          ...item,
          submitError: summary.rowErrors[item.qrId],
          archived:
            item.archived ||
            (item.type === "asset" && archivedSet.has(item.targetId)),
        }))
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
   * Adds a freshly scanned quantity-tracked asset to the booking add list with
   * one unit more than the booking holds. The cap comes from the server so
   * the row cannot ask for units the add call would refuse; the pool size is
   * the fallback for an older server. The number becomes the booking's total
   * for the asset, so an asset the booking already holds counts on from it.
   */
  const addBookingQuantityRow = async (
    item: ScannedItem,
    poolQuantity: number | null
  ) => {
    if (!currentOrg || !bookingId) return;
    const originOrgId = currentOrg.id;
    const { data } = await api.bookingAssetAvailability(
      currentOrg.id,
      bookingId,
      [item.targetId]
    );
    // The workspace changed while this was in flight: the asset belongs to
    // the one that was open, so it must not reach the new one's list.
    if (activeOrgIdRef.current !== originOrgId) return;
    const facts = data?.availability?.[0];
    // The number sent replaces what the booking holds, so without the
    // booking's own count a scan could lower it. Ask for another scan.
    if (!facts) {
      flashFrame("error");
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      setScanResult({
        type: "error",
        title: item.title,
        message: "Couldn't read this booking's units. Scan again.",
      });
      return;
    }
    // Absent (an older server): what the booking holds is unknown, so the
    // total cannot be set. Null means it holds none.
    if (facts.bookedQuantity === undefined) {
      flashFrame("error");
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      setScanResult({
        type: "error",
        title: item.title,
        message: "Couldn't read this booking's units. Scan again.",
      });
      return;
    }
    const held = facts.bookedQuantity ?? undefined;
    const cap = bookingQuantityCap({
      available: facts.bookable,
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
    const step = countAfterScan(held, cap);
    setBookingCheckinItems((prev) => [
      {
        ...item,
        bookingQuantity: step.value,
        bookingQuantityMax: cap,
        bookingQuantityHeld: held,
      },
      ...prev,
    ]);
    showCountStep(item.title, step, item.unitOfMeasure);
  };

  /** Drawer chip tap: open the count pad for a counted row. */
  const editBookingItemCount = (targetId: string) => {
    const item = bookingCheckinItems.find((i) => i.targetId === targetId);
    if (item && isCountedBookingRow(item)) setBookingCountEditId(targetId);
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
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Add",
          onPress: async () => {
            if (refuseWhileScanning()) return;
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
              const archivedAssetIds = archivedIdsFromError(errorDetails);
              setBookingCheckinItems((prev) =>
                markArchivedRows(prev, archivedAssetIds)
              );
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
            ackPendingRef.current = true;
            Alert.alert(
              "Done",
              `Added ${count} item${count === 1 ? "" : "s"} to "${
                bookingName || "the booking"
              }".${leftOutNote ? ` ${leftOutNote}` : ""}`,
              [
                {
                  text: "OK",
                  onPress: () => {
                    ackPendingRef.current = false;
                    setBookingCheckinItems([]);
                    lastScanRef.current = "";
                    // The dirty flag forces the detail to refetch past its
                    // 60s freshness gate (router params don't reach an
                    // already-mounted screen, so a ?refresh token can't).
                    markBookingDirty(bookingId);
                    leaveAfterSubmit();
                  },
                },
              ]
            );
          },
        },
      ]
    );
  };

  /**
   * Run a check-out send, first asking "Where do the units come from?" when
   * `questions` is non-empty. The answers ride on the send; the sheet stays
   * open until the send succeeds (the send closes it), so a refusal keeps
   * every answer for a retry. No other sheet is open here: both callers run
   * from the drawer's submit, through an Alert.
   *
   * @param questions The source questions this check-out reaches.
   * @param send The request, given the sheet's answers when it asked.
   */
  const askSourcesThen = (
    questions: CheckoutSourceQuestion[],
    send: (sourceLocations?: Record<string, string | null>) => Promise<void>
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
      // already in this booking. The source sheet, if open, keeps its answers.
      fetchBookingCtx();
      // An archived refusal names its rows: mark those, so the operator
      // removes them and checks out the rest.
      const archivedAssetIds = archivedIdsFromError(errorDetails);
      setBookingCheckinItems((prev) =>
        markArchivedRows(prev, archivedAssetIds)
      );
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
    ackPendingRef.current = true;
    Alert.alert("Checked out", message, [
      {
        text: "OK",
        onPress: () => {
          ackPendingRef.current = false;
          setBookingCheckinItems([]);
          lastScanRef.current = "";
          markBookingDirty(bookingId);
          leaveAfterSubmit();
        },
      },
    ]);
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
    const { data: fresh } = await api.booking(bookingId, currentOrg.id);
    setIsBookingSubmitting(false);

    let match = fulfilMatch;
    if (fresh) {
      match = matchScansToReservations(
        bookingCheckinItems,
        toOutstandingReservations(fresh.booking.modelRequests)
      );
      applyBookingCtx(fresh, currentOrg.id);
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
    const send = () =>
      askSourcesThen(questions, (sourceLocations) =>
        submitBookingFulfil(assetIds, kitIds, match.matched, sourceLocations)
      );

    const unassignedConfirm = unassignedCheckoutConfirm(match.unassigned);
    if (unassignedConfirm) {
      Alert.alert(unassignedConfirm.title, unassignedConfirm.message, [
        { text: "Cancel", style: "cancel" },
        { text: unassignedConfirm.confirmLabel, onPress: send },
      ]);
      return;
    }

    Alert.alert(
      "Assign & check out",
      `Assign and check out the ${count} scanned unit${
        count === 1 ? "" : "s"
      } on "${bookingName || "this booking"}"?`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Check out", onPress: send },
      ]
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

  /**
   * Whether a failed send may still have moved units: no answer at all, or a
   * server error, which can come after the write (a 4xx is a refusal before
   * anything moves).
   *
   * @param status - The response status, absent when nothing answered.
   */
  const isUncertainFailure = (status: number | undefined) =>
    status === undefined || status >= 500;

  /**
   * A counted check-out or check-in got no answer it can trust: it may have
   * gone through.
   * A counted row sends a number of units, so sending it again could move
   * them twice; it leaves the list, and the booking is read again (here and
   * on the booking screen) so the next scans count against what is left. Rows sent as bare ids stay:
   * a bare id moves every remaining unit, so a second send moves nothing more.
   *
   * @param flow - The words for the message.
   * @param sent - The list that was sent.
   */
  const dropCountedRowsAfterNoAnswer = (
    flow: "check-out" | "check-in",
    sent: ScannedItem[]
  ) => {
    const counted = new Set(
      sent.filter((i) => i.scanCount !== undefined).map((i) => i.targetId)
    );
    counted.forEach((id) => unconfirmedPoolsRef.current.add(id));
    fetchBookingCtx();
    // The booking screen the operator checks next must read it again too,
    // past its freshness window; a check-out may also have changed its status
    // in the bookings list.
    if (bookingId) markBookingDirty(bookingId);
    if (flow === "check-out") markBookingsListDirty();
    if (counted.size === 0) {
      Alert.alert(
        "No answer",
        `The ${flow} may have gone through. Check the booking before you send it again.`
      );
      return;
    }
    setBookingCheckinItems((prev) =>
      prev.filter((i) => !counted.has(i.targetId))
    );
    Alert.alert(
      "No answer",
      `The ${flow} may have gone through. Counted items left the list so they cannot be sent twice: check the booking, then scan any that did not go.`
    );
  };

  const handleBookingCheckin = () => {
    if (refuseWhileScanning()) return;
    if (!bookingId || !currentOrg || bookingCheckinItems.length === 0) return;

    // Counted now, from the list: the request carries member asset ids, so the
    // server's reply cannot tell a scanned kit from its assets.
    const batch = bookingBatchCounts;
    Alert.alert(
      "Check In Assets",
      withCountedRowLines(
        describeBatchConfirm({
          direction: "checkin",
          counts: batch,
          bookingName,
        })
      ),
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Check In",
          onPress: async () => {
            if (refuseWhileScanning()) return;
            setIsBookingSubmitting(true);
            // The list as it is now: a repeat scan may have counted another
            // unit since the confirm opened.
            const sent = latestBookingItemsRef.current;
            const allIds = sent.map((i) => i.targetId);
            // Counted pools send their units; everything else a bare id.
            const { assetIds, checkins } = bookingCountRequest(
              "checkin",
              sent,
              bookingCtx?.bookedAssets ?? []
            );
            const timeZone = (() => {
              try {
                return (
                  Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
                );
              } catch {
                return "UTC";
              }
            })();

            const {
              data: result,
              error,
              status,
            } = await api.partialCheckinBooking(
              currentOrg.id,
              bookingId,
              assetIds,
              timeZone,
              checkins.length > 0 ? checkins : undefined,
              // Every row here was scanned.
              BOOKING_METHOD.scanned
            );
            setIsBookingSubmitting(false);

            if (error) {
              if (isUncertainFailure(status)) {
                dropCountedRowsAfterNoAnswer("check-in", sent);
                return;
              }
              Alert.alert("Error", error);
              return;
            }

            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            playScanSound();
            // A booking read still in flight predates this check-in: its
            // answer must not restore the counts from before it.
            bookingReadSeqRef.current += 1;
            // Keep the scan-time gates honest for follow-up scans: the
            // assets just submitted are now checked in, but the fetched
            // context predates the submit.
            setBookingCtx((prev) => {
              if (!prev) return prev;
              const bookedAssets = rowsAfterCountedSubmit(
                "checkin",
                prev.bookedAssets,
                sent
              );
              // A pool with units still out is not checked in: a kit scan
              // must still offer it.
              const fullyIn = allIds.filter(
                (id) =>
                  (bookingScanCap(
                    "checkin",
                    bookedAssets.find((a) => a.id === id)
                  ) ?? 0) === 0
              );
              return {
                ...prev,
                checkedInAssetIds: new Set([
                  ...prev.checkedInAssetIds,
                  ...fullyIn,
                ]),
                bookedAssets,
              };
            });
            // Units left on a counted pool are sized by the server: a read
            // that landed around this send could already include it.
            if (sent.some((item) => item.scanCount !== undefined)) {
              fetchBookingCtx();
            }
            const msg = describeBatchResult({
              direction: "checkin",
              counts: batch,
              isComplete: result?.isComplete,
              bookingName,
            });
            ackPendingRef.current = true;
            Alert.alert("Checked In", msg, [
              {
                text: "OK",
                onPress: () => {
                  ackPendingRef.current = false;
                  setBookingCheckinItems([]);
                  lastScanRef.current = "";
                  // The check-in mutated the booking — flag the detail to
                  // refetch past its freshness gate on next focus.
                  markBookingDirty(bookingId);
                  if (result?.isComplete) leaveAfterSubmit();
                },
              },
            ]);
          },
        },
      ]
    );
  };

  /**
   * Send a confirmed scan-to-check-out batch and report what went out.
   *
   * @param batch What the drawer and its confirm named, counted from the list
   *   before the submit: the request carries member asset ids, so the server's
   *   reply cannot tell a scanned kit from its assets.
   * @param sent The scan list as the confirm named it: counted pools send
   *   their units, every other row a bare id.
   * @param sourceLocations The source sheet's answers, when it asked.
   */
  const submitBookingCheckout = async (
    batch: SelectionCounts,
    sent: ScannedItem[],
    sourceLocations?: Record<string, string | null>
  ) => {
    if (!bookingId || !currentOrg || sent.length === 0) return;
    const { assetIds, checkouts } = bookingCountRequest(
      "checkout",
      sent,
      bookingCtx?.bookedAssets ?? []
    );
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

    const {
      data: result,
      error,
      status,
    } = await api
      .partialCheckoutBooking(
        currentOrg.id,
        bookingId,
        assetIds,
        timeZone,
        checkouts.length > 0 ? checkouts : undefined,
        sourceLocations,
        // Every row here was scanned.
        BOOKING_METHOD.scanned
      )
      .finally(() => {
        bookingSubmitLock.current = false;
        setIsBookingSubmitting(false);
      });

    if (error) {
      if (isUncertainFailure(status)) {
        setSourcePrompt(null);
        dropCountedRowsAfterNoAnswer("check-out", sent);
        return;
      }
      // The source sheet, if open, stays up with its answers for a retry.
      Alert.alert("Error", error);
      return;
    }

    setSourcePrompt(null);

    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    playScanSound();
    // Keep the scan-time gates honest for follow-up scans: the assets just
    // submitted are now out, and the booking may have left RESERVED, but the
    // fetched context predates the submit.
    const submittedIds = new Set(sent.map((item) => item.targetId));
    // A booking read still in flight predates this check-out: its answer
    // must not restore the counts from before it.
    bookingReadSeqRef.current += 1;
    setBookingCtx((prev) => {
      if (!prev) return prev;
      const bookedAssets = rowsAfterCountedSubmit(
        "checkout",
        prev.bookedAssets,
        sent
      );
      // A question belongs to a slice that has not gone out yet. This send
      // took every sent pool's slice out, so its question is answered, units
      // left or not, and the next batch must not ask it again.
      return {
        ...prev,
        bookingStatus: result?.booking.status ?? prev.bookingStatus,
        bookedAssets,
        checkoutSourceQuestions: prev.checkoutSourceQuestions.filter(
          (question) => !submittedIds.has(question.assetId)
        ),
      };
    });
    // Units left on a counted pool are sized by the server, not here.
    if (sent.some((item) => item.scanCount !== undefined)) fetchBookingCtx();
    // The batch is named as the drawer and its confirm named it; only the
    // server can say whether anything is left to check out, and whether it
    // skipped an asset another check-out already took.
    ackPendingRef.current = true;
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
      [
        {
          text: "OK",
          onPress: () => {
            ackPendingRef.current = false;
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
      ]
    );
  };

  const handleBookingCheckout = async () => {
    if (refuseWhileScanning()) return;
    if (!bookingId || !currentOrg || bookingCheckinItems.length === 0) return;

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
      const { data: fresh } = await api.booking(bookingId, currentOrg.id);
      setIsBookingSubmitting(false);
      if (fresh) {
        applyBookingCtx(fresh, currentOrg.id);
        allQuestions = fresh.checkoutSourceQuestions ?? [];
      }
      unassignedConfirm = unassignedCheckoutConfirm(
        fresh
          ? toOutstandingReservations(fresh.booking.modelRequests)
          : bookingCtx.outstandingModelRequests
      );
    }

    // A counted pool sends the units scanned; a bare id sends every unit it
    // still has to go out. A pool kept at two or more locations is asked
    // where they come from after the confirm and before the send.
    // The questions and the request come from one list, taken when the
    // operator confirms: a repeat scan during the booking read or the confirm
    // is in both. Scans wait while the source sheet is open.
    const send = () => {
      const sent = latestBookingItemsRef.current;
      const { assetIds, checkouts } = bookingCountRequest(
        "checkout",
        sent,
        bookingCtx?.bookedAssets ?? []
      );
      const questions = questionsForCheckouts(allQuestions, [
        ...assetIds.map((assetId) => ({ assetId })),
        ...checkouts,
      ]);
      askSourcesThen(questions, (sourceLocations) =>
        submitBookingCheckout(batch, sent, sourceLocations)
      );
    };

    if (unassignedConfirm) {
      Alert.alert(
        unassignedConfirm.title,
        withCountedRowLines(unassignedConfirm.message),
        [
          { text: "Cancel", style: "cancel" },
          { text: unassignedConfirm.confirmLabel, onPress: send },
        ]
      );
      return;
    }

    Alert.alert(
      "Check Out Assets",
      withCountedRowLines(
        describeBatchConfirm({
          direction: "checkout",
          counts: batch,
          bookingName,
        })
      ),
      [
        { text: "Cancel", style: "cancel" },
        { text: "Check Out", onPress: send },
      ]
    );
  };

  // ── Permission states ───────────────────────────────
  // The scanner view needs no camera, so no camera permission either.

  if (!scannerMode.loaded || (!scannerView && !permission)) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator size="large" color={colors.muted} />
      </View>
    );
  }

  if (!scannerView && permission && !permission.granted) {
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
        {oneShotCamera && (
          <TouchableOpacity onPress={() => setOneShotCamera(false)}>
            <Text style={styles.messageBody}>Back to scanner</Text>
          </TouchableOpacity>
        )}
      </View>
    );
  }

  /**
   * "Use camera": the camera for one scan. Asks for camera permission first,
   * so a refusal keeps the scanner view instead of a permission screen.
   */
  const openCameraOnce = async () => {
    if (!permission?.granted) {
      if (permission && !permission.canAskAgain) {
        Alert.alert(
          "Camera access needed",
          "Allow camera access in Settings to scan with the camera.",
          [
            { text: "Cancel", style: "cancel" },
            {
              text: "Open Settings",
              onPress: () => void openAppSettings(CAMERA_SETTINGS_FALLBACK),
            },
          ]
        );
        return;
      }
      const answer = await requestPermission();
      if (!answer.granted) return;
    }
    setOneShotCamera(true);
  };

  /** The camera failed to start; see cameraStateAfter in lib/scanner-mode. */
  const handleCameraMountError = () => {
    noteCameraEvent("mountError");
    if (oneShotCamera) {
      setOneShotCamera(false);
      Alert.alert(
        "Camera unavailable",
        "The camera could not start. Scan with the scanner or enter the code."
      );
    }
  };

  /** Why the banner offers scanner mode, or null when it doesn't show. */
  const scannerModeOffer = shouldOfferScannerMode(scannerMode)
    ? scannerMode.handheld
      ? ("handheld" as const)
      : ("hardware" as const)
    : null;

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
      // The row reads "Archived", never the status it is frozen in.
      status: item.archived ? ARCHIVED_BADGE_STATUS : item.status,
      quantity:
        custodyMode && facts && cap > 0
          ? {
              value: chosenQuantity(custodyMode, facts, item.chosenQuantity),
              max: cap,
              unitOfMeasure: facts.unitOfMeasure,
              // A release usually gives everything back: "All" is one tap.
              fillable: custodyMode === "release_custody",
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
  // The booking list as its drawer shows it: an archived row reads
  // "Archived", a row the last submit refused carries the reason, and a
  // quantity-tracked row being added carries its units and cap.
  const bookingDrawerItems = bookingCheckinItems.map((item) => ({
    ...item,
    status: item.archived ? ARCHIVED_BADGE_STATUS : item.status,
    quantity:
      isBookingQuantityMode && item.bookingQuantity != null
        ? {
            value: item.bookingQuantity,
            max: item.bookingQuantityMax ?? item.bookingQuantity,
            unitOfMeasure: item.unitOfMeasure ?? null,
          }
        : !isBookingQuantityMode && item.scanCount !== undefined
        ? {
            value: item.scanCount,
            max: item.scanCountMax ?? item.scanCount,
            unitOfMeasure: item.unitOfMeasure ?? null,
            // Check-out and check-in rows fill to their full amount in a tap.
            fillable: true,
          }
        : undefined,
    error: item.submitError,
  }));
  // The booking row whose count pad is open, with its cap and current value.
  const bookingCountEditItem = bookingCountEditId
    ? bookingDrawerItems.find((item) => item.targetId === bookingCountEditId) ??
      null
    : null;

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
    // A list is being sent, or its result waits for OK: a typed code waits too,
    // as camera and scanner scans do.
    if (sendingRef.current || ackPendingRef.current) {
      Alert.alert(
        "Sending",
        "Wait for the list to finish sending, then enter the code."
      );
      return;
    }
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
      {scannerView && !cameraMissing && (
        <TouchableOpacity
          testID="scanner-use-camera"
          style={styles.devScanToggle}
          onPress={() => void openCameraOnce()}
          accessibilityLabel="Use camera for one scan"
          accessibilityRole="button"
          activeOpacity={0.7}
        >
          <Ionicons name="camera-outline" size={16} color="#fff" />
          <Text style={styles.devScanToggleText}>Use camera</Text>
        </TouchableOpacity>
      )}
      {oneShotCamera && !scannerView && (
        <TouchableOpacity
          testID="scanner-close-camera"
          style={styles.devScanToggle}
          onPress={() => setOneShotCamera(false)}
          accessibilityLabel="Close camera, back to scanner"
          accessibilityRole="button"
          activeOpacity={0.7}
        >
          <Ionicons name="close" size={16} color="#fff" />
          <Text style={styles.devScanToggleText}>Close camera</Text>
        </TouchableOpacity>
      )}
      {!scannerView && (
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
      )}
      {!scannerView && (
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
      )}
    </View>
  );

  return (
    <View style={styles.container}>
      <HardwareScanCatcher
        active={hardwareScanActive}
        onCode={hardwareScans.push}
        // A cleared result card or "Tap to resume": take focus back.
        reclaimKey={`${scanResult === null}:${resumeCount}`}
        onFocusChange={setCatcherFocused}
        // A code typed before a workspace or action switch never runs after.
        resetKey={hardwareScanScope}
      />
      {/* The scanner view replaces the camera: a plain dark backdrop. */}
      {scannerView && <View style={styles.scannerBackdrop} />}
      {/* Light status bar icons on the dark backdrop, while this tab shows. */}
      {scannerView && isFocused && <StatusBar style="light" />}
      {isFocused && !isPaused && !scannerView && (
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
          onCameraReady={() => noteCameraEvent("ready")}
          onMountError={handleCameraMountError}
        />
      )}

      {/* Paused overlay (inspired by Scandit freeze-frame pattern) */}
      {isPaused && !scannerView && (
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
          {scannerView ? (
            <ScannerReadyView
              size={SCAN_FRAME_SIZE}
              paused={scannerPaused}
              onResume={resumeScanner}
            />
          ) : (
            <ScanFrame
              scanLineAnim={scanLineAnim}
              frameHighlight={frameHighlight}
              showScanLine={!scanResult && !isPaused}
            />
          )}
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
            bounces={false}
            pointerEvents={scanResult ? "auto" : "none"}
          >
            <Animated.View style={[styles.instructionContainer, statusMotion]}>
              {scanStatus}
            </Animated.View>
          </ScrollView>
        </View>
      )}

      {/* One-time offer of scanner mode, under the camera controls, over the
          top of the frame. With a drawer open the lookup and the result card
          move up into that space, so it makes way for them then. */}
      {scannerModeOffer && isFocused && !(scanStatus && drawerHeight > 0) && (
        <View
          style={[
            styles.scannerModeBanner,
            sideInsetStyle,
            { top: controlsBottom + spacing.sm },
          ]}
          pointerEvents="box-none"
        >
          <ScannerModeBanner
            reason={scannerModeOffer}
            onSwitch={() => {
              Haptics.selectionAsync();
              setScannerMode(true);
              announce("Scanner mode on. Ready to scan");
            }}
            onDismiss={declineScannerModeOffer}
          />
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
              onFillQuantity={fillableMode ? fillRows : undefined}
              onFillAll={fillableMode ? () => fillRows() : undefined}
            />
          )}

          {/* ── Booking Drawer (check-in / scan-to-add) ── */}
          {showBookingDrawer && (
            <BatchDrawer
              items={bookingDrawerItems}
              keyField="targetId"
              onEditQuantity={
                isBookingFulfilMode ? undefined : editBookingItemCount
              }
              onFillQuantity={fillableMode ? fillRows : undefined}
              onFillAll={fillableMode ? () => fillRows() : undefined}
              title={
                isBookingFulfilMode
                  ? `${bookingCheckinItems.length} unit${
                      bookingCheckinItems.length > 1 ? "s" : ""
                    } scanned`
                  : // A quantity row holds several units, so the list names
                  // its rows as items.
                  isBookingAddMode
                  ? `${bookingCheckinItems.length} item${
                      bookingCheckinItems.length > 1 ? "s" : ""
                    } to add`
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

          {/* Count pad for a counted booking row, opened from its count. */}
          {bookingCountEditItem?.quantity && (
            <QuantityInputSheet
              key={bookingCountEditItem.targetId}
              visible
              entry="pad"
              title={
                isBookingCheckoutMode
                  ? "Units to check out"
                  : isBookingCheckinMode
                  ? "Units to check in"
                  : bookingCountEditItem.bookingQuantityHeld
                  ? "Units on this booking"
                  : "Units to book"
              }
              // The number is the booking's new total, so an asset it already
              // holds says what it holds now.
              subtitle={`${bookingCountEditItem.title} \u00b7 ${
                bookingCountEditItem.bookingQuantityHeld
                  ? `${bookingCountEditItem.bookingQuantityHeld} booked now, up to `
                  : "up to "
              }${formatQuantity(
                bookingCountEditItem.quantity.max,
                bookingCountEditItem.quantity.unitOfMeasure || "units"
              )}`}
              max={bookingCountEditItem.quantity.max}
              defaultValue={bookingCountEditItem.quantity.value}
              unitOfMeasure={bookingCountEditItem.quantity.unitOfMeasure}
              confirmLabel="Done"
              onHardwareScan={hardwareScans.push}
              hardwareScanScope={hardwareScanScope}
              onSubmit={(quantity) => {
                setBookingRowCount(bookingCountEditItem.targetId, quantity);
                setBookingCountEditId(null);
              }}
              onClose={() => setBookingCountEditId(null)}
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
        entry="pad"
        confirmLabel="Done"
        onHardwareScan={hardwareScans.push}
        hardwareScanScope={hardwareScanScope}
        onSubmit={(quantity) => {
          if (quantityEditQrId) setRowQuantity(quantityEditQrId, quantity);
          setQuantityEditQrId(null);
        }}
        onClose={() => setQuantityEditQrId(null)}
      />

      {/* "Where do the units come from?": asked after the check-out confirm
          for scanned pools kept at two or more locations. Stays open until
          the server accepts. */}
      <CheckoutSourceSheet
        visible={sourcePrompt != null}
        questions={sourcePrompt?.questions ?? []}
        isSubmitting={isBookingSubmitting}
        onConfirm={(sourceLocations) =>
          sourcePrompt?.onConfirm(sourceLocations)
        }
        onClose={() => setSourcePrompt(null)}
      />
    </View>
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
  scannerBackdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "#101828",
  },
  scannerModeBanner: {
    position: "absolute",
    paddingHorizontal: spacing.lg,
  },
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
