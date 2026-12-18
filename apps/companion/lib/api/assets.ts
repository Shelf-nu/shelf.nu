import { apiFetch } from "./client";
import { isUnroutableSegment, mobilePaths } from "./paths";
import { cachedApiFetch } from "./cache";
import { scanContextHeaders, type ScanContext } from "../scan-context";
import type {
  AssetsResponse,
  AssetDetail,
  AssetNote,
  QrResponse,
  QrMutationResponse,
  AddBarcodeResponse,
  AddBarcodeTarget,
  BarcodeSymbology,
  BarcodeResponse,
  TeamMembersResponse,
  LocationsResponse,
  AssetBookingsResponse,
} from "./types";

export const assetsApi = {
  /** Get paginated assets for an organization */
  assets: (
    orgId: string,
    params?: {
      search?: string;
      page?: number;
      perPage?: number;
      myCustody?: boolean;
      status?: string;
    },
    /**
     * Lets a screen abandon this request when a newer search, filter or page
     * supersedes it. Without one, whichever answer lands last wins the list.
     *
     * @see {@link file://./../latest-request.ts}
     */
    options?: { signal?: AbortSignal }
  ) => {
    const searchParams = new URLSearchParams({ orgId });
    if (params?.search) searchParams.set("search", params.search);
    if (params?.page) searchParams.set("page", String(params.page));
    if (params?.perPage) searchParams.set("perPage", String(params.perPage));
    if (params?.myCustody) searchParams.set("myCustody", "true");
    if (params?.status) searchParams.set("status", params.status);
    return apiFetch<AssetsResponse>(`/api/mobile/assets?${searchParams}`, {
      signal: options?.signal,
    });
  },

  /**
   * Get full details for a single asset. The mobile asset-detail route
   * requires `orgId` to scope the lookup to the caller's workspace —
   * passing it as a query param is the standard pattern across the mobile
   * API (matches `assets`, `barcode`, `teamMembers`, etc.).
   *
   * @param assetId - Identifier of the asset to fetch.
   * @param orgId - Caller's current workspace id. Required by the server;
   *   client callers should not invoke this when the value isn't available.
   * @returns `{ asset }` on success or `{ error }` on failure (per
   *   `apiFetch`'s envelope).
   */
  asset: (assetId: string, orgId: string) =>
    apiFetch<{ asset: AssetDetail }>(mobilePaths.asset(assetId, orgId)),

  /**
   * Resolve a scanned code to an asset or kit, **recording** scan provenance
   * (who + when) for the resolve, mirroring the web's public QR route.
   *
   * Handles both a Shelf QR id and a SAM / sequential id (e.g. `SAM-0001`).
   * A QR id self-identifies its org, but a SAM id is unique only within a
   * workspace, so callers pass `orgId` to scope SAM resolution (the server
   * ignores it on the QR path).
   *
   * Recording is an endpoint property here, NOT a flag: use this for scans
   * (the scanner tab, and https QR links the OS delivers, which count as a
   * scan like opening the web QR page). To resolve a code WITHOUT
   * recording (e.g. the audit scanner), use {@link getScannedItem} instead.
   *
   * Wire contract for coordinates (matches the route's Zod schema): optional
   * `X-Scan-Latitude` / `X-Scan-Longitude` headers, decimal degrees, both or
   * neither (lat -90..90, lng -180..180). They are best-effort provenance: the
   * server silently ignores invalid values and a resolve NEVER fails because
   * of them, mirroring the web flow's non-fatal geolocation post.
   *
   * @param codeId - The scanned QR id or normalized SAM id.
   * @param orgId - Caller's current workspace id; required for SAM lookups.
   * @param coordinates - Optional GPS position captured at scan time (see
   *   `lib/scan-location.ts`); attached to the recorded scan server-side.
   */
  qr: (
    codeId: string,
    orgId?: string,
    coordinates?: { latitude: number; longitude: number } | null
  ) => {
    // Coordinates ride as HEADERS, never query params: URLs are captured by
    // access logs and Sentry request breadcrumbs, and precise user GPS must
    // stay out of every URL-shaped capture surface.
    return apiFetch<QrResponse>(mobilePaths.qr(codeId, orgId), {
      // why: this resolve RECORDS a scan server-side: a timed-out-but-
      // landed request must not be auto-retried, or the same physical
      // scan is recorded twice (same rule as the quantity mutations).
      retry: false,
      ...(coordinates
        ? {
            headers: {
              "X-Scan-Latitude": String(coordinates.latitude),
              "X-Scan-Longitude": String(coordinates.longitude),
            },
          }
        : {}),
    });
  },

  /**
   * Resolve a scanned code to an asset or kit **without recording** a scan,
   * mirroring the web's non-recording `get-scanned-item` resolve.
   *
   * Same resolution contract as {@link qr} (QR id or SAM id, `orgId` scopes
   * SAM), but it never writes scan provenance. Use this where a resolve is an
   * internal identify step rather than a real field scan, e.g. the audit
   * scanner, which records its own `AuditScan` and must not add an ad-hoc scan
   * to the asset's "last scanned" history.
   *
   * @param codeId - The scanned QR id or normalized SAM id.
   * @param orgId - Caller's current workspace id; required for SAM lookups.
   */
  getScannedItem: (codeId: string, orgId?: string) =>
    apiFetch<QrResponse>(mobilePaths.scannedItem(codeId, orgId)),

  /**
   * Claim an unclaimed QR code into the caller's CURRENT organization
   * (`POST /api/mobile/qr/claim`), the mobile twin of the web claim route.
   * The server claims into the org resolved from `orgId` only; mobile
   * deliberately offers no org picker (web does).
   *
   * The server gates on `qr:update`: admins and owners, and managers when the
   * workspace switches on `managersCanEditAssets`. A 403 also covers the
   * already-claimed race. That 403 carries the server's own guard message
   * (for example "already belongs to an organization"); branch on the status,
   * never on the message text.
   *
   * @param orgId - Caller's current workspace id (the claim target).
   * @param qrId - The unclaimed QR id (echoed by the resolve error payload).
   * @returns `{ qr }` summary on success (assetId/kitId null) or `{ error }`.
   */
  claimQr: (orgId: string, qrId: string) =>
    apiFetch<QrMutationResponse>(`/api/mobile/qr/claim?orgId=${orgId}`, {
      method: "POST",
      body: JSON.stringify({ qrId }),
      // why: not retried — a timed-out-but-landed claim would 403 on the
      // retry ("already claimed"), turning a success into a scary error.
      // The caller's re-resolve fallback recovers the landed case instead.
      retry: false,
    }),

  /**
   * Link a QR code to an existing asset (`POST /api/mobile/qr/link-asset`).
   * Replaces the asset's current QR codes (web parity — the web confirm dialog
   * carries the same warning), so the picker's confirm step must warn about
   * that.
   *
   * The code does NOT need to be claimed first: the route delegates to
   * `relinkAssetQrCode`, which claims an UNCLAIMED code into the caller's org
   * inline as part of the link. There is consequently no
   * `errorDetails.reason === "unclaimed"` response from this endpoint any more
   * — do not write recovery paths against one.
   *
   * Needs `qr:update` (admins, owners, and Managers when the workspace
   * switch is on), the same gate as the web link flow.
   *
   * @param orgId - Caller's current workspace id (must own the QR, or the
   *   code must be unclaimed — it is then claimed into this org).
   * @param qrId - The QR id to link; claimed by this org, or unclaimed.
   * @param assetId - The asset (in the caller's org) to link the code to.
   * @returns `{ qr }` summary on success (assetId set) or `{ error }`.
   */
  linkQrToAsset: (orgId: string, qrId: string, assetId: string) =>
    apiFetch<QrMutationResponse>(`/api/mobile/qr/link-asset?orgId=${orgId}`, {
      method: "POST",
      body: JSON.stringify({ qrId, assetId }),
      // why: not retried. The 403-on-retry rationale no longer applies —
      // relinking the same {qrId, assetId} is idempotent, since the service
      // only rejects `qr.assetId && qr.assetId !== assetId`. But a retry can
      // still LOSE a concurrent race and 403, and it would write a second
      // "changed QR code" note; the caller's re-resolve fallback is the
      // honest recovery.
      retry: false,
    }),

  /**
   * Adds a barcode to an asset or kit.
   *
   * @param orgId - Caller's current workspace id.
   * @param target - The asset or kit (in the caller's org) to attach it to.
   * @param barcodeType - The stored symbology.
   * @param barcodeValue - The already normalized value.
   * @returns `{ barcode }` on success or `{ error, status }`; a 404 status
   *   means the server has no such route.
   */
  addBarcode: (
    orgId: string,
    target: AddBarcodeTarget,
    barcodeType: BarcodeSymbology,
    barcodeValue: string
  ) =>
    apiFetch<AddBarcodeResponse>(mobilePaths.addBarcode(orgId), {
      method: "POST",
      body: JSON.stringify({ barcodeType, barcodeValue, ...target }),
      // why: not retried. A retry after a lost response would hit the
      // duplicate-value check and report an error for a code that was added.
      retry: false,
    }),

  /**
   * Resolve a barcode (additional code) to an asset. The server records the
   * lookup as a scan.
   *
   * @param value - The scanned barcode value.
   * @param orgId - Caller's current workspace id.
   * @param context - `"audit"` from the audit scanner, so the scan is recorded
   *   as an audit scan with no Activity note (see `lib/scan-context.ts`); omit
   *   from the normal scanner.
   */
  barcode: async (value: string, orgId: string, context?: ScanContext) => {
    // A barcode can be any text, so no placeholder segment is safe for one
    // that cannot be sent (`.`, `..`, empty): it is answered as not found
    // without a request, the same answer the server gives.
    if (isUnroutableSegment(value)) {
      return {
        data: null,
        error: "This barcode was not found in your workspace.",
        status: 404,
      };
    }
    return apiFetch<BarcodeResponse>(mobilePaths.barcode(value, orgId), {
      headers: scanContextHeaders(context),
    });
  },

  /** Get team members for an organization (for custody picker) */
  teamMembers: (
    orgId: string,
    search?: string,
    params?: { page?: number; perPage?: number }
  ) => {
    const searchParams = new URLSearchParams({ orgId });
    if (search) searchParams.set("search", search);
    if (params?.page) searchParams.set("page", String(params.page));
    if (params?.perPage) searchParams.set("perPage", String(params.perPage));
    const path = `/api/mobile/team-members?${searchParams}`;
    // Only cache non-search requests (full list)
    return search
      ? apiFetch<TeamMembersResponse>(path)
      : cachedApiFetch<TeamMembersResponse>(path);
  },

  /** Get locations for an organization (for location picker) */
  locations: (
    orgId: string,
    search?: string,
    params?: { page?: number; perPage?: number }
  ) => {
    const searchParams = new URLSearchParams({ orgId });
    if (search) searchParams.set("search", search);
    if (params?.page) searchParams.set("page", String(params.page));
    if (params?.perPage) searchParams.set("perPage", String(params.perPage));
    const path = `/api/mobile/locations?${searchParams}`;
    // Only cache non-search requests (full list)
    return search
      ? apiFetch<LocationsResponse>(path)
      : cachedApiFetch<LocationsResponse>(path);
  },

  /**
   * Post a user-authored comment note to an asset's activity log. The
   * mobile add-note route requires `orgId` to scope the action to the
   * caller's workspace — passing it as a query param matches the rest of
   * the org-scoped mobile API surface (`asset`, `assets`, `barcode`,
   * etc.).
   *
   * @param assetId - Identifier of the asset to attach the note to.
   * @param content - Trimmed note body. Caller should validate non-empty
   *   before invoking; the server will reject empty content but the
   *   round-trip is wasteful.
   * @param orgId - Caller's current workspace id. Required by the server;
   *   client callers should not invoke this when the value isn't available
   *   (the asset-detail screen disables the Post button until it is).
   * @returns `{ note }` on success or `{ error }` on failure (per
   *   `apiFetch`'s envelope).
   */
  addNote: (assetId: string, content: string, orgId: string) =>
    apiFetch<{ note: AssetNote }>(`/api/mobile/asset/add-note?orgId=${orgId}`, {
      method: "POST",
      body: JSON.stringify({ assetId, content }),
      // why: not retried. Each call records a new row, so a request that
      // timed out after the server had already written it would leave two.
      retry: false,
    }),

  /**
   * Bookings this asset appears in, past and upcoming, as the web asset page's
   * Bookings tab lists them.
   *
   * @param assetId - The asset
   * @param orgId - The active workspace
   * @param params.page - Page number (default 1)
   * @param params.perPage - Rows per page (default 20, max 50)
   * @param params.signal - Abandons the request when a newer one replaces it
   */
  assetBookings: (
    assetId: string,
    orgId: string,
    params: { page?: number; perPage?: number; signal?: AbortSignal } = {}
  ) => {
    return apiFetch<AssetBookingsResponse>(
      mobilePaths.assetBookings(assetId, orgId, params),
      { signal: params.signal }
    );
  },
};
