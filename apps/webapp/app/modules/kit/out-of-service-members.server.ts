/**
 * Kit Members Out of Service, for API payloads
 *
 * The phone shows a kit with an out-of-service member as refused for custody
 * and bookings, naming the member, and reads `outOfServiceAssets` on each kit
 * row for it (`OutOfServiceKitMember` in `apps/companion/lib/api/types.ts`).
 * The mobile kit list and the booking kit picker both answer from this one
 * read, so the two lists cannot name members differently. The kit release
 * toasts count from it too, after the release has committed.
 *
 * Archived members are left out: a kit takes custody and bookings without
 * them, so they block nothing. The expected-back date leaves as a bare
 * `YYYY-MM-DD`, so no time zone moves it.
 *
 * @see {@link file://./out-of-service-members.ts} the client-safe reading the web badge uses
 * @see {@link file://../../routes/api+/mobile+/kits.ts}
 * @see {@link file://../../routes/api+/mobile+/bookings.available-kits.ts}
 * @see {@link file://../custody/release-messages.ts} the kit release toasts
 */
import { toOutOfServiceDateString } from "@shelf/labels";
import { db } from "~/database/db.server";
import { ASSET_OUT_OF_SERVICE_SELECT } from "~/modules/booking/constants";
import { OUT_OF_SERVICE_ASSET } from "~/modules/booking/out-of-service-guard.server";

/** One out-of-service member as a kit row in an API payload lists it. */
export type KitOutOfServiceMemberPayload = {
  id: string;
  title: string;
  outOfServiceAt: Date | null;
  outOfServiceReason: string | null;
  /** A calendar date, `YYYY-MM-DD`, or null when none was given. */
  outOfServiceUntil: string | null;
};

/**
 * The out-of-service members of a page of kits, in one read.
 *
 * @param args.kitIds - The kits on the page; already scoped to the workspace
 * @param args.organizationId - The caller's workspace, scoping the read
 * @returns Each kit's out-of-service members by title; a kit with none is
 *   absent from the map
 */
export async function getOutOfServiceMembersByKitId({
  kitIds,
  organizationId,
}: {
  kitIds: string[];
  organizationId: string;
}): Promise<Map<string, KitOutOfServiceMemberPayload[]>> {
  const byKitId = new Map<string, KitOutOfServiceMemberPayload[]>();
  if (kitIds.length === 0) return byKitId;

  const memberships = await db.assetKit.findMany({
    where: {
      kitId: { in: kitIds },
      organizationId,
      asset: OUT_OF_SERVICE_ASSET,
    },
    select: {
      kitId: true,
      asset: {
        select: { id: true, title: true, ...ASSET_OUT_OF_SERVICE_SELECT },
      },
    },
    orderBy: { asset: { title: "asc" } },
  });

  for (const { kitId, asset } of memberships) {
    byKitId.set(kitId, [
      ...(byKitId.get(kitId) ?? []),
      {
        id: asset.id,
        title: asset.title,
        outOfServiceAt: asset.outOfServiceAt,
        outOfServiceReason: asset.outOfServiceReason,
        outOfServiceUntil: toOutOfServiceDateString(asset.outOfServiceUntil),
      },
    ]);
  }
  return byKitId;
}
