/**
 * Out-of-Service Refusals on the Mobile API
 *
 * Nothing new may start on an out-of-service asset or on a kit holding one.
 * The services refuse with `assertAssetsAreInService` and
 * `assertKitsHaveNoOutOfServiceAssets`, whose 400 carries the machine-readable
 * marker `reason: "out-of-service"` and the refused ids in `additionalData`.
 * A service that catches and re-throws keeps that error as the `cause` but
 * replaces `additionalData`, so a mobile route reads the refusal from the
 * cause chain with {@link mobileOutOfServiceRefusalFrom} and answers:
 *
 * ```json
 * HTTP 400
 * { "error": { "message": "…", "reason": "out-of-service", "outOfServiceAssetIds": ["…"] } }
 * ```
 *
 * plus `outOfServiceKitIds` when kits were refused. `message` is the guard's
 * own sentence, so an app build that does not know `reason` shows it as it
 * shows every other `{ error: { message } }`. `reason` is never `"archived"`:
 * the companion's archived handling must not pick it up.
 *
 * @see {@link file://./../../utils/org-validation.server.ts} assertAssetsAreInService
 * @see {@link file://./../booking/kit-holds.server.ts} assertKitsHaveNoOutOfServiceAssets
 * @see {@link file://./mobile-archived.server.ts} the archived counterpart
 */

import { OUT_OF_SERVICE_REFUSAL_REASON } from "@shelf/labels";
import { isLikeShelfError } from "~/utils/error";

/** HTTP status a mobile route answers an out-of-service refusal with. */
export const MOBILE_OUT_OF_SERVICE_STATUS = 400;

/** The `error` body a mobile route returns for an out-of-service refusal. */
export type MobileOutOfServiceRefusal = {
  message: string;
  reason: typeof OUT_OF_SERVICE_REFUSAL_REASON;
  /** The out-of-service assets, in request order; a refused kit's members too. */
  outOfServiceAssetIds: string[];
  /** The refused kits, in request order, when the refusal is about kits. */
  outOfServiceKitIds?: string[];
};

/** How deep the cause chain is followed: services wrap a refusal once or twice. */
const MAX_CAUSE_DEPTH = 10;

/**
 * Reads a string array from `additionalData`, or `[]` when absent.
 *
 * @param value - The raw `additionalData` field
 */
function stringIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string")
    : [];
}

/**
 * The out-of-service refusal inside a thrown error, as the mobile `error` body.
 *
 * Follows the `cause` chain from `error` and answers for the first error that
 * carries `additionalData.reason === "out-of-service"`, with that error's own
 * message (the guard's sentence, not a wrapper's).
 *
 * @param error - What the route caught (before or after `makeShelfError`)
 * @returns The body for `{ error }` with HTTP {@link MOBILE_OUT_OF_SERVICE_STATUS},
 *   or `null` when the error is not an out-of-service refusal
 */
export function mobileOutOfServiceRefusalFrom(
  error: unknown
): MobileOutOfServiceRefusal | null {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (!isLikeShelfError(current)) return null;

    const data = current.additionalData;
    if (data?.reason === OUT_OF_SERVICE_REFUSAL_REASON) {
      const kitIds = stringIds(data.outOfServiceKitIds);
      return {
        message: current.message,
        reason: OUT_OF_SERVICE_REFUSAL_REASON,
        outOfServiceAssetIds: stringIds(data.outOfServiceAssetIds),
        ...(kitIds.length > 0 && { outOfServiceKitIds: kitIds }),
      };
    }
    current = current.cause;
  }
  return null;
}
