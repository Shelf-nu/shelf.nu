/**
 * The mobile API's error envelope, read into a typed shape.
 *
 * Every mobile route answers a refusal with `{ error: { message, … } }`. This
 * module turns a parsed response body into {@link ApiErrorDetails}, keeping
 * only the fields the app branches on and only when they have the right type.
 * Pure (no React Native, Expo or `@/` imports), so its test runs under Node.
 *
 * @see ./client.ts apiFetch, the one caller
 * @see ./error-details.test.ts
 */

/**
 * Structured error payload from the mobile API's `{ error: { … } }` envelope.
 * `message` mirrors the flat `error` string consumers already display.
 * `reason` is an additive machine-readable discriminator some endpoints emit.
 * Branch on `reason`, never on `message` text: messages are human copy and can
 * change, the reason field is the wire contract. Today it is one of:
 *
 * - `"unclaimed"` on the QR RESOLVE routes (the link route claims unclaimed
 *   codes inline and does not emit it), with `qrId` echoing the scanned code.
 * - `"archived"` on the scan-list routes (bulk custody, bulk location, scan to
 *   a booking), with `archivedAssetIds`: the requested assets refused because
 *   they are archived, so the app can mark exactly those rows.
 * - `"workspace_inactive"` on the scan lookups (qr, get-scanned-item,
 *   barcode), with the 403 for a code whose workspace is inactive, so the
 *   scanner can title it "Workspace Inactive".
 * - `"out-of-service"` on every route that starts custody or a booking
 *   action, with `outOfServiceAssetIds` (the refused assets, a refused kit's
 *   members too) and, when kits were refused, `outOfServiceKitIds`, so the
 *   app can mark exactly those rows.
 * - `"model_shortfall"` on `asset/archive`, when archiving would leave a model
 *   reservation short: the app asks, then resends as confirmed.
 */
export type ApiErrorDetails = {
  message: string;
  reason?: string;
  qrId?: string;
  archivedAssetIds?: string[];
  outOfServiceAssetIds?: string[];
  outOfServiceKitIds?: string[];
};

/**
 * Keeps the strings of an id list, or nothing when the field is not a list.
 *
 * @param value - The raw field from the envelope
 * @returns The string ids, or undefined when `value` is not an array
 */
function stringIds(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string")
    : undefined;
}

/**
 * Extracts the structured error payload from a parsed non-OK response body.
 *
 * @param json - The parsed response body (unknown: may be an HTML error page
 *   coerced to null, an empty body, or a proxy's own JSON).
 * @returns The typed error payload, or `null` when the body doesn't match the
 *   mobile API's `{ error: { message } }` envelope.
 */
export function extractErrorDetails(json: unknown): ApiErrorDetails | null {
  if (typeof json !== "object" || json === null) return null;
  const err = (json as { error?: unknown }).error;
  if (typeof err !== "object" || err === null) return null;
  const fields = err as {
    message?: unknown;
    reason?: unknown;
    qrId?: unknown;
    archivedAssetIds?: unknown;
    outOfServiceAssetIds?: unknown;
    outOfServiceKitIds?: unknown;
  };
  const { message, reason, qrId } = fields;
  if (typeof message !== "string") return null;
  const archivedAssetIds = stringIds(fields.archivedAssetIds);
  const outOfServiceAssetIds = stringIds(fields.outOfServiceAssetIds);
  const outOfServiceKitIds = stringIds(fields.outOfServiceKitIds);
  return {
    message,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(typeof qrId === "string" ? { qrId } : {}),
    ...(archivedAssetIds ? { archivedAssetIds } : {}),
    ...(outOfServiceAssetIds ? { outOfServiceAssetIds } : {}),
    ...(outOfServiceKitIds ? { outOfServiceKitIds } : {}),
  };
}
