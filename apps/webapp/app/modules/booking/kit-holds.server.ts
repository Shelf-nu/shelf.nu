/**
 * Kit holders
 *
 * A kit is one physical unit with one holder at a time: a custodian, or a
 * booking that has it out, never both and never two of either
 * (`.claude/rules/custody-and-bookings-never-overlap.md`). These guards decide
 * it for every path that takes a hold: check-out (booking service) and custody
 * assign (single-kit route and `bulkAssignKitCustody`). Release reads the same
 * "still out on another live booking" answer, so taking a kit and handing it
 * back follow one rule.
 *
 * A leaf module on purpose: it imports no service, so the booking service, the
 * kit service and routes can all use it without importing each other.
 *
 * @see {@link file://./service.server.ts} check-out and release
 * @see {@link file://./../kit/service.server.ts} bulkAssignKitCustody
 */

import { AssetType, BookingStatus, KitStatus, Prisma } from "@prisma/client";
import type { OutOfServiceRefusedAction } from "@shelf/labels";
import {
  OUT_OF_SERVICE_REFUSAL_REASON,
  kitsWithOutOfServiceAssetsRefusal,
  kitsWithoutActiveAssetsRefusal,
} from "@shelf/labels";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { ShelfError } from "~/utils/error";
import { userCanPutAssetsBackInService } from "~/utils/org-validation.server";
import { resolveSliceKitIds } from "./slice-kit-attribution";

const label = "Booking";

/** The models the holder guards read, plus the raw lock. */
type KitHolderClient = Pick<
  ExtendedPrismaClient,
  "kit" | "assetKit" | "bookingAsset" | "custody" | "$queryRaw"
>;

/**
 * The kits, among `kitIds`, that another ONGOING or OVERDUE booking still has
 * out: one of its slices holding the kit carries `checkedOutAt` and no
 * `checkedInAt`.
 *
 * One answer for both directions. Check-out refuses a kit in this set (its
 * units are physically away), and release keeps one in it CHECKED_OUT, so
 * taking a kit and handing it back are judged by the same rule.
 *
 * @param client Pass the active `tx` when called inside a transaction.
 * @param args.excludeBookingIds The bookings acting on the kit, so their own
 *   slices cannot pin it.
 * @returns Kit ids held by another live booking.
 */
export async function getKitIdsHeldByOtherLiveBookings(
  client: Pick<ExtendedPrismaClient, "assetKit" | "bookingAsset">,
  {
    kitIds,
    organizationId,
    excludeBookingIds,
  }: {
    kitIds: string[];
    organizationId: string;
    excludeBookingIds: string[];
  }
): Promise<Set<string>> {
  if (kitIds.length === 0) return new Set();

  // `sourceKitId` names the kit directly; the `assetKitId` leg needs the pivot
  // ids to compare against, for slices written before that column existed.
  const membershipRows = await client.assetKit.findMany({
    where: { kitId: { in: kitIds }, organizationId },
    select: { id: true, kitId: true },
  });
  const kitIdByAssetKitId = new Map(
    membershipRows.map((row) => [row.id, row.kitId])
  );

  const slicesStillOut = await client.bookingAsset.findMany({
    where: {
      bookingId: { notIn: excludeBookingIds },
      booking: {
        status: { in: [BookingStatus.ONGOING, BookingStatus.OVERDUE] },
        organizationId,
      },
      // A live booking is not by itself evidence that it holds the kit; only
      // the slice's own markers say that. A partially returned
      // QUANTITY_TRACKED slice keeps a null `checkedInAt` and still counts,
      // which is correct: some of its units are still out.
      checkedOutAt: { not: null },
      checkedInAt: null,
      // The three shapes a slice can hold a kit through: the same three
      // `getKitIdsToAcquire` stamps one from. Drop the last leg and a kit whose
      // INDIVIDUAL member is out on a standalone slice reads as unheld, because
      // that slice carries no provenance by design.
      OR: [
        { sourceKitId: { in: kitIds } },
        { assetKitId: { in: [...kitIdByAssetKitId.keys()] } },
        {
          sourceKitId: null,
          assetKitId: null,
          asset: {
            type: AssetType.INDIVIDUAL,
            assetKits: { some: { kitId: { in: kitIds }, organizationId } },
          },
        },
      ],
    },
    select: {
      id: true,
      assetKitId: true,
      sourceKitId: true,
      asset: {
        select: { type: true, assetKits: { select: { kitId: true } } },
      },
    },
  });

  // Attributed by the shared pure resolver: one implementation of "which kit
  // does this slice hold" keeps acquire and release from drifting apart.
  // `kitIdByAssetKitId` covers every membership of the requested kits, which
  // is every `assetKitId` the read above can match.
  const kitIdsBySliceId = slicesStillOut.map((slice) =>
    resolveSliceKitIds(
      {
        assetKitId: slice.assetKitId,
        sourceKitId: slice.sourceKitId,
        // Defensive `?.` for fixtures and narrower selects, NOT because the
        // fallback is harmless here: a slice that fails to pin its kit makes
        // the kit MORE releasable, which is the direction this guard exists to
        // prevent. The `select` above always projects `asset`, so the fallback
        // is unreachable in production; keep it that way if this query is
        // edited.
        assetKits: slice.asset?.assetKits ?? [],
        assetType: slice.asset?.type,
      },
      kitIdByAssetKitId
    )
  );

  // Intersected with the kits actually being released: a standalone slice's
  // asset can belong to kits this exit knows nothing about, and those are not
  // ours to pin.
  const requestedKitIds = new Set(kitIds);
  const heldByAnotherBooking = new Set<string>();
  for (const sliceKitIds of kitIdsBySliceId) {
    for (const kitId of sliceKitIds) {
      if (requestedKitIds.has(kitId)) heldByAnotherBooking.add(kitId);
    }
  }

  return heldByAnotherBooking;
}

/**
 * Locks the kits' rows for the rest of the transaction, so the holder guards
 * below judge a kit nobody else can change underneath them.
 *
 * Without it the guards are plain reads under READ COMMITTED: two check-outs
 * of one kit by different bookings, or a check-out and a custody assign, can
 * each read the kit as free and both commit. A partial check-out may not write
 * the `Kit` row at all, so no write conflict would catch it either. Every path
 * that takes a hold on a kit goes through a guard here, so all of them queue
 * on the same rows. A membership change takes it too, before its asset row
 * locks, so the new members are judged against the kit's current custody.
 * Sorted by id so concurrent callers lock in one order.
 *
 * @param client Pass the active `tx`; the lock lasts until it commits.
 */
export async function lockKitsForHolderCheck(
  client: Pick<ExtendedPrismaClient, "$queryRaw">,
  { kitIds, organizationId }: { kitIds: string[]; organizationId: string }
): Promise<void> {
  const ids = [...new Set(kitIds)].sort();
  if (ids.length === 0) return;
  await client.$queryRaw`
    SELECT id FROM "Kit"
    WHERE id IN (${Prisma.join(ids)}) AND "organizationId" = ${organizationId}
    ORDER BY id
    FOR UPDATE
  `;
}

/**
 * The asset ids of every current member of the kits, archived members
 * included.
 *
 * Read after {@link lockKitsForHolderCheck} on the same kits, the answer holds
 * until the transaction ends: a membership change takes that lock, and a new
 * `AssetKit` row's foreign-key check waits on it. Lock these asset rows next
 * and every member a kit guard reads is locked, a member the booking or the
 * caller's own read never named included.
 *
 * @param client Pass the active `tx`, holding the kit rows.
 * @returns Unique asset ids, in no particular order.
 */
export async function findKitMemberAssetIds(
  client: Pick<ExtendedPrismaClient, "assetKit">,
  { kitIds, organizationId }: { kitIds: string[]; organizationId: string }
): Promise<string[]> {
  const ids = [...new Set(kitIds)];
  if (ids.length === 0) return [];
  const members = await client.assetKit.findMany({
    where: { kitId: { in: ids }, organizationId },
    select: { assetId: true },
  });
  return [...new Set(members.map((member) => member.assetId))];
}

/**
 * Refuses a check-out that would take a kit somebody else holds.
 *
 * A kit is one physical unit, so it has one holder at a time
 * (`.claude/rules/custody-and-bookings-never-overlap.md`):
 *  - a kit with a `KitCustody` row is with its custodian, whatever its members
 *    are. The asset-level guard cannot see this for a quantity-only kit,
 *    because a `QUANTITY_TRACKED` member's IN_CUSTODY only means some of its
 *    units are held;
 *  - a kit another ONGOING or OVERDUE booking still has out is physically away.
 *
 * Only check-out is gated. Adding a kit in custody to a booking, or reserving
 * it, is fine: the kit is expected back before the booking checks out.
 *
 * Pass the kits this check-out takes, resolved as the stamp resolves them
 * (`getKitIdsToAcquire*`), so a kit is refused exactly when it would be taken.
 *
 * @param client Pass the active `tx`: the kit rows stay locked until it
 *   commits, so the check holds for the write that follows.
 * @param args.bookingId The booking checking out, whose own slices never pin
 *   its kits.
 * @throws {ShelfError} 400 when any kit is in custody or out on another booking
 */
export async function assertKitsCheckoutable(
  client: KitHolderClient,
  {
    kitIds,
    bookingId,
    organizationId,
  }: {
    kitIds: string[];
    bookingId: string;
    organizationId: string;
  }
): Promise<void> {
  if (kitIds.length === 0) return;

  await lockKitsForHolderCheck(client, { kitIds, organizationId });

  const kitsInCustody = await client.kit.findMany({
    where: { id: { in: kitIds }, organizationId, custody: { isNot: null } },
    select: { id: true, name: true },
  });
  if (kitsInCustody.length > 0) {
    throw new ShelfError({
      cause: null,
      label,
      status: 400,
      title: "Kits in custody",
      message: `Cannot check out booking. Some kits are in custody: ${listNames(
        kitsInCustody
      )}. Release their custody first or remove them from the booking.`,
      additionalData: { bookingId, kitIds: kitsInCustody.map((k) => k.id) },
      shouldBeCaptured: false,
    });
  }

  const heldElsewhere = await getKitIdsHeldByOtherLiveBookings(client, {
    kitIds,
    organizationId,
    excludeBookingIds: [bookingId],
  });
  if (heldElsewhere.size > 0) {
    const kitsOut = await client.kit.findMany({
      where: { id: { in: [...heldElsewhere] }, organizationId },
      select: { id: true, name: true },
    });
    throw new ShelfError({
      cause: null,
      label,
      status: 400,
      title: "Kits checked out elsewhere",
      message: `Cannot check out booking. Some kits are still checked out on another booking: ${listNames(
        kitsOut
      )}. Check them in there first or remove them from this booking.`,
      additionalData: { bookingId, kitIds: [...heldElsewhere] },
      shouldBeCaptured: false,
    });
  }
}

/**
 * Refuses putting a kit in custody while a booking has it out, or while one
 * of its INDIVIDUAL members is already in someone's custody: the reverse of
 * {@link assertKitsCheckoutable}. A kit is one physical unit with one holder,
 * and an INDIVIDUAL asset holds at most one custody record.
 *
 * Reads both the kit's status and the booking slices, because `Kit.status`
 * alone can be stale in either direction. Members are judged by their custody
 * rows, not `Asset.status`, for the same reason. QUANTITY_TRACKED members
 * never block: the kit takes only their remaining units. Archived members are
 * left out of kit custody, so their custody does not block either.
 *
 * @param client Pass the active `tx`: the kit rows stay locked until it
 *   commits, so the check holds for the assign that follows.
 * @throws {ShelfError} 400 when any kit is checked out or out on a live
 *   booking, or holds an INDIVIDUAL member already in custody
 */
export async function assertKitsCustodyAssignable(
  client: KitHolderClient,
  { kitIds, organizationId }: { kitIds: string[]; organizationId: string }
): Promise<void> {
  if (kitIds.length === 0) return;

  await lockKitsForHolderCheck(client, { kitIds, organizationId });

  const heldByBooking = await getKitIdsHeldByOtherLiveBookings(client, {
    kitIds,
    organizationId,
    excludeBookingIds: [],
  });
  const kitsOut = await client.kit.findMany({
    where: {
      id: { in: kitIds },
      organizationId,
      OR: [
        { status: KitStatus.CHECKED_OUT },
        { id: { in: [...heldByBooking] } },
      ],
    },
    select: { id: true, name: true },
  });
  if (kitsOut.length > 0) {
    throw new ShelfError({
      cause: null,
      label: "Kit",
      status: 400,
      title: "Kits checked out",
      message: `Cannot assign custody. Some kits are checked out on a booking: ${listNames(
        kitsOut
      )}. Check them in first.`,
      additionalData: { kitIds: kitsOut.map((k) => k.id) },
      shouldBeCaptured: false,
    });
  }

  const heldMembers = await client.custody.findMany({
    where: {
      asset: {
        organizationId,
        type: AssetType.INDIVIDUAL,
        archivedAt: null,
        assetKits: { some: { kitId: { in: kitIds } } },
      },
    },
    select: { asset: { select: { id: true, title: true } } },
  });
  if (heldMembers.length > 0) {
    const assets = heldMembers.map((row) => row.asset);
    throw new ShelfError({
      cause: null,
      label: "Kit",
      status: 400,
      title: "Assets already in custody",
      message: `Cannot assign custody. Some assets in the kit are already in custody: ${listNames(
        assets.map((asset) => ({ name: asset.title }))
      )}. Release their custody first.`,
      additionalData: { assetIds: assets.map((asset) => asset.id) },
      shouldBeCaptured: false,
    });
  }
}

/**
 * Refuses kits that hold no active asset: only archived members, or none.
 *
 * Archived members are left out of kit custody and kit bookings (issue #382),
 * so such a kit would be held or booked while nothing in it is, and its
 * archived members could then never be reinstated ("kit in use"). One query:
 * a kit with no member whose asset is active.
 *
 * Read-only. Inside a transaction, call it after the members' archive lock
 * so an archive committing in between cannot empty the kit behind it.
 *
 * @param client Pass the active `tx` when called inside a transaction.
 * @param args.action What is being refused, for the message.
 * @throws {ShelfError} 400 naming each such kit, with
 *   `additionalData.kitIdsWithoutActiveAssets`.
 */
export async function assertKitsHaveActiveAssets(
  client: Pick<ExtendedPrismaClient, "kit">,
  {
    kitIds,
    organizationId,
    action,
  }: {
    kitIds: string[];
    organizationId: string;
    action: "custody" | "booking";
  }
): Promise<void> {
  if (kitIds.length === 0) return;

  const kitsWithoutActiveAssets = await client.kit.findMany({
    where: {
      id: { in: [...new Set(kitIds)] },
      organizationId,
      assetKits: { none: { asset: { archivedAt: null } } },
    },
    select: { id: true, name: true, _count: { select: { assetKits: true } } },
  });
  if (kitsWithoutActiveAssets.length === 0) return;

  throw new ShelfError({
    cause: null,
    label: "Kit",
    status: 400,
    title: "Kit has no active assets",
    message: kitsWithoutActiveAssetsRefusal({
      kits: kitsWithoutActiveAssets.map((kit) => ({
        name: kit.name,
        hasArchivedAssets: kit._count.assetKits > 0,
      })),
      action,
    }),
    additionalData: {
      kitIdsWithoutActiveAssets: kitsWithoutActiveAssets.map((kit) => kit.id),
    },
    shouldBeCaptured: false,
  });
}

/**
 * The kit members that hold their kit back from starting anything: out of
 * service and not archived. Archived members are left out, as kit custody and
 * kit bookings leave them out; one that is also out of service would
 * otherwise block the kit while invisible on it.
 *
 * @param sentOutOnBookingId A booking that holds the kits. A member that
 *   booking has already sent out (its slice there carries `checkedOutAt`)
 *   started before it went out of service, so it is left out too. Asked of
 *   the asset, not of one kit's slice, and that is exact: only individual
 *   assets go out of service, an individual asset belongs to one kit at a
 *   time, and a booking holds one slice of it.
 * @returns An `AssetKit` filter, for a kit's `assetKits` relation or for
 *   `assetKit` reads
 */
export function outOfServiceKitMemberWhere(sentOutOnBookingId?: string) {
  return {
    asset: {
      archivedAt: null,
      outOfServiceAt: { not: null },
      ...(sentOutOnBookingId && {
        bookingAssets: {
          none: {
            bookingId: sentOutOnBookingId,
            checkedOutAt: { not: null },
          },
        },
      }),
    },
  } satisfies Prisma.AssetKitWhereInput;
}

/**
 * The kits among `kitIds` that hold a member {@link outOfServiceKitMemberWhere}
 * matches, each with those members ordered by title.
 *
 * Members are read through the kit's current `AssetKit` memberships, so a
 * member is counted whether or not a booking holding the kit has a slice for
 * it. The one read behind {@link assertKitsHaveNoOutOfServiceAssets}, and
 * behind the booking page's flag and names, so the page and the refusal judge
 * a kit alike.
 *
 * @param client Pass the active `tx` when called inside a transaction.
 * @param args.kitIds Kit ids; deduplicated here.
 * @param args.organizationId The caller's validated workspace; kits outside
 *   it are ignored.
 * @param args.ignoreMembersSentOutOnBookingId See
 *   {@link outOfServiceKitMemberWhere}.
 * @returns The kits, in no particular order; empty when none qualifies.
 */
export async function findKitsWithOutOfServiceMembers(
  client: Pick<ExtendedPrismaClient, "kit">,
  {
    kitIds,
    organizationId,
    ignoreMembersSentOutOnBookingId,
  }: {
    kitIds: string[];
    organizationId: string;
    ignoreMembersSentOutOnBookingId?: string;
  }
) {
  if (kitIds.length === 0) return [];

  const outOfServiceMember = outOfServiceKitMemberWhere(
    ignoreMembersSentOutOnBookingId
  );
  return client.kit.findMany({
    where: {
      id: { in: [...new Set(kitIds)] },
      organizationId,
      assetKits: { some: outOfServiceMember },
    },
    select: {
      id: true,
      name: true,
      assetKits: {
        where: outOfServiceMember,
        select: { asset: { select: { id: true, title: true } } },
        orderBy: { asset: { title: "asc" } },
      },
    },
  });
}

/**
 * Refuses kits that hold an out-of-service member, naming each kit and its
 * out-of-service members (`kitsWithOutOfServiceAssetsRefusal` in
 * `@shelf/labels`).
 *
 * A kit is one physical unit, so it is refused whole: the member is never
 * silently dropped. Call it on every path that starts something on a kit
 * (custody, adding to a booking, reserve, check-out), never on one that ends
 * it. Members are judged by {@link findKitsWithOutOfServiceMembers}.
 *
 * Read-only. Inside a transaction, call it after the members' row lock
 * (`lockAssetsForArchiveGuard`) so a take-out committing in between is seen.
 *
 * @param client Pass the active `tx` when called inside a transaction.
 * @param args.kitIds Kit IDs from the request; deduplicated here.
 * @param args.organizationId The caller's validated workspace; kits outside
 *   it are ignored.
 * @param args.action What is refused: "custody", "booking", "reserve" or
 *   "checkout".
 * @param args.canPutBack Whether the reader holds `asset: out-of-service`.
 * @param args.actorUserId The acting user, read only on refusal to decide
 *   `canPutBack` when the caller did not pass it.
 * @param args.ignoreMembersSentOutOnBookingId A booking that holds the kits.
 *   A member that booking has already sent out (its slice there carries
 *   `checkedOutAt`) started before it went out of service, so it neither
 *   blocks the rest of its kit nor is named.
 * @throws {ShelfError} 400 with `additionalData.reason`
 *   (`OUT_OF_SERVICE_REFUSAL_REASON`), `outOfServiceKitIds` and
 *   `outOfServiceAssetIds`, in the input's kit order.
 */
export async function assertKitsHaveNoOutOfServiceAssets(
  client: Pick<ExtendedPrismaClient, "kit">,
  {
    kitIds,
    organizationId,
    action,
    canPutBack,
    actorUserId,
    ignoreMembersSentOutOnBookingId,
  }: {
    kitIds: string[];
    organizationId: string;
    action: OutOfServiceRefusedAction;
    canPutBack?: boolean;
    actorUserId?: string;
    ignoreMembersSentOutOnBookingId?: string;
  }
): Promise<void> {
  if (kitIds.length === 0) return;

  const uniqueKitIds = [...new Set(kitIds)];
  const kits = await findKitsWithOutOfServiceMembers(client, {
    kitIds: uniqueKitIds,
    organizationId,
    ignoreMembersSentOutOnBookingId,
  });
  if (kits.length === 0) return;

  const kitById = new Map(kits.map((kit) => [kit.id, kit]));
  // Input order, so the first kits named are the ones the reader listed first.
  const refusedKits = uniqueKitIds.flatMap((id) => {
    const kit = kitById.get(id);
    return kit ? [kit] : [];
  });
  const outOfServiceAssets = refusedKits.flatMap((kit) =>
    kit.assetKits.map((member) => member.asset)
  );

  const readerCanPutBack =
    canPutBack ??
    (actorUserId
      ? await userCanPutAssetsBackInService({
          userId: actorUserId,
          organizationId,
        })
      : false);

  throw new ShelfError({
    cause: null,
    label: "Kit",
    status: 400,
    title: "Kit has an out-of-service asset",
    message: kitsWithOutOfServiceAssetsRefusal({
      kits: refusedKits.map((kit) => ({
        name: kit.name,
        outOfServiceTitles: kit.assetKits.map((member) => member.asset.title),
      })),
      action,
      canPutBack: readerCanPutBack,
    }),
    additionalData: {
      organizationId,
      reason: OUT_OF_SERVICE_REFUSAL_REASON,
      outOfServiceKitIds: refusedKits.map((kit) => kit.id),
      outOfServiceAssetIds: outOfServiceAssets.map((asset) => asset.id),
    },
    shouldBeCaptured: false,
  });
}

/** Up to three names, then "and N more", for a refusal message. */
function listNames(items: { name: string }[]): string {
  const shown = items
    .slice(0, 3)
    .map((item) => item.name)
    .join(", ");
  return items.length > 3 ? `${shown} and ${items.length - 3} more` : shown;
}
