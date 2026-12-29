/**
 * Return-location reads for the check-in page.
 *
 * The web scan check-in drawer offers, per standalone quantity-tracked slice,
 * a "Return to" picker: its first option is where the units came from, then
 * every workspace location. This module loads what that picker needs and
 * answers whether the caller may use it at all (choosing a destination moves
 * placements, so it takes `asset: update` on top of `booking: checkin`). The
 * check-in action asks the same question before it honours any choice.
 *
 * @see {@link file://./return-location.ts} the wire format and origin rule
 * @see {@link file://./../../routes/_layout+/bookings.$bookingId.overview.checkin-assets.tsx} the loader and action
 */

import type { BookingSourceAllocation } from "@prisma/client";
import { db } from "~/database/db.server";
import { isManualSourceSlice } from "~/modules/booking/checkout-source-location";
import { loadSliceSourceLocations } from "~/modules/booking/checkout-source-location.server";
import { describeReturnOrigin } from "~/modules/booking/return-location";
import type { ReturnOrigin } from "~/modules/booking/return-location";
import { getSliceSourceSummaries } from "~/modules/booking/sources/booking-sources.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { hasPermission } from "~/utils/permissions/permission.validator.server";
import type { RoleAccess } from "~/utils/permissions/role-access";
import type { requirePermission } from "~/utils/roles.server";

/**
 * Whether the caller may choose where returned units go: the right to update
 * assets, read from the membership `requirePermission` already loaded.
 *
 * @param args.userId - The caller
 * @param args.organizationId - The current workspace
 * @param args.access - `requirePermission(...).access` (workspace grants)
 * @param args.userOrganizations - `requirePermission(...).userOrganizations`
 * @returns True when the caller holds `asset: update` in this workspace
 */
export async function canChooseReturnLocation({
  userId,
  organizationId,
  access,
  userOrganizations,
}: {
  userId: string;
  organizationId: string;
  access: RoleAccess;
  userOrganizations: Awaited<
    ReturnType<typeof requirePermission>
  >["userOrganizations"];
}): Promise<boolean> {
  return hasPermission({
    userId,
    organizationId,
    roles: userOrganizations.find((o) => o.organization.id === organizationId)
      ?.roles,
    workspace: access.workspaceGrants,
    entity: PermissionEntity.asset,
    action: PermissionAction.update,
  });
}

/** The slice fields {@link loadReturnOrigins} reads. */
type ReturnOriginSlice = {
  id: string;
  assetKitId: string | null;
  sourceKitId: string | null;
  sourceLocationId: string | null;
  sourceAllocation: BookingSourceAllocation;
  asset: { type: string };
};

/**
 * The origin of every standalone quantity-tracked slice of a booking: the
 * picker's "Where they came from" option. Kit slices (`assetKitId` or
 * `sourceKitId`, or a KIT allocation) and INDIVIDUAL assets get none, since
 * they get no picker.
 *
 * Call it only for a caller who may choose a return location: the origins
 * feed only the picker. Reads nothing when no slice qualifies. Otherwise reads the source summaries
 * (converted slices) and the recorded source names (LEGACY slices) in
 * parallel.
 *
 * @param args.organizationId - The trusted workspace id
 * @param args.bookingId - The booking
 * @param args.slices - The booking's slices, as the loader already has them
 * @returns The origin per `BookingAsset.id`
 */
export async function loadReturnOrigins({
  organizationId,
  bookingId,
  slices,
}: {
  organizationId: string;
  bookingId: string;
  slices: ReturnOriginSlice[];
}): Promise<Map<string, ReturnOrigin>> {
  const standalone = slices.filter(
    (slice) =>
      slice.asset.type === "QUANTITY_TRACKED" &&
      !slice.assetKitId &&
      !slice.sourceKitId &&
      slice.sourceAllocation !== "KIT"
  );
  const origins = new Map<string, ReturnOrigin>();
  if (standalone.length === 0) return origins;

  const legacy = standalone.filter((s) => s.sourceAllocation === "LEGACY");
  const converted = standalone.filter((s) => s.sourceAllocation !== "LEGACY");

  const [summaries, legacyNames] = await Promise.all([
    converted.length > 0
      ? getSliceSourceSummaries({ organizationId, bookingId })
      : Promise.resolve(null),
    loadSliceSourceLocations({
      organizationId,
      locationIds: legacy.map((s) =>
        isManualSourceSlice(s) ? s.sourceLocationId : null
      ),
    }),
  ]);

  for (const slice of legacy) {
    const locationId = isManualSourceSlice(slice)
      ? slice.sourceLocationId
      : null;
    origins.set(
      slice.id,
      describeReturnOrigin({
        sliceId: slice.id,
        mode: "LEGACY",
        legacySource: {
          locationId,
          name: locationId ? legacyNames.get(locationId)?.name ?? null : null,
        },
      })
    );
  }
  for (const slice of converted) {
    origins.set(
      slice.id,
      describeReturnOrigin({
        sliceId: slice.id,
        mode: slice.sourceAllocation === "MANUAL" ? "MANUAL" : "AUTO",
        parts: summaries?.get(slice.id)?.parts ?? [],
      })
    );
  }
  return origins;
}

/** One location the picker offers. */
export type ReturnLocationOption = { id: string; name: string };

/**
 * Every location of the workspace, ordered by name: the picker's choices
 * after the origin.
 *
 * @param args.organizationId - The trusted workspace id
 * @returns The locations
 */
export function loadReturnLocationOptions({
  organizationId,
}: {
  organizationId: string;
}): Promise<ReturnLocationOption[]> {
  return db.location.findMany({
    where: { organizationId },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
}
