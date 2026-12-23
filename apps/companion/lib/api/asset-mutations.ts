/**
 * Asset mutation API helpers.
 *
 * Thin wrappers around `apiFetch` / `apiUpload` for the create / update /
 * delete / image-upload endpoints, plus the supporting picker endpoints
 * (`categories`, `customFields`). All helpers return the structured
 * `{ data, error }` envelope from `apiFetch` — they never throw.
 *
 * @see {@link file://./client.ts} for the underlying transport and how
 *   `options.signal` is plumbed through for cancellation.
 * @see {@link file://./asset-mutations.test.ts} the out-of-service request
 *   and response contract
 */

import { apiFetch, apiUpload } from "./client";
import { mobilePaths } from "./paths";
import { cachedApiFetch, invalidateResponseCache } from "./cache";
import { takeOutOfServiceBody } from "../out-of-service";
import {
  reportProblemResult,
  sendReportWithDeadline,
  type ReportProblemResult,
} from "./problem-report-payload";
import type {
  CategoriesResponse,
  TagsResponse,
  CreateTagResponse,
  CreateAssetResponse,
  CustomFieldsResponse,
  CustomFieldValue,
  UpdateAssetPayload,
  UpdateAssetResponse,
  DeleteAssetResponse,
  ArchiveAssetResponse,
  ReinstateAssetResponse,
  OutOfServiceImpactResponse,
  TakeOutOfServiceResponse,
  PutBackInServiceResponse,
  UpdateImageResponse,
  AdjustQuantityResponse,
  ManagePlacementsResponse,
} from "./types";

export const assetMutationsApi = {
  /** Get categories for an organization (for asset creation picker) */
  categories: (orgId: string) =>
    cachedApiFetch<CategoriesResponse>(`/api/mobile/categories?orgId=${orgId}`),

  /** Get tags assignable to assets (for the create-asset tag picker) */
  tags: (orgId: string) =>
    cachedApiFetch<TagsResponse>(`/api/mobile/tags?orgId=${orgId}`),

  /**
   * Create a new tag inline from the tag picker (admins/owners only — the
   * server enforces `tag.create`; the picker hides the affordance via the
   * `canCreate` flag on {@link TagsResponse}). Invalidates the cached tag
   * list on success so the next picker load includes the new tag.
   *
   * @param orgId - the active organization
   * @param name - the tag name (server requires 3+ chars, web parity)
   */
  createTag: async (orgId: string, name: string) => {
    const result = await apiFetch<CreateTagResponse>(
      `/api/mobile/tags/create?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify({ name }),
        // why: not retried. Each call creates a tag, so a request that timed
        // out after the server had already written it would leave two.
        retry: false,
      }
    );
    if (!result.error) invalidateResponseCache("/api/mobile/tags");
    return result;
  },

  /**
   * Get the active custom field definitions for the org, optionally filtered
   * to those that apply to `categoryId`. Used by the create / edit screens
   * to render the right inputs (including required indicators) for the
   * currently selected category. Pass `categoryId = undefined` (or omit) to
   * get the fields that apply to assets with no category.
   *
   * @param signal Optional `AbortSignal`. When the caller's effect cleans up
   *   (e.g. the user changes the category before the previous request
   *   completes), aborting prevents a stale response from clobbering the
   *   newer one. Forwarded to `apiFetch` which already chains it onto its
   *   internal timeout controller.
   */
  customFields: (orgId: string, categoryId?: string, signal?: AbortSignal) => {
    const params = new URLSearchParams({ orgId });
    if (categoryId) params.set("categoryId", categoryId);
    return apiFetch<CustomFieldsResponse>(
      `/api/mobile/custom-fields?${params}`,
      { signal }
    );
  },

  /**
   * Create a new asset. Title is required; description / category / location
   * / valuation are optional. If the chosen category has any custom fields
   * with `required: true`, every required field MUST be present in the
   * `customFields` payload — otherwise the server returns 400 with the
   * missing field names. Mirrors the webapp create form contract.
   *
   * @param payload.qrId Optional QR ID to link to the newly created asset.
   *   Used when creating an asset from a scanned but unlinked QR code.
   */
  createAsset: (
    orgId: string,
    payload: {
      title: string;
      description?: string;
      categoryId?: string;
      locationId?: string;
      /** Tag ids to assign to the new asset. */
      tags?: string[];
      valuation?: number;
      customFields?: { id: string; value: CustomFieldValue }[];
      qrId?: string;
    }
  ) =>
    apiFetch<CreateAssetResponse>(`/api/mobile/asset/create?orgId=${orgId}`, {
      method: "POST",
      body: JSON.stringify(payload),
      // why: not retried. Each call records a new row, so a request that
      // timed out after the server had already written it would leave two.
      retry: false,
    }),

  /** Update an existing asset (partial update -- only provided fields change) */
  updateAsset: (orgId: string, payload: UpdateAssetPayload) =>
    apiFetch<UpdateAssetResponse>(`/api/mobile/asset/update?orgId=${orgId}`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  /**
   * Replace a QUANTITY_TRACKED asset's manual placement set (spread units
   * across locations at per-location quantities). Mobile twin of the web
   * "Manage placements" dialog — both call the same server service, which
   * owns the invariants (sum within the row-locked total, one row per
   * location, org scoping) and leaves kit-driven rows untouched. An empty
   * array unplaces the asset. Idempotent (a retry re-submits the same full
   * set), so the default timeout retry stays on.
   */
  managePlacements: async (
    orgId: string,
    assetId: string,
    placements: { locationId: string; quantity: number }[]
  ) => {
    const result = await apiFetch<ManagePlacementsResponse>(
      `/api/mobile/asset/manage-placements?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify({ assetId, placements }),
      }
    );
    if (!result.error) invalidateResponseCache("/api/mobile/locations");
    return result;
  },

  /**
   * Delete an asset. `confirmation` is the title the user typed in the delete
   * sheet; the server checks it once every supported build sends it (#3175).
   */
  deleteAsset: (orgId: string, assetId: string, confirmation: string) =>
    apiFetch<DeleteAssetResponse>(`/api/mobile/asset/delete?orgId=${orgId}`, {
      method: "POST",
      body: JSON.stringify({ assetId, confirmation }),
    }),

  /**
   * Archive an asset: it drops out of the default lists and can't be booked
   * or put in custody until reinstated. Admins and owners only
   * (`asset: archive`). Refused, with the server's message, for an asset that
   * is quantity-tracked, in use, or in a reserved or checked-out booking. A
   * model-reservation shortfall comes back as `errorDetails.reason ===
   * "model_shortfall"`; resend with `confirmModelShortfall` to archive anyway.
   * Not retried: a retry after a slow success would read "already archived".
   */
  archiveAsset: (
    orgId: string,
    assetId: string,
    { confirmModelShortfall }: { confirmModelShortfall: boolean }
  ) =>
    apiFetch<ArchiveAssetResponse>(`/api/mobile/asset/archive?orgId=${orgId}`, {
      method: "POST",
      body: JSON.stringify({ assetId, confirmModelShortfall }),
      retry: false,
    }),

  /**
   * Reinstate an archived asset: it becomes active, bookable and changeable
   * again. Admins and owners only (`asset: archive`). The server refuses an
   * asset whose kit is in custody or checked out. Not retried: a retry after
   * a slow success would read "not archived" and report a failure.
   */
  reinstateAsset: (orgId: string, assetId: string) =>
    apiFetch<ReinstateAssetResponse>(
      `/api/mobile/asset/reinstate?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify({ assetId }),
        retry: false,
      }
    ),

  /**
   * How many upcoming or ongoing bookings hold the asset, for the take-out
   * sheet. Owners, admins and managers only (`asset: out-of-service`). A
   * read, so the default retry stays on.
   */
  outOfServiceImpact: (orgId: string, assetId: string) =>
    apiFetch<OutOfServiceImpactResponse>(
      `/api/mobile/asset/out-of-service?${new URLSearchParams({
        orgId,
        assetId,
      })}`
    ),

  /**
   * Take an individual asset out of service with a reason and an optional
   * expected-back date (`YYYY-MM-DD`). Owners, admins and managers only
   * (`asset: out-of-service`). The server refuses an archived or
   * quantity-tracked asset (400) and one already out of service (409), with
   * a sentence the caller shows. Not retried: a retry after a slow success
   * would read "already out of service" and report a failure.
   */
  takeOutOfService: (
    orgId: string,
    args: { assetId: string; reason: string; until: string | null }
  ) =>
    apiFetch<TakeOutOfServiceResponse>(
      `/api/mobile/asset/out-of-service?${new URLSearchParams({ orgId })}`,
      {
        method: "POST",
        body: JSON.stringify(takeOutOfServiceBody(args)),
        retry: false,
      }
    ),

  /**
   * Put an out-of-service asset back in service. Same grant as taking it
   * out. The server refuses an archived asset (400) and one already in
   * service (409). Not retried, for the same reason as `takeOutOfService`.
   */
  putBackInService: (orgId: string, assetId: string) =>
    apiFetch<PutBackInServiceResponse>(
      `/api/mobile/asset/back-in-service?${new URLSearchParams({ orgId })}`,
      {
        method: "POST",
        body: JSON.stringify({ assetId }),
        retry: false,
      }
    ),

  /**
   * Report a problem with an asset ("Report an issue"): the server saves it in
   * the asset's history and emails the workspace's problem-report audience.
   * Any member holding `problemReport: create`; the server refuses a Personal
   * workspace, an archived asset and a member over the hourly cap.
   *
   * An answer the app cannot read comes back as an error, never as a saved
   * report (see `reportProblemResult`).
   *
   * @param orgId - The active organization
   * @param assetId - The asset the report is about
   * @param content - The text as typed; the server trims and validates it
   */
  reportProblem: async (
    orgId: string,
    assetId: string,
    content: string
  ): Promise<ReportProblemResult> =>
    reportProblemResult(
      // why: a bounded wait, session check included, so the sheet always
      // leaves its sending state; past it the send reads as unconfirmed and
      // the request is aborted, so it cannot post after the sheet gave up.
      await sendReportWithDeadline(
        (options) =>
          apiFetch<unknown>(
            `/api/mobile/asset/report-problem?orgId=${orgId}`,
            options
          ),
        assetId,
        content
      )
    ),

  /**
   * Adjust total stock of a QUANTITY_TRACKED asset (restock / remove /
   * correction). Mobile twin of the web's /api/assets/adjust-quantity —
   * the server validates the type gate, org scope and the row-locked
   * negative-stock check, writes the ConsumptionLog row, and fires the
   * low-stock alert when the threshold is crossed.
   */
  adjustQuantity: (
    orgId: string,
    assetId: string,
    args: {
      quantity: number;
      direction: "add" | "subtract";
      category: "RESTOCK" | "ADJUSTMENT" | "LOSS";
      note?: string;
    }
  ) =>
    apiFetch<AdjustQuantityResponse>(
      `/api/mobile/asset/adjust-quantity?orgId=${orgId}`,
      {
        method: "POST",
        body: JSON.stringify({ assetId, ...args }),
        // why: non-idempotent — a timed-out-but-landed request must not be
        // auto-retried, or the adjustment double-applies.
        retry: false,
      }
    ),

  /** Update asset image (multipart upload) */
  updateImage: (
    orgId: string,
    assetId: string,
    imageUri: string,
    mimeType: string = "image/jpeg"
  ) => {
    const formData = new FormData();
    // React Native FormData accepts objects with uri/type/name for file uploads
    formData.append("mainImage", {
      uri: imageUri,
      type: mimeType,
      name: `photo.${mimeType === "image/png" ? "png" : "jpg"}`,
    } as any);

    return apiUpload<UpdateImageResponse>(
      mobilePaths.assetImage(assetId, orgId),
      formData
    );
  },
};
