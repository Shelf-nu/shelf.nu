/**
 * Out-of-Service Guard for Booking Starts
 *
 * Nothing new may start on an out-of-service asset: it cannot be added to a
 * booking, reserved or checked out, and a kit holding one is refused whole.
 * Every booking path that starts something calls
 * {@link assertBookingStartIsInService} with the assets and kits that would
 * start, so the two refusals are always asked in the same order: the kit
 * sentence first (it names the kit and the member), then the asset sentence.
 *
 * Paths that end or maintain a running booking (check-in, cancel, archive,
 * delete, remove items, revert to draft, extend) never call it: whatever is
 * already running on an out-of-service asset can still end.
 *
 * Inside a transaction the check goes through
 * {@link lockAndAssertBookingStartIsInService}, which first locks every row
 * the check reads. Called on its own, the check is a read through `db`: a
 * preflight before any write, asked again under the locks later.
 *
 * A leaf module: it imports no booking service, so the service, the bulk
 * module and the routes can all use it, and a suite whose database fake
 * ignores `where` can stub it in one place.
 *
 * @see {@link file://./../../utils/org-validation.server.ts} assertAssetsAreInService
 * @see {@link file://./kit-holds.server.ts} assertKitsHaveNoOutOfServiceAssets
 * @see {@link file://./../api/mobile-out-of-service.server.ts} the mobile envelope
 */
import type { Prisma } from "@prisma/client";
import type { OutOfServiceFix, OutOfServiceRefusedAction } from "@shelf/labels";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { db } from "~/database/db.server";
import { lockAssetsForArchiveGuard } from "~/modules/asset/archive-lock.server";
import type { OrgValidationTxClient } from "~/utils/org-validation.server";
import { assertAssetsAreInService } from "~/utils/org-validation.server";
import {
  assertKitsHaveNoOutOfServiceAssets,
  findKitMemberAssetIds,
  lockKitsForHolderCheck,
} from "./kit-holds.server";

/** The models the guard reads: kits with their members, and assets. */
export type BookingStartGuardClient = Pick<ExtendedPrismaClient, "kit"> &
  OrgValidationTxClient;

/** What the locked guard reads and locks through: the guard's models, the kit members and the raw row locks. */
export type BookingStartLockClient = BookingStartGuardClient &
  Pick<ExtendedPrismaClient, "assetKit" | "$queryRaw">;

/** What a booking path starts: an add, a reservation or a check-out. */
export type BookingStartAction = Extract<
  OutOfServiceRefusedAction,
  "booking" | "reserve" | "checkout"
>;

/**
 * The slices of a booking that it has not sent out yet. Only these start
 * something at reserve or check-out: a slice that already went out began
 * before its asset left service, and may finish.
 */
export const SLICE_STILL_TO_GO_OUT = {
  checkedOutAt: null,
} satisfies Prisma.BookingAssetWhereInput;

/** An asset the guard refuses: out of service and not archived. */
export const OUT_OF_SERVICE_ASSET = {
  archivedAt: null,
  outOfServiceAt: { not: null },
} satisfies Prisma.AssetWhereInput;

/**
 * Refuses a booking start that involves an out-of-service asset, or a kit
 * with an out-of-service member.
 *
 * Kits are asked first, so a kit member is refused with its kit named
 * (`kitsWithOutOfServiceAssetsRefusal`) and never as a loose asset. Archived
 * assets and archived kit members are ignored: the archived guard owns those.
 *
 * Read-only, and it locks nothing. Inside a transaction, call
 * {@link lockAndAssertBookingStartIsInService} instead, which locks every row
 * this reads first.
 *
 * @param args.assetIds - Every asset that would start: standalone ones and
 *   the kits' members that are part of the request
 * @param args.kitIds - The kits that would start. Org-proven ids, not the
 *   request's own kit ids
 * @param args.organizationId - The caller's validated workspace
 * @param args.action - What is refused: "booking" (adding), "reserve" or
 *   "checkout"
 * @param args.fix - How the reader moves on for the asset sentence; see
 *   `assertAssetsAreInService`
 * @param args.actorUserId - The acting user, read only on refusal to word the
 *   way out for their role
 * @param args.bookingId - The booking that already holds the kits, when there
 *   is one. A member it has sent out does not block the rest of its kit
 * @param client - Pass the active `tx` when called inside a transaction
 * @throws {ShelfError} 400 with `additionalData.reason`
 *   (`OUT_OF_SERVICE_REFUSAL_REASON`)
 */
export async function assertBookingStartIsInService(
  {
    assetIds,
    kitIds = [],
    organizationId,
    action,
    fix,
    actorUserId,
    bookingId,
  }: {
    assetIds: string[];
    kitIds?: string[];
    organizationId: string;
    action: BookingStartAction;
    fix?: OutOfServiceFix;
    actorUserId?: string;
    bookingId?: string;
  },
  client: BookingStartGuardClient = db
): Promise<void> {
  await assertKitsHaveNoOutOfServiceAssets(client, {
    kitIds,
    organizationId,
    action,
    actorUserId,
    ignoreMembersSentOutOnBookingId: bookingId,
  });
  await assertAssetsAreInService(
    { assetIds, organizationId, action, fix, actorUserId },
    client
  );
}

/**
 * The rows a booking start's transaction goes on to write besides the ones the
 * guard reads, locked by {@link lockAndAssertBookingStartIsInService} in the
 * same pass so no lock is taken out of order later.
 */
export type BookingStartLocks = {
  /** Kits the transaction stamps or checks besides the guarded ones. */
  kitIds?: string[];
  /** Assets the transaction writes besides the guarded ones. */
  assetIds?: string[];
  /**
   * Takes the transaction's model row locks. Runs after the kit rows and
   * before the asset rows; a model the transaction locks later is locked
   * again for free.
   */
  lockModels?: () => Promise<void>;
};

/**
 * {@link assertBookingStartIsInService} inside a transaction: locks every row
 * the check reads, then asks it. Every booking path that adds to, reserves or
 * checks out a booking calls this inside its transaction, so the lock order
 * is decided here once:
 *
 * 1. kit rows (`lockKitsForHolderCheck`), the guarded kits and `locks.kitIds`;
 * 2. the model rows `locks.lockModels` takes;
 * 3. asset rows (`lockAssetsForArchiveGuard`): the guarded assets,
 *    `locks.assetIds`, and every current member of the locked kits, read
 *    under the kit lock.
 *
 * Kit, then model, then asset is the order the kit custody and membership
 * paths and taking an asset out of service (model, then asset) take, so none
 * of them can deadlock against a booking start. The kit guard judges a kit by
 * its current members, a member without a slice on the booking included, and
 * every one of them is locked here, so a take-out of any of them waits for
 * this transaction or commits before the check reads it.
 *
 * @param tx - The booking start's transaction, holding the booking row
 * @param args - What {@link assertBookingStartIsInService} judges
 * @param locks - The other rows the transaction writes, locked in the same pass
 * @throws {ShelfError} 400 as {@link assertBookingStartIsInService} does
 */
export async function lockAndAssertBookingStartIsInService(
  tx: BookingStartLockClient,
  args: Parameters<typeof assertBookingStartIsInService>[0],
  locks: BookingStartLocks = {}
): Promise<void> {
  const { organizationId } = args;
  const kitIds = [
    ...new Set([...(args.kitIds ?? []), ...(locks.kitIds ?? [])]),
  ];

  await lockKitsForHolderCheck(tx, { kitIds, organizationId });
  const memberAssetIds = await findKitMemberAssetIds(tx, {
    kitIds,
    organizationId,
  });
  await locks.lockModels?.();
  await lockAssetsForArchiveGuard(
    tx,
    [...args.assetIds, ...(locks.assetIds ?? []), ...memberAssetIds],
    organizationId
  );

  await assertBookingStartIsInService(args, tx);
}
