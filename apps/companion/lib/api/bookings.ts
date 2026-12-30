import type { ApproveBookingBody } from "../booking-approval-view";
import type { BookingMethod } from "../booking-method";
import { withBookingMethod } from "../booking-method";
import { buildPartialCheckinBody } from "../checkin-return-location";
import {
  bookingActivityResult,
  type BookingActivityResult,
} from "./booking-activity-payload";
import { apiFetch } from "./client";
import { mobilePaths } from "./paths";
import type {
  BookingsResponse,
  BookingDetailResponse,
  BookingActionResponse,
  FulfilAndCheckoutResponse,
  CheckinDisposition,
  CheckoutDisposition,
  PartialCheckinResponse,
  PartialCheckoutResponse,
  BookingMutationResponse,
  CreateBookingPayload,
  UpdateBookingPayload,
  ExtendBookingPayload,
  ExtendBookingResponse,
  RemoveBookingAssetsResponse,
  AvailableAssetsResponse,
  BookingAssetAvailabilityResponse,
  AdjustBookingAssetQuantityResponse,
  AdjustBookingSourcesInput,
  AvailableKitsResponse,
  AvailableModelsResponse,
  ModelRequestMutationResponse,
  BookingTagsResponse,
  CalendarBookingsResponse,
} from "./types";

export const bookingsApi = {
  /**
   * Bookings overlapping a date window, for the calendar view. Ranges are
   * inclusive on both ends; the server caps the window it will answer.
   */
  bookingsCalendar: (
    orgId: string,
    start: string,
    end: string,
    filters: { statuses?: string; search?: string } = {}
  ) => {
    const qs = new URLSearchParams({ orgId, start, end });
    if (filters.statuses) qs.set("statuses", filters.statuses);
    if (filters.search) qs.set("search", filters.search);
    return apiFetch<CalendarBookingsResponse>(
      `/api/mobile/bookings/calendar?${qs.toString()}`
    );
  },
  /** Get paginated bookings for an organization */
  bookings: (
    orgId: string,
    params?: {
      status?: string;
      page?: number;
      perPage?: number;
      search?: string;
      sortBy?: string;
      sortOrder?: "asc" | "desc";
    }
  ) => {
    const searchParams = new URLSearchParams({ orgId });
    if (params?.status) searchParams.set("status", params.status);
    if (params?.page) searchParams.set("page", String(params.page));
    if (params?.perPage) searchParams.set("perPage", String(params.perPage));
    if (params?.search) searchParams.set("search", params.search);
    if (params?.sortBy) searchParams.set("sortBy", params.sortBy);
    if (params?.sortOrder) searchParams.set("sortOrder", params.sortOrder);
    return apiFetch<BookingsResponse>(`/api/mobile/bookings?${searchParams}`);
  },

  /** Get full booking details with assets */
  booking: (
    bookingId: string,
    orgId: string,
    /**
     * Lets the screen abandon this request when a newer load supersedes it.
     *
     * @see {@link file://./../latest-request.ts}
     */
    options?: { signal?: AbortSignal }
  ) =>
    apiFetch<BookingDetailResponse>(mobilePaths.booking(bookingId, orgId), {
      signal: options?.signal,
    }),

  /**
   * One page of a booking's comments, newest first. The answer is mapped by
   * `bookingActivityResult`: an answer of another shape is an error, never an
   * empty list, and a server without the route gets its own message.
   *
   * @param bookingId - The booking whose comments are read
   * @param orgId - The active workspace
   * @param options.cursor - The previous page's `nextCursor`; absent for the first page
   * @param options.signal - Abandons the request when a newer one replaces it
   * @returns The page, or an error; `data` and `error` are both null when the
   *   request was abandoned
   */
  bookingActivity: async (
    bookingId: string,
    orgId: string,
    options: { cursor?: string | null; signal?: AbortSignal } = {}
  ): Promise<BookingActivityResult> => {
    const answer = await apiFetch<unknown>(
      mobilePaths.bookingActivity(bookingId, orgId, options.cursor),
      { signal: options.signal }
    );
    return bookingActivityResult(answer);
  },

  /**
   * Add scanned assets and/or kits to a booking (scan-to-build flow).
   * Kits expand to their contained assets server-side, mirroring the web
   * scanner's add-to-booking drawer.
   *
   * `quantities` is how many units to book per QUANTITY_TRACKED asset id, the
   * twin of the web drawer's per-row quantity input. An asset missing from the
   * map books one unit. The server caps every entry at what the booking's
   * window has free.
   */
  addScannedToBooking: (
    orgId: string,
    bookingId: string,
    assetIds: string[],
    kitIds: string[],
    quantities: Record<string, number> = {}
  ) =>
    apiFetch<{
      success: boolean;
      /**
       * Archived members of the kits that stayed out of the booking. Absent
       * from servers that predate it, and then read as none.
       */
      archivedKitMembersLeftOut?: number;
    }>(`/api/mobile/bookings/add-scanned-assets?orgId=${orgId}`, {
      method: "POST",
      body: JSON.stringify({ bookingId, assetIds, kitIds, quantities }),
    }),

  /**
   * Free units of the given quantity-tracked assets over a booking's window,
   * with the booking itself excluded. The cap for a quantity prompt: the
   * scanner asks it the moment a quantity-tracked asset is scanned, the
   * booking screen before a booked quantity is edited.
   */
  bookingAssetAvailability: (
    orgId: string,
    bookingId: string,
    assetIds: string[]
  ) => {
    const sp = new URLSearchParams({ orgId, bookingId });
    sp.set("assetIds", assetIds.join(","));
    return apiFetch<BookingAssetAvailabilityResponse>(
      `/api/mobile/bookings/asset-availability?${sp}`
    );
  },

  /**
   * Change how many units of one quantity-tracked asset a booking holds (the
   * standalone slice). A reduction always passes; an increase is checked
   * against the window's free units server-side, same as the web dialog.
   * `sources` set to `{ mode: "AUTO" }` also hands a hand-set split back to
   * Shelf; left out, the split is not touched.
   */
  adjustBookingAssetQuantity: (
    orgId: string,
    bookingId: string,
    assetId: string,
    quantity: number,
    sources?: AdjustBookingSourcesInput
  ) =>
    apiFetch<AdjustBookingAssetQuantityResponse>(
      `/api/mobile/bookings/adjust-asset-quantity?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify({
          bookingId,
          assetId,
          quantity,
          ...(sources ? { sources } : {}),
        }),
      }
    ),

  /** Check out a booking (RESERVED -> ONGOING) */
  checkoutBooking: (
    orgId: string,
    bookingId: string,
    timeZone?: string,
    /**
     * Answers to the booking's `checkoutSourceQuestions`, keyed by slice id:
     * the location the units leave from, or `null` for the unplaced units.
     * Left out, the server records its own default for each pool.
     */
    sourceLocations?: Record<string, string | null>
  ) =>
    apiFetch<BookingActionResponse>(
      `/api/mobile/bookings/checkout?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify({
          bookingId,
          timeZone,
          ...(sourceLocations ? { sourceLocations } : {}),
        }),
      }
    ),

  /**
   * Fulfil outstanding book-by-model reservations by scanning concrete units.
   * The server assigns the scanned units and checks out either the whole
   * booking or, under the workspace's explicit check-out requirement, only the
   * scanned units (`remainingCount` says how many booked assets are left).
   * Mirrors the web `fulfil-and-checkout` scanner: each scanned asset is
   * matched against an outstanding `BookingModelRequest` (materialising it).
   *
   * Reserved units the scan does not cover stay open on the booking. The
   * server refuses only a check-out that sends nothing out: without the
   * explicit requirement it needs a scanned unit or an asset already on the
   * booking, and under it a scanned unit.
   *
   * `method` says how the units were collected; the server records it on the
   * booking's activity and prints it on the receipt. See `lib/booking-method`.
   */
  fulfilAndCheckoutBooking: (
    orgId: string,
    bookingId: string,
    assetIds: string[],
    kitIds: string[] = [],
    timeZone?: string,
    /** Same shape and meaning as on {@link checkoutBooking}. */
    sourceLocations?: Record<string, string | null>,
    method?: BookingMethod
  ) =>
    apiFetch<FulfilAndCheckoutResponse>(
      `/api/mobile/bookings/fulfil-and-checkout?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify(
          withBookingMethod(
            {
              bookingId,
              assetIds,
              kitIds,
              timeZone,
              ...(sourceLocations ? { sourceLocations } : {}),
            },
            method
          )
        ),
      }
    ),

  /** Full check-in (ONGOING -> COMPLETE) */
  checkinBooking: (orgId: string, bookingId: string, timeZone?: string) =>
    apiFetch<BookingActionResponse>(
      `/api/mobile/bookings/checkin?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify({ bookingId, timeZone }),
      }
    ),

  /**
   * Partial check-in: check in specific assets. `method` says how the app
   * collected them (scanned or selected); the server records it on the
   * booking's activity and prints it on the receipt. See `lib/booking-method`.
   * `returnLocations` sends returned units somewhere other than where they
   * came from, keyed by `bookingAssetId` or `assetId`; build it with
   * `buildReturnLocations` (`lib/checkin-return-location`), which leaves it
   * undefined when nothing was chosen.
   */
  partialCheckinBooking: (
    orgId: string,
    bookingId: string,
    assetIds: string[],
    timeZone?: string,
    checkins?: CheckinDisposition[],
    method?: BookingMethod,
    returnLocations?: Record<string, string>
  ) =>
    apiFetch<PartialCheckinResponse>(
      `/api/mobile/bookings/partial-checkin?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify(
          buildPartialCheckinBody({
            bookingId,
            assetIds,
            checkins,
            returnLocations,
            timeZone,
            method,
          })
        ),
        // why: non-idempotent — per-unit dispositions carry no request key, so
        // a timed-out-but-landed request re-sent would return the units twice.
        retry: false,
      }
    ),

  /**
   * Partial check-out: check out a subset of a booking's assets (progressive
   * check-out — "take some now"). The first checkout transitions the booking to
   * ONGOING; the rest stay reserved until checked out. Mirrors
   * {@link partialCheckinBooking}, `method` included.
   */
  partialCheckoutBooking: (
    orgId: string,
    bookingId: string,
    assetIds: string[],
    timeZone?: string,
    checkouts?: CheckoutDisposition[],
    /** Same shape and meaning as on {@link checkoutBooking}. */
    sourceLocations?: Record<string, string | null>,
    method?: BookingMethod
  ) =>
    apiFetch<PartialCheckoutResponse>(
      `/api/mobile/bookings/partial-checkout?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify(
          withBookingMethod(
            {
              bookingId,
              assetIds,
              checkouts,
              timeZone,
              ...(sourceLocations ? { sourceLocations } : {}),
            },
            method
          )
        ),
        // why: non-idempotent — per-unit quantities carry no request key, so a
        // timed-out-but-landed request re-sent would check the units out twice.
        retry: false,
      }
    ),

  /** Create a booking (always DRAFT). Assets/kits are added afterwards. */
  createBooking: (orgId: string, payload: CreateBookingPayload) =>
    apiFetch<BookingMutationResponse>(
      `/api/mobile/bookings/create?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify(payload),
        // why: not retried. Each call creates a booking, so a request that
        // timed out after the server had already written it would leave two.
        retry: false,
      }
    ),

  /** Edit a booking's basic info (status-aware field mask applied server-side). */
  updateBooking: (orgId: string, payload: UpdateBookingPayload) =>
    apiFetch<BookingMutationResponse>(
      `/api/mobile/bookings/update?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),

  /**
   * Move an ONGOING/OVERDUE booking's end later (conflict-checked server-side).
   */
  extendBooking: (orgId: string, payload: ExtendBookingPayload) =>
    apiFetch<ExtendBookingResponse>(
      `/api/mobile/bookings/extend?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify(payload),
        // why: not retried. A timed-out request the server already applied
        // would come back refused (the end is no longer after the current
        // one) and send the extension emails a second time.
        retry: false,
      }
    ),

  /** Reserve a DRAFT booking (DRAFT -> RESERVED, conflict-checked server-side). */
  reserveBooking: (orgId: string, bookingId: string, timeZone: string) =>
    apiFetch<BookingMutationResponse>(
      `/api/mobile/bookings/reserve?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify({ bookingId, timeZone }),
      }
    ),

  /**
   * Remove assets and/or kits from a booking (kits expand server-side).
   *
   * `standaloneAssetIds` is the subset of `assetIds` the user ticked as rows of
   * their own. The server scopes those deletes to each asset's kit-less booking
   * row instead of inferring the intent from kit membership, which cannot see
   * an asset that holds both a loose row and kit-driven ones. Omitting it
   * leaves the server on that inference.
   */
  removeAssets: (
    orgId: string,
    bookingId: string,
    assetIds: string[],
    kitIds: string[] = [],
    standaloneAssetIds?: string[]
  ) =>
    apiFetch<RemoveBookingAssetsResponse>(
      `/api/mobile/bookings/remove-assets?orgId=${orgId}`,
      {
        method: "POST",
        // `JSON.stringify` omits an `undefined` value, so a caller with no
        // way to tell a standalone row from a kit member leaves the key off
        // and the server infers the intent from kit membership instead.
        body: JSON.stringify({
          bookingId,
          assetIds,
          kitIds,
          standaloneAssetIds,
        }),
      }
    ),

  /**
   * Approve a pending reservation request. The booking stays RESERVED and
   * becomes checkout-able; who may approve is enforced server-side.
   */
  approveBooking: (orgId: string, body: ApproveBookingBody) =>
    apiFetch<BookingMutationResponse>(
      `/api/mobile/bookings/approve?orgId=${orgId}`,
      {
        method: "POST",
        // Built by `approveBookingBody`: the request version on screen, so the
        // server refuses to approve a request that changed since it loaded.
        body: JSON.stringify(body),
        // A retried approval after a lost response would be refused as
        // already approved and read as a failure.
        retry: false,
      }
    ),

  /**
   * Cancel a booking (RESERVED/ONGOING/OVERDUE -> CANCELLED). Frees the
   * assets/kits; status guard + ownership enforced server-side.
   */
  cancelBooking: (
    orgId: string,
    bookingId: string,
    cancellationReason?: string
  ) =>
    apiFetch<BookingMutationResponse>(
      `/api/mobile/bookings/cancel?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify({ bookingId, cancellationReason }),
      }
    ),

  /**
   * Archive a finished booking (-> ARCHIVED): COMPLETE, or RESERVED past its
   * end. The status rule is enforced server-side.
   */
  archiveBooking: (orgId: string, bookingId: string) =>
    apiFetch<BookingMutationResponse>(
      `/api/mobile/bookings/archive?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify({ bookingId }),
      }
    ),

  /**
   * Discard a draft: archive a DRAFT booking (-> ARCHIVED). The record stays
   * in the workspace history; the server refuses any other status.
   */
  discardDraftBooking: (orgId: string, bookingId: string) =>
    apiFetch<BookingMutationResponse>(
      `/api/mobile/bookings/archive?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify({ bookingId, discardDraft: true }),
        // why: non-idempotent; a timed-out-but-landed discard re-sent finds
        // the booking ARCHIVED and is refused. The screen reconciles instead.
        retry: false,
      }
    ),

  /**
   * Permanently delete a booking. The server requires `booking:delete` (Base
   * and Self Service hold none; they use `discardDraftBooking` for drafts) and
   * ownership. `confirmation` is the name the user typed in the delete
   * sheet; the server checks it once every supported build sends it (#3175).
   */
  deleteBooking: (orgId: string, bookingId: string, confirmation: string) =>
    apiFetch<{ success: boolean }>(
      `/api/mobile/bookings/delete?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify({ bookingId, confirmation }),
      }
    ),

  /**
   * Duplicate a booking into a fresh DRAFT and return the new booking, so the
   * app can navigate straight into editing it.
   */
  duplicateBooking: (orgId: string, bookingId: string) =>
    apiFetch<BookingMutationResponse>(
      `/api/mobile/bookings/duplicate?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify({ bookingId }),
        // why: not retried. Each call creates a booking, so a request that
        // timed out after the server had already written it would leave two.
        retry: false,
      }
    ),

  /**
   * Availability-aware asset picker for the [from,to] window. `bookingFrom` /
   * `bookingTo` are ISO strings; `unhideBookingId` keeps the booking's own
   * assets visible when editing (so they aren't filtered out as "unavailable").
   */
  availableAssets: (
    orgId: string,
    params: {
      bookingFrom: string;
      bookingTo: string;
      unhideBookingId?: string;
      search?: string;
      page?: number;
      perPage?: number;
    }
  ) => {
    const sp = new URLSearchParams({ orgId });
    sp.set("bookingFrom", params.bookingFrom);
    sp.set("bookingTo", params.bookingTo);
    sp.set("hideUnavailable", "true");
    if (params.unhideBookingId)
      sp.set("unhideAssetsBookigIds", params.unhideBookingId);
    if (params.search) sp.set("s", params.search);
    if (params.page) sp.set("page", String(params.page));
    if (params.perPage) sp.set("per_page", String(params.perPage));
    return apiFetch<AvailableAssetsResponse>(
      `/api/mobile/bookings/available-assets?${sp}`
    );
  },

  /** Availability-aware kit picker for the [from,to] window. */
  availableKits: (
    orgId: string,
    params: {
      bookingFrom: string;
      bookingTo: string;
      /** The booking being edited — REQUIRED for the kit conflict filter to run
       * (service gates on `currentBookingId && hideUnavailable`) and to keep this
       * booking's own kits selectable. */
      currentBookingId?: string;
      search?: string;
      page?: number;
      perPage?: number;
    }
  ) => {
    const sp = new URLSearchParams({ orgId });
    sp.set("bookingFrom", params.bookingFrom);
    sp.set("bookingTo", params.bookingTo);
    sp.set("hideUnavailable", "true");
    if (params.currentBookingId)
      sp.set("currentBookingId", params.currentBookingId);
    if (params.search) sp.set("s", params.search);
    if (params.page) sp.set("page", String(params.page));
    if (params.perPage) sp.set("per_page", String(params.perPage));
    return apiFetch<AvailableKitsResponse>(
      `/api/mobile/bookings/available-kits?${sp}`
    );
  },

  /** Tags assignable to bookings (for the booking-form tag picker). */
  bookingTags: (orgId: string) =>
    apiFetch<BookingTagsResponse>(`/api/mobile/bookings/tags?orgId=${orgId}`),

  /**
   * Book-by-model picker: the workspace's asset models with how many units are
   * free to reserve in this booking's window, plus the booking's existing
   * model reservations (to pre-fill inputs). Read-only. `search` filters by
   * model name server-side so orgs with more than ~50 models can reach any
   * of them (the list is capped, so a client-only filter can't).
   */
  availableModels: (
    orgId: string,
    bookingId: string,
    search?: string,
    params?: { page?: number; perPage?: number }
  ) => {
    const sp = new URLSearchParams({ orgId, bookingId });
    if (search) sp.set("s", search);
    if (params?.page) sp.set("page", String(params.page));
    if (params?.perPage) sp.set("perPage", String(params.perPage));
    return apiFetch<AvailableModelsResponse>(
      `/api/mobile/bookings/available-models?${sp}`
    );
  },

  /**
   * Reserve (or edit) `quantity` units of an asset model on a booking.
   * `quantity` is the ABSOLUTE reserved total, not a delta — the server upserts
   * to it. DRAFT/RESERVED only; availability + ownership enforced server-side.
   */
  upsertModelRequest: (
    orgId: string,
    bookingId: string,
    assetModelId: string,
    quantity: number
  ) =>
    apiFetch<ModelRequestMutationResponse>(
      mobilePaths.bookingModelRequests(bookingId, orgId),
      {
        method: "POST",
        body: JSON.stringify({ assetModelId, quantity }),
      }
    ),

  /**
   * Cancel a model-level reservation on a booking. Idempotent; blocked
   * server-side if units have already been assigned (edit the quantity down
   * instead). DRAFT/RESERVED only.
   */
  removeModelRequest: (
    orgId: string,
    bookingId: string,
    assetModelId: string
  ) =>
    apiFetch<ModelRequestMutationResponse>(
      mobilePaths.bookingModelRequests(bookingId, orgId),
      {
        method: "DELETE",
        body: JSON.stringify({ assetModelId }),
      }
    ),
};
