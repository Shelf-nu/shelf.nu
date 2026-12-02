/**
 * Custody Release Messages
 *
 * The toast messages after releasing custody of assets in bulk, and of one kit
 * or several. Releasing custody never changes the out-of-service state, so a
 * released asset, or a kit member, that is out of service is not "available
 * again": the message says what is still true instead. When nothing released
 * is out of service, the message is the plain "available again" sentence.
 *
 * Pure: the routes read how many are out of service only after the release
 * has committed, and pass the counts in. The release services never read the
 * state (pinned by `test/routes-tests/out-of-service-custody-releases.test.ts`).
 *
 * @see {@link file://./../../routes/api+/assets.bulk-release-custody.ts} bulk assets
 * @see {@link file://./../../routes/_layout+/kits.$kitId.assets.release-custody.tsx} kit page
 * @see {@link file://./../../routes/api+/kits.bulk-actions.ts} bulk kits
 */
import { stillOutOfServiceSentence } from "~/modules/asset/out-of-service-messages";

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
  stillOutOfService: number;
}): string {
  if (stillOutOfService <= 0) return "These assets are available again.";
  return stillOutOfServiceSentence(stillOutOfService, released);
}

/**
 * The message after releasing one kit's custody.
 *
 * @param outOfServiceMembers - The kit's active members that are out of service
 * @returns The sentence
 */
export function kitReleasedMessage(outOfServiceMembers: number): string {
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
  outOfServiceMembersPerKit: number[];
}): string {
  const kitsWithOutOfService = outOfServiceMembersPerKit.length;
  if (kitsWithOutOfService === 0) return "These kits are available again.";
  if (released === 1) return kitReleasedMessage(outOfServiceMembersPerKit[0]);
  return kitsWithOutOfService === 1
    ? "1 of them still has an out-of-service asset."
    : `${kitsWithOutOfService} of them still have an out-of-service asset.`;
}
