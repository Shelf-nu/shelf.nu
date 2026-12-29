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
import PartialCheckinDrawer from "~/components/scanner/drawer/uses/partial-checkin-drawer";
import { db } from "~/database/db.server";
import { useBookingCheckinSessionInitialization } from "~/hooks/use-booking-checkin-session-initialization";
import { useFillViewportHeight } from "~/hooks/use-fill-viewport-height";
import { useScannerCameraId } from "~/hooks/use-scanner-camera-id";
import { resolveAssetImage } from "~/modules/asset/image-resolution";
import { isQuantityTracked } from "~/modules/asset/utils";
import {
  computeBookingSliceUnitCounts,
  type QtyBookingAssetRow,
} from "~/modules/booking/booking-slice-unit-counts.server";
import {
  computeAssetIdsStillOut,
  computeUnitsStillOutByAsset,
} from "~/modules/booking/checkout-attribution";
import { isOthersDraft } from "~/modules/booking/draft-visibility";
import type { ReturnOrigin } from "~/modules/booking/return-location";
import type { ReturnLocationOption } from "~/modules/booking/return-location.server";
import {
  canChooseReturnLocation,
  loadReturnLocationOptions,
  loadReturnOrigins,
} from "~/modules/booking/return-location.server";
import {
  checkinAssets,
  getBooking,
  getDetailedPartialCheckinData,
} from "~/modules/booking/service.server";
import { calculatePartialCheckinProgress } from "~/modules/booking/utils.server";
import { COUNTS_ON_BOOKING } from "~/modules/consumption-log/constants";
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
 * Check-in guard shared by the loader and the action of the partial
 * check-in page.
 *
 * `canPartialCheckInOut` answers it: the manage-items rule, or, for roles
 * whose policy has `bookings.partialScanAsCustodian`, an ONGOING or OVERDUE
 * booking the caller is the custodian of. Creating the booking is not
 * enough. It MUST run in the action as well as the loader: an action can be
 * POSTed directly, and `booking:checkin` alone lets SELF_SERVICE reach any
 * booking in the workspace.
 *
 * @throws {ShelfError} 403 when the caller may not check in this booking
 * @returns the loaded booking, so the loader can reuse it
 */
async function assertUserCanCheckinBooking({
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
  const canCheckin =
    !isOthersDraft({ booking, userId }) &&
    canPartialCheckInOut({
      access,
      booking: {
        status: booking.status,
        custodianUserId: booking.custodianUserId,
      },
      userId,
      direction: "checkin",
    });

  if (!canCheckin) {
    throw new ShelfError({
      cause: null,
      message:
        "You cannot check in assets for this booking at the moment. The booking may not be ongoing or you may not have permission to manage its assets.",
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
        action: PermissionAction.checkin,
      });

    const booking = await assertUserCanCheckinBooking({
      bookingId,
      organizationId,
      userId,
      access,
      userOrganizations,
      request,
    });

    // Always fetch partial check-in data for scanner validation
    // We need this data to detect blockers for already checked-in assets/kits
    const { checkedInAssetIds, partialCheckinDetails } =
      await getDetailedPartialCheckinData(booking.id);

    // Calculate partial check-in progress
    // For progress calculation, we need the TOTAL number of assets in the booking,
    // not the filtered count from booking.assets (which may be filtered by status)
    const totalBookingAssets = await db.bookingAsset.count({
      where: {
        bookingId: booking.id,
      },
    });

    const partialCheckinProgress = calculatePartialCheckinProgress(
      totalBookingAssets,
      checkedInAssetIds,
      booking.status
    );

    /**
     * Per-slice "remaining" for the QUANTITY_TRACKED assets in this
     * booking: the slice's booked units minus the units returned, consumed,
     * lost or damaged on its current trip.
     *
     * Sent to the drawer so the UI can cap the per-row inputs, drive the
     * auto-expand of the shortfall disclosure, and render a "fully
     * reconciled, hidden" state. Read with one query per source against the
     * booking's already-loaded `bookingAssets`, never one per slice.
     */
    const qtyTrackedAssets = booking.bookingAssets.filter((ba) =>
      isQuantityTracked(ba.asset)
    );
    const qtyAssetIds = qtyTrackedAssets.map((ba) => ba.assetId);

    const dispositionLogs =
      qtyAssetIds.length > 0
        ? await db.consumptionLog.findMany({
            where: {
              ...COUNTS_ON_BOOKING,
              bookingId: booking.id,
              assetId: { in: qtyAssetIds },
              category: { in: ["RETURN", "CONSUME", "LOSS", "DAMAGE"] },
            },
            select: {
              assetId: true,
              category: true,
              quantity: true,
              bookingAssetId: true,
            },
          })
        : [];

    // The booking's progressive check-out sessions. Together with each
    // slice's own markers they say how many units the slice has sent out
    // over all its trips.
    // The timestamps date each session against the departure it answers,
    // which is how an INDIVIDUAL slice is judged still out.
    const [checkoutSessions, checkinSessions] = await Promise.all([
      db.partialBookingCheckout.findMany({
        where: { bookingId: booking.id },
        select: {
          assetIds: true,
          quantities: true,
          bookingAssetIds: true,
          checkoutTimestamp: true,
        },
      }),
      db.partialBookingCheckin.findMany({
        where: { bookingId: booking.id },
        select: { assetIds: true, checkinTimestamp: true },
      }),
    ]);

    const bookingAssetRowsByAsset = new Map<string, QtyBookingAssetRow[]>();
    for (const ba of qtyTrackedAssets) {
      const rows = bookingAssetRowsByAsset.get(ba.assetId) ?? [];
      rows.push({
        id: ba.id,
        quantity: ba.quantity,
        assetKitId: ba.assetKitId ?? null,
        checkedOutAt: ba.checkedOutAt,
        checkedOutQuantity: ba.checkedOutQuantity,
        sourceAllocation: ba.sourceAllocation,
      });
      bookingAssetRowsByAsset.set(ba.assetId, rows);
    }

    /**
     * Per-slice units back on the slice's current trip, total and by
     * category, keyed by `bookingAssetId`. Counted by the same helper as the
     * booking overview, so a slice that went out again after coming back reads
     * as still to check in here too. The drawer shows two slices of one asset
     * separately (a kit's slice done, the standalone one still pending), each
     * with its own Booked/Returned/Consumed/Lost/Remaining tooltip.
     */
    const {
      checkedOutByBookingAsset: checkedOutByBookingAssetId,
      dispositionedByBookingAsset: loggedByBookingAssetId,
      breakdownByBookingAsset: breakdownByBookingAssetId,
    } = computeBookingSliceUnitCounts({
      bookingAssetRowsByAsset,
      dispositionLogs,
      checkoutSessions,
    });

    /**
     * Shape consumed by `partial-checkin-drawer.tsx`:
     *   { [bookingAssetId]: { booked, logged, remaining, out, consumptionType } }
     * `remaining` is what the slice still has to reconcile (booked minus
     * logged), and decides whether the drawer lists it as pending. `out` is
     * the units it has out right now (checked out minus logged): the most a
     * check-in may claim on it, so the drawer seeds and caps its inputs with
     * it, the same bound the server enforces. The two differ on a slice
     * checked out in part.
     * `consumptionType` lets the drawer pick between "Returned" (TWO_WAY)
     * and "Consumed" (ONE_WAY) as the primary input label.
     */
    const qtyRemainingByBookingAssetId: Record<
      string,
      {
        booked: number;
        logged: number;
        remaining: number;
        out: number;
        consumptionType: "ONE_WAY" | "TWO_WAY" | null;
      }
    > = {};

    /**
     * Asset-level rollup of the per-row map. Used by the drawer's
     * legacy lookups that still key by `assetId` (e.g. pool-drain
     * validation, "all units of this asset still pending" checks).
     * For QUANTITY_TRACKED assets with multiple slices, `booked` and
     * `logged` are summed across rows; `remaining` is the asset's
     * total outstanding, and `out` its units out across its slices. The new per-bookingAssetId map below is the
     * source of truth for per-row UI.
     */
    const qtyRemainingByAssetId: Record<
      string,
      {
        booked: number;
        logged: number;
        remaining: number;
        out: number;
        consumptionType: "ONE_WAY" | "TWO_WAY" | null;
      }
    > = {};

    for (const ba of qtyTrackedAssets) {
      const booked = ba.quantity ?? 0;
      const logged = loggedByBookingAssetId.get(ba.id) ?? 0;
      const out = Math.max(
        0,
        (checkedOutByBookingAssetId.get(ba.id) ?? 0) - logged
      );
      qtyRemainingByBookingAssetId[ba.id] = {
        booked,
        logged,
        remaining: Math.max(0, booked - logged),
        out,
        consumptionType:
          (ba.asset.consumptionType as "ONE_WAY" | "TWO_WAY" | null) ?? null,
      };

      const aggregate = qtyRemainingByAssetId[ba.assetId] ?? {
        booked: 0,
        logged: 0,
        remaining: 0,
        out: 0,
        consumptionType:
          (ba.asset.consumptionType as "ONE_WAY" | "TWO_WAY" | null) ?? null,
      };
      aggregate.booked += booked;
      aggregate.logged += logged;
      aggregate.remaining = Math.max(0, aggregate.booked - aggregate.logged);
      aggregate.out += out;
      qtyRemainingByAssetId[ba.assetId] = aggregate;
    }

    /**
     * Units each quantity-tracked asset still has out on the booking, keyed
     * by `assetId`: sent out minus already accounted for, across all of its
     * slices. The drawer compares the units an operator enters against this
     * to tell whether a check-in completes the booking, so it reads the same
     * figure the server's completion rule reads. A slice's `remaining` above
     * is booked minus logged and also counts units that never left.
     */
    const unitsOutByAssetId = computeUnitsStillOutByAsset({
      slices: qtyTrackedAssets.map((ba) => ({
        id: ba.id,
        assetId: ba.assetId,
        quantity: ba.quantity,
        assetKitId: ba.assetKitId ?? null,
        checkedOutAt: ba.checkedOutAt,
        checkedOutQuantity: ba.checkedOutQuantity,
        sourceAllocation: ba.sourceAllocation,
      })),
      checkoutSessions,
      dispositionLogs,
    });
    const qtyUnitsOutByAssetId = Object.fromEntries(unitsOutByAssetId);

    /**
     * The assets the booking still has out, each counted once however many
     * slices it has, judged by the server's completion rule. A check-in that
     * covers all of them, with every unit accounted for, completes the
     * booking, which is when the drawer offers the early check-in dialog.
     */
    const assetIdsStillOut = computeAssetIdsStillOut({
      slices: booking.bookingAssets,
      checkinSessions,
      checkoutSessions,
      unitsOutByAssetId,
    });

    /**
     * The "Return to" picker's data: each standalone slice's origin (the
     * picker's first option) and the workspace locations. Both feed only the
     * picker, which a caller who may not move units (`asset: update`, the
     * right the action checks) never sees, so neither is read for them.
     */
    const canChooseReturn = await canChooseReturnLocation({
      userId,
      organizationId,
      access,
      // The membership requirePermission already read.
      roles: userOrganizations.find((o) => o.organization.id === organizationId)
        ?.roles,
    });
    const returnOrigins = canChooseReturn
      ? await loadReturnOrigins({
          organizationId,
          bookingId: booking.id,
          slices: booking.bookingAssets,
        })
      : new Map<string, ReturnOrigin>();
    // Only a row with an origin shows the picker, so the workspace's
    // locations are read only when at least one row has one.
    const returnLocationOptions: ReturnLocationOption[] =
      returnOrigins.size > 0
        ? await loadReturnLocationOptions({ organizationId })
        : [];

    /**
     * Drawer "expected assets" list: one entry per BookingAsset row. An
     * asset on several slices gets one entry per slice, so the user can see
     * "kit-driven slice done" alongside "standalone slice still pending"
     * instead of an aggregated half-truth.
     */
    const expectedAssets: BookingExpectedAsset[] = booking.bookingAssets.map(
      (ba) => {
        const asset = ba.asset;
        // Resolve the kit attribution for THIS slice (kit-driven row
        // has `assetKitId`; standalone rows fall back to null even when
        // the asset happens to belong to other kits).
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

        if (asset.type === "QUANTITY_TRACKED") {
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
            breakdown: breakdownByBookingAssetId.get(ba.id) ?? {
              returned: 0,
              consumed: 0,
              lost: 0,
              damaged: 0,
            },
            consumptionType: qty?.consumptionType ?? null,
            ...(returnOrigins.has(ba.id)
              ? { returnOrigin: returnOrigins.get(ba.id) }
              : {}),
          };
        }

        return {
          ...base,
          kind: "INDIVIDUAL" as const,
          alreadyCheckedIn: Boolean(partialCheckinDetails[asset.id]),
        };
      }
    );

    /**
     * Bucket expected assets by kit so the drawer can render a kit
     * summary row (kit name, image, asset count) rather than N
     * individual rows for each kitted asset.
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
      // Resolve the kit for THIS slice via its `assetKitId` discriminator
      // (not `assetKits[0]`, which is just the asset's first membership).
      // Standalone slices (`assetKitId === null`) contribute no kit — the
      // drawer renders them as loose rows.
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

    const title = `Scan assets to check in | ${booking.name}`;
    const header: HeaderData = {
      title,
    };

    return payload({
      title,
      header,
      booking,
      partialCheckinProgress,
      partialCheckinDetails,
      qtyRemainingByAssetId,
      qtyRemainingByBookingAssetId,
      qtyUnitsOutByAssetId,
      assetIdsStillOut,
      expectedAssets,
      expectedKits,
      canChooseReturnLocation: canChooseReturn,
      returnLocationOptions,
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
        action: PermissionAction.checkin,
      });

    // The action is directly POST-able, so it re-applies the loader's guard.
    await assertUserCanCheckinBooking({
      bookingId,
      organizationId,
      userId,
      access,
      userOrganizations,
      request,
    });

    const formData = await request.formData();

    // Choosing where returned units go moves their placements, so it takes
    // the right to update assets on top of the right to check in. The roles
    // are the membership `requirePermission` already read.
    const canMovePlacements = await canChooseReturnLocation({
      userId,
      organizationId,
      access,
      // The membership requirePermission already read.
      roles: userOrganizations.find((o) => o.organization.id === organizationId)
        ?.roles,
    });

    // Everything on this page went through the scanner, except the slices the
    // drawer names in `selectedBookingAssetIds`: those were checked "without
    // scanning" and are recorded as selected.
    return await checkinAssets({
      formData,
      request,
      bookingId,
      organizationId,
      userId,
      authSession,
      provenance: { surface: "web", method: "scanned" },
      canMovePlacements,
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
  breadcrumb: () => "Scan QR codes to check in",
  name: "booking.overview.checkin-assets",
};

export default function CheckinAssetsFromBooking() {
  const { booking, expectedAssets } = useLoaderData<typeof loader>();
  const addItem = useSetAtom(addScannedItemAtom);
  const navigation = useNavigation();
  const isLoading = isFormProcessing(navigation.state);

  /**
   * Seed the partial-checkin atoms with the loader's expected-asset
   * list. The drawer reads `bookingExpectedAssetsAtom` to render the
   * pending / scanned / already-reconciled buckets (mirrors the
   * audits drawer pattern).
   */
  useBookingCheckinSessionInitialization({
    draftScope: "checkin",
    session: {
      bookingId: booking.id,
      bookingName: booking.name,
      status: booking.status,
      expectedCount: expectedAssets.length,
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

      <PartialCheckinDrawer isLoading={isLoading} defaultExpanded={true} />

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
