import { data, type LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import { db } from "~/database/db.server";
import {
  BOOKING_ACTIVITY_ACCESS_SELECT,
  mayReadBookingActivity,
} from "~/modules/booking-note/activity-access.server";
import { csvResponse } from "~/utils/csv-utf8";
import { exportBookingNotesToCsv } from "~/utils/csv.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { buildContentDisposition, error, getParams } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  const { bookingId } = getParams(params, z.object({ bookingId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { organizationId } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.booking,
      action: PermissionAction.read,
    });

    const { userOrganizations, currentOrganization } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.bookingNote,
      action: PermissionAction.read,
    });

    const booking = await db.booking.findFirstOrThrow({
      where: { id: bookingId, organizationId },
      select: { name: true, ...BOOKING_ACTIVITY_ACCESS_SELECT },
    });

    /**
     * Both permission checks above pass for BASE and SELF_SERVICE, so the org
     * scope alone would let either role export any booking's activity feed by
     * id. The same rule as the activity page (`mayReadBookingActivity`).
     */
    const roles = userOrganizations.find(
      (membership) => membership.organization.id === organizationId
    )?.roles;
    if (
      !mayReadBookingActivity({
        userId,
        roles,
        workspace: currentOrganization,
        booking,
      })
    ) {
      throw new ShelfError({
        cause: null,
        message: "You are not authorized to view this booking",
        additionalData: { userId, bookingId, organizationId },
        label: "Booking",
        status: 403,
        shouldBeCaptured: false,
      });
    }

    const csv = await exportBookingNotesToCsv({
      request,
      userId,
      bookingId,
      organizationId,
    });

    return csvResponse(csv, {
      headers: {
        "content-disposition": buildContentDisposition(booking.name, {
          fallback: "booking",
          suffix: "-activity",
        }),
      },
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}
