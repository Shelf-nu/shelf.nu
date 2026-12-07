import { BookingStatus } from "@prisma/client";
import { useAtomValue } from "jotai";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import {
  redirect,
  data,
  useLoaderData,
  Outlet,
  useMatches,
} from "react-router";
import { z } from "zod";
import { dynamicTitleAtom } from "~/atoms/dynamic-title-atom";

import { BookingStatusBadge } from "~/components/booking/booking-status-badge";
import { TimeRemaining } from "~/components/booking/time-remaining";
import { ErrorContent } from "~/components/errors";
import Header from "~/components/layout/header";
import { RecordNavigation } from "~/components/layout/header/record-navigation";
import type { HeaderData } from "~/components/layout/header/types";
import HorizontalTabs from "~/components/layout/horizontal-tabs";
import { Button } from "~/components/shared/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "~/components/shared/tooltip";
import { useBookingSettings } from "~/hooks/use-booking-settings";
import { useDisabled } from "~/hooks/use-disabled";
import { useRecordNavigation } from "~/hooks/use-list-context";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { getBookingHeaderData } from "~/modules/booking/service.server";
import { setSelectedOrganizationIdCookie } from "~/modules/organization/context.server";
import type { RouteHandleWithName } from "~/modules/types";

import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import {
  canSeeBooking,
  isBookingCustodian,
} from "~/utils/booking-authorization.server";
import {
  isBookingApprovalEnabled,
  isBookingPendingApproval,
} from "~/utils/bookings";
import { setCookie } from "~/utils/cookies.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import {
  error,
  getParams,
  payload,
  getCurrentSearchParams,
} from "~/utils/http.server";
import { skipRevalidationOnClientViewChange } from "~/utils/list-view-params";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { requirePermission } from "~/utils/roles.server";

export const AvailabilityForBookingFormSchema = z.object({
  availableToBook: z
    .string()
    .transform((val) => val === "on")
    .default(false),
});

export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { bookingId } = getParams(params, z.object({ bookingId: z.string() }), {
    additionalData: { userId },
  });

  const searchParams = getCurrentSearchParams(request);

  try {
    const { organizationId, userOrganizations, access } =
      await requirePermission({
        userId,
        request,
        entity: PermissionEntity.booking,
        action: PermissionAction.read,
      });

    /**
     * If the org id in the params is different than the current organization id,
     * we need to redirect and set the organization id in the cookie
     * This is useful when the user is viewing a booking from a different organization that they are part of after clicking link in email
     */
    const orgId = searchParams.get("orgId");
    if (orgId && orgId !== organizationId) {
      return redirect(`/bookings/${bookingId}`, {
        headers: [setCookie(await setSelectedOrganizationIdCookie(orgId))],
      });
    }

    const booking = await getBookingHeaderData({
      id: bookingId,
      organizationId: organizationId,
      userOrganizations,
      request,
    });

    /**
     * The child routes refuse a member who may not see this booking, but this
     * layout's loader data is serialized into their 403 document too. Gate it
     * on the same rule so a refused member gets no booking fields at all.
     * No `userId` in `additionalData`: `error()` would toast it on top of the
     * 403 page, which the child routes' identical refusal does not do.
     */
    if (!canSeeBooking({ access, booking, userId })) {
      throw new ShelfError({
        cause: null,
        message: "You are not authorized to view this booking",
        additionalData: { bookingId, organizationId },
        status: 403,
        label: "Booking",
        shouldBeCaptured: false,
      });
    }

    const header: HeaderData = {
      title: booking.name,
    };

    /**
     * The custody links serve the gate above and never reach the browser: a
     * viewer may see a booking without being allowed to see who holds it. The
     * header only asks "is it mine?", so `custodianUserId` carries the viewer's
     * own id when they hold it (through either link), otherwise `null`.
     */
    const {
      custodianTeamMember: _custodianTeamMember,
      custodianUserId: _custodianUserId,
      ...headerFields
    } = booking;

    return payload({
      booking: {
        ...headerFields,
        custodianUserId: isBookingCustodian({ booking, userId })
          ? userId
          : null,
      },
      header,
    });
  } catch (cause) {
    const reason = makeShelfError(cause);
    throw data(error(reason), { status: reason.status });
  }
}

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: appendToMetaTitle(data?.header?.title) },
];

/**
 * The overview child does its own client-side search/sort/pagination via
 * clientLoader. This layout's data (booking name/status for the header) does
 * not depend on those view params, so skip re-running getBooking — which loads
 * all booking assets — on a client-view-only navigation. Mutations and real
 * navigations still revalidate.
 */
export const shouldRevalidate = skipRevalidationOnClientViewChange;

export default function AssetDetailsPage() {
  const name = useAtomValue(dynamicTitleAtom);
  const hasName = name !== "";
  const { booking } = useLoaderData<typeof loader>();
  const roles = useOrganizationRoles();

  const items = [
    { to: "overview", content: "Overview" },
    ...(userHasPermission({
      roles,
      entity: PermissionEntity.bookingNote,
      action: PermissionAction.read,
    })
      ? [{ to: "activity", content: "Activity" }]
      : []),
  ];
  const matches = useMatches();
  const currentRoute: RouteHandleWithName = matches[matches.length - 1];

  const shouldHideHeader = [
    "booking.overview.scan-assets",
    "booking.overview.checkin-assets",
    "booking.overview.fulfil-and-checkout",
    "booking.overview.checkout-assets",
  ].includes(currentRoute?.handle?.name);

  const isPendingApproval = isBookingPendingApproval({
    status: booking.status,
    approvedAt: booking.approvedAt,
    requireBookingApproval: isBookingApprovalEnabled(useBookingSettings()),
  });
  const recordNavigation = useRecordNavigation({
    entity: "booking",
    id: booking.id,
    enabled: !shouldHideHeader,
  });

  return (
    <div className="relative">
      {!shouldHideHeader && (
        <>
          <Header
            title={hasName ? name : booking.name}
            subHeading={
              <div
                key={booking.status}
                className="mt-1 flex flex-col items-start gap-2 md:flex-row md:items-center"
              >
                <BookingStatusBadge
                  status={booking.status}
                  custodianUserId={booking.custodianUserId || undefined}
                  to={booking.to}
                  isPendingApproval={isPendingApproval}
                />
                <TimeRemaining
                  from={booking.from}
                  to={booking.to}
                  status={booking.status}
                />
              </div>
            }
            slots={{
              // The overview's action bar sits over the breadcrumb row, so
              // the record arrows live in the title row with Add to calendar.
              "right-of-title": (
                <div className="absolute right-4 top-3 flex items-center gap-2">
                  <AddToCalendar booking={booking} />
                  <RecordNavigation navigation={recordNavigation} />
                </div>
              ),
            }}
          />
          <HorizontalTabs items={items} />
        </>
      )}
      <div>
        <Outlet />
      </div>
    </div>
  );
}

const AddToCalendar = ({
  booking,
}: {
  /** Only the booking status is needed to decide if the action is allowed. */
  booking: { status: BookingStatus };
}) => {
  const disabled = useDisabled();
  const isArchived = booking.status === BookingStatus.ARCHIVED;
  return (
    <div>
      <TooltipProvider delayDuration={100}>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              to={`overview/cal.ics`}
              download={true}
              reloadDocument={true}
              disabled={disabled || isArchived}
              variant="secondary"
              icon="calendar"
              className={"whitespace-nowrap"}
            >
              Add to calendar
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <p className="text-xs">
              {isArchived
                ? "Archived bookings can't be added to a calendar"
                : disabled
                ? "Not possible to add to calendar due to booking status"
                : "Download this booking as a calendar event"}
            </p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </div>
  );
};

export const ErrorBoundary = () => <ErrorContent />;
