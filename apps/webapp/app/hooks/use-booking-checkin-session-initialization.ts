/**
 * Booking Check-in Session Initialization Hook
 *
 * Seeds the booking partial-checkin drawer's Jotai atoms from loader
 * data on mount and tears them down on unmount. Mirrors the
 * equivalent audit hook (`use-audit-session-initialization.ts`), but
 * where an audit restores its scans from the server, partial check-in
 * restores a list parked in a local scan draft (`useScanDraft`): seeding
 * clears `scannedItemsAtom` (`startBookingCheckinSessionAtom`), then the
 * draft for this booking and user is put back.
 *
 * Mounted from the route component in
 * `bookings.$bookingId.overview.checkin-assets.tsx`, which provides
 * the session metadata and expected-asset list via loader data.
 *
 * Re-runs its seeding effect when the booking ID or session status
 * changes, or when the expected-asset list's significant fields
 * (asset and slice identity, qty-tracked `remaining`, `logged`,
 * `booked`, `unitsOut`, `alreadyCheckedIn`) change, so a loader refresh
 * after the operator submits a session (with the drawer still mounted)
 * re-syncs the atoms. The slice id (`bookingAssetId`) is part of the
 * signature because the drawer keys every slice lookup by it.
 *
 * @see {@link file://./../routes/_layout+/bookings.$bookingId.overview.checkin-assets.tsx}
 * @see {@link file://./../atoms/qr-scanner.ts}
 * @see {@link file://./use-audit-session-initialization.ts}
 */

import { useEffect, useMemo, useRef } from "react";
import { useSetAtom } from "jotai";
import {
  type BookingCheckinSessionInfo,
  type BookingExpectedAsset,
  endBookingCheckinSessionAtom,
  setBookingExpectedAssetsAtom,
  startBookingCheckinSessionAtom,
} from "~/atoms/qr-scanner";
import { useScanDraft } from "~/hooks/use-scan-draft";

/**
 * Arguments for {@link useBookingCheckinSessionInitialization}.
 */
type UseBookingCheckinSessionInitializationArgs = {
  /**
   * Booking-level session metadata. Non-null — callers should only
   * mount this hook once the loader has a confirmed booking in a
   * checkin-eligible state. Drives `bookingCheckinSessionAtom` and
   * clears `scannedItemsAtom` on mount.
   */
  session: Exclude<BookingCheckinSessionInfo, null>;
  /**
   * Full expected-asset list (INDIVIDUAL + QUANTITY_TRACKED) derived
   * from `booking.bookingAssets`, `qtyRemainingByAssetId`, and
   * `partialCheckinDetails` in the loader. Populates
   * `bookingExpectedAssetsAtom` so the drawer can render pending,
   * scanned, and already-reconciled buckets.
   */
  expectedAssets: BookingExpectedAsset[];
  /**
   * Which scanner this is. Check Out and Check In share this hook and can be
   * open on the same booking, so each keeps its own draft of the scan list.
   */
  draftScope: "checkin" | "checkout";
};

/**
 * Initializes the booking partial-checkin session atoms from loader
 * data and cleans them up when the drawer unmounts.
 *
 * On mount:
 * - Dispatches `startBookingCheckinSessionAtom` with `session` (this
 *   also clears `scannedItemsAtom` to prevent bleed-through from a
 *   prior session).
 * - Dispatches `setBookingExpectedAssetsAtom` with `expectedAssets`.
 *
 * On unmount:
 * - Dispatches `endBookingCheckinSessionAtom`, which clears session,
 *   expected-asset, and scanned-items atoms in one shot.
 *
 * The seeding effect re-runs on `session.bookingId` + `session.status`
 * changes, and separately on a memoized signature of the expected
 * assets (so a loader refresh — e.g. after the operator submits a
 * partial session and the drawer stays mounted — re-syncs the atoms
 * without thrashing on every render).
 *
 * Fills `scannedItemsAtom` only from this booking's scan draft, right
 * after the session is seeded, so a reload or an error page brings the
 * operator's list back.
 *
 * @param args.session - Booking-level session metadata for the atom.
 * @param args.expectedAssets - Full expected-asset list for the drawer.
 */
export function useBookingCheckinSessionInitialization(
  args: UseBookingCheckinSessionInitializationArgs
): void {
  const { session, expectedAssets, draftScope } = args;

  const startSession = useSetAtom(startBookingCheckinSessionAtom);
  const setExpectedAssets = useSetAtom(setBookingExpectedAssetsAtom);
  const endSession = useSetAtom(endBookingCheckinSessionAtom);

  // Tracks which bookingId the session atom was last seeded for so we
  // don't redundantly dispatch `startSession` (which clears
  // `scannedItemsAtom`) on every render that happens to have the same
  // booking.
  const initializedBookingIdRef = useRef<string | null>(null);

  // Keeps the scanned codes through a reload, a closed tab or an error page.
  const { restoreDraft } = useScanDraft({
    scope: draftScope,
    targetId: session.bookingId,
    seededTargetIdRef: initializedBookingIdRef,
  });

  /**
   * Stable signature of the fields that meaningfully affect the
   * expected-asset list. Used as a dependency so the second effect
   * re-seeds `bookingExpectedAssetsAtom` when a loader refresh
   * returns updated `remaining`/`logged`/`unitsOut` counts, but NOT on every
   * render (which would be the case if we depended on
   * `expectedAssets` directly, since Remix gives us a new array
   * reference on each loader call).
   */
  const expectedAssetsSignature = useMemo(
    () =>
      JSON.stringify(
        expectedAssets.map((asset) =>
          asset.kind === "INDIVIDUAL"
            ? {
                k: "I",
                id: asset.id,
                bi: asset.bookingAssetId,
                c: asset.alreadyCheckedIn,
                ki: asset.kitId ?? null,
              }
            : {
                k: "Q",
                id: asset.id,
                bi: asset.bookingAssetId,
                b: asset.booked,
                l: asset.logged,
                r: asset.remaining,
                o: asset.unitsOut ?? null,
                ct: asset.consumptionType,
                ki: asset.kitId ?? null,
              }
        )
      ),
    [expectedAssets]
  );

  // Effect 1: seed session metadata. Runs once per bookingId (or when
  // status flips — e.g. ONGOING → OVERDUE — which the drawer header
  // reads). `startSession` clears `scannedItemsAtom`, so we guard
  // against re-running on unrelated renders.
  useEffect(() => {
    if (initializedBookingIdRef.current === session.bookingId) {
      return;
    }
    initializedBookingIdRef.current = session.bookingId;
    startSession(session);
    // After the clear above, so a parked list is what the operator sees.
    restoreDraft();
  }, [session, session.bookingId, session.status, startSession, restoreDraft]);

  // Effect 2: seed expected assets. Runs on initial mount and again
  // whenever the signature changes (loader refresh after a submit).
  // Cheap operation — just swaps the atom value.
  useEffect(() => {
    setExpectedAssets(expectedAssets);
    // `expectedAssets` intentionally omitted from deps — we use the
    // memoized signature to avoid re-running on every loader call
    // that returns a structurally-equivalent array.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expectedAssetsSignature, setExpectedAssets]);

  // Effect 3: cleanup on unmount (or when the bookingId changes, in
  // case the same drawer instance is reused for a different booking).
  useEffect(() => {
    const currentBookingId = session.bookingId;
    return () => {
      if (initializedBookingIdRef.current === currentBookingId) {
        initializedBookingIdRef.current = null;
        endSession();
      }
    };
  }, [session.bookingId, endSession]);
}
