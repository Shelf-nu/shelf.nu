/**
 * Booking "Add assets" picker: `/bookings/:bookingId/overview/manage-assets`.
 *
 * The loader lists the workspace's assets for the picker (paginated and
 * filterable) with each row's fitness for THIS booking: kit membership that
 * blocks a direct add, overlap with other bookings, and the windowed
 * free-unit count for quantity-tracked assets. The action writes the
 * selection to the booking through `updateBookingAssets`, which owns the
 * conflict and quantity guards. Also exports `AssetWithBooking`, the row
 * shape the booking overview list renders.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Asset,
  BarcodeType,
  Booking,
  Category,
  Custody,
  Prisma,
  Tag,
} from "@prisma/client";
import { AssetType, BookingStatus } from "@prisma/client";
import { useAtomValue, useSetAtom } from "jotai";
import type {
  ActionFunctionArgs,
  LinksFunction,
  LoaderFunctionArgs,
  ShouldRevalidateFunctionArgs,
} from "react-router";
import {
  data,
  redirect,
  useLoaderData,
  useNavigate,
  useNavigation,
  useSubmit,
} from "react-router";
import { z } from "zod";
import {
  disabledBulkItemsAtom,
  selectedBulkItemsAtom,
  selectedBulkItemsCountAtom,
  setDisabledBulkItemsAtom,
  setSelectedBulkItemAtom,
  seedFormSelectionAtom,
} from "~/atoms/list";
import { AssetCodeBadge } from "~/components/assets/asset-code-badge";
import { AssetImage } from "~/components/assets/asset-image/component";
import {
  ASSET_STATUS_FILTER_LABELS,
  AssetStatusBadge,
  outOfServiceFieldsOf,
} from "~/components/assets/asset-status-badge";
import { ListItemTagsColumn } from "~/components/assets/assets-index/list-item-tags-column";
import { CategoryBadge } from "~/components/assets/category-badge";
import { ConsumptionTypeBadge } from "~/components/assets/consumption-type-badge";
import { AvailabilityLabel } from "~/components/booking/availability-label";
import { AvailabilitySelect } from "~/components/booking/availability-select";
import { IncludeChildLocationsCheckbox } from "~/components/booking/include-child-locations-checkbox";
import { ManageModelRequests } from "~/components/booking/manage-model-requests";
import { assetIdsBlockedByModelHeadroom } from "~/components/booking/model-headroom";
import { assetPickerDisabledRows } from "~/components/booking/picker-disabled-rows";
import { PickerSaveError } from "~/components/booking/picker-save-error";
import { StatusFilter } from "~/components/booking/status-filter";
import styles from "~/components/booking/styles.css?url";
import { useKeepOutItemsTicked } from "~/components/booking/use-keep-out-items-ticked";
import type { PickerBookingRow } from "~/components/booking/use-keep-out-items-ticked";
import { Form } from "~/components/custom-form";
import DynamicDropdown from "~/components/dynamic-dropdown/dynamic-dropdown";
import { ChevronRight } from "~/components/icons/library";
import ImageWithPreview from "~/components/image-with-preview/image-with-preview";
import { List } from "~/components/list";
import { Filters } from "~/components/list/filters";
import { LocationBadge } from "~/components/location/location-badge";
import { MoreLocationsChip } from "~/components/location/more-locations-chip";
import { Badge } from "~/components/shared/badge";
import { Button } from "~/components/shared/button";
import { GrayBadge } from "~/components/shared/gray-badge";

import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "~/components/shared/tabs";
import { Td, Th } from "~/components/table";
import UnsavedChangesAlert from "~/components/unsaved-changes-alert";

import { db } from "~/database/db.server";
import { useSearchParams } from "~/hooks/search-params";
import { useCurrentOrganization } from "~/hooks/use-current-organization";
import { getAssetAvailabilityBatch } from "~/modules/asset/availability.server";
import type { LOCATION_WITH_HIERARCHY } from "~/modules/asset/fields";
import { getAssetListWhereForSelectAll } from "~/modules/asset/list-where.server";
import { custodySearchScopeFor } from "~/modules/asset/search-union.server";
import { getPaginatedAndFilterableAssets } from "~/modules/asset/service.server";
import { ASSET_STATUS_FILTER_ITEMS } from "~/modules/asset/status-filter";
import type { AssetsFromViewItem } from "~/modules/asset/types";
import { getPrimaryLocation, isQuantityTracked } from "~/modules/asset/utils";
import { resolveDisplayCode } from "~/modules/barcode/display";
import { sendBookingUpdatedEmail } from "~/modules/booking/email-helpers";
import { buildAddToActiveBookingBlockerWhere } from "~/modules/booking/helpers";
import {
  itemsRemovedByUser,
  newlyBookedItems,
  quantitiesChangedByUser,
  withBookedQuantitiesShown,
} from "~/modules/booking/picker-changes";
import {
  assertPickerRemovalKeepsOutSlices,
  refusalAfterSavedChanges,
} from "~/modules/booking/picker-removal-guard.server";
import {
  getBooking,
  getKitIdsByBookingSlices,
  getPartialCheckinDetails,
  removeAssets,
  updateBookingAssets,
} from "~/modules/booking/service.server";
import {
  findModelsReservedByOtherBookings,
  getAssetModelAvailability,
  getBookingModelTabData,
  readOwnNamedUnits,
} from "~/modules/booking-model-request/service.server";
import { createSystemBookingNote } from "~/modules/booking-note/service.server";
import { COUNTS_ON_BOOKING } from "~/modules/consumption-log/constants";
import {
  hasTickedLocationWithChildren,
  resolveLocationFilterIds,
} from "~/modules/location/child-locations-filter.server";
import { createNotes } from "~/modules/note/service.server";
import { getUserByID } from "~/modules/user/service.server";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { BADGE_COLORS } from "~/utils/badge-colors";
import { isAssetPartiallyCheckedIn } from "~/utils/booking-assets";
import { validateBookingOwnership } from "~/utils/booking-authorization.server";
import { readModelTabParams } from "~/utils/booking-model-requests";
import { getClientHint } from "~/utils/client-hints";
import { redactCustodianForViewer } from "~/utils/custody-visibility.server";
import type { RowWithCustody } from "~/utils/custody-visibility.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { isFormProcessing } from "~/utils/form";
import {
  payload,
  error,
  getCurrentSearchParams,
  getParams,
  parseData,
  safeRedirect,
} from "~/utils/http.server";
import { ALL_SELECTED_KEY, isSelectingAllItems } from "~/utils/list";
import { Logger } from "~/utils/logger";
import { stripMarkdocDelimiters } from "~/utils/markdoc-sanitize";
import {
  wrapAssetsWithDataForNote,
  wrapAssetWithCountForNote,
  wrapLinkForNote,
  wrapUserLinkForNote,
} from "~/utils/markdoc-wrappers";
import { numberInputWheelGuard } from "~/utils/number-input-wheel-guard";
import { assertAssetsAreNotArchived } from "~/utils/org-validation.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { canManageBookingItems } from "~/utils/permissions/role-access";
import { requirePermission } from "~/utils/roles.server";
import {
  assertWithinSelectAllLimit,
  SELECT_ALL_TAKE,
} from "~/utils/select-all-limit";
import { tw } from "~/utils/tw";
import { MAX_LIST_ITEMS } from "~/utils/zod";

export type AssetWithBooking = Asset & {
  /** Cover image of the asset's model, rendered when the asset has no image
   * of its own. See `~/modules/asset/image-resolution`. */
  assetModel: { image: string | null; thumbnailImage: string | null } | null;
  bookingAssets: {
    booking: Booking;
    /**
     * `assetKitId` / `sourceKitId` / `checkedOutAt` / `checkedInAt` below are
     * populated by the booking-overview loader (`bookings.$bookingId.overview.tsx`)
     * for its kit-conflict checks. The manage-assets picker builds its own
     * `AssetWithBooking` rows and leaves this group unset — those rows reach
     * consumers only through casts that never read it, so the gap is silent
     * rather than a type error.
     *
     * Discriminates a standalone slice (`null`) from a kit-driven one (the
     * live `AssetKit` membership id this row was booked under) — mirrors
     * `BookingAsset.assetKitId`. Scopes a kit's conflict check to slices
     * booked under ONE of its memberships, never a standalone row of the
     * same asset on another booking.
     */
    assetKitId: string | null;
    /**
     * The kit this slice was booked under, surviving the membership itself
     * being removed (`BookingAsset.sourceKitId`) — the durable "which kit"
     * key `hasKitBookingConflicts` callers match a kit's own id against.
     */
    sourceKitId: string | null;
    /**
     * The slice's own dispatch markers, read by `hasKitBookingConflicts` —
     * see `KitBookingSlice` in `~/modules/booking/helpers`.
     */
    checkedOutAt: Date | string | null;
    checkedInAt: Date | string | null;
  }[];
  custody: Custody | null;
  category: Category;
  tags: Pick<Tag, "id" | "name" | "color">[];
  assetKits: {
    id: string;
    kitId: string;
    kit?: { id: string; name: string };
  }[];
  qrScanned: string;
  /** Quantity booked from the BookingAsset pivot (present for QUANTITY_TRACKED assets) */
  bookedQuantity?: number | null;
  /**
   * Units already dispositioned on this booking via check-in activity —
   * sum of `RETURN + CONSUME + LOSS + DAMAGE` ConsumptionLog rows for
   * this (booking, asset) pair. Used by the booking overview to render
   * the "Partially checked in" status and the `remaining / booked` qty
   * progress indicator. 0 when no check-in activity has happened yet.
   * Only meaningful for QUANTITY_TRACKED assets.
   */
  dispositionedQuantity?: number | null;
  /**
   * Per-category disposition split for the same (booking, asset) pair.
   * Lets the qty tooltip show Returned / Consumed / Lost / Damaged
   * separately — treating lost / damaged as "checked in" is misleading
   * because those units are gone from the pool, not back in it.
   */
  dispositionBreakdown?: {
    returned: number;
    consumed: number;
    lost: number;
    damaged: number;
  } | null;
  /**
   * Units already checked out on this booking via PartialBookingCheckout —
   * sum of quantities[] attributed to this BookingAsset row via
   * kit-driven-first greedy fill (mirrors dispositionedQuantity but reads
   * from PartialBookingCheckout, not ConsumptionLog). Used by the booking
   * overview to render the "Partially checked out (pending return)" status
   * and the checked-out/booked progress in the Qty column. 0 when no
   * progressive checkout has happened (e.g. all-at-once checkout, or DRAFT
   * booking). Only meaningful for QUANTITY_TRACKED assets.
   */
  checkedOutQuantity?: number | null;
  /**
   * The `BookingAsset` slice this row renders. Set by the booking-overview
   * loader, where one asset can fill several rows, so per-slice data (such as
   * the Location cell's sources) can be looked up for the row; absent on
   * surfaces that don't project it.
   */
  bookingAssetId?: string | null;
  /**
   * True when this row is detached kit residue: the booking slice was created
   * as part of a kit (`BookingAsset.sourceKitId`) but its membership row is
   * gone (`assetKitId IS NULL`, `ON DELETE SET NULL`). The row still renders
   * grouped under its original kit — this flag lets the row explain WHY, since
   * it would otherwise be indistinguishable from a live kit member.
   *
   * Resolved by the booking-overview loader (planning-status bookings delete
   * such slices outright, so only ONGOING/OVERDUE/COMPLETE/ARCHIVED/CANCELLED
   * bookings ever see it). Absent on surfaces that don't project it.
   */
  isRemovedFromKit?: boolean | null;
  /**
   * True when this row is a live kit-driven slice (`BookingAsset.assetKitId`
   * set): its units come out of the kit's allocation (`AssetKit.quantity`),
   * not the loose pool, so the workspace-availability stock badges do not
   * apply to it. Resolved by the booking-overview loader; absent on surfaces
   * that don't project it.
   */
  isKitDriven?: boolean | null;
  /**
   * The reserved model this row answered, when it answered one — the name
   * behind `BookingAsset.bookingModelRequestId`.
   *
   * A model reservation promises N units without naming them, so a row that
   * discharged one is on the booking BECAUSE of that promise rather than in
   * addition to it. Resolved by the booking-overview loader (the stamp is a
   * plain column with no relation accessor, so the name cannot be joined from
   * the row); absent on surfaces that don't project it.
   */
  fulfilsModelName?: string | null;
  // Pickup location rendered in the booking Location column. On the
  // pivot model this comes from `assetLocations[0].location` via the
  // loader's `getPrimaryLocation` normalisation.
  location?: Prisma.LocationGetPayload<typeof LOCATION_WITH_HIERARCHY> | null;
  // Fields required by `resolveDisplayCode` for the asset-code badge.
  // Loader-included relations — see `ASSET_CODE_RESOLUTION_SELECT` and
  // `BOOKING_WITH_ASSETS_INCLUDE`.
  qrCodes: { id: string }[];
  barcodes: { id: string; type: BarcodeType; value: string }[];
  /**
   * True when every free unit of this asset's model is promised to other
   * bookings by a model reservation for the booking's window, so this unit
   * cannot be booked by name here. Set by the manage-assets loader only;
   * surfaces that do not compute it never show the matching badge.
   */
  modelReservedElsewhere?: boolean;
};

export const meta = () => [{ title: appendToMetaTitle("Manage assets") }];

export const links: LinksFunction = () => [{ rel: "stylesheet", href: styles }];

/**
 * Reloads the picker's rows after a refused save (a 4xx from the action),
 * which React Router skips by default.
 *
 * A save can be refused because the booking changed under the open dialog: an
 * item the user unticked was checked out by someone else. The dialog stays
 * open, so it needs the booking as it is now for that item to be ticked and
 * locked again (`useKeepOutItemsTicked`), and for anything the save did write
 * to read as attached. The reload runs inside the action's own navigation, so
 * the refusal message in the footer stays.
 *
 * @returns true after a refused save, else React Router's default
 */
export function shouldRevalidate({
  actionStatus,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (actionStatus !== undefined && actionStatus >= 400 && actionStatus < 500) {
    return true;
  }
  return defaultShouldRevalidate;
}

/**
 * Loads the booking's "Add assets" drawer.
 *
 * Returns one page of assets filtered by the URL (with the Locations filter
 * widened to child locations when that checkbox is on), the booking, the
 * Models tab data, and whether the child-locations checkbox is offered.
 *
 * @throws An error response when the caller may not update this booking or
 *   the booking is not in this workspace
 */
export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { bookingId: id } = getParams(
    params,
    z.object({ bookingId: z.string() }),
    {
      additionalData: { userId },
    }
  );

  try {
    const { organizationId, userOrganizations, access } =
      await requirePermission({
        userId: authSession?.userId,
        request,
        entity: PermissionEntity.booking,
        action: PermissionAction.update,
      });

    const searchParams = getCurrentSearchParams(request);

    // The asset list, the booking and the checkbox flag only need
    // `organizationId` (from requirePermission above) and the URL, so they
    // run in parallel.
    const [
      {
        search,
        totalAssets,
        perPage,
        page,
        categories,
        tags,
        assets,
        totalPages,
        totalCategories,
        totalTags,
        locations,
        totalLocations,
      },
      booking,
      tickedLocationHasChildren,
    ] = await Promise.all([
      /**
       * With "Include assets from child locations" on, each ticked location
       * matches itself plus everything nested under it. `undefined` (the
       * checkbox is off, or nothing is ticked) leaves the list on the ticked
       * locations exactly. The action's select-all resolves the same URL
       * through the same function, so it acts on the set this list shows.
       */
      resolveLocationFilterIds({ organizationId, searchParams }).then(
        (locationIdsOverride) =>
          getPaginatedAndFilterableAssets({
            request,
            organizationId,
            // Ignores the custodian-filter seed: scope it rather than fetch a
            // roster nobody renders.
            canSeeAllCustody: false,
            // The search matches custodian names only on custody the caller may see.
            custodySearchScope: custodySearchScopeFor({
              canSeeAllCustody: access.custody.seeAll,
              userId,
            }),
            locationIdsOverride,
          })
      ),
      getBooking({
        id,
        organizationId,
        userOrganizations,
        request,
      }),
      // Decides whether the checkbox is offered: it can only change the list
      // when a ticked location has child locations.
      hasTickedLocationWithChildren({ organizationId, searchParams }),
    ]);

    /**
     * `booking: update` is held by every role, so it settles nothing about
     * THIS booking: a caller who does not write every booking may only change
     * one they hold, or created and still see. Judged before the status, so a caller with no
     * claim on the booking does not learn what state it is in.
     */
    validateBookingOwnership({
      booking,
      userId,
      access,
      action: "manage assets for",
    });

    /**
     * For QUANTITY_TRACKED assets, compute available quantity via the
     * shared `getAssetAvailabilityBatch` primitive — the SAME formula
     * `getAssetAvailability` uses (kit allocations, custody, checked-out,
     * and windowed reservations), batched across every candidate asset in
     * ONE round of queries so listing N qty-tracked assets doesn't turn
     * into N per-asset lookups. Exclude the current booking so its own
     * reservation doesn't reduce the displayed availability.
     *
     * Reserved rows are restricted to standalone (`assetKitId: null`)
     * slices inside the primitive — kit-driven slices are already counted
     * via `inKits`, so this also fixes the double-count the old inline
     * `groupBy` had (it summed EVERY overlapping `BookingAsset` row,
     * including kit-driven ones, on top of subtracting `inKits`
     * separately). The window is peak-concurrent swept rather than
     * plain-summed, so two non-overlapping bookings inside the query
     * window no longer stack (the bb1/bb2 bug).
     */
    const qtyAssetIds = assets
      .filter((a) => a.type === "QUANTITY_TRACKED")
      .map((a) => a.id);

    const availabilityByAsset = await getAssetAvailabilityBatch(qtyAssetIds, {
      organizationId,
      window:
        booking.from && booking.to
          ? { from: booking.from, to: booking.to }
          : null,
      excludeBookingId: id,
    });

    /**
     * Models of which this booking cannot take one more unit by name, because
     * other bookings' model reservations leave the pool no room for it in
     * this window. Mirrors the write-time guard for a single added unit:
     * a draft must fit everything it would then hold (its named units plus
     * the units of its own request still unassigned); an active booking
     * already holds its units and its request, so a unit that fulfils that
     * request is never refused and never flagged. A unit already on the
     * booking claims nothing new. One availability read per distinct model
     * on the page, through the same primitive the write paths use.
     */
    const isDraft = booking.status === BookingStatus.DRAFT;
    const remainingByModel = new Map<string, number>();
    for (const request of booking.modelRequests) {
      if (request.fulfilledAt !== null) continue;
      remainingByModel.set(
        request.assetModelId,
        (remainingByModel.get(request.assetModelId) ?? 0) +
          Math.max(0, request.quantity - request.fulfilledQuantity)
      );
    }
    const ownStandaloneAssetIds = new Set(
      booking.bookingAssets
        .filter((ba) => ba.assetKitId === null)
        .map((ba) => ba.assetId)
    );
    const candidateModelIds = [
      ...new Set(
        assets.flatMap((a) =>
          a.type === AssetType.INDIVIDUAL &&
          a.assetModelId &&
          !ownStandaloneAssetIds.has(a.id) &&
          (isDraft || (remainingByModel.get(a.assetModelId) ?? 0) === 0)
            ? [a.assetModelId]
            : []
        )
      ),
    ];
    /**
     * How many more units of a model this booking may still take by name.
     * Only models another booking is owed unnamed units of appear here — no
     * other model can be over-committed by naming units, so the page says
     * nothing about them and reads nothing for them.
     */
    const modelHeadroom: Record<string, number> = {};
    const exhaustedModelIds = new Set<string>();
    if (booking.from && booking.to && candidateModelIds.length > 0) {
      // One read that usually ends the work: a workspace that never reserves
      // by model gets an empty set here and no per-model reads at all, which
      // is what keeps a page of N models off N availability lookups.
      const contestedModelIds = await findModelsReservedByOtherBookings({
        assetModelIds: candidateModelIds,
        excludeBookingId: id,
        organizationId,
        from: booking.from,
        to: booking.to,
      });
      const contested = candidateModelIds.filter((assetModelId) =>
        contestedModelIds.has(assetModelId)
      );

      if (contested.length > 0) {
        const [availabilities, heldByModel] = await Promise.all([
          Promise.all(
            contested.map((assetModelId) =>
              getAssetModelAvailability({
                assetModelId,
                organizationId,
                bookingId: id,
                from: booking.from,
                to: booking.to,
              })
            )
          ),
          // Units of these models already on the booking, which `availability`
          // excludes and which therefore count on the booking's side. Same
          // primitive the write guard uses, so the badge and the refusal can
          // never disagree about what the booking holds.
          readOwnNamedUnits({
            bookingId: id,
            assetModelIds: contested,
            organizationId,
            tx: db,
          }),
        ]);

        contested.forEach((assetModelId, index) => {
          const held = heldByModel.get(assetModelId);
          // Units a custodian holds were never in the pool, so naming one
          // takes nothing from it — the write guard discounts them the same
          // way.
          const base = (held?.unitIds.size ?? 0) - (held?.inCustody ?? 0);
          const remaining = remainingByModel.get(assetModelId) ?? 0;
          const { available } = availabilities[index];
          // Up to `remaining`, each unit named fulfils one unit of the
          // booking's own reservation, so the footprint does not move: either
          // the whole reservation fits beside what the booking holds, or
          // nothing more can be named at all.
          modelHeadroom[assetModelId] =
            base + remaining > available ? 0 : available - base;
          if (modelHeadroom[assetModelId] === 0) {
            exhaustedModelIds.add(assetModelId);
          }
        });
      }
    }

    /**
     * Attach the model flag, attach availableQuantity to qty-tracked rows and
     * drop qty-tracked rows with nothing left to book.
     */
    const assetsWithAvailability = assets
      .map((a) => {
        const modelReservedElsewhere =
          a.type === AssetType.INDIVIDUAL &&
          !!a.assetModelId &&
          !ownStandaloneAssetIds.has(a.id) &&
          exhaustedModelIds.has(a.assetModelId);
        if (a.type !== "QUANTITY_TRACKED")
          return { ...a, modelReservedElsewhere };
        const availableQuantity = availabilityByAsset.get(a.id)?.bookable ?? 0;
        return { ...a, modelReservedElsewhere, availableQuantity };
      })
      .filter((a) => {
        if (a.type !== "QUANTITY_TRACKED") return true;
        return (a as { availableQuantity: number }).availableQuantity > 0;
      });

    const modelName = {
      singular: "asset",
      plural: "assets",
    };

    // Items can be changed while the booking is open; roles whose policy does
    // not allow adding after DRAFT are held to DRAFT.
    const isNotAllowedStatus = (
      [
        BookingStatus.CANCELLED,
        BookingStatus.ARCHIVED,
        BookingStatus.COMPLETE,
      ] as BookingStatus[]
    ).includes(booking.status);

    if (!canManageBookingItems({ access, bookingStatus: booking.status })) {
      throw new ShelfError({
        cause: null,
        label: "Booking",
        message: isNotAllowedStatus
          ? "Changing of assets is not allowed for current status of booking."
          : "You are unable to add assets at this point because the booking is already reserved. Cancel this booking and create another one if you need to make changes.",
        shouldBeCaptured: false,
        additionalData: { booking, userId, organizationId, role: access.role },
      });
    }

    /**
     * The kits this booking holds, from the slices booked under them — see the
     * twin in the manage-kits loader. Membership would count a kit whose
     * `QUANTITY_TRACKED` member is only on the booking as a standalone slice.
     */
    const bookingKitIds = [
      ...(
        await getKitIdsByBookingSlices({
          slices: booking.bookingAssets,
          organizationId,
        })
      ).keys(),
    ];

    /**
     * Strip kit-driven slices from `booking.bookingAssets` so the picker's
     * pre-selection + qty pre-fill reflect standalone state only. Kit-driven
     * slices are managed by removing the kit (action handler at the bottom
     * of this file already scopes its bookingAssets fetch to
     * `assetKitId: null` for the same reason). `bookingKitIds` above
     * captured the kit presence already, so downstream kit-detection logic
     * is unaffected by this filter.
     */
    booking.bookingAssets = booking.bookingAssets.filter(
      (ba) => ba.assetKitId === null
    );

    /**
     * Book-by-Model — Models tab payload. Shared with the manage-kits
     * loader via `getBookingModelTabData` so both surfaces compute
     * model availability identically (see the helper's JSDoc for the
     * "total − inCustody − reserved" formula).
     */
    const modelTabData = await getBookingModelTabData({
      organizationId,
      booking,
      ...readModelTabParams(getCurrentSearchParams(request)),
      // A stale page in the URL lands on the last page, not an empty one.
      clampPageToResults: true,
      // This booking's reservations lead the list, as on the tab's own route.
      pinReservedModels: true,
    });

    return payload({
      header: {
        title: `Add assets for '${booking?.name}'`,
        subHeading: "Fill up the booking with the assets of your choice",
      },
      searchFieldLabel: "Search assets",
      searchFieldTooltip: {
        title: "Search your asset database",
        text: "Search assets based on asset name or description, category, tag, location, custodian name. Simply separate your keywords by a space: 'Laptop lenovo 2020'.",
      },
      showSidebar: true,
      noScroll: true,
      booking,
      // `assetIndexFields()` selects the whole `custody.custodian.user`,
      // `email` included, and this picker is reachable with `booking: update`
      // — which BASE and SELF_SERVICE both hold on their own DRAFT booking.
      // Scoping the custodian FILTER does not shape the rows, so the identity
      // has to be redacted here too. The cast mirrors `asset/data.server.ts`:
      // the declared row type resolves `custody` to the raw Prisma model with
      // no `custodian`, while the runtime include nests one.
      items: redactCustodianForViewer(
        assetsWithAvailability as unknown as Array<
          (typeof assetsWithAvailability)[number] & RowWithCustody
        >,
        { canSeeAllCustody: access.custody.seeAll, userId: authSession?.userId }
      ),
      categories,
      tags,
      search,
      page,
      totalItems: totalAssets,
      perPage,
      totalPages,
      modelName,
      totalCategories,
      totalTags,
      locations,
      totalLocations,
      tickedLocationHasChildren,
      bookingKitIds,
      modelHeadroom,
      ...modelTabData,
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, id });
    throw data(error(reason), { status: reason.status });
  }
}

/**
 * Runtime validation schema for the decoded `quantities` payload.
 *
 * The form submits quantities as a JSON-encoded string (see the hidden
 * input in the footer form), so after `JSON.parse` we still need to
 * validate the shape to reject negative, zero, non-integer, Infinity,
 * or absurdly large values — any of which would otherwise flow into
 * `BookingAsset.quantity` via the raw SQL upsert in `updateBookingAssets`
 * and break availability math and check-in accounting.
 *
 * Upper bound of 1,000,000 is a sanity cap; real bookings never come
 * close to this.
 */
const quantitiesSchema = z.record(
  z.string(),
  z.number().int().positive().max(1_000_000)
);

/**
 * Saves the drawer's selection onto the booking.
 *
 * Adds the newly selected assets, removes the unselected ones and updates
 * changed quantities, then writes the activity notes. "Select all" resolves
 * its assets from the same URL filters the loader used, so it adds exactly
 * the set the list showed.
 *
 * @returns A redirect back to the booking, or an error response when the
 *   caller may not update this booking, its status forbids changes, or a new
 *   asset is checked out elsewhere
 */
export async function action({ context, request, params }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { bookingId } = getParams(params, z.object({ bookingId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { organizationId, access } = await requirePermission({
      userId: authSession?.userId,
      request,
      entity: PermissionEntity.booking,
      action: PermissionAction.update,
    });

    let {
      assetIds,
      removedAssetIds,
      redirectTo,
      quantities: rawQuantities,
    } = parseData(
      await request.formData(),
      z.object({
        assetIds: z
          .array(z.string())
          .max(MAX_LIST_ITEMS)
          .optional()
          .default([]),
        removedAssetIds: z
          .array(z.string())
          .max(MAX_LIST_ITEMS)
          .optional()
          .default([]),
        redirectTo: z.string().optional().nullable(),
        /** JSON-encoded map of assetId → quantity for QUANTITY_TRACKED assets */
        quantities: z.string().optional().nullable(),
      }),
      {
        additionalData: { userId, bookingId },
      }
    );

    /**
     * Parse and validate the quantities JSON string into a
     * Record<string, number>. A blind cast here is unsafe because any
     * authenticated user with `booking.update` could submit negative,
     * zero, non-integer, Infinity, or absurdly large values that would
     * then persist to `BookingAsset.quantity` and break availability
     * math + check-in accounting.
     *
     * We:
     *   1. `JSON.parse` inside a try/catch so malformed JSON becomes a
     *      clean 400 instead of a 500 from an uncaught SyntaxError.
     *   2. Run the parsed value through `quantitiesSchema` so each
     *      entry is guaranteed to be a positive integer within a sane
     *      upper bound (see schema above).
     *
     * Both failure branches throw a ShelfError, which the outer
     * try/catch converts into the action's standard 400 JSON response
     * via `makeShelfError` + `data(error(reason), { status })`.
     */
    let quantities: Record<string, number> = {};
    if (rawQuantities) {
      try {
        const parsed = JSON.parse(rawQuantities);
        const result = quantitiesSchema.safeParse(parsed);
        if (!result.success) {
          throw new ShelfError({
            cause: null,
            status: 400,
            label: "Booking",
            message:
              "Invalid quantities payload — each quantity must be a positive integer.",
            additionalData: { issues: result.error.issues },
            shouldBeCaptured: false,
          });
        }
        quantities = result.data;
      } catch (cause) {
        if (cause instanceof ShelfError) throw cause;
        throw new ShelfError({
          cause,
          status: 400,
          label: "Booking",
          message: "Invalid quantities JSON — could not parse.",
          shouldBeCaptured: false,
        });
      }
    }

    /**
     * If user has selected all assets, then we have to get ids of all those assets
     * with respect to the filters applied.
     * */
    const hasSelectedAll = assetIds.includes(ALL_SELECTED_KEY);
    if (hasSelectedAll) {
      const searchParams = getCurrentSearchParams(request);
      /**
       * Re-runs the picker list's own query, with the options the loader
       * passes to `getPaginatedAndFilterableAssets`, so select-all adds
       * exactly the assets the picker showed: the same search, the
       * `hideUnavailable` and booking-window rules, and every filter.
       */
      const assetsWhere = await getAssetListWhereForSelectAll({
        organizationId,
        currentSearchParams: searchParams.toString(),
        // Same URL, same resolver as the loader: with "Include assets from
        // child locations" on, select-all adds the sub-location assets the
        // list showed, not only those placed in the ticked locations.
        locationIdsOverride: await resolveLocationFilterIds({
          organizationId,
          searchParams,
        }),
        // The picker list refuses every custodian filter
        // (`canSeeAllCustody: false` with no user), so select-all does too.
        // A custodian filter can therefore never reveal what a colleague
        // holds, whatever the caller's role.
        allowedTeamMemberIds: [],
        // The same custodian-name search scope as the loader.
        custodySearchScope: custodySearchScopeFor({
          canSeeAllCustody: access.custody.seeAll,
          userId,
        }),
        // The loader passes no list scope: the picker lists every asset.
        bookableScope: null,
        honorArchivedView: false,
        honorLowStockFilter: false,
        honorIdFilter: false,
      });

      const allAssets = await db.asset.findMany({
        where: assetsWhere,
        select: { id: true },
        // One past the select-all limit, so an oversized selection is refused.
        take: SELECT_ALL_TAKE,
      });
      assertWithinSelectAllLimit(allAssets.length, {
        organizationId,
        bookingId,
      });
      const bookingAssetRows = await db.bookingAsset.findMany({
        where: {
          bookingId,
          assetId: { notIn: removedAssetIds },
        },
        select: { assetId: true },
      });

      /**
       * New assets that needs to be added are
       * - Previously added assets
       * - All assets with applied filters
       */
      assetIds = [
        ...new Set([
          ...allAssets.map((asset) => asset.id),
          ...bookingAssetRows.map((ba) => ba.assetId),
        ]),
      ];
    }

    const user = await getUserByID(authSession.userId, {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    });

    const booking = await db.booking
      .findUniqueOrThrow({
        where: { id: bookingId, organizationId },
        select: {
          id: true,
          name: true,
          status: true,
          // The creator and both custody links, needed by the ownership
          // check below.
          creatorId: true,
          custodianUserId: true,
          custodianTeamMember: { select: { userId: true } },
          /**
           * We need the original assets and their quantities so we can
           * compare and detect changes. Asset `title` and `type` are
           * needed to generate qty-aware activity notes (e.g. "set
           * quantity for \"Screwdriver\" to 5").
           */
          bookingAssets: {
            // The picker manages STANDALONE booking slices
            // (`assetKitId IS NULL`). Kit-driven slices coexist for the
            // same asset under partial unique `BookingAsset_kit_unique`
            // and are managed by removing the kit from the booking,
            // not by editing the qty here.
            where: { assetKitId: null },
            select: {
              assetId: true,
              quantity: true,
              asset: { select: { id: true, title: true, type: true } },
            },
          },
        },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          label: "Booking",
          message:
            "Booking not found. Are you sure it exists in the current workspace.",
        });
      });

    /**
     * `booking: update` is held by every role, so it settles nothing about
     * THIS booking: a caller who does not write every booking may only change
     * one they hold, or created and still see. Judged before the status, so a caller with no
     * claim on the booking does not learn what state it is in.
     */
    validateBookingOwnership({
      booking,
      userId,
      access,
      action: "manage assets for",
    });

    if (!canManageBookingItems({ access, bookingStatus: booking.status })) {
      throw new ShelfError({
        cause: null,
        label: "Booking",
        // The message names the rule that applies to this caller: members
        // held to DRAFT get the "already reserved" explanation.
        message: access.policy.bookings.manageItemsAfterDraft
          ? "Changing of assets is not allowed for current status of booking."
          : "You are unable to manage assets at this point because the booking is already reserved. Cancel this booking and create another one if you need to make changes.",
        shouldBeCaptured: false,
      });
    }
    // Refused before any write, so a refused save adds nothing either.
    await assertPickerRemovalKeepsOutSlices({
      bookingId,
      organizationId,
      assetIds: removedAssetIds,
    });

    // Get existing asset IDs from the booking
    const existingAssetIds = booking.bookingAssets.map((ba) => ba.assetId);

    // Filter out existing assets to get only newly added ones
    const newAssetIds = assetIds.filter(
      (assetId) => !existingAssetIds.includes(assetId)
    );

    /**
     * Archived assets are frozen and cannot be booked (issue #382). The picker
     * already hides them, but `assetIds` is raw form input — a crafted POST
     * would otherwise put an archived asset straight into the booking. Guard
     * the newly added ids only, so a booking that already holds an asset
     * archived after the fact can still be saved and emptied.
     */
    await assertAssetsAreNotArchived({
      assetIds: newAssetIds,
      organizationId,
      actorUserId: userId,
    });

    // Check-in dates, read for the context-aware availability status
    const partialCheckinDetails = await getPartialCheckinDetails(bookingId);

    /**
     * Assets that physically block this add. INDIVIDUAL only — see
     * {@link buildAddToActiveBookingBlockerWhere}; a qty-tracked pool's
     * per-unit capacity is checked inside `updateBookingAssets`.
     */
    const potentiallyCheckedOutAssets = await db.asset.findMany({
      where: buildAddToActiveBookingBlockerWhere({
        assetIds: newAssetIds,
        organizationId,
      }),
      select: { id: true, title: true, status: true },
    });

    // Filter out assets that are partially checked in within this booking context using centralized helper
    // These are effectively available for other bookings
    const checkedOutAssets = potentiallyCheckedOutAssets.filter(
      (asset) =>
        !isAssetPartiallyCheckedIn(asset, partialCheckinDetails, booking.status)
    );

    if (
      checkedOutAssets.length > 0 &&
      ["ONGOING", "OVERDUE"].includes(booking.status)
    ) {
      throw new ShelfError({
        cause: null,
        label: "Booking",
        title: "Not allowed. Assets already checked out",
        message: `The following assets are already checked out and cannot be added to the booking: ${checkedOutAssets
          .map((asset) => asset.title)
          .join(", ")}`,
        additionalData: {
          checkedOutAssets,
          bookingId,
          newAssetIds,
        },
        status: 400,
        shouldBeCaptured: false,
      });
    }

    /**
     * Build a lookup of existing bookingAsset rows (assetId → {quantity, asset})
     * so the add- and adjust-quantity flows below can generate qty-aware
     * activity notes without re-querying the asset table.
     */
    const existingBookingAssetMap = new Map(
      booking.bookingAssets.map((ba) => [ba.assetId, ba])
    );

    const actor = wrapUserLinkForNote(user!);
    const bookingLink = wrapLinkForNote(
      `/bookings/${booking.id}`,
      booking.name
    );

    /** We only update the booking if there are NEW assets to add */
    if (newAssetIds.length > 0) {
      /**
       * Filter the quantities map to only include entries for newly added assets.
       * This avoids attempting to update quantities for assets already in the booking.
       */
      const newQuantities: Record<string, number> = {};
      for (const assetId of newAssetIds) {
        if (quantities[assetId] != null) {
          newQuantities[assetId] = quantities[assetId];
        }
      }

      /** We update the booking with ONLY the new assets to avoid connecting already-connected assets */
      await updateBookingAssets({
        id: bookingId,
        organizationId,
        assetIds: newAssetIds, // Only the newly added assets
        userId,
        quantities: newQuantities,
        // This route writes its own booking-side note below (the one that
        // carries the quantity annotations). Without this the service writes
        // a second one that is byte-identical for a single INDIVIDUAL asset,
        // so the feed reports one add twice. `userId` is still passed — it
        // attributes the BOOKING_ASSETS_ADDED events and the model-request
        // assignment notes, which are separate concerns.
        skipBookingNote: true,
        // Re-checks the add rule against the locked booking status.
        access,
        hints: getClientHint(request),
      });

      /**
       * Fetch the newly added assets so we can generate notes that reference
       * each asset by title and that include the chosen quantity for
       * QUANTITY_TRACKED assets. We fetch here rather than letting
       * `updateBookingAssets` return them, because the service doesn't
       * include asset detail.
       */
      const newAssets = await db.asset.findMany({
        // Archived ids were already refused by updateBookingAssets above.
        where: { id: { in: newAssetIds }, organizationId, archivedAt: null },
        select: { id: true, title: true, type: true },
      });
      const newAssetById = new Map(newAssets.map((a) => [a.id, a]));

      /**
       * Activity logging for the add flow.
       *
       * Wrapped in a best-effort try/catch: the assets have already been
       * written to the booking at this point, so a failure to log activity
       * must NOT bubble up and roll back the user's change. Errors are
       * logged server-side for investigation.
       *
       * We write:
       *   1. One asset-side note per added asset (shows "added to <booking>"
       *      plus the reserved quantity for qty-tracked assets).
       *   2. One booking-side system note summarizing everything that was
       *      added, using `wrapAssetsWithDataForNote` (same helper
       *      `removeAssets` uses — handles single and multi-asset cases
       *      consistently with the rest of the activity feed). Quantity
       *      info is appended as a readable suffix rather than stuffed
       *      into markdoc tags.
       */
      try {
        await Promise.all(
          newAssetIds.map(async (assetId) => {
            const assetInfo = newAssetById.get(assetId);
            if (!assetInfo) return;
            const reservedQty = newQuantities[assetId];
            // Mirror the qty-aware per-asset wording the Phase 4e sweep
            // landed on `addAssetsToBooking` in `booking/service.server.ts`:
            // QUANTITY_TRACKED → "added 50 units of {asset} to {booking}";
            // INDIVIDUAL → "added asset to {booking}" (byte-for-byte
            // unchanged). The previous inline " with quantity **N**"
            // suffix bypassed `wrapAssetWithCountForNote` and rendered as
            // legacy-shaped text on the asset's own timeline.
            const fragment = wrapAssetWithCountForNote(assetInfo, reservedQty);
            const content = isQuantityTracked(assetInfo)
              ? `${actor} added ${fragment} to ${bookingLink}.`
              : `${actor} added asset to ${bookingLink}.`;
            await createNotes({
              content,
              type: "UPDATE",
              userId: authSession.userId,
              assetIds: [assetId],
              organizationId,
            });
          })
        );
      } catch (noteError) {
        Logger.error(
          makeShelfError(noteError, {
            userId,
            bookingId,
            newAssetIds,
            context: "manage-assets per-asset add-note creation",
          })
        );
      }

      try {
        const assetListContent = wrapAssetsWithDataForNote(newAssets, "added");
        const qtyAnnotations = newAssets
          .filter((a) => isQuantityTracked(a) && newQuantities[a.id] != null)
          // Asset titles are user input: each links to its asset.
          .map(
            (a) =>
              `${wrapLinkForNote(
                `/assets/${a.id}`,
                stripMarkdocDelimiters(a.title)
              )} (x${newQuantities[a.id]})`
          )
          .join(", ");
        const qtySuffix = qtyAnnotations
          ? ` with quantities: ${qtyAnnotations}`
          : "";

        await createSystemBookingNote({
          bookingId,
          organizationId,
          content: `${actor} added ${assetListContent} to the booking${qtySuffix}.`,
        });
      } catch (noteError) {
        Logger.error(
          makeShelfError(noteError, {
            userId,
            bookingId,
            newAssetIds,
            newQuantities,
            context: "manage-assets add-note creation",
          })
        );
      }
    }

    /**
     * Update quantities for existing QUANTITY_TRACKED assets whose quantity changed.
     * We build a map of the old quantities and compare against the submitted values.
     * updateBookingAssets uses ON CONFLICT … DO UPDATE, so passing existing asset IDs
     * with new quantities will upsert the quantity on the pivot row.
     */
    const changedQuantities: Record<string, number> = {};
    const changedAssetIds: string[] = [];
    for (const assetId of existingAssetIds) {
      const submitted = quantities[assetId];
      const current = existingBookingAssetMap.get(assetId)?.quantity ?? 1;
      if (submitted != null && submitted !== current) {
        changedQuantities[assetId] = submitted;
        changedAssetIds.push(assetId);
      }
    }

    /**
     * Quantity-shrink guardrail: for any qty-tracked asset whose
     * quantity is being reduced, make sure the new value isn't lower
     * than the sum of what's already been dispositioned via
     * ConsumptionLog (RETURN / CONSUME / LOSS / DAMAGE) for this
     * booking.
     *
     * Without this check, remaining = BookingAsset.quantity − Σ(logs)
     * could go negative and the check-in math would break.
     */
    if (changedAssetIds.length > 0) {
      const loggedSums = await db.consumptionLog.groupBy({
        by: ["assetId"],
        where: {
          ...COUNTS_ON_BOOKING,
          bookingId,
          assetId: { in: changedAssetIds },
          category: { in: ["RETURN", "CONSUME", "LOSS", "DAMAGE"] },
        },
        _sum: { quantity: true },
      });
      const loggedByAsset = new Map<string, number>(
        loggedSums.map((row) => [row.assetId, row._sum.quantity ?? 0])
      );
      for (const assetId of changedAssetIds) {
        const logged = loggedByAsset.get(assetId) ?? 0;
        const newQty = changedQuantities[assetId];
        if (logged > 0 && newQty < logged) {
          const ba = existingBookingAssetMap.get(assetId);
          const title = ba?.asset?.title ?? "asset";
          throw new ShelfError({
            cause: null,
            status: 400,
            label: "Booking",
            message: `Cannot reduce booked quantity for "${title}" below ${logged} — ${logged} unit${
              logged === 1 ? " has" : "s have"
            } already been dispositioned on this booking.`,
            shouldBeCaptured: false,
          });
        }
      }
    }

    if (changedAssetIds.length > 0) {
      await updateBookingAssets({
        id: bookingId,
        organizationId,
        assetIds: changedAssetIds,
        userId,
        quantities: changedQuantities,
        // These assets are ALREADY on the booking — this is a pure quantity
        // edit. The service derives `addedAssetIds` from everything the call
        // touched, not from what is new, so without this it logs a phantom
        // "added X to the booking." for an asset that was already there. The
        // route's own "adjusted booked quantity" note below is the truthful
        // record of what happened.
        skipBookingNote: true,
        // Re-checks the add rule against the locked booking status.
        access,
        hints: getClientHint(request),
      });

      /**
       * Activity notes for quantity adjustments on existing assets.
       * One per-asset note and one booking-side summary note so the
       * change is visible from both activity feeds — matches the behavior
       * of the single-asset adjust dialog
       * (`routes/api+/bookings.$bookingId.adjust-asset-quantity.ts`).
       *
       * Wrapped in a best-effort try/catch for the same reason as the add
       * flow above: the quantity update is already persisted and the user
       * shouldn't see the save fail because an activity log couldn't be
       * written.
       */
      try {
        const adjustments = changedAssetIds
          .map((assetId) => {
            const ba = existingBookingAssetMap.get(assetId);
            if (!ba) return null;
            return {
              assetId,
              asset: ba.asset,
              from: ba.quantity,
              to: changedQuantities[assetId],
            };
          })
          .filter(
            (a): a is NonNullable<typeof a> => a !== null && a.asset !== null
          );

        await Promise.all(
          adjustments.map((adj) =>
            createNotes({
              content: `${actor} adjusted booked quantity for ${bookingLink} from **${adj.from}** to **${adj.to}**.`,
              type: "UPDATE",
              userId: authSession.userId,
              assetIds: [adj.assetId],
              organizationId,
            })
          )
        );

        const bookingAdjustSummary = adjustments
          .map(
            (adj) =>
              // Use the shared wrapper rather than hand-rolling the tag: it is
              // the one place that guarantees the title lands inside a quoted,
              // escaped attribute.
              `${wrapLinkForNote(
                `/assets/${adj.asset!.id}`,
                adj.asset!.title
              )} (**${adj.from}** → **${adj.to}**)`
          )
          .join(", ");
        await createSystemBookingNote({
          bookingId,
          organizationId,
          content: `${actor} adjusted booked quantity for ${bookingAdjustSummary}.`,
        });
      } catch (noteError) {
        Logger.error(
          makeShelfError(noteError, {
            userId,
            bookingId,
            changedAssetIds,
            changedQuantities,
            context: "manage-assets adjust-note creation",
          })
        );
      }
    }

    /**
     * What the removal threw, if it failed. The additions and quantity
     * changes above are already written; they stay and their update email
     * still goes out. A refusal (a 400) then says they were saved; any other
     * error is rethrown as it is (see `refusalAfterSavedChanges`).
     */
    let removalError: unknown = null;

    /** If some assets were removed, we also need to handle those */
    if (removedAssetIds.length > 0) {
      // Get the removed assets with their titles for proper note generation
      const removedAssets = await db.asset.findMany({
        // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: removed assets may be archived; removing an archived asset from a booking stays allowed and its note needs the title
        where: {
          id: { in: removedAssetIds },
          organizationId,
        },
        select: { id: true, title: true },
      });

      try {
        await removeAssets({
          booking: { id: bookingId, assetIds: removedAssetIds },
          firstName: user?.firstName || "",
          lastName: user?.lastName || "",
          displayName: user?.displayName ?? null,
          userId: authSession.userId,
          access,
          organizationId,
          assets: removedAssets,
          // This picker lists standalone rows only: unticking one removes that
          // row, never a kit-driven slice of the same asset.
          standaloneAssetIds: removedAssetIds,
          // A slice that is out stays: unticking it here is not a removal.
          refuseOutSlices: true,
        });
      } catch (cause) {
        removalError = cause;
      }
    }

    // Send email to custodian about asset changes
    const assetChanges: string[] = [];
    if (newAssetIds.length > 0) {
      assetChanges.push("Assets were added to the booking");
    }
    if (removedAssetIds.length > 0 && !removalError) {
      assetChanges.push("Assets were removed from the booking");
    }
    if (assetChanges.length > 0) {
      assetChanges.push("View booking activity for full details");
      void sendBookingUpdatedEmail({
        bookingId,
        organizationId,
        userId: authSession.userId,
        changes: assetChanges,
        hints: getClientHint(request),
      });
    }

    if (removalError) {
      throw refusalAfterSavedChanges(
        removalError,
        newAssetIds.length > 0 || changedAssetIds.length > 0
      );
    }

    /**
     * If redirectTo is in form that means user has submitted the form through alert,
     * so we have to redirect to manage-kits url. `redirectTo` is a
     * client-supplied form value, so route it through `safeRedirect` to block
     * open-redirects to another origin — falling back to the booking page.
     */
    if (redirectTo) {
      return redirect(safeRedirect(redirectTo, `/bookings/${bookingId}`));
    }

    return redirect(`/bookings/${bookingId}`);
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, bookingId });
    return data(error(reason), { status: reason.status });
  }
}

/**
 * Manages the asset selection flow for a booking.
 * Users can select individual and quantity-tracked assets,
 * specifying how many units to reserve for QUANTITY_TRACKED assets.
 */
export default function AddAssetsToNewBooking() {
  const {
    booking,
    bookingKitIds,
    items,
    totalItems,
    showModelsTab,
    assetModels,
    modelRequests,
    matchedAssetModels,
    modelsPage,
    modelsPerPage,
    modelHeadroom,
    tickedLocationHasChildren,
  } = useLoaderData<typeof loader>();

  /**
   * Local state for the active tab value. Only "models" is rendered
   * inline on this route — switching to "kits" navigates away via the
   * existing `onValueChange` handler. "assets" is the default on mount.
   *
   * Seeded from the `tab` search param so callers (e.g. the Reserved
   * Models section on the booking overview) can deep-link straight
   * into the Models tab rather than forcing a manual click.
   */
  const [searchParams] = useSearchParams();
  // Only when the tab exists: a workspace without models never renders it, so
  // a stale `?tab=models` would otherwise open the dialog with no tab shown.
  const initialTab =
    searchParams.get("tab") === "models" && showModelsTab ? "models" : "assets";
  const [activeTab, setActiveTab] = useState<"assets" | "models">(initialTab);

  const [isAlertOpen, setIsAlertOpen] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  /**
   * Stores the selected quantity for each QUANTITY_TRACKED asset.
   * Keys are asset IDs, values are the number of units to reserve.
   * Only populated for QUANTITY_TRACKED assets; INDIVIDUAL assets are excluded.
   *
   * Initialized from existing booking data so that qty-tracked assets
   * already in the booking show their current booked quantity rather
   * than defaulting to 1.
   */
  const [quantities, setQuantities] = useState<Record<string, number>>(() => {
    const initial: Record<string, number> = {};
    // Loader scopes `bookingAssets` to standalone rows
    // (`assetKitId IS NULL`), so the kit-membership exclusion that used
    // to live here is redundant. Qty-tracked-in-kit assets can have an
    // editable standalone slice alongside their kit-driven slice
    // (managed separately via kit removal).
    for (const ba of booking.bookingAssets) {
      if (isQuantityTracked(ba.asset)) {
        initial[ba.asset.id] = ba.quantity;
      }
    }
    return initial;
  });

  /** Updates the quantity for a specific QUANTITY_TRACKED asset */
  const handleQuantityChange = useCallback(
    (assetId: string, quantity: number) => {
      setQuantities((prev) => ({ ...prev, [assetId]: quantity }));
    },
    []
  );

  /** Removes a quantity entry when an asset is deselected */
  const removeQuantity = useCallback((assetId: string) => {
    setQuantities((prev) => {
      const next = { ...prev };
      delete next[assetId];
      return next;
    });
  }, []);

  const navigate = useNavigate();
  const navigation = useNavigation();
  const isSearching = isFormProcessing(navigation.state);
  const submit = useSubmit();

  const selectedBulkItems = useAtomValue(selectedBulkItemsAtom);
  const updateItem = useSetAtom(setSelectedBulkItemAtom);
  const seedFormSelection = useSetAtom(seedFormSelectionAtom);
  const selectedBulkItemsCount = useAtomValue(selectedBulkItemsCountAtom);
  const hasSelectedAllItems = isSelectingAllItems(selectedBulkItems);
  const disabledBulkItems = useAtomValue(disabledBulkItemsAtom);
  const setDisabledBulkItems = useSetAtom(setDisabledBulkItemsAtom);

  /**
   * Picker's view of the booking — standalone slices only. The loader
   * scopes its `bookingAssets` query to `assetKitId IS NULL` so
   * kit-driven rows (managed by removing the kit from the booking
   * directly) don't surface here.
   */
  const bookingAssets = useMemo(
    () => booking.bookingAssets.map((ba) => ba.asset),
    [booking.bookingAssets]
  );

  /** Checked-out items stay ticked: see `useKeepOutItemsTicked`. */
  const pickerRows = useMemo<PickerBookingRow[]>(
    () =>
      booking.bookingAssets.map((ba) => ({
        checkedOutAt: ba.checkedOutAt,
        checkedInAt: ba.checkedInAt,
        asset: ba.asset,
      })),
    [booking.bookingAssets]
  );
  const { isLocked: isOutOnBooking } = useKeepOutItemsTicked(pickerRows);

  /**
   * The ids the picker has shown as ticked because they are on the booking:
   * the rows it opened with, plus rows someone else added since. Only these
   * can be submitted as removed (see `itemsRemovedByUser`).
   */
  const [knownBookedIds, setKnownBookedIds] = useState(
    () => new Set(booking.bookingAssets.map((ba) => ba.asset.id))
  );
  const setSelectedBulkItems = useSetAtom(selectedBulkItemsAtom);
  useEffect(() => {
    // A reload of the rows (search, page change, refused save) can bring in
    // an item someone else added. It is on the booking, so it shows ticked.
    const added = newlyBookedItems(bookingAssets, knownBookedIds);
    if (added.length === 0) return;
    setKnownBookedIds(
      (prev) => new Set([...prev, ...added.map((asset) => asset.id)])
    );
    setSelectedBulkItems((prev) => [
      ...prev,
      ...added.filter((asset) => !prev.some((item) => item.id === asset.id)),
    ]);
  }, [bookingAssets, knownBookedIds, setSelectedBulkItems]);

  /**
   * The quantities the picker shows. A booked quantity-tracked row with no
   * entry in `quantities` (someone else added it, or it is out and was ticked
   * again after an untick dropped its entry) reads its booked quantity from
   * the booking as last loaded.
   */
  const shownQuantities = useMemo(
    () =>
      withBookedQuantitiesShown(
        quantities,
        booking.bookingAssets
          .filter((ba) => isQuantityTracked(ba.asset))
          .map((ba) => ({ assetId: ba.asset.id, quantity: ba.quantity }))
      ),
    [quantities, booking.bookingAssets]
  );

  /** Booked rows the user unticked. Never a row the picker has not ticked. */
  const removedAssets = useMemo(
    () =>
      itemsRemovedByUser({
        booked: bookingAssets,
        knownIds: knownBookedIds,
        selectedIds: new Set(selectedBulkItems.map((item) => item.id)),
      }),
    [bookingAssets, knownBookedIds, selectedBulkItems]
  );

  /**
   * The booked quantities when the picker opened. Built once: quantities are
   * compared with what the user started from, not with a later reload.
   */
  const initialQuantities = useMemo(() => {
    const m: Record<string, number> = {};
    for (const ba of booking.bookingAssets) {
      // Loader scopes to standalone rows; see comment on the
      // `quantities` state initializer above.
      if (isQuantityTracked(ba.asset)) {
        m[ba.asset.id] = ba.quantity;
      }
    }
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * The quantities the form submits: only those the user changed, so an
   * untouched row cannot write an old quantity over someone else's change.
   */
  const changedQuantities = useMemo(
    () => quantitiesChangedByUser(initialQuantities, quantities),
    [initialQuantities, quantities]
  );

  /**
   * Whether a save would change the booking. Compared by item, not by count:
   * swapping one item for another keeps the count and is still a change.
   */
  const hasUnsavedChanges =
    removedAssets.length > 0 ||
    selectedBulkItems.some(
      (item) => !bookingAssets.some((asset) => asset.id === item.id)
    ) ||
    Object.keys(changedQuantities).length > 0;

  const manageKitsUrl = `/bookings/${
    booking.id
  }/overview/manage-kits?${new URLSearchParams({
    // This button wouldnt be available at all if there is no booking.from and booking.to
    bookingFrom: new Date(booking.from).toISOString(),
    bookingTo: new Date(booking.to).toISOString(),
    hideUnavailable: "true",
    unhideAssetsBookigIds: booking.id,
  })}`;

  /**
   * Set selected items for kit based on the route data.
   *
   * We initialize the shared Jotai atom synchronously during the first render
   * (guarded by a ref) instead of running the set inside a mount effect. This
   * avoids the empty-first-frame hydration flicker flagged by
   * `rendering-hydration-no-flicker` (useEffect(setState, []) → useSyncExternalStore
   * or synchronous initialization). `AtomsResetHandler` performs its
   * pathname-change reset during render too, so it runs before this init and
   * does not clobber the selection.
   */
  const didInitializeSelectedItemsRef = useRef(false);
  if (!didInitializeSelectedItemsRef.current) {
    didInitializeSelectedItemsRef.current = true;
    seedFormSelection(bookingAssets);
  }

  const modelIdByAssetId = useRef(new Map<string, string>());

  /**
   * Set disabled items for assets.
   * QUANTITY_TRACKED assets are never disabled — they support partial
   * reservations, so the user must always be able to select/deselect
   * them and adjust the quantity picker. An INDIVIDUAL unit whose model is
   * fully reserved by other bookings for this window is disabled like an
   * unbookable one: the write path refuses it.
   *
   * A model with room for some but not all of its units is capped as the
   * selection grows. The server measures the whole batch, so without this the
   * rows all look selectable and Confirm returns a 400 naming a limit the
   * page never showed. Rows already on the booking do not consume headroom —
   * the server counts them on the booking's side, not as an addition.
   */
  useEffect(() => {
    // Which model each asset the picker has shown belongs to, kept across
    // pages and searches because the selection is: a unit selected under one
    // search still holds a slot of its model after the search is cleared.
    // Built from `items`, the typed loader payload — a selected row is
    // `ListItemData`, whose index signature types every field access as
    // `any`, so reading the model off the selection would go unchecked.
    // Entries are a plain id-to-model fact, so they never need clearing;
    // stale ones are inert because only selected ids are ever counted.
    for (const item of items) {
      if (item.assetModelId) {
        modelIdByAssetId.current.set(item.id, item.assetModelId);
      }
    }

    const alreadyOnBookingIds = new Set(bookingAssets.map((asset) => asset.id));
    const blockedByHeadroom = assetIdsBlockedByModelHeadroom({
      rows: items,
      modelIdByAssetId: modelIdByAssetId.current,
      selectedAssetIds: new Set(selectedBulkItems.map((asset) => asset.id)),
      alreadyOnBookingIds,
      modelHeadroom,
    });

    setDisabledBulkItems(
      assetPickerDisabledRows({
        rows: items,
        alreadyOnBookingIds,
        blockedByHeadroom,
      })
    );
  }, [
    items,
    setDisabledBulkItems,
    selectedBulkItems,
    modelHeadroom,
    bookingAssets,
  ]);

  /**
   * Total quantity reserved via model-level requests — shown as a count
   * badge on the Models tab trigger so users see at a glance whether
   * they have outstanding reservations.
   */
  const totalModelRequestUnits = useMemo(
    () => modelRequests.reduce((acc, req) => acc + req.quantity, 0),
    [modelRequests]
  );

  return (
    <Tabs
      className="flex h-full max-h-full flex-col"
      value={activeTab}
      activationMode="manual"
      onValueChange={(nextValue) => {
        // "kits" always navigates away (existing route). "assets" and
        // "models" render inline on this route — just update the
        // active-tab state.
        if (nextValue === "kits") {
          if (hasUnsavedChanges) {
            setIsAlertOpen(true);
            return;
          }
          void navigate(manageKitsUrl);
          return;
        }
        if (nextValue === "models" || nextValue === "assets") {
          setActiveTab(nextValue);
        }
      }}
    >
      <div className="border-b px-6 py-2">
        <TabsList className="w-full">
          <TabsTrigger
            className="flex-1 gap-x-2"
            value="assets"
            aria-label={`Assets tab${
              selectedBulkItemsCount > 0
                ? ` (${
                    hasSelectedAllItems ? totalItems : selectedBulkItemsCount
                  } selected)`
                : ""
            }`}
          >
            Assets{" "}
            {selectedBulkItemsCount > 0 ? (
              <GrayBadge className="size-[20px] border border-primary-200 bg-primary-50 text-[10px] leading-[10px] text-primary-700">
                {hasSelectedAllItems ? totalItems : selectedBulkItemsCount}
              </GrayBadge>
            ) : null}
          </TabsTrigger>
          <TabsTrigger
            className="flex-1 gap-x-2"
            value="kits"
            aria-label={`Kits tab${
              bookingKitIds.length > 0
                ? ` (${bookingKitIds.length} selected)`
                : ""
            }`}
          >
            Kits
            {bookingKitIds.length > 0 ? (
              <GrayBadge className="size-[20px] border border-primary-200 bg-primary-50 text-[10px] leading-[10px] text-primary-700">
                {bookingKitIds.length}
              </GrayBadge>
            ) : null}
          </TabsTrigger>
          {showModelsTab ? (
            <TabsTrigger
              className="flex-1 gap-x-2"
              value="models"
              aria-label={`Models tab${
                totalModelRequestUnits > 0
                  ? ` (${totalModelRequestUnits} reserved)`
                  : ""
              }`}
            >
              Models
              {totalModelRequestUnits > 0 ? (
                <GrayBadge className="size-[20px] border border-primary-200 bg-primary-50 text-[10px] leading-[10px] text-primary-700">
                  {totalModelRequestUnits}
                </GrayBadge>
              ) : null}
            </TabsTrigger>
          ) : null}
        </TabsList>
      </div>

      {/*
       * Asset filters + filter dropdowns only make sense on the Assets
       * tab. The Models tab uses its own picker + availability hints.
       */}
      {activeTab === "assets" ? (
        <>
          <Filters
            slots={{
              "left-of-search": (
                <StatusFilter
                  statusItems={ASSET_STATUS_FILTER_ITEMS}
                  labels={ASSET_STATUS_FILTER_LABELS}
                />
              ),
              "right-of-search": <AvailabilitySelect />,
            }}
            className="justify-between !border-t-0 border-b px-6 md:flex"
          />

          <div
            className={tw(
              "flex justify-around gap-2 p-3 lg:gap-4",
              // The checkbox line below closes the block when it is shown.
              tickedLocationHasChildren ? "" : "border-b"
            )}
          >
            <DynamicDropdown
              trigger={
                <div className="flex h-6 cursor-pointer items-center gap-2">
                  Categories{" "}
                  <ChevronRight className="hidden rotate-90 md:inline" />
                </div>
              }
              model={{ name: "category", queryKey: "name" }}
              label="Filter by category"
              placeholder="Search categories"
              initialDataKey="categories"
              countKey="totalCategories"
            />
            <DynamicDropdown
              trigger={
                <div className="flex h-6 cursor-pointer items-center gap-2">
                  Tags <ChevronRight className="hidden rotate-90 md:inline" />
                </div>
              }
              model={{ name: "tag", queryKey: "name" }}
              label="Filter by tag"
              initialDataKey="tags"
              countKey="totalTags"
            />
            <DynamicDropdown
              trigger={
                <div className="flex h-6 cursor-pointer items-center gap-2">
                  Locations{" "}
                  <ChevronRight className="hidden rotate-90 md:inline" />
                </div>
              }
              model={{ name: "location", queryKey: "name" }}
              label="Filter by location"
              initialDataKey="locations"
              countKey="totalLocations"
              renderItem={({ metadata }) => (
                <div className="flex items-center gap-2">
                  <ImageWithPreview
                    thumbnailUrl={metadata.thumbnailUrl}
                    alt={metadata.name}
                    className="size-6 rounded-[2px]"
                  />
                  <div>{metadata.name}</div>
                </div>
              )}
            />
          </div>
          {/* Modifies the Locations filter, so it sits under it, in the
              filter row, never inside the dropdown's list of locations. */}
          {tickedLocationHasChildren ? (
            <div className="flex justify-end border-b px-3 pb-3">
              <IncludeChildLocationsCheckbox />
            </div>
          ) : null}
        </>
      ) : null}

      <TabsContent value="assets" asChild>
        <List
          className="mx-0 mt-0 h-full border-0 "
          ItemComponent={RowComponent}
          /** Clicking on the row will add the current asset to the atom of selected assets */
          navigate={(_assetId, asset) => {
            /** Only allow user to select if the asset is available */
            if (disabledBulkItems.some((item) => item.id === asset.id)) {
              return;
            }

            /**
             * Check if the asset is currently selected so we know
             * whether we are adding or removing it.
             */
            const isCurrentlySelected = selectedBulkItems.some(
              (item) => item.id === asset.id
            );

            /** An item that is out stays on the booking. */
            if (isCurrentlySelected && isOutOnBooking(asset.id)) {
              return;
            }

            if (isCurrentlySelected) {
              /** Clean up quantity state when a QUANTITY_TRACKED asset is deselected */
              removeQuantity(asset.id);
            } else if (isQuantityTracked(asset)) {
              /** Initialize quantity to 1 when a QUANTITY_TRACKED asset is first selected */
              handleQuantityChange(asset.id, 1);
            }

            updateItem(asset);
          }}
          emptyStateClassName="py-10"
          customEmptyStateContent={{
            title: "You haven't added any assets yet.",
            text: "What are you waiting for? Create your first asset now!",
            newButtonRoute: "/assets/new",
            newButtonContent: "New asset",
          }}
          extraItemComponentProps={{
            quantities: shownQuantities,
            onQuantityChange: handleQuantityChange,
          }}
          bulkActions={<> </>}
          disableSelectAllItems
          headerChildren={
            <>
              <Th>Category</Th>
              <Th>Tags</Th>
              <Th>Location</Th>
            </>
          }
        />
      </TabsContent>

      {showModelsTab ? (
        <TabsContent
          value="models"
          className="mt-0 flex min-h-0 flex-1 flex-col"
        >
          <ManageModelRequests
            bookingId={booking.id}
            assetModels={assetModels}
            modelRequests={modelRequests}
            matchedAssetModels={matchedAssetModels}
            modelsPage={modelsPage}
            modelsPerPage={modelsPerPage}
          />
        </TabsContent>
      ) : null}

      {/*
       * Footer of the modal. The `<Form ref={formRef}>` (and every hidden
       * input in it) is ALWAYS mounted, regardless of `activeTab` — it used
       * to render only on the Assets tab, which left `formRef.current` null
       * while on the Models tab. Switching Assets → Models → Kits then
       * opened the "Unsaved changes" alert, but its `onYes` handler submits
       * `formRef.current` directly (see below), so against a null ref that
       * submit silently no-opped: no assets were added and no redirect to
       * manage-kits happened. Only the visible "N selected" text and the
       * Confirm button stay Assets-tab-only: the Models tab has no
       * standalone save of its own (each reservation posts inline via the
       * model-requests API route), and a visible/enabled Confirm there
       * could post asset changes without the `redirectTo` the alert needs.
       */}
      <footer
        className={tw(
          "mt-auto flex shrink-0 items-center border-t px-6 py-3",
          activeTab === "assets" ? "justify-between" : "justify-end"
        )}
      >
        {activeTab === "assets" ? (
          <div className="min-w-0 pr-3">
            <p>
              {hasSelectedAllItems ? totalItems : selectedBulkItemsCount} assets
              selected
            </p>
            <PickerSaveError />
          </div>
        ) : null}

        <div className="flex gap-3">
          <Button variant="secondary" to={".."}>
            Close
          </Button>
          <Form method="post" ref={formRef}>
            {/* We create inputs for both the removed and selected assets, so we can compare and easily add/remove */}
            {removedAssets.map((asset, i) => (
              <input
                key={asset.id}
                type="hidden"
                name={`removedAssetIds[${i}]`}
                value={asset.id}
              />
            ))}
            {/* These are the ids selected by the user and stored in the atom */}
            {selectedBulkItems.map((asset, i) => (
              <input
                key={asset.id}
                type="hidden"
                name={`assetIds[${i}]`}
                value={asset.id}
              />
            ))}
            {/* JSON-encoded quantities the user changed (QUANTITY_TRACKED assets) */}
            <input
              type="hidden"
              name="quantities"
              value={JSON.stringify(changedQuantities)}
            />
            {hasUnsavedChanges && isAlertOpen ? (
              <input name="redirectTo" value={manageKitsUrl} type="hidden" />
            ) : null}
            {/* Omitted entirely (not just hidden) on the Models tab — see the comment above the footer. */}
            {activeTab === "assets" ? (
              <Button
                type="submit"
                name="intent"
                value="addAssets"
                disabled={isSearching}
              >
                Confirm
              </Button>
            ) : null}
          </Form>
        </div>
      </footer>

      <UnsavedChangesAlert
        open={isAlertOpen}
        onOpenChange={setIsAlertOpen}
        onCancel={() => {
          void navigate(manageKitsUrl);
        }}
        onYes={() => {
          void submit(formRef.current);
        }}
      >
        You have added some assets to the booking but haven't saved it yet. Do
        you want to confirm adding those assets?
      </UnsavedChangesAlert>
    </Tabs>
  );
}

/**
 * Row component for each asset in the manage-assets list.
 * Shows a quantity input inline for QUANTITY_TRACKED assets when selected.
 */
const RowComponent = ({
  item,
  extraProps,
}: {
  item: AssetsFromViewItem & {
    availableQuantity?: number;
    modelReservedElsewhere?: boolean;
  };
  extraProps?: {
    quantities?: Record<string, number>;
    onQuantityChange?: (assetId: string, quantity: number) => void;
  };
}) => {
  const selectedBulkItems = useAtomValue(selectedBulkItemsAtom);
  const currentOrganization = useCurrentOrganization();
  const checked = selectedBulkItems.some((asset) => asset.id === item.id);
  const { category, tags } = item;
  /**
   * `Asset` has no location column. The Location column shows the oldest
   * placement from `assetLocations` as the badge and counts the rest in a
   * "+N" chip, as the assets index does.
   */
  const location = getPrimaryLocation(item);
  const otherLocations = (item.assetLocations ?? [])
    .slice(1)
    .flatMap((placement) => (placement.location ? [placement.location] : []));
  const isPartOfKit = (item.assetKits ?? []).length > 0;
  const isAddedThroughKit = isPartOfKit && checked;
  const isQtyTracked = isQuantityTracked(item);
  /** Show the quantity picker only when the asset is selected and is QUANTITY_TRACKED */
  const showQuantityPicker = checked && isQtyTracked;

  return (
    <>
      {/* Name */}
      <Td className="w-full min-w-[330px] p-0 md:p-0">
        <div className="flex justify-between gap-3 p-4 md:px-6">
          <div className="flex items-center gap-3">
            <div className="flex size-14 shrink-0 items-center justify-center">
              <AssetImage
                asset={{
                  id: item.id,
                  mainImage: item.mainImage,
                  thumbnailImage: item.thumbnailImage,
                  mainImageExpiration: item.mainImageExpiration,
                  assetModel: item.assetModel ?? null,
                }}
                alt={`Image of ${item.title}`}
                className="size-full rounded-[4px] border object-cover"
              />
            </div>
            <div className="flex flex-col gap-y-1">
              <p className="word-break whitespace-break-spaces font-medium">
                {item.title}{" "}
              </p>
              {/*
                Single metadata line under the title — same composition as
                every other picker/list surface (see
                `.claude/rules/code-bearing-entity-list-consistency.md`):
                status/availability first, code chip last. flex-wrap keeps
                narrow viewports safe. Qty-tracked assets show their own
                "Qty tracked · N available" + consumption badges instead of
                the plain status badge.
              */}
              <div className="flex flex-wrap items-center gap-2">
                {isQuantityTracked(item) ? (
                  <>
                    <Badge
                      color={BADGE_COLORS.blue.bg}
                      textColor={BADGE_COLORS.blue.text}
                      withDot={false}
                    >
                      Qty tracked · {item.availableQuantity ?? item.quantity}{" "}
                      available
                    </Badge>
                    <ConsumptionTypeBadge
                      consumptionType={item.consumptionType ?? null}
                    />
                  </>
                ) : (
                  <>
                    {/*
                      `availableToBook` is held true on purpose: it only
                      draws the badge's "Not bookable" chip, and the
                      availability label beside it says the same in its own
                      words. Showing both would say it twice on one line.
                    */}
                    <AssetStatusBadge
                      id={item.id}
                      status={item.status}
                      availableToBook
                      asset={item}
                      isArchived={!!item.archivedAt}
                      outOfService={outOfServiceFieldsOf(item)}
                    />
                    <AvailabilityLabel
                      isAddedThroughKit={isAddedThroughKit}
                      showKitStatus
                      asset={item as unknown as AssetWithBooking}
                      isCheckedOut={item.status === "CHECKED_OUT"}
                    />
                  </>
                )}

                {currentOrganization ? (
                  <AssetCodeBadge
                    {...resolveDisplayCode({
                      entity: item,
                      organization: currentOrganization,
                      entityKind: "asset",
                    })}
                  />
                ) : null}
              </div>
            </div>
          </div>
          {/* Quantity picker for QUANTITY_TRACKED assets */}
          {showQuantityPicker ? (
            <div
              className="ml-auto flex shrink-0 items-center gap-2 pr-2"
              role="presentation"
              onClick={(e) => e.stopPropagation()}
            >
              <label
                htmlFor={`qty-${item.id}`}
                className="text-xs text-gray-500"
              >
                Qty:
              </label>
              <input
                id={`qty-${item.id}`}
                type="number"
                {...numberInputWheelGuard}
                min={1}
                max={item.availableQuantity ?? item.quantity ?? undefined}
                value={extraProps?.quantities?.[item.id] ?? 1}
                onChange={(e) => {
                  const maxQty =
                    item.availableQuantity ?? item.quantity ?? Infinity;
                  const val = Math.max(
                    1,
                    Math.min(Number(e.target.value) || 1, maxQty)
                  );
                  extraProps?.onQuantityChange?.(item.id, val);
                }}
                className="h-8 w-16 rounded-md border border-gray-300 px-2 text-center text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
                aria-label={`Quantity for ${item.title}`}
              />
              {(item.availableQuantity ?? item.quantity) != null ? (
                <span className="text-xs text-gray-400">
                  / {item.availableQuantity ?? item.quantity}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      </Td>

      {/* Category */}
      <Td>
        <CategoryBadge category={category} />
      </Td>

      {/* Tags */}
      <Td className="text-left">
        <ListItemTagsColumn tags={tags} />
      </Td>

      {/* Location */}
      <Td>
        {location ? (
          // Clicks on the badge, its hierarchy hover card (portalled, but React
          // events still bubble through it) or the chip must not toggle the
          // row's selection: the row's click handler selects the asset.
          <span
            role="presentation"
            onClick={(e) => e.stopPropagation()}
            className="flex min-w-0 items-center gap-x-1.5 whitespace-nowrap"
          >
            <LocationBadge
              location={{
                id: location.id,
                name: location.name,
                parentId: location.parentId ?? undefined,
                childCount: location._count?.children ?? 0,
              }}
            />
            <MoreLocationsChip primary={location} others={otherLocations} />
          </span>
        ) : null}
      </Td>
    </>
  );
};
