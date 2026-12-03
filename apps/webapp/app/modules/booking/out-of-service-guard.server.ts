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
import type { OrgValidationTxClient } from "~/utils/org-validation.server";
import { assertAssetsAreInService } from "~/utils/org-validation.server";
import { assertKitsHaveNoOutOfServiceAssets } from "./kit-holds.server";

/** The models the guard reads: kits with their members, and assets. */
export type BookingStartGuardClient = Pick<ExtendedPrismaClient, "kit"> &
  OrgValidationTxClient;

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
 * Read-only. Inside a transaction, call it after `lockAssetsForArchiveGuard`
 * on `assetIds`: taking an asset out of service takes the same lock, so the
 * read here sees a take-out that committed first.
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
