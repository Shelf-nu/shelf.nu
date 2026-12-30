import {
  AssetStatus,
  BookingStatus,
  TagUseFor,
  type Prisma,
} from "@prisma/client";
import { DateTime } from "luxon";
import {
  Outlet,
  useMatches,
  data,
  redirect,
  redirectDocument,
} from "react-router";
import type {
  ActionFunctionArgs,
  LinksFunction,
  LoaderFunctionArgs,
  MetaFunction,
} from "react-router";
import { z } from "zod";
import { ApproveBookingSchema } from "~/components/booking/approval/approve-booking-dialog";
import { BulkRemoveAssetsAndKitSchema } from "~/components/booking/bulk-remove-asset-and-kit-dialog";
import { CheckinIntentEnum } from "~/components/booking/checkin-dialog";
import { CheckoutIntentEnum } from "~/components/booking/checkout-dialog";
import {
  BookingFormSchema,
  CancelBookingSchema,
  ExtendBookingSchema,
} from "~/components/booking/forms/forms-schema";
import { BookingPageContent } from "~/components/booking/page-content";
import { RevertToDraftSchema } from "~/components/booking/revert-to-draft-dialog";
import { ErrorContent } from "~/components/errors";
import ContextualModal from "~/components/layout/contextual-modal";
import ContextualSidebar from "~/components/layout/contextual-sidebar";
import type { HeaderData } from "~/components/layout/header/types";

import { db } from "~/database/db.server";
import { hasGetAllValue } from "~/hooks/use-model-filters";
import { LOCATION_WITH_HIERARCHY } from "~/modules/asset/fields";
import { ASSET_MODEL_IMAGE_SELECT } from "~/modules/asset/image-select";
import { getPrimaryLocation } from "~/modules/asset/utils";
import { resolveBookingCustodian } from "~/modules/booking/booking-custodian.server";
import { buildAvailableUnitsByAsset } from "~/modules/booking/booking-overview-availability.server";
import {
  primeBookingOverviewCache,
  readBookingOverviewCache,
} from "~/modules/booking/booking-overview-client-cache";
import {
  BOOKING_DISPOSITION_CATEGORIES,
  computeBookingSliceUnitCounts,
  type QtyBookingAssetRow,
} from "~/modules/booking/booking-slice-unit-counts.server";
import { parseSourceLocationsFromFormData } from "~/modules/booking/checkout-source-location";
import {
  assertNoCheckoutSourceQuestions,
  getCheckoutSourceQuestions,
} from "~/modules/booking/checkout-source-location.server";
import { sendBookingUpdatedEmail } from "~/modules/booking/email-helpers";
import { isExtendableStatus } from "~/modules/booking/extend-eligibility";
import { getBookingIdsWithItemsToCheckOut } from "~/modules/booking/list-flags.server";
import {
  loadNextReservations,
  NO_NEXT_RESERVATIONS,
} from "~/modules/booking/next-reservations.server";
import { readBookingRequestVersion } from "~/modules/booking/request-version.server";
import { canChooseReturnLocation } from "~/modules/booking/return-location.server";
import {
  REVERTED_NOTICE_MAX_AGE_SECONDS,
  revertedOutOfSightNotice,
} from "~/modules/booking/revert-to-draft-notice";
import {
  assertBookingDeleteConfirmed,
  archiveBooking,
  cancelBooking,
  checkinAssets,
  checkinBooking,
  checkoutAssets,
  checkoutBooking,
  checkoutRemainingAssets,
  deleteBooking,
  extendBooking,
  getBooking,
  getBookingFlags,
  getDetailedPartialCheckinData,
  getDetailedPartialCheckoutData,
  getOutOfServiceKitMembersStillToGoOut,
  removeAssets,
  reserveBooking,
  approveBooking,
  revertBookingToDraft,
  updateBasicBooking,
  updateBookingNotificationRecipients,
} from "~/modules/booking/service.server";
import { shapeBookingAssets } from "~/modules/booking/shape-booking-assets";
import { getBookingSliceAttribution } from "~/modules/booking/slice-attribution.server";
import {
  getSliceSourceSummaries,
  type SliceSourceSummary,
} from "~/modules/booking/sources/booking-sources.server";
import {
  isStandalonePoolSlice,
  selectPoolSourceCell,
  type PoolSourceCell,
} from "~/modules/booking/sources/pool-source-cell";
import {
  buildArchivedAssets,
  buildOutOfServiceAssets,
  buildUnavailableAssets,
} from "~/modules/booking/unavailable-assets";
import {
  calculateBookingLifecycleProgress,
  calculatePartialCheckinProgress,
  calculateUnitCheckinProgress,
  stillOutOnOverdueKitSlice,
} from "~/modules/booking/utils.server";
import { measureModelRequestsForBooking } from "~/modules/booking-model-request/service.server";
import {
  assertQuickCheckinAllowed,
  assertQuickCheckoutAllowed,
} from "~/modules/booking-settings/explicit-checkout";
import { getBookingSettingsForOrganization } from "~/modules/booking-settings/service.server";
import { COUNTS_ON_BOOKING } from "~/modules/consumption-log/constants";
import { createNotes } from "~/modules/note/service.server";
import { setSelectedOrganizationIdCookie } from "~/modules/organization/context.server";
import { TAG_WITH_COLOR_SELECT } from "~/modules/tag/constants";
import { buildTagsSet } from "~/modules/tag/service.server";
import {
  getTeamMemberForCustodianFilter,
  getTeamMemberForForm,
  getTeamMembersForNotify,
} from "~/modules/team-member/service.server";
import type { RouteHandleWithName } from "~/modules/types";
import { USER_NAME_SELECT } from "~/modules/user/fields";
import { getUserByID } from "~/modules/user/service.server";
import { getWorkingHoursForOrganization } from "~/modules/working-hours/service.server";
import bookingPageCss from "~/styles/booking.css?url";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import {
  assertCanDeleteBooking,
  canSeeBooking,
  revertToDraftHidesBooking,
  validateBookingOwnership,
} from "~/utils/booking-authorization.server";
import {
  legacySourceLocationsBySlice,
  loadLegacySourceLocations,
} from "~/utils/booking-legacy-source-line.server";
import { canAssignModelUnits } from "~/utils/booking-model-requests";
import {
  BOOKING_WRITE_RULE_SELECT,
  calculateTotalValueOfAssets,
} from "~/utils/bookings";
import { checkExhaustiveSwitch } from "~/utils/check-exhaustive-switch";
import { getClientHint } from "~/utils/client-hints";
import { DATE_TIME_FORMAT } from "~/utils/constants";
import {
  setCookie,
  updateCookieWithPerPage,
  userPrefs,
} from "~/utils/cookies.server";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { DeleteConfirmationSchema } from "~/utils/delete-confirmation";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import {
  ShelfError,
  VALIDATION_ERROR,
  badRequest,
  isZodValidationError,
  makeShelfError,
} from "~/utils/error";
import { serializeFlashNoticeCookie } from "~/utils/flash-notice";
import {
  payload,
  error,
  getCurrentSearchParams,
  getParams,
  parseData,
} from "~/utils/http.server";
import { getParamsValues } from "~/utils/list";
import { logMissingFormIntent } from "~/utils/logger";
import { wrapLinkForNote, wrapUserLinkForNote } from "~/utils/markdoc-wrappers";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { hasPermission } from "~/utils/permissions/permission.validator.server";
import { canRemoveBookingItems } from "~/utils/permissions/role-access";
import { requirePermission } from "~/utils/roles.server";
import type { Route } from "./+types/bookings.$bookingId.overview";

export type BookingPageLoaderData = typeof loader;

export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { bookingId } = getParams(params, z.object({ bookingId: z.string() }), {
    additionalData: { userId },
  });

  const searchParams = getCurrentSearchParams(request);
  const paramsValues = getParamsValues(searchParams);
  const { page, perPageParam, orderDirection, search } = paramsValues;
  // Default to "status" for booking assets (getParamsValues defaults to "createdAt" which isn't valid here)
  const orderBy =
    paramsValues.orderBy === "createdAt" ? "status" : paramsValues.orderBy;

  const cookie = await updateCookieWithPerPage(request, perPageParam);
  const { perPage } = cookie;

  try {
    const { organizationId, currentOrganization, userOrganizations, access } =
      await requirePermission({
        userId: authSession?.userId,
        request,
        entity: PermissionEntity.booking,
        action: PermissionAction.read,
      });

    /**
     * The version an approver approves, read BEFORE anything this page shows,
     * so a change that commits while the page loads makes the version older
     * than the contents on screen, never newer: Approve then refuses instead
     * of approving what the approver did not see. Read only for someone who
     * may approve, and used only while the booking is a pending request.
     */
    const reviewableVersion =
      authSession?.userId &&
      (await hasPermission({
        userId: authSession.userId,
        organizationId,
        // The membership requirePermission already read: no second lookup.
        roles: userOrganizations.find(
          (o) => o.organization.id === organizationId
        )?.roles,
        workspace: access.workspaceGrants,
        entity: PermissionEntity.booking,
        action: PermissionAction.approve,
      }))
        ? await readBookingRequestVersion(db, {
            bookingId,
            organizationId,
            pendingOnly: true,
          })
        : null;

    // Get the booking with basic asset information
    const [booking, tags, notifyData] = await Promise.all([
      getBooking({
        id: bookingId,
        organizationId: organizationId,
        userOrganizations,
        request,
        extraInclude: {
          creator: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              displayName: true,
              profilePicture: true,
            },
          },
          // Recipients are loaded only for members who may view and manage
          // them (notifications.manageBookingRecipients).
          ...(access.policy.notifications.manageBookingRecipients
            ? {
                notificationRecipients: {
                  select: {
                    id: true,
                    name: true,
                    user: {
                      select: {
                        id: true,
                        email: true,
                        ...USER_NAME_SELECT,
                      },
                    },
                  },
                },
              }
            : {}),
        },
      }),
      db.tag.findMany({
        where: {
          organizationId,
          OR: [
            { useFor: { isEmpty: true } },
            { useFor: { has: TagUseFor.BOOKING } },
          ],
        },
        orderBy: { name: "asc" },
      }),
      // The recipient picker's roster, only for members who manage recipients
      access.policy.notifications.manageBookingRecipients
        ? getTeamMembersForNotify({ organizationId })
        : Promise.resolve({
            teamMembersForNotify: [],
            totalTeamMembersForNotify: 0,
          }),
    ]);

    // Exclude custodian from the notification recipients picker since
    // the custodian is always notified and doesn't need to be added
    if (booking.custodianTeamMemberId) {
      notifyData.teamMembersForNotify = notifyData.teamMembersForNotify.filter(
        (tm) => tm.id !== booking.custodianTeamMemberId
      );
      notifyData.totalTeamMembersForNotify =
        notifyData.teamMembersForNotify.length;
    }

    // DEPRECATED for now
    //  * if the booking is ongoing and there is no status param, we need to set it to
    // checked-out as that is the default
    // * Only apply this redirect if we're on the main booking page, not child routes
    // */
    // const url = new URL(request.url);
    // const isMainBookingPage = url.pathname === `/bookings/${bookingId}`;

    // // Smart status param handling using helper function
    // const statusRedirect = getBookingStatusRedirect({
    //   bookingId,
    //   booking,
    //   currentStatusParam: searchParams.get("status"),
    //   isMainBookingPage,
    // });

    // if (statusRedirect) {
    //   return statusRedirect;
    // }

    /**
     * For self service & base users, we only allow them to read their own
     * bookings. Custody matches on EITHER link so a booking held via the
     * team-member link alone stays readable by the user it belongs to —
     * the same rule the index and the CSV export apply.
     */
    if (
      !canSeeBooking({
        access,
        booking,
        userId: authSession.userId,
      })
    ) {
      throw new ShelfError({
        cause: null,
        message: "You are not authorized to view this booking",
        status: 403,
        label: "Booking",
        shouldBeCaptured: false,
      });
    }

    // Check if there might be partial check-ins by looking at asset statuses OR booking status
    // We need to check both AVAILABLE assets (already partially checked in) AND
    // ONGOING/OVERDUE bookings (could have partial check-ins)
    /**
     * Flatten bookingAssets pivot to a plain assets array for downstream
     * use. Preserves `bookedQuantity` from the pivot so quantity-tracked
     * assets display how many units were booked.
     *
     * Kit attribution reads `BookingAsset.assetKitId` (per-row
     * discriminator) rather than `asset.assetKits[0]?.kitId` (asset's
     * incidental kit memberships). A qty-tracked asset can have both
     * a standalone slice (`assetKitId IS NULL`) and a kit-driven
     * slice in the same booking; each appears as its own row.
     *
     * The row's `kitId`/`kit` keep their old field names so the
     * downstream grouping helper (`groupAndSortAssetsByKit`) and the
     * pagination logic below need no changes — but their *meaning*
     * shifts: now it's "the kit this row was booked under", not "any
     * kit this asset happens to belong to".
     *
     * A `bookingAssetId` field is added so the UI can render two rows
     * for the same asset (standalone + kit-driven) without key
     * collisions in React.
     */
    const bookingAssets = booking.bookingAssets.map((ba) => {
      // Match the BookingAsset's `assetKitId` against the asset's set of
      // AssetKit memberships to resolve which specific kit this row
      // was booked under. Multi-kit qty-tracked assets can have several
      // memberships; only the one whose `id` matches contributes here.
      const sourceKit = ba.assetKitId
        ? ba.asset.assetKits.find((ak) => ak.id === ba.assetKitId) ?? null
        : null;
      return {
        ...ba.asset,
        bookingAssetId: ba.id,
        bookedQuantity: ba.quantity,
        // The slice's own check-out marker: `buildOutOfServiceAssets` names
        // an out-of-service asset only while its slice is still to go out.
        checkedOutAt: ba.checkedOutAt,
        // Null when standalone — UI groups these as individual items
        // outside of any kit. Non-null surfaces the kit's name in the
        // detail list and groups other slices of the same kit together.
        kitId: sourceKit?.kitId ?? null,
        kit: sourceKit?.kit ?? null,
      };
    });

    const hasAvailableAssets = bookingAssets.some(
      (asset) => asset.status === "AVAILABLE"
    );
    const canHavePartialCheckins = ["ONGOING", "OVERDUE"].includes(
      booking.status
    );

    // Progressive checkout: a booking can have items scanned out one-by-one.
    // Fetch the partial-checkout records whenever the booking could have them.
    // This MUST include COMPLETE/ARCHIVED: once a booking is finished all assets
    // are back to AVAILABLE, so a status check alone (`hasCheckedOutAssets`)
    // would miss them. The rows decide "progressive or all at once" from
    // `hasCheckoutSessions`, never from the per-asset records being empty: those
    // are limited to assets whose slice left, so they can be empty on a booking
    // that did check out by sessions, and every never-scanned item would then
    // show "Returned". DRAFT/CANCELLED never have records.
    // `booking.assets` no longer exists post-pivot; derive the CHECKED_OUT
    // probe from `booking.bookingAssets` (whose `asset.status` is selected via
    // BOOKING_WITH_ASSETS_INCLUDE).
    const hasCheckedOutAssets = booking.bookingAssets.some(
      (ba) => ba.asset.status === "CHECKED_OUT"
    );
    const canHavePartialCheckouts = [
      "RESERVED",
      "ONGOING",
      "OVERDUE",
      "COMPLETE",
      "ARCHIVED",
    ].includes(booking.status);

    const [
      { checkedInAssetIds, partialCheckinDetails },
      { checkedOutAssetIds, partialCheckoutDetails, hasCheckoutSessions },
      sliceAttribution,
    ] = await Promise.all([
      // Fetch partial check-in data if there are already partial check-ins OR
      // if the booking could have them
      hasAvailableAssets || canHavePartialCheckins
        ? getDetailedPartialCheckinData(booking.id)
        : { checkedInAssetIds: [] as string[], partialCheckinDetails: {} },
      hasCheckedOutAssets || canHavePartialCheckouts
        ? getDetailedPartialCheckoutData({
            bookingId: booking.id,
            organizationId,
          })
        : {
            checkedOutAssetIds: [] as string[],
            partialCheckoutDetails: {},
            hasCheckoutSessions: false,
          },
      // Who checked each row out and in, and when, from the slice markers
      // that every check-out and check-in path writes. Feeds the "Checked out
      // on/by" and "Checked in on/by" cells; the session details above remain
      // their fallback for slices the markers do not answer for.
      getBookingSliceAttribution({ bookingId: booking.id, organizationId }),
    ]);

    // `booking` already has full asset+kit light data via the BookingAsset pivot.
    // Derive all asset IDs and all (current-booking) kit IDs from the
    // BookingAsset pivot. A single asset can have multiple BookingAsset
    // slices (one standalone + N kit-driven, Polish-6 multi-row) so we
    // dedupe by assetId before enrichment. Kit ids come from each slice's
    // `assetKitId` resolved through `asset.assetKits` so the slice's kit
    // identity stays correct for qty-tracked assets in multiple kits.
    const allBookingAssetIds = [
      ...new Set(booking.bookingAssets.map((ba) => ba.assetId)),
    ];
    const allBookingKitIds = [
      ...new Set(
        booking.bookingAssets
          .flatMap((ba) => {
            // Live membership: resolve the slice's `assetKitId` to its kit.
            const liveKitId = ba.assetKitId
              ? ba.asset.assetKits.find((ak) => ak.id === ba.assetKitId)
                  ?.kitId ?? null
              : null;
            // Detached kit residue: once the asset leaves the kit its
            // `AssetKit` row is gone and the FK above was `SET NULL`'d, so the
            // two-hop join resolves nothing. `sourceKitId` is the durable
            // provenance, so include it too and the single (already
            // org-scoped) `db.kit.findMany` below covers live AND snapshot
            // kits with no extra query. The two agree while the membership
            // lives, so the Set dedupes them.
            return [liveKitId, ba.sourceKitId];
          })
          .filter((id): id is string => id !== null)
      ),
    ];

    /**
     * Hoisted set of QT asset IDs in this booking. Originally computed
     * further down for the disposition pipeline; hoisted so the
     * "insufficient stock" workspace-availability queries below can reuse
     * the same list without re-walking `booking.bookingAssets` twice.
     */
    const qtyAssetIdsInBooking = booking.bookingAssets
      .filter((ba) => ba.asset?.type === "QUANTITY_TRACKED")
      .map((ba) => ba.assetId);

    /**
     * The Location cell's source summaries are read only when some standalone
     * pool slice is allocated by source (`AUTO` or `MANUAL`), so a booking
     * whose slices are all `LEGACY` or kit-driven costs no extra query.
     */
    const hasSourcedPoolSlice = booking.bookingAssets.some(
      (ba) =>
        isStandalonePoolSlice(ba) &&
        (ba.sourceAllocation === "AUTO" || ba.sourceAllocation === "MANUAL")
    );

    // Execute all necessary queries in parallel. Asset + kit enrichment now
    // covers ALL booking assets/kits (not just the current page) so the
    // clientLoader can re-shape from cache without a server round-trip.
    const [
      teamMembersData,
      teamMembersForFormData,
      rawAssets,
      bookingFlags,
      rawKits,
      modelRequestMeasure,
      nextReservations,
      sliceSourceSummaries,
      legacySourceLocationsById,
      outOfServiceKitMembers,
    ] = await Promise.all([
      /**
       * We need to fetch the team members for the custodian filter in sidebar.
       */
      getTeamMemberForCustodianFilter({
        organizationId,
        getAll:
          searchParams.has("getAll") &&
          hasGetAllValue(searchParams, "teamMember"),
        // Server-derived: this booking's own custodian, which the viewer may
        // not otherwise be allowed to see. It has to render regardless, or the
        // sidebar loses the chip for the custodian already on the booking.
        trustedSelectedTeamMembers: booking.custodianTeamMemberId
          ? [booking.custodianTeamMemberId]
          : [],
        // A sidebar FILTER, so custody visibility governs (including the
        // workspace toggles): only the caller's own team member unless custody
        // is visible to them, matching the search endpoint.
        filterByUserId: !access.custody.seeAll,
        userId,
      }),

      // Team members for booking form - includes custodian based on booking status
      getTeamMemberForForm({
        organizationId,
        userId,
        access,
        custodianUserId: booking.custodianUserId || undefined,
        custodianTeamMemberId: booking.custodianTeamMemberId || undefined,
        bookingStatus: booking.status,
        getAll:
          searchParams.has("getAll") &&
          hasGetAllValue(searchParams, "teamMember"),
      }),

      /**
       * Enrich ALL booking assets (full booking, not just the current page) so
       * the clientLoader can re-shape from cache.
       * SECURITY (cross-org IDOR): scope to the caller's organizationId.
       */
      db.asset.findMany({
        // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: a booking that already holds an archived asset must still show it (with its badge)
        where: {
          id: { in: allBookingAssetIds },
          organizationId,
        },
        include: {
          category: true,
          // Explicit select (was `custody: true`) so `kitCustodyId` is
          // available downstream. The QT workspace-availability
          // calculation must exclude kit-level custody rows from the
          // "in custody" subtraction — only operator (asset-level) custody
          // counts against global headroom; kit custody is internal
          // earmarking and shouldn't reduce the available pool.
          custody: { select: { id: true, quantity: true, kitCustodyId: true } },
          tags: TAG_WITH_COLOR_SELECT,
          // Pivot-aware kit relation — kits live on the `AssetKit` pivot
          // post-4a, so include each membership with its full kit + the
          // kit's pickup location (rendered on the booking page kit row).
          assetKits: {
            include: {
              kit: { include: { location: LOCATION_WITH_HIERARCHY } },
            },
          },
          // Asset's pickup location lives on the `AssetLocation` pivot
          // post-4b. Rendered in the booking Location column via
          // `getPrimaryLocation` at the loader boundary.
          assetLocations: {
            include: { location: LOCATION_WITH_HIERARCHY },
          },
          // Code-resolution relations — required for AssetCodeBadge on the
          // booking detail page rows. Scalar fields (sequentialId,
          // preferredBarcodeId) come in automatically via `include`; the
          // relations must be listed explicitly. Tight selects per
          // `~/modules/barcode/display.ts`.
          qrCodes: { take: 1, select: { id: true } },
          barcodes: { select: { id: true, type: true, value: true } },
          // Model cover image. These rows REPLACE the pivot's `ba.asset`
          // (`detail ?? ba.asset` below), so every relation `<AssetImage>`
          // needs must be re-included here — image scalars alone are not
          // enough for assets that inherit their image from their model.
          ...ASSET_MODEL_IMAGE_SELECT,
          bookingAssets: {
            /**
             * Other bookings' slices that can make a row unavailable: those on
             * an overlapping booking, plus any kit slice still out on an
             * OVERDUE booking whatever its dates, since an overdue kit has no
             * known return date. The kit row judges a kit on its own slices
             * (`hasKitBookingConflicts`), the same rule the booking writes
             * refuse on.
             */
            where: {
              OR: [
                {
                  booking: {
                    ...(booking.from && booking.to
                      ? {
                          OR: [
                            // Rule 1: RESERVED bookings always conflict
                            {
                              status: "RESERVED",
                              id: { not: booking.id },
                              OR: [
                                {
                                  from: { lte: booking.to },
                                  to: { gte: booking.from },
                                },
                                {
                                  from: { gte: booking.from },
                                  to: { lte: booking.to },
                                },
                              ],
                            },
                            // Rule 2: ONGOING/OVERDUE bookings
                            {
                              status: { in: ["ONGOING", "OVERDUE"] },
                              id: { not: booking.id },
                              OR: [
                                {
                                  from: { lte: booking.to },
                                  to: { gte: booking.from },
                                },
                                {
                                  from: { gte: booking.from },
                                  to: { lte: booking.to },
                                },
                              ],
                            },
                          ],
                        }
                      : {}),
                  },
                },
                stillOutOnOverdueKitSlice({ currentBookingId: booking.id }),
              ],
            },
            include: {
              booking: true,
            },
          },
        },
      }),

      /** Calculate booking flags considering all assets */
      getBookingFlags({
        id: booking.id,
        assetIds: bookingAssets.map((a) => a.id),
        // An "empty" booking with only model-level reservations must
        // still be reservable. Passing the count lets the flags helper
        // surface `hasModelRequests` for the Reserve disable check.
        modelRequestCount: booking.modelRequests?.length ?? 0,
        from: booking.from,
        to: booking.to,
        organizationId,
      }),

      /**
       * Enrich ALL booking kits (full booking, not just the current page) so
       * the clientLoader can re-shape from cache.
       */
      db.kit.findMany({
        where: {
          id: { in: allBookingKitIds },
          organizationId,
        },
        include: {
          category: {
            select: {
              id: true,
              name: true,
              color: true,
            },
          },
          // Code-resolution relations — required for AssetCodeBadge on
          // the kit row inside this booking. See `~/modules/barcode/display.ts`
          // and `.claude/rules/code-bearing-entity-list-consistency.md`.
          qrCodes: { take: 1, select: { id: true } },
          barcodes: { select: { id: true, type: true, value: true } },
          // Kit's pickup location — rendered on the kit row (kits keep a
          // direct `locationId` FK; the pivot is asset-side only).
          location: LOCATION_WITH_HIERARCHY,
          // Member count via the `AssetKit` pivot post-4a.
          _count: { select: { assetKits: true } },
        },
      }),

      /**
       * Model reservations this booking's dates can no longer fill, e.g. after
       * an admin archived a unit with "Archive anyway", and the ones whose
       * free units are partly still out on a booking that should have ended.
       * Measured only while units can still be assigned; a finished booking's
       * leftovers are history.
       */
      canAssignModelUnits(booking.status)
        ? measureModelRequestsForBooking({
            booking: {
              id: booking.id,
              from: booking.from,
              to: booking.to,
              modelRequests: booking.modelRequests ?? [],
            },
            organizationId,
            viewer: { seesAllBookings: access.bookings.seeAll },
          })
        : { shortfalls: [], notReturned: [] },

      /**
       * What the items still out are promised to next: the extend horizon
       * for the Change end date dialog and the next reservation per item
       * row. Only a running booking has items out.
       */
      isExtendableStatus(booking.status)
        ? loadNextReservations({
            organizationId,
            bookingId: booking.id,
            viewer: { userId, seesAllBookings: access.bookings.seeAll },
          })
        : NO_NEXT_RESERVATIONS,

      /** Location cell sources per slice; see `hasSourcedPoolSlice`. */
      hasSourcedPoolSlice
        ? getSliceSourceSummaries({ organizationId, bookingId })
        : new Map<string, SliceSourceSummary>(),

      /**
       * Names of the locations checked-out `LEGACY` pool slices left from,
       * for their "from <Location>" line. Sends no query when the booking
       * has no such slice.
       */
      loadLegacySourceLocations({
        organizationId,
        bookingAssets: booking.bookingAssets,
      }),

      /**
       * The out-of-service members of the kits still to go out, slice or
       * not: `bookingFlags.hasOutOfServiceAssets` counts them, so
       * `outOfServiceAssets` names them.
       */
      getOutOfServiceKitMembersStillToGoOut({
        bookingId: booking.id,
        organizationId,
        slices: booking.bookingAssets,
      }),
    ]);

    // Index the enriched assets for lookup during per-slice projection below.
    const assetDetailsMap = new Map(rawAssets.map((a) => [a.id, a]));

    /**
     * Kits indexed by id, used ONLY by the detached-residue fallback in the
     * per-slice projection below. `shapeBookingAssets` consumes `rawKits`
     * directly and builds its own map internally, so this is not a duplicate
     * of the render-side lookup.
     */
    const kitsById = new Map(rawKits.map((kit) => [kit.id, kit]));

    /**
     * Build the view-asset array `shapeBookingAssets` consumes: one entry
     * PER BookingAsset slice. A qty-tracked asset can have one standalone
     * (`assetKitId IS NULL`) + N kit-driven slices in the same booking
     * (Polish-6 multi-row); each must render in its own kit group so the
     * page mirrors the booking's structure exactly.
     *
     * Each entry carries the singular `kitId` / `kit` / `location` /
     * `category` shape the in-memory filter / sort / group helpers expect
     * (pre-pivot main authored those against `Asset.kitId` / `Asset.location`).
     * `bookingAssetId` + `bookedQuantity` come straight off the pivot row
     * so downstream qty enrichment can attribute dispositions per-row.
     */
    /**
     * Reserved model name per `BookingModelRequest` id, for the rows that
     * discharged one.
     *
     * `BookingAsset.bookingModelRequestId` is a plain column with no Prisma
     * relation accessor (see the schema comment — the extra relation pushes
     * the extended client past TS's recursion limit), so the name cannot be
     * joined from the row. The booking already loads its own `modelRequests`
     * with `assetModel`, and a row can only ever point at one of those, so the
     * lookup costs nothing extra.
     */
    const modelNameByRequestId = new Map<string, string>(
      (booking.modelRequests ?? []).map((request) => [
        request.id,
        request.assetModel.name,
      ])
    );

    /**
     * Location cell sources for standalone pool slices, keyed by
     * `bookingAssetId` (summaries read in the batch above, only when needed).
     * Rows without an entry keep their primary location (see
     * `selectPoolSourceCell`).
     */
    const poolSourcesBySlice: Record<string, PoolSourceCell> = {};
    if (hasSourcedPoolSlice) {
      for (const ba of booking.bookingAssets) {
        const cell = selectPoolSourceCell({
          summary: sliceSourceSummaries.get(ba.id),
          isStandalonePoolSlice: isStandalonePoolSlice(ba),
          // Any placement, kit-driven included: see `selectPoolSourceCell`.
          hasPlacements:
            (assetDetailsMap.get(ba.assetId)?.assetLocations.length ?? 0) > 0,
        });
        if (cell) poolSourcesBySlice[ba.id] = cell;
      }
    }

    /**
     * The "from <Location>" line per checked-out `LEGACY` pool slice of a
     * pool at two or more manual placements, keyed by `bookingAssetId`. A
     * slice whose Location cell shows its sources never gets it.
     */
    const sourceLocationsBySlice = legacySourceLocationsBySlice({
      bookingAssets: booking.bookingAssets,
      sourceLocationsById: legacySourceLocationsById,
      manualPlacementCount: (assetId) =>
        assetDetailsMap
          .get(assetId)
          ?.assetLocations.filter((al) => al.assetKitId === null).length ?? 0,
      hasSourceCell: (bookingAssetId) => bookingAssetId in poolSourcesBySlice,
    });

    const enrichedAssetsForView = booking.bookingAssets.map((ba) => {
      const detail = assetDetailsMap.get(ba.assetId);
      const base = detail ?? ba.asset;
      const matchedAssetKit = ba.assetKitId
        ? (detail ?? ba.asset).assetKits.find(
            (ak) => ak.id === ba.assetKitId
          ) ?? null
        : null;

      /**
       * Detached kit residue. When an asset leaves a kit, its `AssetKit` row
       * disappears and `BookingAsset.assetKitId` is `SET NULL`'d, so the
       * two-hop join above resolves nothing and the slice would render as a
       * loose standalone asset — retroactively rewriting what a finished job
       * contained. `sourceKitId` is the durable provenance, so we fall back to
       * it and keep the row grouped under the kit it was booked as part of.
       *
       * Planning-status bookings now delete such slices outright, so a row
       * reaching this branch is by construction a snapshot of a non-planning
       * booking — no status gate is needed here.
       *
       * Normalised to the exact shape `matchedAssetKit.kit` has (the two
       * queries select different depths) so every downstream consumer —
       * grouping, sorting, in-memory search, the serialised client payload —
       * keeps seeing one kit type. `kitsById` comes from the org-scoped kit
       * query, which also contains the cross-org guard: `sourceKitId`'s FK
       * accepts a `Kit` in any organization, so an unresolvable id simply
       * leaves the row standalone.
       */
      const rawSnapshotKit =
        !matchedAssetKit && ba.sourceKitId
          ? kitsById.get(ba.sourceKitId) ?? null
          : null;
      const snapshotKit = rawSnapshotKit
        ? {
            id: rawSnapshotKit.id,
            name: rawSnapshotKit.name,
            image: rawSnapshotKit.image,
            location: rawSnapshotKit.location
              ? {
                  id: rawSnapshotKit.location.id,
                  name: rawSnapshotKit.location.name,
                }
              : null,
            category: rawSnapshotKit.category
              ? { name: rawSnapshotKit.category.name }
              : null,
          }
        : null;

      /**
       * Row-level marker for the detached-residue case above, so the UI can
       * label a slice that renders inside a kit group but is no longer a
       * member of it. Derived HERE (not in the component) because
       * `clientLoader` re-runs `shapeBookingAssets` over the cached
       * `rawAssets`, which carry only the projected fields — neither
       * `assetKitId` nor `sourceKitId` survives that trip.
       *
       * Suppressed when the asset has since been re-added to the same kit:
       * membership then exists again (under a NEW `AssetKit` id the old slice
       * doesn't point at), so calling the row "removed" would be a lie.
       * `ba.asset.assetKits` is the pivot-included membership list, which
       * carries `kitId` (same source the kit-id collection above walks).
       */
      const isRemovedFromKit =
        Boolean(snapshotKit) &&
        !ba.asset.assetKits.some((ak) => ak.kitId === ba.sourceKitId);

      return {
        ...base,
        kitId: matchedAssetKit?.kitId ?? snapshotKit?.id ?? null,
        kit: matchedAssetKit?.kit ?? snapshotKit,
        location: getPrimaryLocation(base) ?? null,
        /**
         * The location names a pool row's Location cell shows in place of the
         * primary location (its sources, "Unplaced" included), so the
         * in-memory search finds the row by what it displays. Carried on
         * `rawAssets`, so the clientLoader search sees it too.
         */
        searchLocationNames: (poolSourcesBySlice[ba.id]?.parts ?? [])
          .filter(
            (part) => part.kind === "LOCATION" || part.kind === "UNPLACED"
          )
          .map((part) => part.label),
        bookingAssetId: ba.id,
        bookedQuantity: ba.quantity ?? 1,
        isRemovedFromKit,
        /**
         * Live kit-driven slice (`BookingAsset.assetKitId` set): the row's
         * units come out of the kit's allocation, not the loose pool, so the
         * workspace-availability badges skip it (`resolveQtyStockBadgeVariant`).
         * Derived here for the same reason as `isRemovedFromKit`: the cached
         * row projection does not carry `assetKitId`.
         */
        isKitDriven: ba.assetKitId != null,
        /**
         * The reserved model this row answered, when it answered one.
         *
         * Derived here for the same reason as the markers above: the cached
         * row projection carries neither `bookingModelRequestId` nor anything
         * that could resolve it back to a model name.
         */
        fulfilsModelName: ba.bookingModelRequestId
          ? modelNameByRequestId.get(ba.bookingModelRequestId) ?? null
          : null,
      };
    });

    // NOTE: the filter → sort → group-by-kit → paginate step
    // (`shapeBookingAssets`) is deferred to AFTER the per-slice checkout /
    // disposition maps are computed below, so the status sort can decide
    // "checked out" per-slice (a fully-checked-out kit slice must sink even
    // when the multi-slice QT asset's GLOBAL status hasn't flipped). See the
    // `enrichedAssetsForSort` construction further down.

    /**
     * The booking's disposition logs (units returned, consumed, lost or
     * damaged) for its quantity-tracked assets, counted per slice below so
     * each row can:
     *   - show "Partially checked in" when `dispositioned > 0 && remaining > 0`
     *   - render `remaining / booked` in the Qty column for partials
     *   - show the fully-reconciled state once `dispositioned == booked`
     *
     * Only queries qty-tracked asset ids (empty query short-circuits).
     * `qtyAssetIdsInBooking` is hoisted above the parallel block so the
     * workspace-availability groupBys can reuse the same list.
     */
    const dispositionLogs =
      qtyAssetIdsInBooking.length > 0
        ? await db.consumptionLog.findMany({
            where: {
              ...COUNTS_ON_BOOKING,
              bookingId: booking.id,
              assetId: { in: qtyAssetIdsInBooking },
              category: { in: [...BOOKING_DISPOSITION_CATEGORIES] },
            },
            select: {
              assetId: true,
              category: true,
              quantity: true,
              bookingAssetId: true,
            },
          })
        : [];

    // The check-in receipt prints a removed slice's returns in their own
    // section, so they make the receipt available as well, even when no slice
    // still on the booking went out.
    const hasRemovedSliceDispositions =
      (await db.consumptionLog.findFirst({
        where: {
          bookingId: booking.id,
          removedFromBookingAt: { not: null },
          category: { in: [...BOOKING_DISPOSITION_CATEGORIES] },
        },
        select: { id: true },
      })) !== null;

    type DispositionBreakdown = {
      returned: number;
      consumed: number;
      lost: number;
      damaged: number;
    };
    const emptyBreakdown = (): DispositionBreakdown => ({
      returned: 0,
      consumed: 0,
      lost: 0,
      damaged: 0,
    });

    /**
     * Each qty-tracked asset's slices on this booking, keyed by asset id: what
     * the per-slice unit counts below are attributed across.
     */
    const bookingAssetRowsByAsset = new Map<string, QtyBookingAssetRow[]>();
    /**
     * Live asset status per qty-tracked asset on this booking. Feeds the
     * per-asset half of the legacy all-at-once fallback below — the status
     * already rides along on `BOOKING_WITH_ASSETS_INCLUDE`, so this costs no
     * extra query.
     */
    const assetStatusByAsset = new Map<string, AssetStatus>();
    for (const ba of booking.bookingAssets) {
      if (ba.asset?.type !== "QUANTITY_TRACKED") continue;
      const arr = bookingAssetRowsByAsset.get(ba.assetId) ?? [];
      arr.push({
        id: ba.id,
        quantity: ba.quantity,
        assetKitId: ba.assetKitId ?? null,
        checkedOutAt: ba.checkedOutAt,
        checkedOutQuantity: ba.checkedOutQuantity,
        sourceAllocation: ba.sourceAllocation,
      });
      bookingAssetRowsByAsset.set(ba.assetId, arr);
      assetStatusByAsset.set(ba.assetId, ba.asset.status);
    }

    /**
     * The booking's progressive check-out sessions, counted per slice below.
     * A row with units checked out and none returned yet
     * (`checkedOutQuantity > 0 && dispositionedQuantity === 0`) shows the
     * `PARTIALLY_CHECKED_OUT_QTY_PENDING_RETURN` badge; once a return has
     * started it shows `PARTIALLY_CHECKED_OUT_QTY` ("returns underway").
     */
    const checkoutSessions =
      qtyAssetIdsInBooking.length > 0
        ? await db.partialBookingCheckout.findMany({
            where: { bookingId: booking.id },
            select: {
              assetIds: true,
              quantities: true,
              bookingAssetIds: true,
            },
          })
        : [];

    // Checked-out and dispositioned units per slice, keyed by `bookingAssetId`,
    // with an entry for every qty-tracked slice. The mobile booking detail
    // orders its assets by the same counts, so the phone and this page never
    // judge a slice differently.
    const {
      checkedOutByBookingAsset,
      dispositionedByBookingAsset,
      breakdownByBookingAsset,
    } = computeBookingSliceUnitCounts({
      bookingAssetRowsByAsset,
      dispositionLogs,
      checkoutSessions,
    });

    /**
     * Attach the per-slice checkout / disposition data onto each view row
     * BEFORE sorting, so the status sort can decide "checked out" per-slice.
     * A QUANTITY_TRACKED asset that spans a kit slice + a standalone slice
     * never flips its GLOBAL `Asset.status` until every slice is out, so a
     * fully-checked-out kit slice can only be recognised from these per-row
     * counters. Carried on `rawAssets` in the loader payload too, so the
     * clientLoader re-sort keeps them on cache-hit reshapes (which return
     * `view.items` straight from `rawAssets`, bypassing `enrichedItems`).
     * `dispositionBreakdown` is included alongside the counters so the QT
     * return tooltip survives client-side search/sort/pagination. Keyed by
     * `bookingAssetId`.
     */
    const enrichedAssetsForSort = enrichedAssetsForView.map((asset) => {
      const bookingAssetId = (asset as { bookingAssetId?: string })
        .bookingAssetId;
      return {
        ...asset,
        checkedOutQuantity: bookingAssetId
          ? checkedOutByBookingAsset.get(bookingAssetId) ?? 0
          : 0,
        dispositionedQuantity: bookingAssetId
          ? dispositionedByBookingAsset.get(bookingAssetId) ?? 0
          : 0,
        dispositionBreakdown:
          (bookingAssetId && breakdownByBookingAsset.get(bookingAssetId)) ||
          emptyBreakdown(),
      };
    });

    // Delegate filter → sort → group-by-kit → paginate to the shared pure
    // shapeBookingAssets helper. The same function runs in clientLoader for
    // subsequent navigations (no server round-trip).
    const view = shapeBookingAssets({
      rawAssets: enrichedAssetsForSort,
      rawKits,
      search,
      orderBy,
      orderDirection,
      page,
      perPage,
      partialCheckinDetails,
      bookingStatus: booking.status,
    });

    /**
     * Per-asset remaining-to-checkout: folds the per-slice checked-out
     * counters back into one total per qty-tracked asset on the booking.
     * An asset is "fully out" only when this number reaches 0; while it's
     * still positive there are units left to scan, even if at least one
     * slice of the asset has already been (partially) checked out.
     *
     * Drives the bulk check-out dialog filter + scanner drawer eligibility
     * so the client correctly distinguishes "partially out, more to go"
     * from "fully out" for QT assets that span multiple slices (kit +
     * standalone, or several kit slices).
     */
    // `checkedOutByBookingAsset` reads both the check-out sessions and each
    // slice's own markers, so a slice the Check out button sent out (no
    // session) already counts its units. The fallback below covers only a
    // slice that carries no markers either while the asset reads CHECKED_OUT:
    // every booked unit is then treated as out (remaining 0), so the
    // bulk-checkout dialog and scanner drawer never offer a fully-out QT asset
    // for more checkout.
    //
    // Decided PER ASSET, not per booking: an asset ADDED after that checkout is
    // still AVAILABLE and genuinely has units left (GitHub #2815), and an asset
    // that already has progressive claims needs no fallback at all. Keying on
    // the booking having zero sessions would also flip every already-out asset
    // back to "fully remaining" the moment one later batch records a session.
    //
    // KEEP IN SYNC with the canonical `computeBookingAssetRemainingToCheckOut`
    // (modules/booking/service.server.ts), which the checkout-assets route uses;
    // this loader mirrors that logic in-memory to avoid an extra query per asset.
    const isActiveBooking =
      booking.status === BookingStatus.ONGOING ||
      booking.status === BookingStatus.OVERDUE;

    const remainingToCheckOutByAsset: Record<string, number> = {};
    for (const [assetId, rows] of bookingAssetRowsByAsset) {
      const totalBooked = rows.reduce((sum, row) => sum + row.quantity, 0);
      let totalCheckedOut = 0;
      for (const row of rows) {
        totalCheckedOut += checkedOutByBookingAsset.get(row.id) ?? 0;
      }
      if (
        isActiveBooking &&
        totalBooked > 0 &&
        totalCheckedOut === 0 &&
        assetStatusByAsset.get(assetId) === AssetStatus.CHECKED_OUT
      ) {
        remainingToCheckOutByAsset[assetId] = 0;
        continue;
      }
      remainingToCheckOutByAsset[assetId] = Math.max(
        0,
        totalBooked - totalCheckedOut
      );
    }

    /**
     * Workspace-level "available units" per QT asset on this booking:
     * `{ bookable, physicalNow }`. Used by the RED "Insufficient stock"
     * badge (fires when `bookedQuantity` exceeds `.bookable`) and the AMBER
     * "pending return" badge (fires on not-yet-started bookings when
     * `bookedQuantity` exceeds `.physicalNow` while still fitting within
     * `.bookable`) on the booking-overview asset row + assets sidebar.
     * Both figures describe the LOOSE pool: kit allocations are already
     * subtracted, so kit-driven rows (`isKitDriven`) never compare against
     * them.
     *
     * Delegates to the shared, windowed QT availability primitive via
     * `buildAvailableUnitsByAsset` — see
     * `~/modules/booking/booking-overview-availability` for the full
     * rationale (windowed peak-concurrent reservations + no kit
     * double-count, replacing the old GLOBAL un-windowed groupBys). That
     * helper deliberately lives in its own server module rather than inline
     * in this route file: this route also exports `clientLoader`, so any
     * server-only helper EXPORTED directly from here would pull its
     * server-only dependency chain into Vite's client bundle.
     */
    const availableUnitsByAsset = await buildAvailableUnitsByAsset({
      rawAssets,
      qtyAssetIdsInBooking,
      organizationId,
      booking,
    });

    // Attach per-row qty disposition data onto the shaped view items so
    // the UI gets the Polish-6 / Phase 4 enrichment alongside main's
    // clientLoader-cache architecture.
    const enrichedItems = view.items.map((item) => ({
      ...item,
      assets: item.assets.map((asset) => {
        const bookingAssetId = (asset as { bookingAssetId?: string })
          .bookingAssetId;
        return {
          ...asset,
          dispositionedQuantity: bookingAssetId
            ? dispositionedByBookingAsset.get(bookingAssetId) ?? 0
            : 0,
          dispositionBreakdown:
            (bookingAssetId && breakdownByBookingAsset.get(bookingAssetId)) ||
            emptyBreakdown(),
          // Per-row units already checked OUT, from the check-out sessions
          // and the slice's own markers. 0 for non-qty rows and for slices
          // that have not gone out. Drives the "partially checked out, no returns yet"
          // badge + the `{checkedOut}/{booked}` Qty-column display.
          checkedOutQuantity: bookingAssetId
            ? checkedOutByBookingAsset.get(bookingAssetId) ?? 0
            : 0,
        };
      }),
    }));

    // Category options computed from the full booking (not just the current page).
    const assetCategories = booking.bookingAssets
      .map((ba) => ba.asset.category)
      .filter((category) => category !== null && category !== undefined)
      .filter(
        (category, index, self) =>
          // Find the index of the first occurrence of this category ID
          index === self.findIndex((c) => c.id === category.id)
      );
    // Kit categories derived from all rawKits (all kits, not just current page).
    const kitCategories = rawKits
      .map((kit) => kit.category)
      .filter((category) => category !== null && category !== undefined)
      .filter(
        (category, index, self) =>
          // Find the index of the first occurrence of this category ID
          index === self.findIndex((c) => c.id === category.id)
      );

    const allCategories = [...assetCategories, ...kitCategories];

    // Calculate partial check-in progress.
    //
    // Main's PR #2615 derived this from `enhancedBooking.assets` (the
    // pre-pivot legacy shape). On feat-quantities `Booking.assets` no longer
    // exists — its replacement is the per-pivot projection in
    // `enrichedAssetsForView` (built at line ~507 from `booking.bookingAssets`
    // with `kitId` resolved through `assetKit.kit.id`). Same shape main fed
    // in (`{ id, kitId }[]`), no second DB round-trip, and the in-memory
    // basis is already org-scoped via the org-scoped `getBooking` fetch.
    const bookingAssetsForProgress = enrichedAssetsForView.map((asset) => ({
      id: asset.id,
      kitId: asset.kitId,
    }));
    const totalBookingAssets = bookingAssetsForProgress.length;

    // Read the workspace setting with a lean query. We intentionally avoid
    // getBookingSettingsForOrganization here because that performs an upsert
    // write, which is undesirable in a read-only loader path.
    const bookingSettings = await db.bookingSettings.findUnique({
      where: { organizationId },
      select: { countKitsAsSingleUnit: true },
    });
    const countKitsAsSingleUnit =
      bookingSettings?.countKitsAsSingleUnit ?? false;

    const partialCheckinProgress = countKitsAsSingleUnit
      ? calculateUnitCheckinProgress(
          bookingAssetsForProgress,
          checkedInAssetIds,
          booking.status
        )
      : calculatePartialCheckinProgress(
          totalBookingAssets,
          checkedInAssetIds,
          booking.status
        );

    // Segmented lifecycle progress (Booked / Checked out / Returned) backing
    // the progress bar on the booking detail page. Reuses the pivot projection
    // built at `enrichedAssetsForView` — each row already carries `id`,
    // `kitId` (resolved through the slice's `assetKitId`), and `status`
    // (selected by BOOKING_WITH_ASSETS_INCLUDE).
    //
    // INDIVIDUAL rows bucket by asset `status` + `checkedInAssetIds`
    // (partial-checkin records). QT rows bucket by per-row qty counters
    // (`bookedQuantity`, `checkedOutQuantity`, `dispositionedQuantity`)
    // rather than asset status, because a partially-checked-out QT row's
    // status can still be `AVAILABLE` while a portion of its booked units
    // is physically out. The qty maps populated above
    // (`checkedOutByBookingAsset`, `dispositionedByBookingAsset`) supply
    // those per-row counters via the slice's `bookingAssetId`.
    //
    // Dispatch truth for the bar comes from the slice markers
    // (`BookingAsset.checkedOutAt`/`checkedInAt`): the Check out button
    // stamps them but writes NO PartialBookingCheckout rows, so the
    // session-derived `checkedOutAssetIds` (kept for the "Checked out
    // on/by" columns) cannot tell a button-checked-out row from a
    // never-checked-out one on a booking that also has scan records — one
    // scanned asset would flip every other asset's bucket at COMPLETE.
    const sliceMarkersByBookingAssetId = new Map(
      booking.bookingAssets.map((ba) => [
        ba.id,
        { out: Boolean(ba.checkedOutAt), in: Boolean(ba.checkedInAt) },
      ])
    );
    const sliceCheckedOutAssetIds = [
      ...new Set(
        booking.bookingAssets
          .filter((ba) => ba.checkedOutAt)
          .map((ba) => ba.assetId)
      ),
    ];
    // With no stamped slice anywhere, pass `undefined` markers (not `false`)
    // so the calculation's legacy collapse for record-less bookings stays
    // reachable — `false` means "this row was verifiably never dispatched".
    const bookingHasSliceMarkers = sliceCheckedOutAssetIds.length > 0;
    const lifecycleProgress = calculateBookingLifecycleProgress({
      bookingAssets: enrichedAssetsForView.map((a) => {
        const isQty = a.type === "QUANTITY_TRACKED";
        const marker = sliceMarkersByBookingAssetId.get(a.bookingAssetId);
        const rowCheckedOutUnits = isQty
          ? checkedOutByBookingAsset.get(a.bookingAssetId) ?? 0
          : 0;
        return {
          id: a.id,
          kitId: a.kitId,
          status: a.status,
          assetType: a.type,
          bookedQuantity: a.bookedQuantity,
          checkedOutQuantity: rowCheckedOutUnits,
          dispositionedQuantity: isQty
            ? dispositionedByBookingAsset.get(a.bookingAssetId) ?? 0
            : 0,
          sliceCheckedOut: bookingHasSliceMarkers
            ? marker?.out ?? false
            : undefined,
          sliceCheckedIn: bookingHasSliceMarkers
            ? marker?.in ?? false
            : undefined,
          // Rows here are per slice, so the row's dispatched units are exact:
          // its session-attributed units when any exist, else the whole row
          // when its slice is stamped.
          dispatchedQuantity:
            isQty && bookingHasSliceMarkers
              ? rowCheckedOutUnits > 0
                ? Math.min(rowCheckedOutUnits, a.bookedQuantity ?? 0)
                : marker?.out
                ? a.bookedQuantity ?? 0
                : 0
              : undefined,
        };
      }),
      checkedInAssetIds,
      checkedOutAssetIds: sliceCheckedOutAssetIds,
      // With no departed slice left, the sessions are what tells a booking
      // checked out by scan from one that went out all at once.
      hasCheckoutSessions,
      bookingStatus: booking.status,
      archivedWithoutCheckin: booking.archivedWithoutCheckin,
      countKitsAsSingleUnit,
    });

    const modelName = {
      singular: "item",
      plural: "items",
    };

    const header: HeaderData = {
      title: `Edit | ${booking.name}`,
    };

    // Always use teamMembersForForm from getTeamMemberForForm - it handles all cases correctly
    const teamMembersForForm = teamMembersForFormData.teamMembers;

    const [checkoutSourceQuestions, itemsLeftToCheckOut] = await Promise.all([
      (
        [
          BookingStatus.RESERVED,
          BookingStatus.ONGOING,
          BookingStatus.OVERDUE,
        ] as BookingStatus[]
      ).includes(booking.status)
        ? getCheckoutSourceQuestions({
            organizationId,
            bookingId: booking.id,
            withPlannedSummary: true,
          })
        : Promise.resolve([]),
      // Whether "Check out remaining" on an underway booking would send
      // anything, by the same rule as the bookings list and the action.
      isActiveBooking
        ? getBookingIdsWithItemsToCheckOut({
            bookingIds: [booking.id],
            organizationId,
          }).then((ids) => ids.has(booking.id))
        : Promise.resolve(false),
    ]);

    // Only a request still waiting for a decision needs the version.
    const requestVersion =
      booking.status === BookingStatus.RESERVED && booking.approvedAt === null
        ? reviewableVersion
        : null;

    return data(
      payload({
        userId,
        currentOrganization,
        header,
        booking,
        requestVersion,
        /**
         * Whether reverting this booking to draft would hide it from the
         * viewer (someone else's draft). The revert dialog warns about it.
         */
        revertHidesBooking: revertToDraftHidesBooking({
          access,
          booking,
          userId: authSession.userId,
        }),
        modelShortfalls: modelRequestMeasure.shortfalls,
        modelUnitsNotReturned: modelRequestMeasure.notReturned,
        modelName,
        /**
         * Whether any QUANTITY_TRACKED unit on this booking has been accounted
         * for — returned, consumed, lost or damaged.
         *
         * Quantity-tracked only, because that is the gap it fills: a quantity
         * slice returned in part keeps `BookingAsset.checkedInAt` NULL, since
         * that marker means fully reconciled, so the slice markers alone cannot
         * answer "has anything come back yet". Individual assets have no
         * disposition logs and are answered by their markers, so a reader must
         * not treat this as a booking-wide "anything returned" flag.
         *
         * The check-in receipt is offered for exactly the partial-quantity
         * case, and reads this alongside the slice markers.
         */
        hasDispositionedUnits: dispositionLogs.length > 0,
        hasRemovedSliceDispositions,
        nextReservations,
        // Shaped view for first paint (same field names the component reads),
        // post-enriched with per-row qty disposition data (Polish-6 multi-row).
        items: enrichedItems,
        page,
        // `totalItems` counts CONCRETE asset/kit rows only, and is identical to
        // `totalPaginationItems` by construction. Do not add anything to it.
        //
        // It used to have the outstanding-`BookingModelRequest` count added on
        // top, because reservations were rendered as rows inside the assets
        // table. One number meaning two things drifted two ways: the
        // `clientLoader` below re-derives it WITHOUT the addend, so re-sorting
        // the list silently changed the header count while the rows stayed
        // put; and the bookings index, which counts concrete assets, always
        // disagreed with it. A customer reported the latter as a counting bug.
        //
        // Reservations now render in their own titled section above the table
        // (`BookingModelReservationsSection`), so this count describes exactly
        // the rows beneath it and there is no addend left to forget.
        totalItems: view.totalPaginationItems,
        totalPaginationItems: view.totalPaginationItems,
        perPage,
        totalPages: view.totalPages,
        ...teamMembersData,
        teamMembersForForm,
        bookingFlags,
        // Names what `bookingFlags.hasUnavailableAssets` refuses over. Built
        // from rows already fetched above, so it adds no query.
        unavailableAssets: buildUnavailableAssets(bookingAssets),
        // Names what `bookingFlags.hasArchivedAssets` refuses over, from the
        // same rows, so it adds no query either.
        archivedAssets: buildArchivedAssets(bookingAssets),
        // Names what `bookingFlags.hasOutOfServiceAssets` refuses over: the
        // out-of-service assets still to go out, kit members with their kit.
        outOfServiceAssets: buildOutOfServiceAssets(
          bookingAssets,
          outOfServiceKitMembers
        ),
        totalKits: view.totalKits,
        totalValue: calculateTotalValueOfAssets({
          // Each `bookingAssets` row is built from a `BookingAsset` pivot
          // and preserves `bookedQuantity` (= `ba.quantity`). The asset's
          // stock quantity (spread from `...ba.asset`) is intentionally
          // ignored here — see `calculateTotalValueOfAssets` JSDoc.
          assets: bookingAssets.map((a) => ({
            valuation: a.valuation,
            bookedQuantity: a.bookedQuantity,
          })),
          currency: currentOrganization.currency,
          locale: getClientHint(request).locale,
        }),
        /** Assets inside the booking without kits */
        assetsCount: view.assetsCount,
        totalAssets: totalBookingAssets,
        allCategories,
        tags,
        totalTags: tags.length,
        partialCheckinProgress,
        partialCheckinDetails,
        // Progressive checkout: segmented lifecycle bar + per-asset checkout
        // details (date/user) for the "Checked out on/by" columns.
        lifecycleProgress,
        checkedOutAssetIds,
        remainingToCheckOutByAsset,
        itemsLeftToCheckOut,
        /**
         * Pools on this booking that sit at two or more locations and have
         * not gone out yet: the check-out dialogs render one "From location"
         * select per entry. Empty for bookings that cannot check out, and for
         * bookings with no such pool, so their check-out stays one click.
         */
        checkoutSourceQuestions,
        /**
         * QT workspace-availability map (assetId → `{ bookable, physicalNow,
         * reserved }`, all excluding this booking + kit-custody). Drives the
         * RED "Insufficient stock" and AMBER "pending return" badges in
         * `list-asset-content.tsx` and `booking-assets-sidebar.tsx` — see
         * `resolveQtyStockBadgeVariant` (`~/utils/booking-assets`) — and, via
         * `qtyAvailability` in `list-asset-content.tsx`, the real windowed
         * max (+ "reserved by other bookings" note) shown by the "Adjust
         * booked quantity" dialog instead of the workspace total. Always
         * serialised — empty `{}` when the booking has no QT assets — so
         * consumers can rely on the key.
         */
        availableUnitsByAsset,
        /**
         * Location cell sources per standalone pool slice, keyed by
         * `bookingAssetId`; read by `list-asset-content.tsx`. Always
         * serialised, empty `{}` when no slice shows its sources.
         */
        poolSourcesBySlice,
        /**
         * Where each checked-out `LEGACY` pool slice's units left from,
         * keyed by `bookingAssetId`; read by `list-asset-content.tsx` for the
         * "from <Location>" line. Always serialised, empty `{}` when no slice
         * shows it.
         */
        sourceLocationsBySlice,
        partialCheckoutDetails,
        // Whether the booking checked out by sessions at all; the rows read
        // it to tell a progressive check-out from an all-at-once one.
        hasCheckoutSessions,
        sliceAttribution,
        // Pivot-projected, view-ready raw assets + raw kits + shaping inputs
        // so clientLoader can re-shape without a server round-trip on
        // search/sort/pagination navigations. `rawAssets` here is the per-
        // BookingAsset-slice projection (one entry per slice, with singular
        // `kitId`/`kit`/`location`) — exactly what `shapeBookingAssets`
        // expects from main's perf rewrite, adapted to our pivot model.
        // Uses the `enrichedAssetsForSort` variant (carries per-slice
        // `checkedOutQuantity`/`dispositionedQuantity`) so the clientLoader's
        // re-sort stays per-slice aware, matching the server first paint.
        rawAssets: enrichedAssetsForSort,
        rawKits,
        // Current search string so the search input pre-fills on first paint /
        // hard refresh (SearchForm reads `search` from loader data).
        search,
        // Asset search label + tooltip listing searchable fields
        searchFieldLabel: "Search assets & kits",
        searchFieldTooltip: {
          title: "Search booking items",
          text: "Search the assets and kits in this booking. Separate keywords with a comma (,) to search with OR. Supported fields:\n- Name\n- Asset ID (SAM-id, assets only)\n- Category\n- Tags (assets only)\n- Location\n- QR code value\n- Barcode value",
        },
        ...notifyData,
      }),
      {
        headers: [setCookie(await userPrefs.serialize(cookie))],
      }
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, bookingId });
    throw data(error(reason), { status: reason.status });
  }
}

/**
 * Client loader: makes search/sort/pagination instant by re-shaping the cached
 * server response in the browser instead of revalidating the server loader.
 *
 * Runs on hydration (`hydrate = true`); during hydration `serverLoader()`
 * returns the SSR'd data with no extra fetch. On a pure view-param navigation
 * it re-shapes from cache (no network); otherwise (first load, post-mutation
 * revalidation, non-view param change) it refetches from the server and
 * re-primes the cache.
 *
 * @see {@link file://./../../modules/booking/booking-overview-client-cache.ts}
 * @see {@link file://./../../modules/booking/shape-booking-assets.ts}
 */
export async function clientLoader({
  request,
  params,
  serverLoader,
}: Route.ClientLoaderArgs) {
  const bookingId = params.bookingId as string;
  const url = new URL(request.url);

  const cached = readBookingOverviewCache(bookingId, url);
  if (cached.hit) {
    // The cached data is the full server-loader payload. We re-shape the view
    // fields in the browser so search/sort/pagination navigations are instant.
    const serverData = cached.data as Awaited<ReturnType<typeof serverLoader>>;
    const paramsValues = getParamsValues(url.searchParams);
    // Mirror the createdAt → status normalization from the server loader.
    const orderBy =
      paramsValues.orderBy === "createdAt" ? "status" : paramsValues.orderBy;
    const view = shapeBookingAssets({
      rawAssets: serverData.rawAssets,
      rawKits: serverData.rawKits,
      search: paramsValues.search,
      orderBy,
      orderDirection: paramsValues.orderDirection,
      page: paramsValues.page,
      perPage: serverData.perPage,
      partialCheckinDetails: serverData.partialCheckinDetails,
      bookingStatus: serverData.booking.status,
    });
    return {
      ...serverData,
      items: view.items,
      // Override the view params so the pager/search UI stay in sync with the
      // reshaped items (serverData holds the values from the initial load).
      // perPage is intentionally not overridden — a per_page change is a cache
      // miss (see CLIENT_VIEW_PARAM_KEYS), so serverData.perPage is current.
      page: paramsValues.page,
      search: paramsValues.search,
      totalItems: view.totalPaginationItems,
      totalPaginationItems: view.totalPaginationItems,
      totalPages: view.totalPages,
      totalKits: view.totalKits,
      assetsCount: view.assetsCount,
    };
  }

  // Cache miss: fetch from the server and prime the cache for subsequent
  // view-only navigations.
  const serverData = await serverLoader();
  primeBookingOverviewCache(bookingId, url, serverData);
  return serverData;
}
/** Run clientLoader on hydration so the cache is primed from the SSR data. */
clientLoader.hydrate = true as const;

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? appendToMetaTitle(data.header.title) : "" },
];

export const links: LinksFunction = () => [
  {
    rel: "stylesheet",
    href: bookingPageCss,
  },
];

export const handle = {
  breadcrumb: () => "single",
  name: "bookings.$bookingId.overview",
};

export type BookingPageActionData = typeof action;

/**
 * The verb phrase each mutating intent reads as in an ownership refusal
 * ("You are not authorized to <verb> this booking.").
 */
const INTENT_VERB = {
  save: "save",
  reserve: "reserve",
  delete: "delete",
  removeAsset: "remove items from",
  checkOut: "check out",
  checkOutRemaining: "check out",
  checkIn: "check in",
  archive: "archive",
  "discard-draft": "discard",
  cancel: "cancel",
  removeKit: "remove kits from",
  "revert-to-draft": "revert",
  "approve-booking": "approve",
  "extend-booking": "change the end date of",
  "bulk-remove-asset-or-kit": "remove items from",
  "partial-checkin": "check in",
  "partial-checkout": "check out",
  updateNotificationRecipients: "change the notification recipients of",
} as const;

export async function action({ context, request, params }: ActionFunctionArgs) {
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
    const formData = await request.formData();
    logMissingFormIntent({ formData, request, bookingId: id, userId });
    const {
      intent,
      checkoutIntentChoice,
      expiredCheckoutNewTo,
      checkinIntentChoice,
      origin,
    } = parseData(
      formData,
      z.object({
        intent: z.enum([
          "save",
          "reserve",
          "delete",
          "removeAsset",
          "checkOut",
          "checkOutRemaining",
          "checkIn",
          "archive",
          "discard-draft",
          "cancel",
          "removeKit",
          "revert-to-draft",
          "approve-booking",
          "extend-booking",
          "bulk-remove-asset-or-kit",
          "partial-checkin",
          "partial-checkout",
          "updateNotificationRecipients",
        ]),
        nameChangeOnly: z
          .string()
          .optional()
          .transform((val) => (val === "yes" ? true : false)),
        checkoutIntentChoice: z.nativeEnum(CheckoutIntentEnum).optional(),
        // The end date picked in the expired-reservation prompt, validated
        // in the `checkOut` case with the extend schema.
        expiredCheckoutNewTo: z.string().optional(),
        checkinIntentChoice: z.nativeEnum(CheckinIntentEnum).optional(),
        // Which surface posted. The bookings-list row posts `bookings-list`:
        // its dialog cannot ask the "From location" question, so a check-out
        // that has one to ask is refused and the operator opens the booking.
        // The booking page posts nothing.
        origin: z.enum(["bookings-list"]).optional(),
      }),
      {
        additionalData: { userId },
      }
    );

    const intent2ActionMap: { [K in typeof intent]: PermissionAction } = {
      delete: PermissionAction.delete,
      reserve: PermissionAction.create,
      save: PermissionAction.update,
      removeAsset: PermissionAction.update,
      checkOut: PermissionAction.checkout,
      checkOutRemaining: PermissionAction.checkout,
      checkIn: PermissionAction.checkin,
      // archive/cancel have dedicated permissions. `update` is not their gate:
      // every role that writes bookings holds it, including roles without
      // archive or cancel. Discarding a draft archives it, so it asks for
      // archive too.
      archive: PermissionAction.archive,
      "discard-draft": PermissionAction.archive,
      cancel: PermissionAction.cancel,
      removeKit: PermissionAction.update,
      "revert-to-draft": PermissionAction.update,
      // Owner/Administrator (resolver short-circuit) and Manager (matrix row)
      // decide requests; Base/Self service cannot approve their own.
      "approve-booking": PermissionAction.approve,
      "extend-booking": PermissionAction.extend,
      "bulk-remove-asset-or-kit": PermissionAction.update,
      "partial-checkin": PermissionAction.checkin,
      "partial-checkout": PermissionAction.checkout,
      updateNotificationRecipients: PermissionAction.update,
    };

    const { organizationId, access, userOrganizations } =
      await requirePermission({
        userId,
        request,
        entity: PermissionEntity.booking,
        action: intent2ActionMap[intent],
      });

    const user = await getUserByID(userId, {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    });

    const headers = [
      setCookie(await setSelectedOrganizationIdCookie(organizationId)),
    ];

    /**
     * Handle delete before fetching booking info.
     * The booking may already be deleted (double-click, concurrent request),
     * so we must not call findUniqueOrThrow before this.
     */
    if (intent === "delete") {
      // Every role is held to the draft rule, and callers who do not write
      // every booking also to their own bookings. A booking already gone is
      // left to `deleteBooking` to report, so a missing row is not refused here.
      const toDelete = await db.booking.findFirst({
        where: { id, organizationId },
        select: BOOKING_WRITE_RULE_SELECT,
      });
      if (toDelete) {
        assertCanDeleteBooking({ access, booking: toDelete, userId });
      }

      // The dialog asks for the booking's name; refuse a request that skipped
      // it. A booking already gone is left to `deleteBooking` to report.
      const { confirmation } = parseData(formData, DeleteConfirmationSchema);
      await assertBookingDeleteConfirmed({ id, organizationId, confirmation });

      const deletedBooking = await deleteBooking(
        { id, organizationId },
        getClientHint(request),
        userId,
        access
      );

      const actor = wrapUserLinkForNote({ ...user, id: userId });
      const deletedBookingLink = wrapLinkForNote(
        `/bookings/${deletedBooking.id}`,
        deletedBooking.name.trim()
      );
      await createNotes({
        content: `${actor} deleted booking ${deletedBookingLink}.`,
        type: "UPDATE",
        userId: userId,
        assetIds: [
          ...new Set(
            deletedBooking.bookingAssets.map(
              (ba: { asset: { id: string } }) => ba.asset.id
            )
          ),
        ],
        organizationId,
      });

      sendNotification({
        title: "Booking deleted",
        message: "Your booking has been deleted successfully",
        icon: { name: "trash", variant: "error" },
        senderId: userId,
      });

      return redirect("/bookings", {
        headers,
      });
    }

    // Form data is already extracted above and will be reused.
    // Booking lookup, working hours, and booking settings are independent — fetch in parallel
    const [basicBookingInfo, workingHours, bookingSettings] = await Promise.all(
      [
        db.booking.findFirstOrThrow({
          where: { id, organizationId },
          // creatorId and both custody links feed the ownership guard below;
          // custodianTeamMemberId tells save/reserve whether the custodian
          // changes.
          select: {
            id: true,
            status: true,
            from: true,
            to: true,
            creatorId: true,
            custodianUserId: true,
            custodianTeamMemberId: true,
            custodianTeamMember: { select: { userId: true } },
          },
        }),
        getWorkingHoursForOrganization(organizationId),
        getBookingSettingsForOrganization(organizationId),
      ]
    );

    /**
     * Role + status gate for the remove intents.
     *
     * `booking:update` is all these intents check through `requirePermission`,
     * and BASE holds it, so neither status nor role is settled by that call.
     * Both are answered here, server-side: the client gating on these same
     * rules is cosmetic, and a crafted POST reaches this action directly.
     *
     * A closed booking (COMPLETE / ARCHIVED / CANCELLED) is immutable for
     * everyone. Below that, a caller is bounded by the statuses its policy
     * lists (`bookings.removableItemStatuses`): removing from a live booking
     * reconciles the asset back to available, which is a check-in, and BASE
     * holds no `booking:checkin`.
     *
     * WHO owns the booking is still settled below by `validateBookingOwnership`.
     */
    const removeIntents = [
      "removeAsset",
      "removeKit",
      "bulk-remove-asset-or-kit",
    ];
    if (
      removeIntents.includes(intent) &&
      !canRemoveBookingItems({ access, bookingStatus: basicBookingInfo.status })
    ) {
      throw new ShelfError({
        cause: null,
        message:
          "Removing items is not allowed for the current status of the booking.",
        additionalData: {
          userId,
          id,
          intent,
          role: access.role,
          status: basicBookingInfo.status,
        },
        label: "Booking",
        status: 403,
        shouldBeCaptured: false,
      });
    }

    /**
     * Cross-user guard for every mutating intent.
     *
     * Hoisted rather than repeated per case, deliberately: the route had one
     * ownership check (inside `delete`) and fifteen intents, so each new intent
     * silently arrived unguarded. SELF_SERVICE legitimately holds
     * `booking:checkout`, `checkin`, `archive`, `cancel` and `extend`, and none
     * of the services behind them checks ownership -- `checkoutBooking`,
     * `checkinBooking`, `archiveBooking` and `cancelBooking` all have zero
     * ownership references -- so this is the only thing standing between a
     * restricted role and someone else's booking.
     *
     * `delete` is not reachable here: it returns before this point, with its
     * own check, because it must not fetch the booking first. The compiler
     * confirms it: `intent` has already narrowed to exclude it.
     *
     * `access.bookings.writeAll` skips only the creator-or-custodian check, not the draft rule.
     */
    validateBookingOwnership({
      booking: basicBookingInfo,
      userId,
      access,
      action: INTENT_VERB[intent],
    });

    switch (intent) {
      case "save": {
        // TIMEZONE FIX: parse submitted wall-clock dates in the acting user's
        // RESOLVED timezone preference (the same one date DISPLAY uses), not the
        // browser hint. Resolved lazily — only this date-parsing branch needs it.
        const prefs = await resolveUserFormatPrefsById(
          userId,
          getClientHint(request)
        );
        const parsedData = parseData(
          formData,
          BookingFormSchema({
            action: "save",
            status: basicBookingInfo.status,
            prefs,
            workingHours,
            bookingSettings,
            bypassTimeLimits: access.policy.bookings.bypassTimeLimits,
          }),
          {
            additionalData: { userId, id, organizationId, role: access.role },
          }
        );

        // Use the schema-coerced instants rather than re-parsing the raw form
        // fields: `coerceLocalDate` accepts second precision via `fromISO`,
        // while DATE_TIME_FORMAT is minute-only, so a value the schema accepted
        // could re-parse to an Invalid Date and reach the service. Same
        // reasoning as the duplicate dialog and the extend branch below.
        const formattedFrom = parsedData.startDate;
        const formattedTo = parsedData.endDate;

        const tags = buildTagsSet(parsedData.tags).set;

        // The custodian is loaded from this workspace and held to the
        // self-only rule; its user link comes from that row, not the form.
        const custodian = await resolveBookingCustodian({
          custodianTeamMemberId: parsedData.custodian.id,
          organizationId,
          userId,
          access,
          currentCustodianTeamMemberId: basicBookingInfo.custodianTeamMemberId,
        });

        const booking = await updateBasicBooking({
          id,
          organizationId,
          name: parsedData.name,
          description: parsedData.description,
          from: formattedFrom,
          to: formattedTo,
          custodianTeamMemberId: custodian.id,
          tags,
          userId,
          access,
          hints: getClientHint(request),
        });

        sendNotification({
          title: "Booking saved",
          message: "Your booking has been saved successfully",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return data(payload({ booking }), {
          headers,
        });
      }
      case "reserve": {
        // TIMEZONE FIX: parse submitted wall-clock dates in the acting user's
        // RESOLVED timezone preference (the same one date DISPLAY uses), not the
        // browser hint. Resolved lazily — only this date-parsing branch needs it.
        const prefs = await resolveUserFormatPrefsById(
          userId,
          getClientHint(request)
        );

        const parsedData = parseData(
          formData,
          BookingFormSchema({
            prefs,
            action: "reserve",
            status: basicBookingInfo.status,
            workingHours,
            bookingSettings,
            bypassTimeLimits: access.policy.bookings.bypassTimeLimits,
          }),
          {
            additionalData: { userId, id, organizationId, role: access.role },
          }
        );

        const tags = buildTagsSet(parsedData.tags).set;

        // Schema-coerced instants, not a re-parse of the raw form fields — see
        // the "save" branch above for why the minute-only DATE_TIME_FORMAT
        // cannot be used on a value `coerceLocalDate` already accepted.
        const formattedFrom = parsedData.startDate;
        const formattedTo = parsedData.endDate;

        // Same custodian rule as the "save" branch.
        const custodian = await resolveBookingCustodian({
          custodianTeamMemberId: parsedData.custodian.id,
          organizationId,
          userId,
          access,
          currentCustodianTeamMemberId: basicBookingInfo.custodianTeamMemberId,
        });

        const booking = await reserveBooking({
          id,
          organizationId,
          name: parsedData.name,
          description: parsedData.description,
          from: formattedFrom,
          to: formattedTo,
          custodianTeamMemberId: custodian.id,
          hints: getClientHint(request),
          alertsOrgOnReservation:
            access.policy.notifications.reservationAlertsAdmins,
          actorApprovalSetting: access.policy.bookings.approvalSetting,
          tags,
          userId,
          access,
          seesAllBookings: access.bookings.seeAll,
        });

        // A reservation request reads as a request, not a done deal.
        // `reserveBooking` writes `approvedAt` on every reservation (now, or
        // empty for a request), so its result alone decides; a settings read
        // from earlier in this action could be out of date.
        const isPendingRequest = booking.approvedAt === null;
        sendNotification({
          title: isPendingRequest ? "Request sent" : "Booking reserved",
          message: isPendingRequest
            ? "Your booking request is waiting for approval. You will receive an email once it has been reviewed."
            : "Your booking has been reserved successfully",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return data(payload({ booking }), {
          headers,
        });
      }
      case "checkOut": {
        // The one-click check-out is refused when the workspace requires the
        // explicit flow (scan or select) for this caller.
        assertQuickCheckoutAllowed({ access, bookingSettings });
        // A bookings-list row cannot ask where multi-placed pools leave from,
        // so it is refused when there is a question to ask.
        if (origin === "bookings-list") {
          await assertNoCheckoutSourceQuestions({
            organizationId,
            bookingId: id,
          });
        }

        const checkoutHints = getClientHint(request);

        /**
         * The end date picked for an expired reservation is a new booking
         * window, so it passes the rules an extension passes: read in the
         * acting user's resolved timezone, inside working hours, within the
         * workspace's maximum length measured from now (the new start), with
         * the caller's time-limit bypass honoured. See
         * `resolveExpiredCheckoutState`.
         *
         * A refusal is reported under `expiredCheckoutNewTo`, not the extend
         * schema's `endDate`: the booking form has an End Date field of its
         * own, and this error belongs to the date picked in the dialog.
         */
        let newEndDate: Date | null = null;
        if (checkoutIntentChoice === CheckoutIntentEnum["with-new-end-date"]) {
          const prefs = await resolveUserFormatPrefsById(userId, checkoutHints);
          const parsed = ExtendBookingSchema({
            workingHours,
            prefs,
            bookingSettings,
            bypassTimeLimits: access.policy.bookings.bypassTimeLimits,
          }).safeParse({
            startDate: DateTime.now()
              .setZone(prefs.timeZone)
              .toFormat(DATE_TIME_FORMAT),
            endDate: expiredCheckoutNewTo ?? "",
          });
          if (!parsed.success) {
            const { fieldErrors, formErrors } = parsed.error.flatten();
            const message =
              Object.values(fieldErrors).flat()[0] ??
              formErrors[0] ??
              "The new end date is not valid.";
            throw badRequest(message, {
              title: "Pick another end date",
              additionalData: {
                userId,
                organizationId,
                [VALIDATION_ERROR]: { expiredCheckoutNewTo: { message } },
              },
            });
          }
          newEndDate = parsed.data.endDate;
        }

        const booking = await checkoutBooking({
          id,
          organizationId,
          hints: checkoutHints,
          intentChoice: checkoutIntentChoice,
          newEndDate,
          from: basicBookingInfo.from,
          to: basicBookingInfo.to,
          userId: user.id,
          access,
          seesAllBookings: access.bookings.seeAll,
          // The booking header's one-click "Check out".
          provenance: { surface: "web", method: "quick" },
          // The confirm dialog's "From location" picks, one per pool at two
          // or more placements. Absent when the dialog asked nothing.
          sourceLocations: parseSourceLocationsFromFormData(formData),
        });

        sendNotification({
          title: "Booking checked-out",
          message: "Your booking has been checked-out successfully",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return data(payload({ booking }), {
          headers,
        });
      }
      case "checkOutRemaining": {
        // "Check out remaining" — check out every asset still in the booking's
        // Booked bucket at once. The service resolves the eligible ids
        // server-side (no client-supplied id list) and routes through the
        // progressive partial-checkout path, which writes notes/events.
        // Being one click, it is refused under the explicit check-out
        // requirement, the same as "Check out".
        assertQuickCheckoutAllowed({ access, bookingSettings });
        // The same rule as "Check out": a bookings-list row cannot ask where
        // multi-placed pools leave from.
        if (origin === "bookings-list") {
          await assertNoCheckoutSourceQuestions({
            organizationId,
            bookingId: id,
          });
        }

        return await checkoutRemainingAssets({
          formData,
          request,
          bookingId: id,
          organizationId,
          userId,
          access,
          authSession,
          provenance: { surface: "web", method: "quick" },
        });
      }
      case "checkIn": {
        // Refuse the one-click check-in when the workspace requires the
        // explicit flow for this caller.
        assertQuickCheckinAllowed({ access, bookingSettings });

        // Extract specific asset IDs if provided (for enhanced completion messaging)
        const specificAssetIds = formData.getAll(
          "specificAssetIds[]"
        ) as string[];

        const booking = await checkinBooking({
          id,
          organizationId,
          hints: getClientHint(request),
          intentChoice: checkinIntentChoice,
          userId: user.id,
          specificAssetIds:
            specificAssetIds.length > 0 ? specificAssetIds : undefined,
          // The header's one-click check-in. The "Check in selected items"
          // dialog posts `partial-checkin` on every path, the early final one
          // included, so this intent is always quick and the explicit-rule
          // guard above is right to refuse it.
          provenance: { surface: "web", method: "quick" },
        });

        sendNotification({
          title: "Booking checked-in",
          message: "Your booking has been checked-in successfully",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return data(payload({ booking, success: true }), {
          headers,
        });
      }
      case "partial-checkin": {
        // The "Check in selected items" dialog over the booking's list.
        // Its `returnLocation[<slice>]` picks move placements, which takes
        // the right to update assets on top of the right to check in.
        const canMovePlacements = await canChooseReturnLocation({
          userId,
          organizationId,
          access,
          // The membership requirePermission already read: no second lookup.
          roles: userOrganizations.find(
            (o) => o.organization.id === organizationId
          )?.roles,
        });

        return await checkinAssets({
          formData,
          request,
          bookingId: id,
          organizationId,
          userId,
          authSession,
          provenance: { surface: "web", method: "selected" },
          canMovePlacements,
        });
      }
      case "partial-checkout": {
        // The "Check out selected items" dialog over the booking's list.
        return await checkoutAssets({
          formData,
          request,
          bookingId: id,
          organizationId,
          userId,
          access,
          authSession,
          provenance: { surface: "web", method: "selected" },
        });
      }
      case "removeAsset": {
        const { assetId } = parseData(
          formData,
          z.object({
            assetId: z.string(),
          }),
          {
            additionalData: { userId, id, organizationId, role: access.role },
          }
        );

        // Get the asset data for proper note generation
        const asset = await db.asset.findUnique({
          // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: removing an archived asset from a booking stays allowed and its note needs the title
          where: { id: assetId, organizationId },
          select: { id: true, title: true },
        });

        const b = await removeAssets({
          booking: { id, assetIds: [assetId as string] },
          // The row menu renders only on free-pool rows, so this names the one
          // row the operator acted on. Without it the asset's kit-driven
          // slices on this booking would go with it.
          standaloneAssetIds: [assetId as string],
          firstName: user?.firstName || "",
          lastName: user?.lastName || "",
          displayName: user?.displayName ?? null,
          userId,
          access,
          organizationId,
          assets: asset ? [asset] : [],
        });

        void sendBookingUpdatedEmail({
          bookingId: id,
          organizationId,
          userId,
          changes: [
            "An asset was removed from the booking. View booking activity for full details",
          ],
          hints: getClientHint(request),
        });

        sendNotification({
          title: "Asset removed",
          message: "Your asset has been removed from the booking",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return data(payload({ booking: b }), {
          headers,
        });
      }
      case "archive": {
        await archiveBooking({ id, organizationId, userId: user.id });

        sendNotification({
          title: "Booking archived",
          message: "Your booking has been archived successfully",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return data(payload({ success: true }), { headers });
      }
      case "discard-draft": {
        await archiveBooking({
          id,
          organizationId,
          userId: user.id,
          discardDraft: true,
        });

        sendNotification({
          title: "Draft discarded",
          message:
            "Your draft has been archived. You can still find it under archived bookings.",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return data(payload({ success: true }), { headers });
      }
      case "cancel": {
        const { cancellationReason } = parseData(
          formData,
          CancelBookingSchema,
          {
            additionalData: { userId, id, organizationId, role: access.role },
          }
        );
        const cancelledBooking = await cancelBooking({
          id,
          organizationId,
          hints: getClientHint(request),
          userId: user.id,
          access,
          cancellationReason,
        });

        const actor = wrapUserLinkForNote({ ...user, id: userId });
        const cancelledBookingLink = wrapLinkForNote(
          `/bookings/${cancelledBooking.id}`,
          cancelledBooking.name.trim()
        );
        await createNotes({
          content: `${actor} cancelled booking ${cancelledBookingLink}.${
            cancellationReason ? `\n\nReason: ${cancellationReason}` : ""
          }`,
          type: "UPDATE",
          userId,
          assetIds: [
            ...new Set(
              cancelledBooking.bookingAssets.map(
                (ba: { assetId: string }) => ba.assetId
              )
            ),
          ],
          organizationId,
        });

        sendNotification({
          title: "Booking canceled",
          message: "Your booking has been canceled successfully",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return data(payload({ success: true }), {
          headers,
        });
      }
      case "removeKit": {
        const { kitId } = parseData(formData, z.object({ kitId: z.string() }), {
          additionalData: { userId, id, organizationId, role: access.role },
        });

        const kit = await db.kit.findUniqueOrThrow({
          where: { id: kitId, organizationId },
          select: {
            id: true,
            name: true,
            assetKits: { select: { asset: { select: { id: true } } } },
          },
        });

        const b = await removeAssets({
          booking: {
            id,
            assetIds: kit.assetKits.map((ak) => ak.asset.id),
          },
          firstName: user?.firstName || "",
          lastName: user?.lastName || "",
          displayName: user?.displayName ?? null,
          userId,
          access,
          kitIds: [kitId],
          kits: [{ id: kit.id, name: kit.name }],
          // Don't pass individual assets for note generation when removing a single kit
          // The assets parameter is used for note content, not for actual removal
          assets: [],
          organizationId,
        });

        void sendBookingUpdatedEmail({
          bookingId: id,
          organizationId,
          userId,
          changes: [
            "A kit was removed from the booking. View booking activity for full details",
          ],
          hints: getClientHint(request),
        });

        sendNotification({
          title: "Kit removed",
          message: "Your kit has been removed from the booking",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return data(payload({ booking: b }), {
          headers,
        });
      }
      case "approve-booking": {
        const { reviewedVersion } = parseData(formData, ApproveBookingSchema, {
          additionalData: { userId, id, organizationId },
        });
        // The page always renders the version it shows; a post without one
        // is from a page that never had it (loaded before the request was
        // pending), so the approver reloads and reviews the request first.
        if (!reviewedVersion) {
          throw new ShelfError({
            cause: null,
            label: "Booking",
            status: 400,
            shouldBeCaptured: false,
            message:
              "This booking request changed since you opened it. Reload it and review it again before approving.",
          });
        }
        await approveBooking({
          id,
          organizationId,
          userId,
          hints: getClientHint(request),
          reviewedVersion,
        });

        sendNotification({
          title: "Booking approved",
          message: "The booking request has been approved successfully",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return payload({ success: true });
      }
      case "revert-to-draft": {
        // The optional note the custodian gets with the "sent back" email.
        const { revertReason } = parseData(formData, RevertToDraftSchema, {
          additionalData: { userId, id, organizationId },
        });
        await revertBookingToDraft({
          id,
          organizationId,
          userId,
          hints: getClientHint(request),
          reason: revertReason,
          access,
        });

        /**
         * A draft is visible only to its creator, so reverting someone else's
         * booking takes it out of the caller's sight. Reloading this page would
         * then refuse them; send them to the bookings list and say why.
         *
         * The reason rides in the flash-notice cookie, not the live toast: the
         * caller cannot reopen the draft to find out what happened, so the
         * explanation must not depend on the notification stream being up. The
         * layout reads that cookie when it mounts, hence a document redirect.
         */
        if (
          revertToDraftHidesBooking({
            access,
            booking: basicBookingInfo,
            userId,
          })
        ) {
          // Only the notice cookie: re-sending the selected workspace here
          // could undo a workspace switch made in another tab meanwhile.
          return redirectDocument("/bookings", {
            headers: [
              setCookie(
                serializeFlashNoticeCookie(
                  revertedOutOfSightNotice({ userId, organizationId }),
                  {
                    secure: process.env.NODE_ENV === "production",
                    maxAgeSeconds: REVERTED_NOTICE_MAX_AGE_SECONDS,
                  }
                )
              ),
            ],
          });
        }

        sendNotification({
          title: "Booking reverted",
          message: "Your booking has been reverted back to draft successfully",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return payload({ success: true });
      }
      case "extend-booking": {
        const hints = getClientHint(request);

        // TIMEZONE FIX: parse the submitted wall-clock end date in the acting
        // user's RESOLVED pref timezone (matches display), not the browser
        // hint. Resolved lazily — only this date-parsing branch needs it.
        const prefs = await resolveUserFormatPrefsById(userId, hints);

        const { endDate } = parseData(
          formData,
          ExtendBookingSchema({
            workingHours,
            prefs,
            bookingSettings,
            bypassTimeLimits: access.policy.bookings.bypassTimeLimits,
          }),
          {
            additionalData: { userId, organizationId },
          }
        );

        // `endDate` is already a zoned `Date` produced by the schema's
        // `coerceLocalDate(timeZone)`, so no further parsing is needed here.
        const { jobsRescheduled } = await extendBooking({
          id,
          organizationId,
          hints,
          prefs,
          newEndDate: endDate,
          userId,
          access,
          roles:
            userOrganizations.find((o) => o.organization.id === organizationId)
              ?.roles ?? [],
        });

        sendNotification(
          jobsRescheduled
            ? {
                title: "End date changed",
                message: "The booking now ends on the new end date.",
                icon: { name: "success", variant: "success" },
                senderId: userId,
              }
            : {
                title: "End date changed, reminder not scheduled",
                message:
                  "The booking now ends on the new end date, but its check-in reminder could not be scheduled, so it will not turn overdue on its own. Change the end date again to retry.",
                icon: { name: "x", variant: "error" },
                senderId: userId,
              }
        );

        return payload({ success: true });
      }
      case "updateNotificationRecipients": {
        if (!access.policy.notifications.manageBookingRecipients) {
          throw new ShelfError({
            cause: null,
            message:
              "You do not have permission to manage notification recipients.",
            label: "Booking",
            shouldBeCaptured: false,
            status: 403,
          });
        }

        const recipientIdsRaw = formData.get(
          "notificationRecipientIds"
        ) as string;
        const teamMemberIds = recipientIdsRaw
          ? recipientIdsRaw.split(",").filter(Boolean)
          : [];

        await updateBookingNotificationRecipients({
          bookingId: id,
          organizationId,
          teamMemberIds,
        });

        sendNotification({
          title: "Notifications updated",
          message: "Booking notification recipients have been updated.",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return data(payload({ success: true }), { headers });
      }
      case "bulk-remove-asset-or-kit": {
        const { assetOrKitIds, standaloneAssetIds: selectedStandaloneIds } =
          parseData(formData, BulkRemoveAssetsAndKitSchema);

        /**
         * The selection arrives as one flat id list holding both assets and
         * kits, so resolve it against each table to split it apart. Ticking a
         * kit also injects its member rows into the selection, which is why
         * the split alone can't tell a member apart from a directly-ticked
         * asset — `standaloneAssetIds` carries that provenance separately.
         */
        const assets = await db.asset.findMany({
          // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: bulk removal from a booking may include archived assets, which stays allowed
          where: { id: { in: assetOrKitIds }, organizationId },
          select: { id: true, title: true },
        });

        const kits = await db.kit.findMany({
          where: { id: { in: assetOrKitIds }, organizationId },
          select: {
            id: true,
            name: true,
            assetKits: { select: { asset: { select: { id: true } } } },
          },
        });

        // Get asset IDs that belong to the selected kits
        const kitAssetIds = kits.flatMap((kit) =>
          kit.assetKits.map((ak) => ak.asset.id)
        );

        /**
         * Assets the user ticked as their own standalone row. Intersected
         * with the org-scoped `assets` above so a forged id in the hidden
         * field can never reach the delete predicate.
         *
         * Kit membership deliberately does NOT disqualify an asset here: a
         * qty-tracked asset can sit on the booking both standalone and via a
         * kit, and ticking both rows must remove both. Falls back to the
         * membership filter when the field is absent (older clients), which
         * is the pre-existing behaviour.
         */
        const orgScopedAssetIds = new Set(assets.map((asset) => asset.id));
        const standaloneAssetIds =
          selectedStandaloneIds.length > 0
            ? selectedStandaloneIds.filter((assetId) =>
                orgScopedAssetIds.has(assetId)
              )
            : assets
                .filter((asset) => !kitAssetIds.includes(asset.id))
                .map((asset) => asset.id);

        // Drives the removal note wording only — the ids above drive what is
        // actually detached.
        const standaloneAssets = assets.filter((asset) =>
          standaloneAssetIds.includes(asset.id)
        );

        // All asset IDs to be disconnected (standalone assets + kit assets).
        // De-duped: an asset ticked standalone AND present in a ticked kit
        // appears in both buckets, and `assetIds` drives one-note-per-asset
        // downstream.
        const allAssetIdsToRemove = [
          ...new Set([...standaloneAssetIds, ...kitAssetIds]),
        ];

        const b = await removeAssets({
          booking: { id, assetIds: allAssetIdsToRemove },
          standaloneAssetIds,
          kitIds: kits.map((k) => k.id),
          kits: kits.map((kit) => ({ id: kit.id, name: kit.name })),
          assets: standaloneAssets.map((asset) => ({
            id: asset.id,
            title: asset.title,
          })),
          firstName: user?.firstName || "",
          lastName: user?.lastName || "",
          displayName: user?.displayName ?? null,
          userId,
          access,
          organizationId,
        });

        void sendBookingUpdatedEmail({
          bookingId: id,
          organizationId,
          userId,
          changes: [
            "Assets and/or kits were removed from the booking. View booking activity for full details",
          ],
          hints: getClientHint(request),
        });

        // The selection can hold assets, kits, or both — the old hardcoded
        // "Kit removed" toast was wrong for every selection that wasn't a
        // lone kit, which read as "the assets weren't removed".
        const removedCount = standaloneAssets.length + kits.length;
        sendNotification({
          title: removedCount === 1 ? "Item removed" : "Items removed",
          message:
            removedCount === 1
              ? "The selected item has been removed from the booking"
              : `${removedCount} items have been removed from the booking`,
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return data(payload({ booking: b, success: true }), { headers });
      }
      default: {
        checkExhaustiveSwitch(intent);
        return payload(null);
      }
    }
  } catch (cause) {
    const reason = makeShelfError(
      cause,
      { userId, id },
      !isZodValidationError(cause)
    );
    return data(error(reason), { status: reason.status });
  }
}

export default function BookingPage() {
  const matches = useMatches();
  const currentRoute: RouteHandleWithName = matches[matches.length - 1];

  /**When we are on the booking.scan-assets route, we render an outlet */
  const shouldRenderOutlet = [
    "booking.overview.scan-assets",
    "booking.overview.checkin-assets",
    "booking.overview.fulfil-and-checkout",
    "booking.overview.checkout-assets",
  ].includes(currentRoute?.handle?.name);

  return shouldRenderOutlet ? (
    <Outlet />
  ) : (
    <div>
      <BookingPageContent />
      <ContextualModal />
      <ContextualSidebar />
    </div>
  );
}

export const ErrorBoundary = () => <ErrorContent />;
