/**
 * The assets that stop a booking being reserved, named.
 *
 * `Asset.availableToBook` is an administrator's "may this be booked at all"
 * flag. It is independent of `Asset.status`, so a flagged asset still reads
 * AVAILABLE wherever status is shown while `getBookingFlags` refuses the whole
 * booking over it. Reporting only that some asset is flagged leaves the
 * operator opening every kit to find it.
 *
 * Pure, so the rules below can be tested without a booking page. The loader
 * feeds it rows it has already fetched, so this costs no extra query.
 *
 * @see {@link file://./service.server.ts} `getBookingFlags`, which decides
 *   whether Reserve is blocked at all. This module only explains its verdict,
 *   and must read the same field for the two to agree.
 */
import {
  isOutOfService,
  kitsWithOutOfServiceAssetsRefusal,
  outOfServiceAssetsRefusal,
} from "@shelf/labels";

/** One blocking asset, and the kit it sits in on this booking. */
export type UnavailableAssetRow = {
  id: string;
  title: string;
  /** `null` when the asset is on the booking in its own right. */
  kitName: string | null;
};

/**
 * A booking row as the overview loader shapes it: the asset's own fields
 * spread flat, plus the kit this particular row was booked under.
 */
type BookingAssetRow = {
  id: string;
  title: string;
  availableToBook: boolean;
  kit: { name: string } | null;
};

/**
 * Names every asset on the booking that is not bookable.
 *
 * @param rows - The booking's asset rows, one per `BookingAsset` slice.
 * @returns The blocking assets in the order they appear, each at most once.
 */
export function buildUnavailableAssets(
  rows: BookingAssetRow[]
): UnavailableAssetRow[] {
  // One row per slice, so an asset split across a standalone row and two kits
  // arrives three times. The flag is on the asset, and turning it back on
  // fixes every slice at once, so it is named once.
  const seen = new Set<string>();
  const unavailable: UnavailableAssetRow[] = [];

  for (const row of rows) {
    if (row.availableToBook || seen.has(row.id)) {
      continue;
    }
    seen.add(row.id);
    unavailable.push({
      id: row.id,
      title: row.title,
      // The first slice's kit is enough to find the asset. Naming every kit a
      // multi-slice asset appears in would lengthen the list without changing
      // what has to be done to it.
      kitName: row.kit?.name ?? null,
    });
  }

  return unavailable;
}

/** A booking row with the asset's archive state, for {@link buildArchivedAssets}. */
type BookingAssetArchiveRow = {
  id: string;
  title: string;
  archivedAt?: Date | string | null;
  kit: { name: string } | null;
};

/**
 * Names every archived asset on the booking.
 *
 * An archived asset can sit in a DRAFT booking (archiving is refused only for
 * reserved and checked-out ones), and the booking is then refused at Reserve
 * and check-out until it is removed or reinstated. Same shape and order rules
 * as {@link buildUnavailableAssets}; `getBookingFlags` reads the same
 * `archivedAt` for `hasArchivedAssets`.
 *
 * @param rows - The booking's asset rows, one per `BookingAsset` slice.
 * @returns The archived assets in the order they appear, each at most once.
 */
export function buildArchivedAssets(
  rows: BookingAssetArchiveRow[]
): UnavailableAssetRow[] {
  const seen = new Set<string>();
  const archived: UnavailableAssetRow[] = [];

  for (const row of rows) {
    if (!row.archivedAt || seen.has(row.id)) continue;
    seen.add(row.id);
    archived.push({
      id: row.id,
      title: row.title,
      kitName: row.kit?.name ?? null,
    });
  }

  return archived;
}

/**
 * One slice of a booking with what decides whether its asset holds the
 * booking back for being out of service.
 */
type OutOfServiceSliceState = {
  /** `BookingAsset.checkedOutAt`: set once this booking has sent the slice out. */
  checkedOutAt?: Date | string | null;
  archivedAt?: Date | string | null;
  outOfServiceAt?: Date | string | null;
};

/**
 * Whether a slice holds its booking back because its asset is out of service.
 *
 * Only a slice the booking has not sent out yet does: an asset taken out of
 * service after it went out started before, and may come back. An archived
 * asset is left to the archived rule, which refuses it with its own sentence.
 * The server refuses Reserve and Check out on the same terms
 * (`assertBookingDeparturesAreInService`); `getBookingFlags` and
 * {@link buildOutOfServiceAssets} both ask this one question so the flag and
 * the names it explains cannot disagree.
 *
 * @param slice - The slice's check-out marker with its asset's two stamps
 * @returns `true` when the asset is out of service and still to go out
 */
export function isOutOfServiceAndStillToGoOut(
  slice: OutOfServiceSliceState
): boolean {
  return !slice.checkedOutAt && !slice.archivedAt && isOutOfService(slice);
}

/** A booking row with what {@link buildOutOfServiceAssets} reads. */
type BookingAssetOutOfServiceRow = OutOfServiceSliceState & {
  id: string;
  title: string;
  kit: { name: string } | null;
};

/**
 * Names every out-of-service asset the booking still has to send out.
 *
 * Taking an asset out of service leaves its bookings as they are, so one can
 * sit on a draft, a reservation or an ongoing booking. The booking is then
 * refused at Reserve and at check-out until the asset is removed or put back
 * in service. A kit member is named with its kit, because the kit is refused
 * whole. A kit is judged by its current members, so a member it gained
 * without a slice on the booking is named too, from `kitMembers`. Same shape
 * and order rules as {@link buildUnavailableAssets}; `getBookingFlags` asks
 * {@link isOutOfServiceAndStillToGoOut} and the same kit read for
 * `hasOutOfServiceAssets`.
 *
 * @param rows - The booking's asset rows, one per `BookingAsset` slice, each
 *   with that slice's `checkedOutAt`.
 * @param kitMembers - The out-of-service members of the kits still to go
 *   out (`getOutOfServiceKitMembersStillToGoOut`), slice or not.
 * @returns The out-of-service assets still to go out, rows first in the order
 *   they appear, then the kit members no row named, each at most once.
 */
export function buildOutOfServiceAssets(
  rows: BookingAssetOutOfServiceRow[],
  kitMembers: UnavailableAssetRow[] = []
): UnavailableAssetRow[] {
  const seen = new Set<string>();
  const outOfService: UnavailableAssetRow[] = [];

  for (const row of rows) {
    if (!isOutOfServiceAndStillToGoOut(row) || seen.has(row.id)) continue;
    seen.add(row.id);
    outOfService.push({
      id: row.id,
      title: row.title,
      kitName: row.kit?.name ?? null,
    });
  }
  for (const member of kitMembers) {
    if (seen.has(member.id)) continue;
    seen.add(member.id);
    outOfService.push(member);
  }

  return outOfService;
}

/**
 * Why Reserve or Check out is off while the booking still has out-of-service
 * assets to send out, in the server's own words for the same request.
 *
 * Assets on the booking in their own right are named in one sentence
 * (`outOfServiceAssetsRefusal`); kit members are named under their kit
 * (`kitsWithOutOfServiceAssetsRefusal`), since a kit is booked and removed
 * whole. Each sentence ends with the way out for this reader. Call it only
 * when `bookingFlags.hasOutOfServiceAssets` is set: with no rows to name it
 * still says that some assets are out of service.
 *
 * @param args.assets - From {@link buildOutOfServiceAssets}
 * @param args.action - The button it explains: "reserve" or "checkout"
 * @param args.canPutBack - Whether the reader holds `asset: out-of-service`
 * @returns The standalone sentence, then the kit sentence, joined by a space
 */
export function outOfServiceBookingReason({
  assets,
  action,
  canPutBack,
}: {
  assets: UnavailableAssetRow[];
  action: "reserve" | "checkout";
  canPutBack: boolean;
}): string {
  const standalone = assets.filter((asset) => asset.kitName === null);
  // Grouped by name: the row carries the kit's name, not its id, and two kits
  // of one name on one booking read as one either way.
  const kits = new Map<string, string[]>();
  for (const asset of assets) {
    if (asset.kitName === null) continue;
    kits.set(asset.kitName, [...(kits.get(asset.kitName) ?? []), asset.title]);
  }

  const sentences: string[] = [];
  if (standalone.length > 0 || kits.size === 0) {
    sentences.push(
      outOfServiceAssetsRefusal({
        titles: standalone.map((asset) => asset.title),
        action,
        fix: "remove-from-booking",
        canPutBack,
      })
    );
  }
  if (kits.size > 0) {
    sentences.push(
      kitsWithOutOfServiceAssetsRefusal({
        kits: [...kits].map(([name, outOfServiceTitles]) => ({
          name,
          outOfServiceTitles,
        })),
        action,
        canPutBack,
      })
    );
  }
  return sentences.join(" ");
}
