/**
 * Custody Release Messages
 *
 * The toast messages after releasing custody of one asset or several, and of
 * one kit or several. Releasing custody never changes the out-of-service state, so a
 * released asset, or a kit member, that is out of service is not "available
 * again": the message says what is still true instead. When nothing released
 * is out of service, the message is the plain "available again" sentence.
 *
 * Pure: the routes read how many are out of service only after the release
 * has committed, and pass the counts in. The release services never read the
 * state (pinned by `test/routes-tests/out-of-service-custody-releases.test.ts`).
 * When that read fails, the route passes "unknown" and the message says only
 * that custody was released: it claims neither availability nor a count.
 *
 * @see {@link file://./release-wording-lookup.server.ts} the read that answers "unknown"
 * @see {@link file://./../../routes/_layout+/assets.$assetId.overview.release-custody.tsx} asset page
 * @see {@link file://./../../routes/api+/assets.bulk-release-custody.ts} bulk assets
 * @see {@link file://./../../routes/_layout+/kits.$kitId.assets.release-custody.tsx} kit page
 * @see {@link file://./../../routes/api+/kits.bulk-actions.ts} bulk kits
 */
import { stillOutOfServiceSentence } from "~/modules/asset/out-of-service-messages";

/** A fact a release toast reads after the commit, or "unknown" when the read failed. */
export type OrUnknown<T> = T | "unknown";

/**
 * The message after releasing one asset's custody from its page.
 *
 * @param outOfService - Whether the released asset is out of service
 * @returns The sentence
 */
export function assetReleasedMessage(outOfService: OrUnknown<boolean>): string {
  if (outOfService === "unknown") return "Custody was released.";
  if (!outOfService) return "This asset is available again.";
  return stillOutOfServiceSentence(1, 1);
}

/**
 * The message after a bulk custody release of assets.
 *
 * @param args.released - Assets whose custody was released
 * @param args.stillOutOfService - Released assets that are out of service
 * @returns The sentence, without the skipped quantity-tracked note
 */
export function assetsReleasedMessage({
  released,
  stillOutOfService,
}: {
  released: number;
  stillOutOfService: OrUnknown<number>;
}): string {
  if (stillOutOfService === "unknown") return "Custody was released.";
  if (stillOutOfService <= 0) return "These assets are available again.";
  return stillOutOfServiceSentence(stillOutOfService, released);
}

/**
 * The message after releasing one kit's custody.
 *
 * @param outOfServiceMembers - The kit's active members that are out of service
 * @returns The sentence
 */
export function kitReleasedMessage(
  outOfServiceMembers: OrUnknown<number>
): string {
  if (outOfServiceMembers === "unknown") return "Kit custody was released.";
  if (outOfServiceMembers <= 0) return "This kit is available again.";
  return outOfServiceMembers === 1
    ? "It still has an out-of-service asset."
    : `It still has ${outOfServiceMembers} out-of-service assets.`;
}

/**
 * The message after a bulk release of kit custody. A single released kit
 * with an out-of-service member reads as on its own kit page.
 *
 * @param args.released - Kits whose custody was released
 * @param args.outOfServiceMembersPerKit - For each released kit that has any,
 *   how many of its active members are out of service
 * @returns The sentence
 */
export function kitsReleasedMessage({
  released,
  outOfServiceMembersPerKit,
}: {
  released: number;
  outOfServiceMembersPerKit: OrUnknown<number[]>;
}): string {
  if (outOfServiceMembersPerKit === "unknown") {
    return "Kit custody was released.";
  }
  const kitsWithOutOfService = outOfServiceMembersPerKit.length;
  if (kitsWithOutOfService === 0) return "These kits are available again.";
  if (released === 1) return kitReleasedMessage(outOfServiceMembersPerKit[0]);
  return kitsWithOutOfService === 1
    ? "1 of them still has an out-of-service asset."
    : `${kitsWithOutOfService} of them still have an out-of-service asset.`;
}
