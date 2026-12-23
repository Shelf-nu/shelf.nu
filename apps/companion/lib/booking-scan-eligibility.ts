/**
 * Scan-time eligibility rules for the booking check-out scanner.
 *
 * The scanner rejects an ineligible scan on the spot rather than collecting it
 * and letting the submit fail, so these rules mirror the web partial-check-out
 * drawer's blockers (`isAssetCheckoutEligible` + its call-site membership
 * check) closely enough that a scan accepted here is a scan the server will
 * take.
 *
 * A scanned QR carries only the asset's identity and global status — the
 * booking-scoped facts (`type`, `remainingToCheckOut`) live on the booking's
 * own rows. So every rule past membership is evaluated against the matching
 * `BookingAsset` row, which is also what the submit path patches in place: a
 * re-scan of something just checked out is rejected without a refetch.
 *
 * An out-of-service asset still to go out is refused, and a kit with such a
 * member is refused whole, naming it: nothing new may start on it, and the
 * server refuses the check-out (`assertAssetsAreInService`). One this booking
 * already sent out, back or not, is not in the way; one checked out on another
 * booking still has to go out here. A scan that carries the out-of-service
 * state (an asset's stamp, or a kit's list of out-of-service members) is newer
 * than the booking rows and wins in both directions; the rows decide only when
 * the scan has no such key.
 *
 * Pure by design — no React Native, Expo or `@/` imports — so it runs under
 * Node's test runner via tsx.
 *
 * @see {@link file://./../app/(tabs)/scanner.tsx} the only consumer
 * @see {@link file://./booking-scan-eligibility.test.ts}
 */
import {
  kitsWithOutOfServiceAssetsRefusal,
  outOfServiceAssetsRefusal,
} from "@shelf/labels";

import type { BookingAsset } from "./api/types";
import { outOfServiceStillToGoOut } from "./out-of-service";

/** Why a scan was refused: an alert title and the sentence under it. */
export type ScanBlockReason = { title: string; message: string };

/**
 * The booking facts the rules read. A subset of the scanner's `bookingCtx`,
 * narrowed to what eligibility needs and widened to readonly so callers can
 * pass their live state without copying.
 */
export type CheckoutEligibilityContext = {
  /** Every asset id on the booking, including ones already checked out. */
  bookedAssetIds: ReadonlySet<string>;
  /**
   * Assets with at least one unit checked back in on this booking. The server
   * records a return against the whole asset id, so for a quantity-tracked
   * asset this says only that SOME units came back, not that the booking is
   * finished with it — which is why membership here blocks an individual
   * asset outright but never overrides a positive remaining-unit count.
   */
  checkedInAssetIds: ReadonlySet<string>;
  /** The booking's asset rows, carrying the booking-scoped quantity counts. */
  bookedAssets: readonly BookingAsset[];
  /**
   * Whether the operator holds `asset: out-of-service`, which decides how an
   * out-of-service refusal tells them to move on. Absent reads as no.
   */
  canPutBack?: boolean;
};

/** The alert title for an out-of-service refusal. */
const OUT_OF_SERVICE_TITLE = "Out of Service";

/** The identity a QR scan yields: enough to find the row and name it in an alert. */
export type ScannedAssetIdentity = {
  id: string;
  title: string;
  /**
   * The scanned asset's out-of-service stamp, read at scan time and so newer
   * than the booking row's: `null` means in service now. Leave it out (never
   * `null`) when the server sent no such key, so the booking row decides.
   */
  outOfServiceAt?: string | null;
};

/**
 * The out-of-service stamp that decides a scanned row: the scan's when it
 * carries the key (`null` included), otherwise the booking row's.
 */
function outOfServiceAtNow(
  scanned: ScannedAssetIdentity,
  row: BookingAsset
): string | null | undefined {
  return scanned.outOfServiceAt === undefined
    ? row.outOfServiceAt
    : scanned.outOfServiceAt;
}

/**
 * Decide whether a booked asset can be checked out on this booking, judging
 * its own row only. A kit scan judges the kit's members first (from the kit
 * scan's own out-of-service list) and then each member with this.
 *
 * @param scanned Identity from the resolved QR code.
 * @param ctx The booking's membership sets and asset rows.
 * @returns `null` when the asset is eligible, otherwise the reason to show.
 */
function rowBlocker(
  scanned: ScannedAssetIdentity,
  ctx: CheckoutEligibilityContext
): ScanBlockReason | null {
  const row = ctx.bookedAssets.find((a) => a.id === scanned.id);

  if (!ctx.bookedAssetIds.has(scanned.id) || !row) {
    return {
      title: "Not in This Booking",
      message: `"${scanned.title}" is not part of this booking.`,
    };
  }

  // A quantity-tracked asset is judged by its remaining booked units and by
  // nothing else. Every rule below reads a GLOBAL, asset-level fact, and none
  // of them describe one booking's slice of a pooled asset: units can be out
  // on another booking, partly returned here, or allocated to an operator by a
  // Custody row, while this booking still has units left to take. The server
  // agrees — it caps by remaining units and exempts quantity-tracked assets
  // from its blanket custody rejection.
  //
  // An older server omits the count. Then the asset-level rules below are the
  // best answer available, which is what the booking screen and the web helper
  // also fall back to.
  if (
    row.type === "QUANTITY_TRACKED" &&
    typeof row.remainingToCheckOut === "number"
  ) {
    return row.remainingToCheckOut <= 0
      ? {
          title: "Already Checked Out",
          message: `"${scanned.title}" has no units left to check out on this booking.`,
        }
      : null;
  }

  if (ctx.checkedInAssetIds.has(scanned.id)) {
    return {
      title: "Already Returned",
      message: `"${scanned.title}" was already checked in for this booking.`,
    };
  }

  // Ahead of custody: releasing it would not make it checkable-out. The row
  // was loaded with the booking and the scan reads the asset as it is now, so
  // a scan that carries the state wins either way: out of service refuses
  // over an in-service row, and in service (`null`) clears a stale stamp on
  // the row. Only a scan without the key (an older server) falls back to the
  // row.
  if (
    outOfServiceStillToGoOut({
      ...row,
      outOfServiceAt: outOfServiceAtNow(scanned, row),
    })
  ) {
    return {
      title: OUT_OF_SERVICE_TITLE,
      message: outOfServiceAssetsRefusal({
        titles: [scanned.title],
        action: "checkout",
        fix: "put-back",
        canPutBack: ctx.canPutBack === true,
      }),
    };
  }

  if (row.status === "IN_CUSTODY") {
    return {
      title: "In Custody",
      message: `"${scanned.title}" is in custody — release custody first.`,
    };
  }

  if (row.status === "CHECKED_OUT") {
    return {
      title: "Already Checked Out",
      message: `"${scanned.title}" is currently checked out (on this or another booking).`,
    };
  }

  return null;
}

/**
 * Decide whether a scanned asset can be checked out on this booking.
 *
 * Its own row decides first. A kit goes out whole, so a kit member whose
 * kit holds another booked member that is out of service and still to go out
 * is refused too, naming that member, as the server refuses the batch over
 * the kit. The sibling is judged from the booking rows as last loaded; the
 * server's refusal stays the final word, and its kit refusal marks the
 * scanned member rows (`markOutOfServiceRows`).
 *
 * @param scanned Identity from the resolved QR code.
 * @param ctx The booking's membership sets and asset rows.
 * @returns `null` when the asset is eligible, otherwise the reason to show.
 */
export function checkoutBlocker(
  scanned: ScannedAssetIdentity,
  ctx: CheckoutEligibilityContext
): ScanBlockReason | null {
  const own = rowBlocker(scanned, ctx);
  if (own) return own;
  const row = ctx.bookedAssets.find((a) => a.id === scanned.id);
  // A kit goes out whole: a member of a kit whose other booked member is out
  // of service and still to go out is refused here, naming that member, as
  // the server refuses the batch over the kit.
  if (row?.kitId) {
    const heldBack = ctx.bookedAssets.filter(
      (member) =>
        member.kitId === row.kitId &&
        member.id !== row.id &&
        outOfServiceStillToGoOut(member)
    );
    if (heldBack.length > 0) {
      return {
        title: OUT_OF_SERVICE_TITLE,
        message: kitsWithOutOfServiceAssetsRefusal({
          kits: [
            {
              name: row.kit?.name ?? "This kit",
              outOfServiceTitles: heldBack.map((member) => member.title),
            },
          ],
          action: "checkout",
          canPutBack: ctx.canPutBack === true,
        }),
      };
    }
  }
  return null;
}

/**
 * Decide a check-out scan, reading the booking again once when it is refused
 * as out of service.
 *
 * An out-of-service refusal, of the scanned asset or of a kit sibling, can be
 * judged from booking rows as last loaded, and the asset may have been put
 * back in service since. So `reread` is called once and the scan is judged
 * again on what it answers. The refusal stays when the reread fails or still
 * shows the asset out of service. Any other refusal is final without a
 * request.
 *
 * @param scanned Identity from the resolved QR code.
 * @param ctx The booking context as last loaded.
 * @param reread Reads the booking context again; null when that read failed.
 * @returns The reason to refuse, or null, and the context it was judged on.
 */
export async function checkoutBlockerAfterReread<
  TContext extends CheckoutEligibilityContext,
>(
  scanned: ScannedAssetIdentity,
  ctx: TContext,
  reread: () => Promise<TContext | null>
): Promise<{ blocker: ScanBlockReason | null; ctx: TContext }> {
  const blocker = checkoutBlocker(scanned, ctx);
  if (!blocker || blocker.title !== OUT_OF_SERVICE_TITLE) {
    return { blocker, ctx };
  }
  const fresh = await reread();
  if (!fresh) return { blocker, ctx };
  return { blocker: checkoutBlocker(scanned, fresh), ctx: fresh };
}

/** The kit shape a scan yields, carrying its own membership. */
export type ScannedKitIdentity = {
  id: string;
  name: string;
  assets: { id: string }[];
  /**
   * The kit's out-of-service members, read at scan time and so newer than the
   * booking rows. When present, even empty, it alone says which members are
   * out of service, including members this booking holds no row for. Leave
   * it out when the server sent no such key, so the booking rows decide.
   */
  outOfServiceAssets?: readonly {
    id: string;
    title: string;
    outOfServiceAt: string;
  }[];
};

/**
 * Expand a scanned kit into the members that can be checked out now.
 *
 * A kit is never checked out as a unit — it contributes its eligible members,
 * matching the web drawer. Membership is read from the kit's own payload
 * unioned with rows whose `kitId` points at it: a kit added to a booking from
 * the phone is stored as standalone rows, so the booking rows alone do not
 * name every member.
 *
 * A member still to go out that is out of service refuses the whole kit, and
 * the reason names it: the kit is not quietly sent without it. Which members
 * are out of service comes from the kit scan's list when it carries one, and
 * from the booking rows otherwise; whether this booking already sent a member
 * out always comes from its row. A listed member with no row on this booking
 * has not gone out on it, so it refuses the kit too, as the server does.
 *
 * @param kit The resolved kit, with the asset ids it contains.
 * @param ctx The booking's membership sets and asset rows.
 * @param alreadyScannedIds Asset ids already sitting in the scan list.
 * @returns The rows to add, or the single reason nothing could be added.
 */
export function eligibleKitMembers(
  kit: ScannedKitIdentity,
  ctx: CheckoutEligibilityContext,
  alreadyScannedIds: ReadonlySet<string>
): { eligible: BookingAsset[]; reason: ScanBlockReason | null } {
  const memberIds = new Set(
    kit.assets.filter((a) => ctx.bookedAssetIds.has(a.id)).map((a) => a.id)
  );
  for (const row of ctx.bookedAssets) {
    if (row.kitId === kit.id) memberIds.add(row.id);
  }

  const members = ctx.bookedAssets.filter((row) => memberIds.has(row.id));

  if (members.length === 0) {
    return {
      eligible: [],
      reason: {
        title: "Not in This Booking",
        message: `None of "${kit.name}"'s assets are part of this booking.`,
      },
    };
  }

  const scannedOutOfServiceAt = kit.outOfServiceAssets
    ? new Map(kit.outOfServiceAssets.map((m) => [m.id, m.outOfServiceAt]))
    : undefined;
  /** A member as the kit scan reads it; see `ScannedKitIdentity`. */
  const asScanned = (row: BookingAsset): ScannedAssetIdentity =>
    scannedOutOfServiceAt
      ? {
          id: row.id,
          title: row.title,
          outOfServiceAt: scannedOutOfServiceAt.get(row.id) ?? null,
        }
      : { id: row.id, title: row.title };

  const outOfServiceMembers = members.filter((row) =>
    outOfServiceStillToGoOut({
      ...row,
      outOfServiceAt: outOfServiceAtNow(asScanned(row), row),
    })
  );
  // The server judges a kit by its current members: one the kit scan lists
  // that this booking holds no row for has not gone out on it either.
  const outOfServiceWithoutRow = (kit.outOfServiceAssets ?? []).filter(
    (member) => !ctx.bookedAssetIds.has(member.id)
  );
  const outOfServiceTitles = [
    ...outOfServiceMembers.map((row) => row.title),
    ...outOfServiceWithoutRow.map((member) => member.title),
  ];
  if (outOfServiceTitles.length > 0) {
    return {
      eligible: [],
      reason: {
        title: OUT_OF_SERVICE_TITLE,
        message: kitsWithOutOfServiceAssetsRefusal({
          kits: [{ name: kit.name, outOfServiceTitles }],
          action: "checkout",
          canPutBack: ctx.canPutBack === true,
        }),
      },
    };
  }

  const blockers = members.map((row) => rowBlocker(asScanned(row), ctx));
  const checkoutable = members.filter((_, i) => blockers[i] === null);

  if (checkoutable.length === 0) {
    // Report the members' own reason rather than assuming they are all out.
    // Custody in particular carries a remedy the operator needs, and naming
    // the wrong cause sends them looking for the wrong thing. A set that
    // disagrees has no single true answer, so say only what is certain.
    const blocked = blockers.filter((b): b is ScanBlockReason => b !== null);
    const distinctTitles = new Set(blocked.map((b) => b.title));

    return {
      eligible: [],
      reason:
        distinctTitles.size === 1
          ? {
              title: blocked[0].title,
              message: `None of "${kit.name}"'s assets in this booking can be checked out. ${blocked[0].message}`,
            }
          : {
              title: "Not Available",
              message: `None of "${kit.name}"'s assets in this booking can be checked out right now.`,
            },
    };
  }

  const eligible = checkoutable.filter((row) => !alreadyScannedIds.has(row.id));

  if (eligible.length === 0) {
    return {
      eligible: [],
      reason: {
        title: "Already Covered",
        message: `All of "${kit.name}"'s assets in this booking are already in your check-out list.`,
      },
    };
  }

  return { eligible, reason: null };
}

/**
 * {@link eligibleKitMembers} for a scanned kit, reading the booking again once
 * when the kit is refused as out of service: which members already went out
 * on this booking comes from booking rows as last loaded. The refusal stays
 * when the reread fails or still refuses; any other answer sends no request.
 *
 * @param kit The scanned kit.
 * @param ctx The booking context as last loaded.
 * @param alreadyScannedIds Asset ids already on the scan list.
 * @param reread Reads the booking context again; null when that read failed.
 * @returns The members to add, or the reason the kit is refused.
 */
export async function eligibleKitMembersAfterReread<
  TContext extends CheckoutEligibilityContext,
>(
  kit: ScannedKitIdentity,
  ctx: TContext,
  alreadyScannedIds: ReadonlySet<string>,
  reread: () => Promise<TContext | null>
): Promise<{ eligible: BookingAsset[]; reason: ScanBlockReason | null }> {
  const first = eligibleKitMembers(kit, ctx, alreadyScannedIds);
  if (first.reason?.title !== OUT_OF_SERVICE_TITLE) return first;
  const fresh = await reread();
  if (!fresh) return first;
  return eligibleKitMembers(kit, fresh, alreadyScannedIds);
}
