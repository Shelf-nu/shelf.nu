/**
 * Mobile API route: booking detail.
 *
 * Serves the companion's booking screen: the booking, its assets collapsed to
 * one row per asset with their kit slices, the kits those rows group under,
 * model reservations, check-in state and the action flags the screen needs.
 * The assets arrive in the web booking overview's default order (Status), which
 * the app renders as sent. Org-scoped behind the mobile bearer auth, with drafts
 * private to their creator and a custody gate on the loaded row. Lapsed asset
 * photo and kit image URLs are re-signed before the response is sent.
 *
 * @see {@link file://./../../../modules/asset/service.server.ts} refreshExpiredAssetImages
 * @see {@link file://./../../../modules/kit/service.server.ts} refreshExpiredKitImages
 * @see {@link file://./../../../modules/booking/shape-booking-assets.ts} sortCollapsedBookingAssets
 */
import { AssetStatus, AssetType, BookingStatus } from "@prisma/client";
import { toOutOfServiceDateString } from "@shelf/labels";
import type { BookingSourcePart } from "@shelf/quantity-control";
import { data, type LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import { db } from "~/database/db.server";
import { clientHasCapability } from "~/modules/api/capabilities.server";
import {
  requireMobileAuth,
  requireOrganizationAccess,
  getMobileUserContext,
  assertMobileCanUseBookings,
} from "~/modules/api/mobile-auth.server";
import { ASSET_LOCATIONS_INCLUDE } from "~/modules/asset/fields";
import { serializeAssetImage } from "~/modules/asset/image-resolution";
import { ASSET_MODEL_IMAGE_SELECT } from "~/modules/asset/image-select";
import {
  ASSET_IMAGE_RESIGN_LIMITS,
  refreshExpiredAssetImages,
} from "~/modules/asset/service.server";
import { getPrimaryLocation } from "~/modules/asset/utils";
import {
  BOOKING_DISPOSITION_CATEGORIES,
  computeBookingSliceUnitCounts,
  type QtyBookingAssetRow,
} from "~/modules/booking/booking-slice-unit-counts.server";
import {
  combineDispatchedWithStoredUnits,
  computeDispatchedUnitsByAsset,
} from "~/modules/booking/checkout-attribution";
import { isManualSourceSlice } from "~/modules/booking/checkout-source-location";
import {
  getCheckoutSourceQuestions,
  loadMultiPlacedPoolIds,
  loadSliceSourceLocations,
} from "~/modules/booking/checkout-source-location.server";
import type { SliceSourceLocation } from "~/modules/booking/checkout-source-location.server";
import { ASSET_OUT_OF_SERVICE_SELECT } from "~/modules/booking/constants";
import {
  hasItemsStillOutToExtend,
  isExtendableStatus,
} from "~/modules/booking/extend-eligibility";
import { isBookingArchivable } from "~/modules/booking/helpers";
import { readBookingRequestVersion } from "~/modules/booking/request-version.server";
import type { ReturnOrigin } from "~/modules/booking/return-location";
import {
  canChooseReturnLocation,
  loadReturnOrigins,
} from "~/modules/booking/return-location.server";
import {
  bookingDraftVisibilityClause,
  computeBookingAssetsRemainingToCheckOut,
  computeBookingCheckinRemaining,
  getBookingFlags,
  getDetailedPartialCheckinData,
  getOutOfServiceKitMembersStillToGoOut,
} from "~/modules/booking/service.server";
import { sortCollapsedBookingAssets } from "~/modules/booking/shape-booking-assets";
import {
  getSliceSourceSummaries,
  type SliceSourceSummary,
} from "~/modules/booking/sources/booking-sources.server";
import {
  isStandalonePoolSlice,
  selectPoolSourceCell,
} from "~/modules/booking/sources/pool-source-cell";
import type { SourceAllocationMode } from "~/modules/booking/sources/types";
import { calculateBookingLifecycleProgress } from "~/modules/booking/utils.server";
import { findModelRequestShortfallsForBooking } from "~/modules/booking-model-request/service.server";
import { getBookingSettingsForOrganization } from "~/modules/booking-settings/service.server";
import { COUNTS_ON_BOOKING } from "~/modules/consumption-log/constants";
import { refreshExpiredKitImages } from "~/modules/kit/service.server";
import {
  canSeeBooking,
  canWriteBooking,
} from "~/utils/booking-authorization.server";
import { canAssignModelUnits } from "~/utils/booking-model-requests";
import {
  isBookingPendingApproval,
  isBookingApprovalEnabled,
  roleReservesAsRequest,
} from "~/utils/bookings";
import { makeShelfError } from "~/utils/error";
import { getParams } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { hasPermission } from "~/utils/permissions/permission.validator.server";
import { isExplicitScanRequired } from "~/utils/permissions/role-access";

/**
 * GET /api/mobile/bookings/:bookingId
 *
 * Returns full booking detail with assets, custodian, and check-in status.
 * An asset photo or kit image whose signed URL has lapsed is re-signed, and
 * the new URL written back, before it is sent.
 */
export async function loader({ request, params }: LoaderFunctionArgs) {
  try {
    const { user } = await requireMobileAuth(request);
    const organizationId = await requireOrganizationAccess(request, user.id);

    // Bookings are a TEAM-tier (premium) feature — gate the detail read like the
    // mutation/check-in routes so a PERSONAL workspace can't fetch booking
    // details, assets, tags and action flags via mobile.
    await assertMobileCanUseBookings(organizationId);

    // `access.bookings.seeAll` answers who may READ a booking they do not
    // custody: ADMIN/OWNER always, SELF_SERVICE/BASE only where the workspace
    // override allows it. The action flags below read the role policy and the
    // matrix, never the override: it widens reading and never writing.
    const { access, roles } = await getMobileUserContext(
      user.id,
      organizationId
    );

    const { bookingId } = getParams(
      params,
      z.object({ bookingId: z.string().min(1) })
    );

    /**
     * The version an approver approves, read BEFORE the booking and its
     * contents below, so a change that commits while this loads makes the
     * version older than what the screen shows, never newer: Approve then
     * refuses instead of approving what the approver did not see. Read only
     * for someone who may approve; sent only with `canApprove`.
     */
    // Resolved once: it gates both this version read and `canApprove` below.
    const canApprovePerm = await hasPermission({
      userId: user.id,
      organizationId,
      roles,
      workspace: access.workspaceGrants,
      entity: PermissionEntity.booking,
      action: PermissionAction.approve,
    });
    const reviewableVersion = canApprovePerm
      ? await readBookingRequestVersion(db, {
          bookingId,
          organizationId,
          pendingOnly: true,
        })
      : null;

    const booking = await db.booking.findFirst({
      where: {
        id: bookingId,
        organizationId,
        /**
         * Draft privacy (web parity). A DRAFT booking is private to its
         * creator — web gates the detail route on the same shared clause, so
         * without it a direct GET here returns a colleague's unfinished draft
         * even though the list hides it. Hiding drafts from the list is not
         * enough: booking ids are guessable-adjacent and this endpoint is
         * reachable directly. The booking override does NOT widen this: an
         * unfinished draft stays private to its creator either way, exactly as
         * on web.
         *
         * Custody is deliberately NOT a clause here. It is a gate on the
         * loaded row instead (`canSeeBooking`, just past the 404 below), so
         * "you may not see this" answers 403 rather than reporting the row as
         * missing. A custody clause in the `where` would also silently
         * re-decide visibility before the row is read, where it can no longer
         * honour the workspace override.
         */
        AND: [bookingDraftVisibilityClause(user.id)],
      },
      select: {
        id: true,
        name: true,
        description: true,
        status: true,
        // Feeds the derived pending-approval flag exposed in the response.
        approvedAt: true,
        archivedWithoutCheckin: true,
        from: true,
        to: true,
        createdAt: true,
        updatedAt: true,
        creator: {
          select: {
            id: true,
            displayName: true,
            firstName: true,
            lastName: true,
          },
        },
        // why: `canSeeBooking` reads BOTH custody links, so the scalar is
        // required even though the relation below covers display. A booking
        // assigned to a team member with no user attached carries
        // `custodianUserId = NULL`; matching one link alone refuses the user
        // the booking belongs to.
        custodianUserId: true,
        custodianUser: {
          select: {
            id: true,
            displayName: true,
            firstName: true,
            lastName: true,
            profilePicture: true,
          },
        },
        custodianTeamMember: {
          select: {
            id: true,
            name: true,
            userId: true,
          },
        },
        tags: {
          select: { id: true, name: true, color: true },
        },
        // Walk the BookingAsset pivot to reach assets. `quantity` +
        // `assetKitId` per row let the loader below collapse multi-row
        // entries (standalone + kit-driven slices of the same asset)
        // into one mobile-shape entry per asset.
        bookingAssets: {
          select: {
            id: true,
            quantity: true,
            assetKitId: true,
            // The slice's own record of going out: its units are counted from
            // these when the Check out button sent it, as that writes no session.
            checkedOutAt: true,
            checkedOutQuantity: true,
            // why: kit provenance that survives a member leaving the kit
            // mid-booking; such residue has no manual source to show.
            sourceKitId: true,
            // Where a pool slice's units left from, recorded at check-out.
            // Resolved to `{ id, name }` per slice below.
            sourceLocationId: true,
            // How the slice plans its sources; AUTO and MANUAL slices send
            // their source parts (see `sources` below).
            sourceAllocation: true,
            asset: {
              select: {
                id: true,
                title: true,
                status: true,
                // why: lets the app grey out Reserve for the same reason web
                // does, instead of offering a tap the server will refuse.
                // It reaches the client through the `serializeAssetImage(rest)`
                // spread that builds each row — there is no explicit mapping to
                // grep for, so do not assume it is unused.
                availableToBook: true,
                // A DRAFT booking can hold an asset that was archived after it
                // was added. The app badges that row "Archived" and greys out
                // Reserve, which the server refuses for it. Reaches the client
                // through the same `serializeAssetImage(rest)` spread.
                archivedAt: true,
                // The out-of-service state: the app badges the row and holds
                // Reserve and check-out for a row that is still to go out,
                // which the server refuses. `outOfServiceAt` and the reason
                // reach the client through the same spread; the expected-back
                // date is rewritten to a bare date in the row mapper below.
                ...ASSET_OUT_OF_SERVICE_SELECT,
                // Quantity-tracked metadata so the app can render the
                // check-in / check-out quantity + disposition pickers: `type`
                // gates the picker to QT assets, `consumptionType` decides
                // return-vs-consume wording, `unitOfMeasure` labels the count.
                type: true,
                unitOfMeasure: true,
                consumptionType: true,
                mainImage: true,
                thumbnailImage: true,
                // Lets the re-sign below tell a lapsed photo URL.
                mainImageExpiration: true,
                // Model cover image; collapsed into the flat image fields by
                // `serializeAssetImage` below, so an asset inheriting its
                // model's photo is not blank on the companion booking screen.
                ...ASSET_MODEL_IMAGE_SELECT,
                category: {
                  select: { id: true, name: true, color: true },
                },
                // Pull the asset's kit memberships through the `AssetKit`
                // pivot. `id` so we can match the BookingAsset's
                // `assetKitId` against the right membership when collapsing.
                assetKits: {
                  select: {
                    id: true,
                    kit: { select: { id: true, name: true } },
                  },
                  orderBy: { createdAt: "asc" },
                },
                // Where the asset sits, through the `AssetLocation` pivot.
                // Only the primary placement is sent (see `location` below),
                // picked by the shared placement order, so an asset placed in
                // several locations names the same one on every refresh.
                assetLocations: {
                  select: { location: { select: { id: true, name: true } } },
                  orderBy: ASSET_LOCATIONS_INCLUDE.orderBy,
                  take: 1,
                },
              },
            },
          },
          // Base fetch order only: `sortCollapsedBookingAssets` below sets the
          // order the app receives, and this breaks the ties it leaves exactly
          // as the web booking overview's base order does.
          orderBy: [
            { asset: { status: "desc" } },
            { asset: { createdAt: "asc" } },
          ],
        },
        // Book-by-model reservations: intent rows for N units of an
        // AssetModel that have NOT yet been assigned to concrete assets.
        // Shipped alongside bookingAssets so the app can render "Reserved
        // model" rows plus the scan-to-assign progress. We ship ALL rows
        // (outstanding + already-fulfilled) like the web booking-detail
        // tab (getBookingModelTabData) so fulfilled rows read as history.
        modelRequests: {
          select: {
            id: true,
            assetModelId: true,
            quantity: true,
            fulfilledQuantity: true,
            fulfilledAt: true,
            assetModel: { select: { id: true, name: true } },
          },
          orderBy: { assetModel: { name: "asc" } },
        },
        _count: {
          select: { bookingAssets: true },
        },
      },
    });

    if (!booking) {
      return data({ error: { message: "Booking not found" } }, { status: 404 });
    }

    /**
     * The custody gate. Runs on the loaded row so the answer can account for
     * the workspace override, and refuses with 403 rather than reporting the
     * booking as missing. Web gates its overview route with this same helper
     * and this same status, so a booking that opens on one platform opens on
     * the other.
     */
    if (
      !canSeeBooking({
        access,
        booking: { ...booking, creatorId: booking.creator?.id ?? null },
        userId: user.id,
      })
    ) {
      return data(
        { error: { message: "You are not authorized to view this booking" } },
        { status: 403 }
      );
    }

    // Partial check-in records for ONGOING/OVERDUE bookings: the ids the app
    // reads, and the details the asset order resolves each row's status with.
    const { checkedInAssetIds, partialCheckinDetails } =
      booking.status === "ONGOING" || booking.status === "OVERDUE"
        ? await getDetailedPartialCheckinData(booking.id)
        : { checkedInAssetIds: [] as string[], partialCheckinDetails: {} };

    // Collapse multi-row BookingAsset entries to one mobile shape per
    // `assetId`. Sum the quantities; expose `assetKitId` only when
    // every row for the asset agrees on the same kit (otherwise `null`
    // = mixed standalone + kit-driven). Mobile clients that don't know
    // about `assetKitId` see the same flat shape they always did.
    //
    // `slices` exposes the per-BookingAsset-row breakdown so the app can
    // render standalone vs. kit-driven booked units separately instead of only
    // the merged total.
    type SliceRow = {
      bookingAssetId: string;
      quantity: number;
      assetKitId: string | null;
      kit: { id: string; name: string } | null;
      /**
       * The location this pool slice's units left from, recorded when it was
       * first checked out. Set only where the web booking row shows "from
       * <Location>": a standalone slice of a pool at two or more placements.
       * `null` otherwise (individual assets, kit slices, pools at one
       * location, slices not out yet, the unplaced units, a deleted location).
       */
      sourceLocation: SliceSourceLocation | null;
      /**
       * Where this slice's units come from, one part per source, the same
       * parts the web booking page's Location cell shows. Set only for a
       * standalone pool slice planned by source (`AUTO` or `MANUAL`); empty
       * otherwise. Additive: older clients ignore it.
       */
      sources: BookingSourcePart[];
      /**
       * How the slice plans its sources: `LEGACY` (no source rows yet),
       * `KIT`, `AUTO` (Shelf picks) or `MANUAL` (split set by hand, which
       * the app can hand back to Shelf with `sources: { mode: "AUTO" }` on
       * the adjust-quantity request).
       */
      sourceAllocation: SourceAllocationMode;
    };
    /**
     * Source parts are read only when some standalone pool slice is planned
     * by source (`AUTO` or `MANUAL`), so a booking of `LEGACY` and kit slices
     * costs no extra query.
     */
    const sourcePlannedPoolIds = [
      ...new Set(
        booking.bookingAssets
          .filter(
            (ba) =>
              isStandalonePoolSlice(ba) &&
              (ba.sourceAllocation === "AUTO" ||
                ba.sourceAllocation === "MANUAL")
          )
          .map((ba) => ba.asset.id)
      ),
    ];
    const sourcedPoolSlices = booking.bookingAssets.filter(
      (ba) =>
        ba.asset.type === AssetType.QUANTITY_TRACKED && isManualSourceSlice(ba)
    );
    /**
     * Whether the caller may choose where returned units go (`asset: update`,
     * the right `partial-checkin` re-checks). Origins feed only that picker,
     * so they are read only for such a caller, and only while a check-in can
     * still happen.
     */
    const canChooseReturn = await canChooseReturnLocation({
      userId: user.id,
      organizationId,
      access,
      roles,
    });
    const returnOrigins =
      canChooseReturn &&
      (booking.status === "ONGOING" || booking.status === "OVERDUE")
        ? await loadReturnOrigins({
            organizationId,
            bookingId: booking.id,
            slices: booking.bookingAssets,
          })
        : new Map<string, ReturnOrigin>();
    const [
      sourceLocationsById,
      multiPlacedPoolIds,
      modelReservationShortfalls,
      sliceSourceSummaries,
      placedPoolIds,
    ] = await Promise.all([
      loadSliceSourceLocations({
        organizationId,
        locationIds: sourcedPoolSlices.map((ba) => ba.sourceLocationId),
      }),
      loadMultiPlacedPoolIds({
        organizationId,
        assetIds: sourcedPoolSlices.map((ba) => ba.asset.id),
      }),
      // Reservations the booking's dates can no longer fill (e.g. a unit was
      // archived with "Archive anyway"), so the app can warn like the web
      // page. Measured only while units can still be assigned.
      canAssignModelUnits(booking.status)
        ? findModelRequestShortfallsForBooking({
            booking: {
              id: booking.id,
              from: booking.from,
              to: booking.to,
              modelRequests: booking.modelRequests,
            },
            organizationId,
          })
        : [],
      sourcePlannedPoolIds.length > 0
        ? getSliceSourceSummaries({ organizationId, bookingId: booking.id })
        : new Map<string, SliceSourceSummary>(),
      // Pools with at least one placement, kit-driven included: a pool with
      // none keeps the plain location while all its units are unplaced (see
      // `selectPoolSourceCell`).
      sourcePlannedPoolIds.length > 0
        ? db.assetLocation
            .findMany({
              where: {
                assetId: { in: sourcePlannedPoolIds },
                organizationId,
              },
              select: { assetId: true },
              distinct: ["assetId"],
            })
            .then((rows) => new Set(rows.map((row) => row.assetId)))
        : new Set<string>(),
    ]);
    type CollapsedRow = {
      assetId: string;
      first: (typeof booking.bookingAssets)[number];
      totalQuantity: number;
      assetKitIds: Set<string | null>;
      slices: SliceRow[];
    };
    const byAssetId = new Map<string, CollapsedRow>();
    for (const ba of booking.bookingAssets) {
      // Resolve THIS slice's kit by matching its assetKitId against the
      // asset's memberships (assetKits[].id). Standalone slice
      // (assetKitId null) → null.
      const sliceKit =
        ba.assetKitId != null
          ? ba.asset.assetKits.find((ak) => ak.id === ba.assetKitId)?.kit ??
            null
          : null;
      // Sent only on a standalone pool slice, to a caller who may choose.
      const returnOrigin = returnOrigins.get(ba.id);
      const slice: SliceRow = {
        bookingAssetId: ba.id,
        quantity: ba.quantity,
        assetKitId: ba.assetKitId,
        kit: sliceKit,
        sourceLocation:
          ba.asset.type === AssetType.QUANTITY_TRACKED &&
          isManualSourceSlice(ba) &&
          multiPlacedPoolIds.has(ba.asset.id)
            ? sourceLocationsById.get(ba.sourceLocationId) ?? null
            : null,
        sources:
          selectPoolSourceCell({
            summary: sliceSourceSummaries.get(ba.id),
            isStandalonePoolSlice: isStandalonePoolSlice(ba),
            hasPlacements: placedPoolIds.has(ba.asset.id),
          })?.parts ?? [],
        sourceAllocation: ba.sourceAllocation,
        ...(returnOrigin
          ? {
              returnOrigin: {
                locationId: returnOrigin.locationId,
                label: returnOrigin.label,
              },
            }
          : {}),
      };
      const existing = byAssetId.get(ba.asset.id);
      if (existing) {
        existing.totalQuantity += ba.quantity;
        existing.assetKitIds.add(ba.assetKitId);
        existing.slices.push(slice);
      } else {
        byAssetId.set(ba.asset.id, {
          assetId: ba.asset.id,
          first: ba,
          totalQuantity: ba.quantity,
          assetKitIds: new Set([ba.assetKitId]),
          slices: [slice],
        });
      }
    }

    const collapsedRows = Array.from(byAssetId.values());
    // The result lines up with `collapsedRows`, one entry per asset.
    const refreshedAssets = await refreshExpiredAssetImages(
      collapsedRows.map((row) => row.first.asset),
      { organizationId, ...ASSET_IMAGE_RESIGN_LIMITS }
    );

    const unorderedAssets = collapsedRows.map((row, index) => {
      // `assetLocations` is taken out here so the pivot never reaches the
      // payload; it is sent only as the flat `location` below.
      // `mainImageExpiration` only steers the re-sign above.
      const {
        assetKits,
        assetLocations,
        mainImageExpiration: _mainImageExpiration,
        ...rest
      } = refreshedAssets[index];
      // why: no `sourceKitId` fallback for detached kit residue here. This
      // response collapses per asset rather than grouping by kit, and the
      // unanimous rule below deliberately reports `null` rather than guessing
      // a source. Resolving the snapshot kit would produce exactly the
      // arbitrary attribution that rule prevents.
      // Unanimous-kit rule: every collapsed row for this asset points at
      // the same `assetKitId`. Mixed → `null` so clients don't
      // mis-attribute the slice to one of multiple sources.
      const unanimousAssetKitId =
        row.assetKitIds.size === 1 ? Array.from(row.assetKitIds)[0] : null;
      // Merged kit = the kit of the unanimous membership, else null. Never an
      // arbitrary membership such as `assetKits[0]`: a standalone or mixed row
      // has no single kit to name. Clients already render a null kit, which
      // every standalone INDIVIDUAL asset has.
      const mergedKit =
        unanimousAssetKitId != null
          ? assetKits.find((ak) => ak.id === unanimousAssetKitId)?.kit ?? null
          : null;
      return {
        // Resolves the model-image cascade and drops the nested `assetModel`,
        // so the companion keeps one source of truth for the image.
        ...serializeAssetImage(rest),
        // A calendar date, sent as `YYYY-MM-DD` so no time zone moves it.
        outOfServiceUntil: toOutOfServiceDateString(rest.outOfServiceUntil),
        // The asset's primary location, for the location line web's booking
        // page shows on every asset row, kit members included. `null` when
        // the asset is unplaced. Additive: older clients ignore it.
        location: getPrimaryLocation({ assetLocations }),
        kit: mergedKit,
        kitId: mergedKit?.id ?? null,
        // Per-booking quantity (sum of all slices for this asset in
        // this booking).
        quantity: row.totalQuantity,
        // Per-row kit-source discriminator — `null` for standalone or
        // mixed (assets with both standalone and kit-driven slices).
        assetKitId: unanimousAssetKitId,
        // Per-BookingAsset-slice breakdown (additive). One entry per slice; a
        // QT asset booked standalone + via 2 kits has 3. Old clients ignore it.
        slices: row.slices,
      };
    });

    // Each quantity-tracked asset's slices, what its check-out sessions and
    // disposition logs are counted across.
    const qtyBookingAssetRowsByAsset = new Map<string, QtyBookingAssetRow[]>();
    for (const ba of booking.bookingAssets) {
      if (ba.asset.type !== AssetType.QUANTITY_TRACKED) continue;
      const rows = qtyBookingAssetRowsByAsset.get(ba.asset.id) ?? [];
      rows.push({
        id: ba.id,
        quantity: ba.quantity,
        assetKitId: ba.assetKitId,
        checkedOutAt: ba.checkedOutAt,
        checkedOutQuantity: ba.checkedOutQuantity,
        sourceAllocation: ba.sourceAllocation,
      });
      qtyBookingAssetRowsByAsset.set(ba.asset.id, rows);
    }
    // The kits those rows sit under. Only which kits matters for the lookup;
    // the order the app receives them in follows the sorted assets below.
    const kitIdsOnBooking = [
      ...new Set(
        unorderedAssets
          .map((a) => a.kitId)
          .filter((kitId): kitId is string => kitId !== null)
      ),
    ];

    // Everything the rest of the handler reads, in one round trip:
    // - the check-out sessions and disposition logs the asset order counts
    //   units with (the sessions also feed the lifecycle progress);
    // - the slice markers (`BookingAsset.checkedOutAt`/`checkedInAt`), the
    //   dispatch truth for the lifecycle progress: the Check out button stamps
    //   them but writes NO PartialBookingCheckout rows;
    // - the booking's kits. The lookup is org-scoped as well as id-scoped: a
    //   kit id reaching it came from a BookingAsset row, but scoping it keeps
    //   the response's kit payload inside the caller's workspace by
    //   construction.
    const [checkoutSessionRows, dispositionLogRows, sliceRows, storedKitRows] =
      await Promise.all([
        db.partialBookingCheckout.findMany({
          where: { bookingId: booking.id },
          select: { assetIds: true, quantities: true, bookingAssetIds: true },
        }),
        qtyBookingAssetRowsByAsset.size > 0
          ? db.consumptionLog.findMany({
              where: {
                ...COUNTS_ON_BOOKING,
                bookingId: booking.id,
                assetId: { in: [...qtyBookingAssetRowsByAsset.keys()] },
                category: { in: [...BOOKING_DISPOSITION_CATEGORIES] },
              },
              select: {
                assetId: true,
                bookingAssetId: true,
                category: true,
                quantity: true,
              },
            })
          : Promise.resolve([]),
        db.bookingAsset.findMany({
          where: { bookingId: booking.id },
          select: {
            id: true,
            assetId: true,
            quantity: true,
            assetKitId: true,
            checkedOutAt: true,
            checkedInAt: true,
            // Cumulative units this slice has sent out. The markers say
            // WHETHER a slice went out; only this says HOW MANY, which is what
            // sizes a check-in.
            checkedOutQuantity: true,
            // A converted slice's departures are its counter alone, never
            // its booked quantity (see `computeDispatchedUnitsByAsset`).
            sourceAllocation: true,
          },
        }),
        kitIdsOnBooking.length > 0
          ? db.kit.findMany({
              where: { id: { in: kitIdsOnBooking }, organizationId },
              select: {
                id: true,
                // Scopes the write-back of a re-signed image below.
                organizationId: true,
                name: true,
                status: true,
                image: true,
                imageExpiration: true,
                category: { select: { id: true, name: true, color: true } },
                location: { select: { id: true, name: true } },
                // The kit's FULL membership, which is what tells the app
                // whether the rows it holds are the whole kit — a removal that
                // names the kit detaches every member, so it may only offer
                // that when the booking holds all of them.
                _count: { select: { assetKits: true } },
              },
            })
          : Promise.resolve([]),
      ]);
    const { checkedOutByBookingAsset, dispositionedByBookingAsset } =
      computeBookingSliceUnitCounts({
        bookingAssetRowsByAsset: qtyBookingAssetRowsByAsset,
        dispositionLogs: dispositionLogRows,
        checkoutSessions: checkoutSessionRows,
      });

    /**
     * Units each quantity-tracked asset has SENT OUT on this booking, and how
     * many of those have come back.
     *
     * "Still out" is `dispatched - dispositioned`, and it is the only figure
     * that answers whether a row can be checked in. `remainingToCheckIn` —
     * booked minus dispositioned — cannot: it counts booked units that never
     * left, and `partialCheckinBooking` refuses a row no slice of which was
     * ever stamped with "Cannot check in assets that were never checked out".
     *
     * Departures come from {@link combineDispatchedWithStoredUnits}, which the
     * completion gate `isBookingFullyCheckedIn` reads through its one-call
     * form. Sharing it is what keeps the check-in this route OFFERS and the
     * check-in that gate DEMANDS from answering differently.
     *
     * Returns are summed straight off the logs, UNCAPPED, which is the pairing
     * that helper requires: the per-slice attribution bounds each slice at one
     * booked quantity, so a row that went out, came back and went out again
     * would report more departures than returns and read as permanently out.
     */
    // The per-trip figure. Also what the lifecycle progress bar reads further
    // down, which asks how far through THIS trip the booking is — a different
    // question from what is still out, so it keeps the bounded count.
    const dispatchedUnitsByAsset = computeDispatchedUnitsByAsset({
      slices: sliceRows,
      checkoutSessions: checkoutSessionRows,
    });
    const dispatchedUnitsTotalByAsset = combineDispatchedWithStoredUnits({
      slices: sliceRows,
      dispatchedByAsset: dispatchedUnitsByAsset,
    });
    // The log query is already scoped to this booking, to its quantity-tracked
    // assets and to the four disposition categories, so a plain sum per asset
    // IS the uncapped figure.
    const dispositionedUnitsTotalByAsset = new Map<string, number>();
    for (const log of dispositionLogRows) {
      dispositionedUnitsTotalByAsset.set(
        log.assetId,
        (dispositionedUnitsTotalByAsset.get(log.assetId) ?? 0) + log.quantity
      );
    }

    /**
     * The assets in the web booking overview's default order, which the app
     * renders as sent: items still to check out first and checked-out items
     * last, each kit's members kept together, ties A→Z by name. Each slice is
     * judged by the counts above, exactly as the web judges its rows. Every
     * list below that follows `assets` inherits this order, including `kits`.
     */
    const assets = sortCollapsedBookingAssets({
      assets: unorderedAssets,
      checkedOutByBookingAsset,
      dispositionedByBookingAsset,
      partialCheckinDetails,
      bookingStatus: booking.status,
    });

    // The kits the app groups those assets under. Only the UNANIMOUS kit ids
    // qualify: an asset whose slices disagree carries `kitId: null` above and
    // renders standalone, exactly as web's `shapeBookingAssets` keys on
    // `asset.kitId`. Empty when the booking holds no kit-driven rows.
    const bookingKitIds = [
      ...new Set(
        assets
          .map((a) => a.kitId)
          .filter((kitId): kitId is string => kitId !== null)
      ),
    ];

    // Per-QUANTITY_TRACKED-asset remaining, computed up-front so the capability
    // flags below can reason about UNITS, not the asset's global status. One
    // batched read each way covers every asset on the booking.
    const qtAssetIds = assets
      .filter((a) => a.type === AssetType.QUANTITY_TRACKED)
      .map((a) => a.id);
    const [checkinRemaining, checkoutRemaining] = await Promise.all([
      computeBookingCheckinRemaining(db, booking.id, qtAssetIds),
      computeBookingAssetsRemainingToCheckOut(db, booking.id, qtAssetIds),
    ]);
    const remainingByAsset = new Map(
      qtAssetIds.map((assetId) => [
        assetId,
        {
          assetId,
          remainingToCheckIn: checkinRemaining.byAsset.get(assetId) ?? 0,
          remainingToCheckOut: checkoutRemaining.get(assetId) ?? 0,
        },
      ])
    );

    /**
     * Units of a quantity-tracked asset that are out, not yet back, and that
     * `partialCheckinBooking` would accept.
     *
     * Bounded by `remainingToCheckIn` because that is the cap the endpoint
     * applies to every claim. The departure count adds up every trip a row
     * makes, while `remainingToCheckIn` counts only its current trip, so the
     * bound keeps a row that went out again from reading more units out than
     * the endpoint accepts. The app applies the same bound, so the flag and
     * the rows agree.
     */
    const unitsStillOut = (assetId: string): number =>
      Math.min(
        Math.max(
          0,
          (dispatchedUnitsTotalByAsset.get(assetId) ?? 0) -
            (dispositionedUnitsTotalByAsset.get(assetId) ?? 0)
        ),
        remainingByAsset.get(assetId)?.remainingToCheckIn ?? 0
      );

    // Compute booking capability flags
    const checkedOutCount = assets.filter(
      (a) => a.status === AssetStatus.CHECKED_OUT
    ).length;
    const totalAssets = assets.length;

    // A check-out needs at least one item on the booking and nothing more.
    // Unassigned model reservations stay open on the ongoing booking, so they
    // play no part in this flag; the app confirms them with the operator
    // before submitting.
    const canCheckoutByState = booking.status === "RESERVED" && totalAssets > 0;
    /**
     * The out-of-service kit members the check-out guard would refuse the
     * booking over: a kit goes out whole, so one holding an out-of-service
     * member still to go stops the check-out. Read with the helper the web
     * booking page uses, which resolves the kits from the slices still to go
     * out the way the guard does, so a kit the booking holds through a
     * standalone slice of one of its members counts too. A member with no
     * slice on this booking is not among `assets`, so the app cannot see it;
     * the out-of-service rows it does hold, the app badges and holds back
     * itself.
     */
    const outOfServiceKitMembers = canCheckoutByState
      ? await getOutOfServiceKitMembersStillToGoOut({
          bookingId: booking.id,
          organizationId,
        })
      : [];
    // Checkinable while ONGOING/OVERDUE AND something is still to check in.
    // INDIVIDUAL: global status CHECKED_OUT. QUANTITY_TRACKED: units that went
    // out on this booking and are not back yet. Status cannot answer this for a
    // QT asset — it stays AVAILABLE while some of its units are still out — and
    // neither can `remainingToCheckIn`, which counts booked units that never
    // left, so a booking holding only never-dispatched rows would offer a
    // check-in the server then refuses.
    const hasCheckinable = assets.some((a) =>
      a.type === AssetType.QUANTITY_TRACKED
        ? unitsStillOut(a.id) > 0
        : a.status === AssetStatus.CHECKED_OUT
    );
    const isActiveBooking =
      booking.status === "ONGOING" || booking.status === "OVERDUE";
    // Gates the EXPLICIT paths — scan and select — which submit to
    // `partialCheckinBooking` and so need units that actually went out. The
    // quick full check-in is gated separately, below.
    const canCheckinByState = isActiveBooking && hasCheckinable;

    // Quick "check in all" and "check out all" are disallowed when the
    // workspace requires EXPLICIT (scan/select) check-in or check-out for the
    // caller, judged by the caller's access (its effective role). Mirrors the
    // web booking action's `checkIn`, `checkOut` and `checkOutRemaining`
    // guards, so the app never offers an action the web / workspace settings
    // forbid.
    const bookingSettings =
      await getBookingSettingsForOrganization(organizationId);
    const canQuickCheckin = !isExplicitScanRequired({
      access,
      settings: bookingSettings,
      direction: "checkin",
    });
    const canQuickCheckout = !isExplicitScanRequired({
      access,
      settings: bookingSettings,
      direction: "checkout",
    });

    // Per-booking lifecycle-action availability, mirroring the web
    // ActionsDropdown gating (actions-dropdown.tsx) so the app surfaces exactly
    // the actions this role/status can perform — never an option the web /
    // role / status forbids. Passing the membership's `roles` keeps
    // `hasPermission` a pure static-map lookup (no extra query). Server
    // endpoints enforce these
    // same gates regardless; this is the UI mirror.
    const [
      canCancelPerm,
      canArchivePerm,
      canCreatePerm,
      canDeletePerm,
      canCheckoutPerm,
      canCheckinPerm,
      canExtendPerm,
    ] = await Promise.all([
      hasPermission({
        userId: user.id,
        organizationId,
        roles,
        workspace: access.workspaceGrants,
        entity: PermissionEntity.booking,
        action: PermissionAction.cancel,
      }),
      hasPermission({
        userId: user.id,
        organizationId,
        roles,
        workspace: access.workspaceGrants,
        entity: PermissionEntity.booking,
        action: PermissionAction.archive,
      }),
      hasPermission({
        userId: user.id,
        organizationId,
        roles,
        workspace: access.workspaceGrants,
        entity: PermissionEntity.booking,
        action: PermissionAction.create,
      }),
      hasPermission({
        userId: user.id,
        organizationId,
        roles,
        workspace: access.workspaceGrants,
        entity: PermissionEntity.booking,
        action: PermissionAction.delete,
      }),
      hasPermission({
        userId: user.id,
        organizationId,
        roles,
        workspace: access.workspaceGrants,
        entity: PermissionEntity.booking,
        action: PermissionAction.checkout,
      }),
      hasPermission({
        userId: user.id,
        organizationId,
        roles,
        workspace: access.workspaceGrants,
        entity: PermissionEntity.booking,
        action: PermissionAction.checkin,
      }),
      hasPermission({
        userId: user.id,
        organizationId,
        roles,
        workspace: access.workspaceGrants,
        entity: PermissionEntity.booking,
        action: PermissionAction.extend,
      }),
    ]);
    // State says the booking COULD be checked out or in; the role says whether
    // this caller may. Both have to hold, or the app draws a button the server
    // then refuses — the endpoints gate on these same permissions regardless,
    // so without this the user meets the rule as a 403 instead of an absence.
    // Approval gate: a pending reservation request is never checked out, by
    // anyone; it is approved first. The service refuses the check-out
    // whatever the app version, and this flag keeps every app version from
    // drawing a button the server would refuse. Derived with the same shared
    // helper the web and the service use.
    const isPendingApproval = isBookingPendingApproval({
      status: booking.status,
      approvedAt: booking.approvedAt,
      requireBookingApproval: isBookingApprovalEnabled(bookingSettings),
    });
    // Seeing a booking (the workspace see-toggles) never grants writing it:
    // every lifecycle endpoint runs `validateBookingOwnership`, so a booking
    // this caller may only read offers no actions.
    const writesBooking = canWriteBooking({
      booking: {
        status: booking.status,
        creatorId: booking.creator?.id ?? null,
        custodianUserId: booking.custodianUserId,
        custodianTeamMember: booking.custodianTeamMember,
      },
      userId: user.id,
      access,
    });
    const canCheckout =
      writesBooking &&
      canCheckoutByState &&
      outOfServiceKitMembers.length === 0 &&
      canCheckoutPerm &&
      !isPendingApproval;
    // Who may decide the request: the same `booking:approve` answer the web
    // Approve button and the `approve-booking` intent resolve, so the phone
    // never draws (or withholds) a decision the server would answer otherwise.
    // Only with the version this screen shows: without it an approval could
    // not be checked against what the approver saw, so the app offers none
    // until the booking is reloaded.
    const canApprove =
      isPendingApproval && canApprovePerm && reviewableVersion !== null;
    // Sent back with Approve so a request that changed since this screen
    // loaded is refused.
    const requestVersion = canApprove ? reviewableVersion : null;
    // Told BEFORE the reservation: whether this caller's Reserve would land as
    // a request waiting for a decision. The same rule `reserveBooking` applies
    // (workspace requires approval, and the caller's role is one whose
    // reservations alert the workspace), so the app can word its prompt and
    // its success message as a request instead of a done reservation.
    const reservationNeedsApproval =
      booking.status === BookingStatus.DRAFT &&
      roleReservesAsRequest({
        approvalSetting: access.policy.bookings.approvalSetting,
        settings: bookingSettings,
      });
    const canCheckin = writesBooking && canCheckinByState && canCheckinPerm;
    /**
     * Whether the quick "check in all" is offered.
     *
     * Deliberately NOT gated on `hasCheckinable`. It submits to
     * `checkinBooking`, which completes a booking whatever went out and has no
     * never-checked-out guard, so web offers it on any active booking the
     * caller may check in (`CheckinDropdown` in `edit-booking-form.tsx`).
     * Gating it on units being out would leave a booking whose rows were all
     * added after check-out closable from a browser and from nowhere on the
     * phone.
     */
    const canCheckinAll =
      writesBooking && isActiveBooking && canCheckinPerm && canQuickCheckin;

    const bookingActions = {
      // Edit: an open booking this caller writes. `booking:update` is held by
      // every role, so writing THIS booking is the whole rule; a booking the
      // workspace only lets them see offers no edit the save would refuse.
      canEdit:
        !["COMPLETE", "ARCHIVED", "CANCELLED"].includes(booking.status) &&
        writesBooking,
      // Cancel: RESERVED/ONGOING/OVERDUE + cancel permission.
      canCancel:
        (booking.status === "RESERVED" ||
          booking.status === "ONGOING" ||
          booking.status === "OVERDUE") &&
        writesBooking &&
        canCancelPerm,
      // Archive: shared web-parity rule (COMPLETE, or RESERVED already past
      // its end date) + archive permission.
      canArchive:
        isBookingArchivable({ status: booking.status, to: booking.to }) &&
        writesBooking &&
        canArchivePerm,
      // Discard draft: archive a DRAFT, for a caller who may archive but not
      // delete (web `discardDraft` in booking-actions.ts). Served by
      // `bookings/archive` with `discardDraft: true`.
      canDiscardDraft:
        booking.status === "DRAFT" &&
        writesBooking &&
        canArchivePerm &&
        !canDeletePerm,
      // Duplicate: any status; gated by create permission and by writing this
      // booking, the two checks the duplicate endpoint makes.
      canDuplicate: writesBooking && canCreatePerm,
      // Delete: the delete permission and writing this booking, the checks
      // the endpoint makes (`assertCanDeleteBooking`). The companion reads
      // this server-computed flag as is.
      canDelete: writesBooking && canDeletePerm,
      // Extend: the service's state rules (started, something still out) +
      // extend permission, so the app never offers an extension it refuses.
      canExtend:
        isExtendableStatus(booking.status) &&
        hasItemsStillOutToExtend({
          assets: booking.bookingAssets.map((ba) => ba.asset),
          checkedInAssetIds,
          slices: sliceRows,
        }) &&
        writesBooking &&
        canExtendPerm,
    };

    // Flatten book-by-model reservations into a mobile-friendly shape. Each
    // row is one AssetModel the booking reserved N units of. `outstanding`
    // is the count still waiting to be assigned to concrete assets (what the
    // scan-to-assign flow works down); `fulfilledAt` non-null = fully
    // assigned, kept as read-only history to match the web tab.
    const modelRequests = booking.modelRequests.map((mr) => ({
      id: mr.id,
      assetModelId: mr.assetModelId,
      assetModelName: mr.assetModel.name,
      quantity: mr.quantity,
      fulfilledQuantity: mr.fulfilledQuantity,
      outstandingQuantity: Math.max(mr.quantity - mr.fulfilledQuantity, 0),
      fulfilledAt: mr.fulfilledAt ? mr.fulfilledAt.toISOString() : null,
    }));
    // Number of distinct models reserved (rows) and total units still
    // outstanding across all of them — lets the app show a compact
    // "3 models, 5 units to assign" summary without re-summing client-side.
    const modelRequestCount = modelRequests.length;
    const outstandingModelUnitCount = modelRequests.reduce(
      (sum, mr) => sum + mr.outstandingQuantity,
      0
    );

    // Attach the per-asset counters (computed up-front, above) to each QT
    // asset so the app's pickers can cap inputs; INDIVIDUAL rows pass through
    // unchanged.
    //
    // `remainingToCheckIn` and `remainingToCheckOut` keep their meaning and
    // their values: app bundles already in the field read them, and a bundle
    // that does not know the two counters beside them falls back to the older
    // rule rather than losing the picker entirely.
    //
    // Every row also says whether this booking has sent it out, from the slice
    // markers, never `status`: an asset checked out on another booking has
    // not gone out on this one. The app's out-of-service rule reads it, as the
    // server's does (`isOutOfServiceAndStillToGoOut`).
    const checkedOutOnBookingIds = new Set(
      sliceRows.filter((s) => s.checkedOutAt).map((s) => s.assetId)
    );
    const assetsForResponse = assets.map((a) => {
      const rem = remainingByAsset.get(a.id);
      const row = {
        ...a,
        checkedOutOnBooking: checkedOutOnBookingIds.has(a.id),
      };
      return rem
        ? {
            ...row,
            remainingToCheckIn: rem.remainingToCheckIn,
            remainingToCheckOut: rem.remainingToCheckOut,
            dispatchedUnitsTotal: dispatchedUnitsTotalByAsset.get(a.id) ?? 0,
            dispositionedUnitsTotal:
              dispositionedUnitsTotalByAsset.get(a.id) ?? 0,
          }
        : row;
    });

    // A kit's `image` is a signed storage URL that stops working once
    // `imageExpiration` passes, and the app has no way to renew it. Re-sign the
    // lapsed ones so a kit header never receives a dead link. `organizationId`
    // only scopes that write-back, so it is dropped before the response.
    const kitRows = (await refreshExpiredKitImages(storedKitRows)).map(
      ({ organizationId: _organizationId, ...kit }) => kit
    );

    // Segmented lifecycle progress (Booked / Partial / Checked out / Returned)
    // for the booking's progress bar — computed with the SAME shared helper the
    // web booking overview uses (`calculateBookingLifecycleProgress`), so the
    // mobile bar and the web bar can never disagree. QT rows bucket by their
    // per-asset unit counters; INDIVIDUAL rows by status + `checkedInAssetIds`.
    // Dispatch truth comes from the slice markers read above: session records
    // cannot tell a button-checked-out asset from a never-checked-out one on a
    // booking that also has scan records. The sessions still count: per-asset
    // dispatched units are judged slice by slice from stamps + session
    // attribution (an asset can mix a button-checked-out slice with a
    // progressively-scanned sibling — see `computeDispatchedUnitsByAsset`).
    const sliceMarkersByAssetId = new Map<
      string,
      { out: boolean; allStampedIn: boolean }
    >();
    for (const s of sliceRows) {
      const m = sliceMarkersByAssetId.get(s.assetId) ?? {
        out: false,
        allStampedIn: true,
      };
      if (s.checkedOutAt) {
        m.out = true;
        if (!s.checkedInAt) m.allStampedIn = false;
      }
      sliceMarkersByAssetId.set(s.assetId, m);
    }
    const checkedOutAssetIds = [...checkedOutOnBookingIds];
    // With no stamped slice anywhere, pass `undefined` markers (not `false`)
    // so the calculation's legacy collapse for record-less bookings stays
    // reachable — `false` means "this row was verifiably never dispatched".
    const bookingHasSliceMarkers = checkedOutAssetIds.length > 0;
    // Whether the booking checked out by scan at all. Sessions outlive the
    // slices they sent out, so this can be true with no departed slice left,
    // and then nothing went out all at once.
    const hasCheckoutSessions = checkoutSessionRows.length > 0;
    const lifecycleProgress = calculateBookingLifecycleProgress({
      bookingAssets: assets.map((a) => {
        const isQty = a.type === AssetType.QUANTITY_TRACKED;
        const rem = remainingByAsset.get(a.id);
        const booked = a.quantity ?? 0;
        const marker = sliceMarkersByAssetId.get(a.id);
        return {
          id: a.id,
          kitId: a.kitId,
          status: a.status,
          assetType: a.type,
          sliceCheckedOut: bookingHasSliceMarkers
            ? marker?.out ?? false
            : undefined,
          sliceCheckedIn: bookingHasSliceMarkers
            ? (marker?.out ?? false) && (marker?.allStampedIn ?? false)
            : undefined,
          dispatchedQuantity:
            isQty && bookingHasSliceMarkers
              ? Math.min(dispatchedUnitsByAsset.get(a.id) ?? 0, booked)
              : undefined,
          bookedQuantity: isQty ? booked : undefined,
          // checked-out = booked − still-to-check-out; dispositioned =
          // booked − still-to-check-in. Both from the per-asset remaining
          // computed above (asset-level sum across slices — exact for the
          // standalone QT rows that are the mobile-common case).
          checkedOutQuantity:
            isQty && rem ? Math.max(0, booked - rem.remainingToCheckOut) : 0,
          dispositionedQuantity:
            isQty && rem ? Math.max(0, booked - rem.remainingToCheckIn) : 0,
        };
      }),
      checkedInAssetIds,
      checkedOutAssetIds,
      hasCheckoutSessions,
      bookingStatus: booking.status,
      archivedWithoutCheckin: booking.archivedWithoutCheckin,
      countKitsAsSingleUnit: bookingSettings.countKitsAsSingleUnit ?? false,
    });

    /**
     * The third rule web's Reserve button disables on: whether any asset is
     * already booked for this window. Unlike "no assets" and "unavailable
     * asset", it cannot be derived from the rows in this response — it needs
     * the overlapping-booking query — so without this flag the app would offer
     * a Reserve that `reserveBooking`'s conflict check then refuses with a 400.
     *
     * Computed for DRAFT bookings only: Reserve is the sole consumer and it is
     * the only status that renders it, so no other request pays for the query.
     */
    const hasAlreadyBookedAssets =
      booking.status === BookingStatus.DRAFT && booking.from && booking.to
        ? (
            await getBookingFlags({
              id: booking.id,
              organizationId,
              assetIds: assetsForResponse.map((a) => a.id),
              modelRequestCount,
              from: booking.from,
              to: booking.to,
            })
          ).hasAlreadyBookedAssets
        : false;

    /**
     * Pools on this booking that sit at two or more locations and have not
     * gone out yet, with the options a "From location" picker needs. The same
     * data the web check-out dialogs read, so the phone can ask the same
     * question and send the answers as `sourceLocations`. Empty unless the
     * booking can still check out. Additive: older apps ignore it. An app
     * without the `booking-sources` capability gets no question for a slice
     * split across sources: it cannot answer one, so the server dispatches
     * that slice by its allocation.
     */
    const checkoutSourceQuestions = (
      [
        BookingStatus.RESERVED,
        BookingStatus.ONGOING,
        BookingStatus.OVERDUE,
      ] as BookingStatus[]
    ).includes(booking.status)
      ? await getCheckoutSourceQuestions({
          organizationId,
          bookingId: booking.id,
          clientSupportsSources: clientHasCapability(
            request,
            "booking-sources"
          ),
          // The phone's "As planned" row names the plan; only a capable
          // client gets it (the loader checks the capability too).
          withPlannedSummary: true,
        })
      : [];

    return data({
      booking: {
        id: booking.id,
        name: booking.name,
        description: booking.description,
        status: booking.status,
        from: booking.from,
        to: booking.to,
        createdAt: booking.createdAt,
        updatedAt: booking.updatedAt,
        creator: booking.creator,
        custodianUser: booking.custodianUser,
        custodianTeamMember: booking.custodianTeamMember,
        tags: booking.tags,
        assets: assetsForResponse,
        // The kits those assets group under, in the order the app first meets
        // them in `assets`, so both sides agree on where a kit's header sits.
        // `assetCount` is the kit's own membership size, not the number of
        // members this booking holds — the app counts the latter from `assets`.
        kits: bookingKitIds
          .map((kitId) => kitRows.find((kit) => kit.id === kitId))
          .filter((kit): kit is (typeof kitRows)[number] => kit !== undefined)
          .map(({ _count, ...kit }) => ({
            ...kit,
            assetCount: _count.assetKits,
          })),
        assetCount: totalAssets,
        checkedOutCount,
        modelRequests,
        modelRequestCount,
        outstandingModelUnitCount,
        modelReservationShortfalls,
        lifecycleProgress,
        hasAlreadyBookedAssets,
        // True while this reservation request awaits a decision: the app
        // renders a "Pending approval" badge and hides checkout.
        isPendingApproval,
        canApprove,
        requestVersion,
        reservationNeedsApproval,
      },
      checkedInAssetIds,
      // Which assets this booking actually sent out, from the slice markers.
      // `checkedInAssetIds` is filled for ONGOING/OVERDUE only, so on a
      // finished booking this is the one field that separates a kit that went
      // out and came back from one that never left.
      checkedOutAssetIds,
      // Whether the booking has any progressive check-out session. With one,
      // an asset absent from `checkedOutAssetIds` never left; with none, the
      // booking went out all at once.
      hasCheckoutSessions,
      canCheckout,
      canCheckin,
      // Whether the check-in may send `returnLocations`; gates the picker.
      canChooseReturnLocation: canChooseReturn,
      canQuickCheckin,
      canCheckinAll,
      canQuickCheckout,
      bookingActions,
      checkoutSourceQuestions,
    });
  } catch (cause) {
    const reason = makeShelfError(cause);
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
