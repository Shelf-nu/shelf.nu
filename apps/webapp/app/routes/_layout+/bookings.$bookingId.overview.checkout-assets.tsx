import { AssetType } from "@prisma/client";
import { useSetAtom } from "jotai";
import type {
  MetaFunction,
  LoaderFunctionArgs,
  ActionFunctionArgs,
  LinksFunction,
} from "react-router";
import { data, useLoaderData, useNavigation } from "react-router";
import { z } from "zod";
import type { BookingExpectedAsset } from "~/atoms/qr-scanner";
import { addScannedItemAtom } from "~/atoms/qr-scanner";
import Header from "~/components/layout/header";
import type { HeaderData } from "~/components/layout/header/types";
import type { OnCodeDetectionSuccessProps } from "~/components/scanner/code-scanner";
import { CodeScanner } from "~/components/scanner/code-scanner";
import PartialCheckoutDrawer from "~/components/scanner/drawer/uses/partial-checkout-drawer";
import { db } from "~/database/db.server";
import { useBookingCheckinSessionInitialization } from "~/hooks/use-booking-checkin-session-initialization";
import { useFillViewportHeight } from "~/hooks/use-fill-viewport-height";
import { useScannerCameraId } from "~/hooks/use-scanner-camera-id";
import { resolveAssetImage } from "~/modules/asset/image-resolution";
import { getCheckoutSourceQuestions } from "~/modules/booking/checkout-source-location.server";
import { isOthersDraft } from "~/modules/booking/draft-visibility";
import { outranksReservations } from "~/modules/booking/helpers";
import {
  checkoutAssets,
  computeBookingAssetRemainingToCheckOut,
  computeBookingAssetSliceRemainingToCheckOut,
  findKitsBookedElsewhere,
  getBooking,
  getDetailedPartialCheckoutData,
  getPartiallyCheckedInAssetIds,
  assertRequestMayBeCheckedOut,
} from "~/modules/booking/service.server";
import { assetIdsWithDepartedSlice } from "~/modules/booking/slice-attribution";
import { getSliceSourceSummaries } from "~/modules/booking/sources/booking-sources.server";
import { shortPoolAssetIds } from "~/modules/booking/sources/short-pools";
import scannerCss from "~/styles/scanner.css?url";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";

import { makeShelfError, ShelfError } from "~/utils/error";
import { isFormProcessing } from "~/utils/form";
import { assertIsPost, payload, error, getParams } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { canPartialCheckInOut } from "~/utils/permissions/role-access";
import type { RoleAccess } from "~/utils/permissions/role-access";
import { requirePermission } from "~/utils/roles.server";
import { scanSaveError } from "~/utils/scan-save-error.server";
import { keepScanListOnSubmitFailure } from "~/utils/scan-submit-failure";

export const links: LinksFunction = () => [
  { rel: "stylesheet", href: scannerCss },
];

/**
 * Check-out guard shared by the loader and the action of the partial
 * check-out page.
 *
 * `canPartialCheckInOut` answers it: the manage-items rule, or, for roles
 * whose policy has `bookings.partialScanAsCustodian`, a RESERVED, ONGOING or
 * OVERDUE booking the caller is the custodian of. Creating the booking is not
 * enough. It MUST run in the action as well as the loader: an action can be
 * POSTed directly, and `booking:checkout` alone lets SELF_SERVICE reach any
 * booking in the workspace.
 *
 * @throws {ShelfError} 403 when the caller may not check out this booking
 * @returns the loaded booking, so the loader can reuse it
 */
async function assertUserCanCheckoutBooking({
  bookingId,
  organizationId,
  userId,
  access,
  userOrganizations,
  request,
}: {
  bookingId: string;
  organizationId: string;
  userId: string;
  access: RoleAccess;
  userOrganizations: Awaited<
    ReturnType<typeof requirePermission>
  >["userOrganizations"];
  request: Request;
}) {
  const booking = await getBooking({
    id: bookingId,
    organizationId,
    userOrganizations,
    request,
  });

  // Someone else's draft is out of reach for every role, as in the lists.
  const canCheckout =
    !isOthersDraft({ booking, userId }) &&
    canPartialCheckInOut({
      access,
      booking: {
        status: booking.status,
        custodianUserId: booking.custodianUserId,
      },
      userId,
      direction: "checkout",
    });

  if (!canCheckout) {
    throw new ShelfError({
      cause: null,
      message:
        "You cannot check out assets for this booking at the moment. The booking may not be reservable/ongoing or you may not have permission to manage its assets.",
      label: "Booking",
      status: 403,
      shouldBeCaptured: false,
    });
  }

  return booking;
}

export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  const { bookingId } = getParams(params, z.object({ bookingId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { organizationId, access, userOrganizations } =
      await requirePermission({
        userId,
        request,
        entity: PermissionEntity.booking,
        action: PermissionAction.checkout,
      });

    const booking = await assertUserCanCheckoutBooking({
      bookingId,
      organizationId,
      userId,
      access,
      userOrganizations,
      request,
    });

    // A pending request is approved first, never checked out: the scanner is
    // not opened for it. Its check-out is refused in the service too.
    await assertRequestMayBeCheckedOut({
      bookingId: booking.id,
      organizationId,
    });

    // Always fetch partial check-out data for scanner validation. We need this
    // to detect blockers for already-checked-out assets/kits and to feed the
    // drawer's asset-scoped "remaining to check out" count.
    const checkoutRecords = await getDetailedPartialCheckoutData({
      bookingId: booking.id,
      organizationId,
    });
    // Session records name assets and outlive the slices they sent out: an
    // asset removed from the booking and added back has a slice that never
    // left, so its old records must not block its scan.
    const departedAssetIds = assetIdsWithDepartedSlice(booking.bookingAssets);
    const checkedOutAssetIds = checkoutRecords.checkedOutAssetIds.filter(
      (assetId) => departedAssetIds.has(assetId)
    );

    // Assets fully checked in via partial check-in are DONE for this booking:
    // they are left out of the "remaining to check out" count and of checkout
    // eligibility, so 16 booked with 2 returned reads /14. A pool sent out
    // again after a full return has units to check in, so it is not on this
    // list and its units can still go out, gated by `remainingToCheckOutByAsset`.
    const checkedInAssetIds = (
      await getPartiallyCheckedInAssetIds(booking.id)
    ).filter((assetId) => departedAssetIds.has(assetId));

    // Per-asset remaining-to-checkout for QUANTITY_TRACKED assets on this
    // booking. Folds across all slices (kit + standalone) so the drawer can
    // gate eligibility on `remaining > 0` instead of "appears in any prior
    // PartialBookingCheckout record". Empty map when there are no qty-tracked
    // assets — INDIVIDUAL flow is unchanged (those still reject on second scan
    // via `checkedOutAssetIds`).
    const qtyAssetIds = booking.bookingAssets
      .filter((ba) => ba.asset?.type === AssetType.QUANTITY_TRACKED)
      .map((ba) => ba.assetId);
    const uniqueQtyAssetIds = [...new Set(qtyAssetIds)];
    const remainingToCheckOutByAsset: Record<string, number> = {};
    for (const assetId of uniqueQtyAssetIds) {
      remainingToCheckOutByAsset[assetId] =
        await computeBookingAssetRemainingToCheckOut(db, booking.id, assetId);
    }

    /**
     * Per-slice (bookingAssetId) remaining-to-checkout for QUANTITY_TRACKED
     * assets — mirror of the check-in loader's `qtyRemainingByBookingAssetId`
     * but for the checkout direction. Polish-6 multi-row slices each get
     * their own attribution: a kit-driven slice and a standalone slice of
     * the same asset get independent `remaining` counts so the drawer's
     * pending-list can show them as separate rows.
     *
     * Helper is called once per QT slice — we `Promise.all` to avoid
     * serialising N round-trips. `computeBookingAssetSliceRemainingToCheckOut`
     * already pools claims across sibling slices and attributes
     * kit-driven-first, so per-slice and per-asset agree on the pool size.
     *
     * Calling `computeBookingAssetSliceRemainingToCheckOut` (and NOT
     * `computeBookingCheckinRemaining`, which is the check-IN equivalent)
     * is load-bearing — using the wrong helper silently shows check-IN
     * remaining counts on the checkout drawer.
     */
    const qtySlices = booking.bookingAssets.filter(
      (ba) => ba.asset?.type === AssetType.QUANTITY_TRACKED
    );
    const sliceRemainingPairs = await Promise.all(
      qtySlices.map(async (ba) => {
        const remaining = await computeBookingAssetSliceRemainingToCheckOut(
          db,
          booking.id,
          ba.id
        );
        return [ba.id, remaining] as const;
      })
    );
    const qtyRemainingByBookingAssetId: Record<
      string,
      {
        booked: number;
        logged: number;
        remaining: number;
        consumptionType: "ONE_WAY" | "TWO_WAY" | null;
      }
    > = {};
    for (const ba of qtySlices) {
      const pair = sliceRemainingPairs.find(([id]) => id === ba.id);
      const remaining = pair ? pair[1] : 0;
      const booked = ba.quantity ?? 0;
      // `logged` in checkout semantics: units already CLAIMED for checkout
      // by prior PartialBookingCheckout rows (units physically taken out of
      // the warehouse already). On check-in this would be "units already
      // returned"; on check-out it's "units already removed".
      const logged = Math.max(0, booked - remaining);
      qtyRemainingByBookingAssetId[ba.id] = {
        booked,
        logged,
        remaining,
        consumptionType:
          (ba.asset.consumptionType as "ONE_WAY" | "TWO_WAY" | null) ?? null,
      };
    }

    /**
     * Drawer "expected assets" list — one entry per BookingAsset row.
     * Same shape as the check-in loader builds (so the shared
     * `bookingExpectedAssetsAtom` + drawer rendering primitives work for
     * both directions). Polish-6 multi-row slices get separate entries so
     * the operator can see e.g. "kit-driven slice fully checked out" next
     * to "standalone slice still pending" instead of an aggregated
     * half-truth.
     *
     * `alreadyCheckedIn` on INDIVIDUAL entries reuses the existing field
     * name on the discriminated union; in checkout context it means
     * "already reconciled in this direction" — i.e. already checked OUT,
     * not already checked IN. Renaming to direction-neutral would touch
     * ~20 sites and is deferred to a separate cleanup commit.
     */
    const expectedAssets: BookingExpectedAsset[] = booking.bookingAssets.map(
      (ba) => {
        const asset = ba.asset;
        // Resolve kit attribution for THIS slice via `assetKitId` — a
        // standalone slice (`assetKitId === null`) renders as a loose row
        // even when the underlying asset belongs to other kits.
        //
        // why: out of this rule — deliberately no `sourceKitId` fallback here.
        // The booking overview renders detached residue under its original
        // kit because it describes what the booking WAS; this drawer drives a
        // live physical operation, where CURRENT membership is the more
        // useful grouping for the person holding the items.
        const sourceKit = ba.assetKitId
          ? asset.assetKits.find((ak) => ak.id === ba.assetKitId)?.kit ?? null
          : null;
        const base = {
          id: asset.id,
          bookingAssetId: ba.id,
          title: asset.title,
          // Collapse the model-image cascade into the flat fields the
          // scanner drawer reads (`thumbnailImage || mainImage`), so an
          // asset with no image of its own renders its model's cover.
          // `null` stays `null` for the true no-image case — the drawer's
          // own placeholder branch handles it.
          ...(() => {
            const image = resolveAssetImage({
              mainImage: asset.mainImage ?? null,
              thumbnailImage: asset.thumbnailImage ?? null,
              assetModel: asset.assetModel ?? null,
            });
            const isPlaceholder = image.source === "placeholder";
            return {
              mainImage: isPlaceholder ? null : image.fullUrl,
              thumbnailImage: isPlaceholder ? null : image.thumbnailUrl,
            };
          })(),
          kitId: sourceKit?.id ?? null,
          kitName: sourceKit?.name ?? null,
        };

        if (asset.type === AssetType.QUANTITY_TRACKED) {
          const qty = qtyRemainingByBookingAssetId[ba.id];
          const booked = qty?.booked ?? ba.quantity ?? 0;
          const logged = qty?.logged ?? 0;
          const remaining = qty?.remaining ?? Math.max(0, booked - logged);
          return {
            ...base,
            kind: "QUANTITY_TRACKED" as const,
            booked,
            logged,
            remaining,
            // Checkout has no four-way RETURN/CONSUME/LOSS/DAMAGE split —
            // populate `returned: logged` so existing badge code (which
            // reads `breakdown.returned`) keeps working without widening
            // the discriminated union with a direction discriminator.
            breakdown: {
              returned: logged,
              consumed: 0,
              lost: 0,
              damaged: 0,
            },
            consumptionType: qty?.consumptionType ?? null,
          };
        }

        return {
          ...base,
          kind: "INDIVIDUAL" as const,
          // In checkout semantics this means "already checked OUT" (this
          // INDIVIDUAL asset appears in a prior PartialBookingCheckout
          // for this booking) — the field name on the union stays
          // direction-neutral despite reading "checkedIn".
          alreadyCheckedIn: checkedOutAssetIds.includes(asset.id),
        };
      }
    );

    /**
     * Bucket expected assets by kit so the drawer can render a kit
     * summary row (kit name, image, asset count) rather than N
     * individual rows for each kitted asset. Mirrors the check-in
     * loader's `expectedKits` bucketing — same `assetKitId`-driven
     * attribution rules.
     */
    const kitMap = new Map<
      string,
      {
        id: string;
        name: string;
        mainImage: string | null;
        assetIds: string[];
      }
    >();
    for (const ba of booking.bookingAssets) {
      const kit = ba.assetKitId
        ? ba.asset.assetKits.find((ak) => ak.id === ba.assetKitId)?.kit ?? null
        : null;
      const kitId = kit?.id ?? null;
      if (!kit || !kitId) continue;
      const entry = kitMap.get(kitId) ?? {
        id: kitId,
        name: kit.name,
        mainImage: kit.image ?? null,
        assetIds: [],
      };
      entry.assetIds.push(ba.asset.id);
      kitMap.set(kitId, entry);
    }
    const expectedKits = [...kitMap.values()];

    const title = `Scan assets to check out | ${booking.name}`;
    const header: HeaderData = {
      title,
    };

    /**
     * Pools on this booking at two or more locations that have not gone out
     * yet. The drawer shows a "From location" select under each one's
     * quantity input.
     */
    const checkoutSourceQuestions = await getCheckoutSourceQuestions({
      organizationId,
      bookingId: booking.id,
      withPlannedSummary: true,
    });

    /**
     * Kits on this booking that another booking holds, so the drawer can raise
     * the refusal as a blocker instead of only at submit. Same lookup, window
     * and in-flight rule as `partialCheckoutBooking`, so the two cannot
     * disagree.
     */
    const kitsBookedElsewhere = (
      await findKitsBookedElsewhere({
        slices: booking.bookingAssets.map((ba) => ({
          assetId: ba.assetId,
          assetKitId: ba.assetKitId,
          sourceKitId: ba.sourceKitId,
        })),
        bookingId: booking.id,
        from: booking.from,
        to: booking.to,
        organizationId,
        ignoreReservedConflicts: outranksReservations(booking.status),
      })
    ).map(({ id, assetIds }) => ({ id, assetIds }));

    /**
     * Pools that cannot send any unit out because every source holding
     * their pending units is short, so the drawer raises the `short-source`
     * blocker instead of the check-out refusing at submit. Derived from the
     * summaries' parts, with no further query. Read only when some
     * standalone pool slice has planned sources; a booking of LEGACY slices
     * pays no query.
     */
    const hasSourcedPoolSlice = booking.bookingAssets.some(
      (ba) =>
        ba.asset?.type === AssetType.QUANTITY_TRACKED &&
        !ba.assetKitId &&
        (ba.sourceAllocation === "AUTO" || ba.sourceAllocation === "MANUAL")
    );
    const shortSourceAssetIds = hasSourcedPoolSlice
      ? shortPoolAssetIds(
          booking.bookingAssets,
          await getSliceSourceSummaries({
            organizationId,
            bookingId: booking.id,
          })
        )
      : [];

    return payload({
      title,
      header,
      booking,
      checkedOutAssetIds,
      checkedInAssetIds,
      remainingToCheckOutByAsset,
      expectedAssets,
      expectedKits,
      checkoutSourceQuestions,
      kitsBookedElsewhere,
      shortSourceAssetIds,
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, bookingId });
    throw data(error(reason), { status: reason.status });
  }
}

export async function action({ context, request, params }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  const { bookingId } = getParams(params, z.object({ bookingId: z.string() }));

  try {
    assertIsPost(request);

    const { organizationId, access, userOrganizations } =
      await requirePermission({
        userId,
        request,
        entity: PermissionEntity.booking,
        action: PermissionAction.checkout,
      });

    // Re-apply the same custodian/eligibility guard as the loader. The action
    // is directly POST-able and PermissionAction.checkout is granted to
    // SELF_SERVICE, so this prevents a self-service user from checking out
    // another user's booking in the same organization.
    await assertUserCanCheckoutBooking({
      bookingId,
      organizationId,
      userId,
      access,
      userOrganizations,
      request,
    });

    const formData = await request.formData();

    // Wave B: the scanner drawer can include a `checkouts` JSON field
    // alongside the legacy `assetIds[]` for per-slice quantities on
    // QUANTITY_TRACKED assets. The schema extension lives on
    // `partialCheckoutAssetsSchema` (imported by `checkoutAssets`), so
    // forwarding the FormData unchanged is sufficient.
    // Everything on this page went through the scanner, except the slices the
    // drawer names in `selectedBookingAssetIds`: those were checked "without
    // scanning" and are recorded as selected.
    return await checkoutAssets({
      formData,
      request,
      bookingId,
      organizationId,
      userId,
      access,
      authSession,
      provenance: { surface: "web", method: "scanned" },
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, bookingId });
    return scanSaveError(reason);
  }
}

/**
 * Keeps the scanner, and the list on it, on screen when the save request gets
 * no answer (a gateway timeout, an unreachable server, a dropped connection).
 * The drawer then tells the operator to check before confirming again,
 * because a request cut off in transit may still have been saved.
 */
export const clientAction = keepScanListOnSubmitFailure;

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? appendToMetaTitle(data.header.title) : "" },
];

export const handle = {
  breadcrumb: () => "Scan QR codes to check out",
  name: "booking.overview.checkout-assets",
};

export default function CheckoutAssetsFromBooking() {
  const { booking, expectedAssets } = useLoaderData<typeof loader>();
  const addItem = useSetAtom(addScannedItemAtom);
  const navigation = useNavigation();
  const isLoading = isFormProcessing(navigation.state);

  /**
   * Seed the shared partial-checkin atoms (reused for checkout — the
   * routes are never mounted simultaneously) with the loader's
   * expected-asset list. The drawer reads `bookingExpectedAssetsAtom`
   * to render the pending / scanned-this-session buckets. The hook
   * teardown on unmount clears the atom so navigating back to a
   * different booking (or to check-in) doesn't see stale data.
   */
  useBookingCheckinSessionInitialization({
    draftScope: "checkout",
    session: {
      bookingId: booking.id,
      bookingName: booking.name,
      status: booking.status,
      expectedCount: booking.bookingAssets.length,
    },
    expectedAssets,
  });

  // Fills the screen below wherever the layout's chrome ends, measured rather
  // than subtracted, so the page itself never scrolls behind the drawer.
  const { ref: scannerContainerRef, height } =
    useFillViewportHeight<HTMLDivElement>();

  const savedCameraId = useScannerCameraId();

  function handleCodeDetectionSuccess({
    value: qrId,
    error,
    type,
  }: OnCodeDetectionSuccessProps) {
    /** Send the scanned data to the item. addItem will automatically handle the data based on its value */
    addItem(qrId, error, type);
  }

  return (
    <>
      <Header hidePageDescription />

      <PartialCheckoutDrawer isLoading={isLoading} defaultExpanded={true} />

      <div
        ref={scannerContainerRef}
        className="-mx-4 flex flex-col overflow-hidden"
        style={height === undefined ? undefined : { height: `${height}px` }}
      >
        <CodeScanner
          isLoading={isLoading}
          onCodeDetectionSuccess={handleCodeDetectionSuccess}
          backButtonText="Booking"
          // backButtonUrl={`/bookings/${booking.id}?state=${AssetStatus.CHECKED_OUT}`}
          allowNonShelfCodes
          paused={false}
          setPaused={() => {}}
          savedCameraId={savedCameraId}
        />
      </div>
    </>
  );
}
