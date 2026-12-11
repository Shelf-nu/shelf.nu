/**
 * Release Wording Lookup
 *
 * The custody release routes read the out-of-service state after the release
 * has committed, only to word the success toast. That read must never turn a
 * committed release into an error response: this runs it, and when it fails,
 * logs the failure and answers "unknown", which the messages in
 * `release-messages.ts` word neutrally.
 *
 * @see {@link file://./release-messages.ts} the toast messages
 * @see {@link file://./../../routes/_layout+/assets.$assetId.overview.release-custody.tsx} asset page
 * @see {@link file://./../../routes/api+/assets.bulk-release-custody.ts} bulk assets
 * @see {@link file://./../../routes/_layout+/kits.$kitId.assets.release-custody.tsx} kit page
 * @see {@link file://./../../routes/api+/kits.bulk-actions.ts} bulk kits
 */
import type { AdditionalData } from "~/utils/error";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import type { OrUnknown } from "./release-messages";

/**
 * Runs a read a release toast can do without. Call it only after the release
 * has committed.
 *
 * @param lookup - Starts the read; a throw before it returns a promise is
 *   caught too
 * @param additionalData - Ids for the log entry
 * @returns The read's answer, or "unknown" when it failed (logged)
 */
export async function lookUpReleaseWording<T>(
  lookup: () => Promise<T>,
  additionalData: AdditionalData
): Promise<OrUnknown<T>> {
  try {
    return await lookup();
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message:
          "Failed to read the out-of-service state for a custody release message",
        additionalData,
        label: "Custody",
      })
    );
    return "unknown";
  }
}
