import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import { db } from "~/database/db.server";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
  getMobileUserContext,
  assertMobileCanUseBookings,
} from "~/modules/api/mobile-auth.server";
import { parseMobileBody } from "~/modules/api/mobile-body.server";
import { isQuantityTracked } from "~/modules/asset/utils";
import {
  noteBookedQuantityChanges,
  setStandaloneBookedQuantity,
} from "~/modules/booking/booked-quantity.server";
import { bookingSourcesInputSchema } from "~/modules/booking/sources/sources-input";
import { validateBookingOwnership } from "~/utils/booking-authorization.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { canManageBookingItems } from "~/utils/permissions/role-access";
import { enforceUserRateLimit } from "~/utils/rate-limit.server";

/**
 * POST /api/mobile/bookings/adjust-asset-quantity
 *
 * Changes how many units of one quantity-tracked asset a booking holds, and
 * optionally where they come from: the mobile twin of the web "Adjust quantity" dialog
 * (`api+/bookings.$bookingId.adjust-asset-quantity`). Same rules, same guard:
 *
 * - Only the STANDALONE slice (`assetKitId IS NULL`) is editable. A kit-driven
 *   slice takes its quantity from the kit and is adjusted through the kit.
 * - A reduction always passes, even when the pool is already over-committed
 *   by other bookings; only an increase is measured against what is free in
 *   the booking's own `[from, to]` window, with this booking excluded.
 * - A slice whose units have been checked out keeps its amount (400), except
 *   the pending units of a pool slice on an ONGOING or OVERDUE booking.
 * - `sources` (optional) sets where the units come from: `{ mode: "AUTO" }`
 *   returns the slice to the allocation rule; `{ mode: "MANUAL", sources:
 *   [{ locationId, quantity }] }` sets planned units per source by hand
 *   (`locationId: null` is Unplaced), adding up to the slice's planned units
 *   after the quantity change. A location that is not a placement of the
 *   asset gets a 400, whether it is foreign, unplaced or missing. The change
 *   commits with its booking note and activity event.
 * - The asset row is locked for the read-then-write, so two concurrent edits
 *   cannot both pass the guard and oversubscribe the pool.
 * - The status rule is the add-items one (`canManageBookingItems`):
 *   COMPLETE / ARCHIVED / CANCELLED bookings reject, and callers held to DRAFT
 *   may only touch a DRAFT booking. Checked here on the snapshot (403 before
 *   any transaction) and again by the service against the locked status.
 *   Callers who do not write every booking may only touch their own.
 *
 * Body: { bookingId: string, assetId: string, quantity: number,
 *         sources?: { mode: "AUTO" } | { mode: "MANUAL", sources: Array<{
 *           locationId: string | null, quantity: number }> } }
 * Response: { success: true, quantity, previousQuantity }
 *
 * @see {@link file://../bookings.$bookingId.adjust-asset-quantity.ts} web twin
 * @see {@link file://../../../modules/booking/booked-quantity.server.ts} the shared change
 * @see {@link file://./bookings.asset-availability.ts} the cap the app shows first
 */

const BodySchema = z.object({
  bookingId: z.string().min(1),
  assetId: z.string().min(1),
  quantity: z.number().int().positive().max(1_000_000),
  sources: bookingSourcesInputSchema.optional(),
});

export async function action({ request }: ActionFunctionArgs) {
  let userId: string | undefined;

  try {
    const { user } = await requireMobileAuth(request);
    userId = user.id;
    await enforceUserRateLimit(user.id, "bulk");

    const organizationId = await requireOrganizationAccess(request, user.id);

    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.booking,
      action: PermissionAction.update,
    });

    await assertMobileCanUseBookings(organizationId);

    const { bookingId, assetId, quantity, sources } = await parseMobileBody(
      BodySchema,
      request,
      "Booking"
    );

    // Org-scoped: the slice must belong to a booking in this workspace, and
    // only the standalone slice is adjustable (see the docblock).
    const bookingAsset = await db.bookingAsset.findFirst({
      where: {
        bookingId,
        assetId,
        assetKitId: null,
        booking: { organizationId },
      },
      include: {
        asset: {
          select: { id: true, title: true, type: true, unitOfMeasure: true },
        },
        booking: {
          select: {
            id: true,
            name: true,
            status: true,
            from: true,
            to: true,
            creatorId: true,
            custodianUserId: true,
            custodianTeamMember: { select: { userId: true } },
          },
        },
      },
    });

    if (!bookingAsset) {
      throw new ShelfError({
        cause: null,
        title: "Not found",
        message: "This asset is not part of the booking.",
        label: "Booking",
        status: 404,
        shouldBeCaptured: false,
      });
    }

    const { access } = await getMobileUserContext(user.id, organizationId);

    // `booking:update` reaches callers who may only write their own bookings;
    // without this they could resize another user's reservation by id (same
    // guard as web). `writeAll` skips only the creator-or-custodian check, not
    // the draft rule.
    validateBookingOwnership({
      booking: {
        status: bookingAsset.booking.status,
        creatorId: bookingAsset.booking.creatorId,
        custodianUserId: bookingAsset.booking.custodianUserId,
        custodianTeamMember: bookingAsset.booking.custodianTeamMember,
      },
      userId: user.id,
      access,
      action: "adjust asset quantity on",
    });

    // The same status rule that governs adding items (`canManageBookingItems`).
    if (
      !canManageBookingItems({
        access,
        bookingStatus: bookingAsset.booking.status,
      })
    ) {
      throw new ShelfError({
        cause: null,
        title: "Action not allowed",
        message:
          "Quantities cannot be changed on this booking in its current status.",
        additionalData: {
          userId,
          bookingId,
          status: bookingAsset.booking.status,
        },
        label: "Booking",
        status: 403,
        shouldBeCaptured: false,
      });
    }

    if (!isQuantityTracked(bookingAsset.asset)) {
      throw new ShelfError({
        cause: null,
        title: "Action not allowed",
        message:
          "Only quantity-tracked assets can have their quantity adjusted.",
        label: "Booking",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    const { previousQuantity } = await setStandaloneBookedQuantity({
      bookingAssetId: bookingAsset.id,
      assetId,
      bookingId,
      organizationId,
      actorUserId: user.id,
      quantity,
      assetTitle: bookingAsset.asset.title,
      unitOfMeasure: bookingAsset.asset.unitOfMeasure ?? null,
      sources: sources ? { input: sources, userId: user.id } : undefined,
      // The service repeats the status rule against the locked status.
      access,
    });

    await noteBookedQuantityChanges({
      userId: user.id,
      organizationId,
      bookingId,
      bookingName: bookingAsset.booking.name,
      changes: [
        {
          assetId,
          assetTitle: bookingAsset.asset.title,
          previousQuantity,
          quantity,
        },
      ],
      source: "mobile",
    });

    return data({ success: true, quantity, previousQuantity });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
