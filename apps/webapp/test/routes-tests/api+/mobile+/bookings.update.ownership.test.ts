/**
 * Who may edit a booking from the companion: `POST /api/mobile/bookings/update`.
 *
 * The route runs the booking write rule (`canWriteBooking`): a caller who does
 * not write every booking may edit one they hold through the user custody
 * link, or created and still see. Keeping the booking's current custodian is not an assignment,
 * so a self-only caller may save a booking they created for someone else; it
 * still may not hand the booking to another member.
 *
 * @see {@link file://../../../../app/routes/api+/mobile+/bookings.update.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { mobileUserContext } from "@helpers/mobile-user-context";
import { createActionArgs } from "@mocks/remix";
import { db } from "~/database/db.server";
import {
  getMobileUserContext,
  requireMobileAuth,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { updateBasicBooking } from "~/modules/booking/service.server";
import { getTeamMember } from "~/modules/team-member/service.server";
import { action } from "~/routes/api+/mobile+/bookings.update";

// @vitest-environment node

// why: Remix's data() returns a plain object in tests; keep the status readable.
vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  return {
    ...actual,
    data: vi.fn((body: unknown, init?: ResponseInit) => ({ body, init })),
  };
});

// why: external auth; these gates run before the ownership check and would
// otherwise hit Supabase.
vi.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vi.fn(),
  requireOrganizationAccess: vi.fn(),
  requireMobilePermission: vi.fn(),
  assertMobileCanUseBookings: vi.fn(),
  getMobileUserContext: vi.fn(),
}));

// why: rate limiting talks to its backing store.
vi.mock("~/utils/rate-limit.server", () => ({
  enforceUserRateLimit: vi.fn(),
}));

// why: the route reads only the booking row; the database is out of scope.
vi.mock("~/database/db.server", () => ({
  db: { booking: { findFirst: vi.fn() } },
}));

// why: the service writes under the booking lock; these cases are about the
// route's gate, so only whether it is reached matters.
vi.mock("~/modules/booking/service.server", () => ({
  updateBasicBooking: vi.fn(),
}));

// why: the custodian lookup is a database read.
vi.mock("~/modules/team-member/service.server", () => ({
  getTeamMember: vi.fn(),
}));

// why: workspace settings feed form validation, which has its own suite.
vi.mock("~/modules/booking-settings/service.server", () => ({
  getBookingSettingsForOrganization: vi.fn(),
}));
vi.mock("~/modules/working-hours/service.server", () => ({
  getWorkingHoursForOrganization: vi.fn(),
}));

// why: the booking form schema is pinned by its own tests; here it only has to
// accept the body so the gate is what decides.
vi.mock("~/components/booking/forms/forms-schema", () => ({
  BookingFormSchema: () => ({
    parse: () => ({ startDate: undefined, endDate: undefined }),
  }),
}));

/** The team member who holds the booking today, someone other than the caller. */
const HOLDER = { id: "tm-holder", name: "Holder", userId: "user-holder" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMobileAuth).mockResolvedValue({
    user: { id: "user-1" },
  } as Awaited<ReturnType<typeof requireMobileAuth>>);
  vi.mocked(requireOrganizationAccess).mockResolvedValue("org-1");
  vi.mocked(getMobileUserContext).mockResolvedValue(
    mobileUserContext({ roles: [OrganizationRoles.SELF_SERVICE] })
  );
  vi.mocked(getTeamMember).mockResolvedValue(HOLDER as never);
  vi.mocked(updateBasicBooking).mockResolvedValue({
    id: "booking-1",
    name: "Edited",
    status: "RESERVED",
  } as never);
});

/**
 * A RESERVED booking held by `HOLDER`, created by `creatorId`. The
 * team-member link names the same user as `custodianUserId` unless a test
 * overrides it.
 */
function booking(over: Record<string, unknown> = {}) {
  const custodianUserId =
    "custodianUserId" in over ? over.custodianUserId : HOLDER.userId;
  vi.mocked(db.booking.findFirst).mockResolvedValue({
    id: "booking-1",
    status: "RESERVED",
    creatorId: "someone-else",
    custodianUserId,
    custodianTeamMemberId: HOLDER.id,
    custodianTeamMember: { userId: custodianUserId },
    ...over,
  } as never);
}

/**
 * The caller as SELF_SERVICE with the bookings see-toggle on, so a creator
 * still sees, and so writes, a booking someone else holds.
 */
function asCreatorWhoSeesBookings() {
  vi.mocked(getMobileUserContext).mockResolvedValue(
    mobileUserContext({
      roles: [OrganizationRoles.SELF_SERVICE],
      workspace: { selfServiceCanSeeBookings: true },
    })
  );
}

async function post(body: Record<string, unknown> = {}) {
  const response = await action(
    createActionArgs({
      request: new Request("https://example.com/api/mobile/bookings/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bookingId: "booking-1",
          name: "Edited",
          custodianTeamMemberId: HOLDER.id,
          startDate: "2026-08-20T09:00",
          endDate: "2026-08-20T17:00",
          timeZone: "Europe/Amsterdam",
          tags: [],
          ...body,
        }),
      }),
    })
  );
  return response as unknown as { init?: ResponseInit };
}

describe("POST /api/mobile/bookings/update: whose booking", () => {
  it("lets the creator save a booking they created for someone else while they see it", async () => {
    asCreatorWhoSeesBookings();
    booking({ creatorId: "user-1" });

    const response = await post();

    expect(response.init?.status).toBeUndefined();
    expect(updateBasicBooking).toHaveBeenCalledTimes(1);
  });

  it("lets the custodian on the user link save a booking someone else created", async () => {
    booking({
      custodianUserId: "user-1",
      custodianTeamMemberId: "tm-me",
    });
    vi.mocked(getTeamMember).mockResolvedValue({
      id: "tm-me",
      name: "Me",
      userId: "user-1",
    } as never);

    const response = await post({ custodianTeamMemberId: "tm-me" });

    expect(response.init?.status).toBeUndefined();
    expect(updateBasicBooking).toHaveBeenCalledTimes(1);
  });

  it("lets a role that writes every booking save someone else's", async () => {
    vi.mocked(getMobileUserContext).mockResolvedValue(
      mobileUserContext({ roles: [OrganizationRoles.ADMIN] })
    );
    booking();

    const response = await post();

    expect(response.init?.status).toBeUndefined();
    expect(updateBasicBooking).toHaveBeenCalledTimes(1);
  });

  it("refuses a booking the caller neither created nor holds", async () => {
    booking();

    const response = await post();

    expect(response.init?.status).toBe(403);
    expect(updateBasicBooking).not.toHaveBeenCalled();
  });

  it("refuses the creator of a booking someone else holds once they no longer see it", async () => {
    booking({ creatorId: "user-1" });

    const response = await post();

    expect(response.init?.status).toBe(403);
    expect(updateBasicBooking).not.toHaveBeenCalled();
  });

  it("still refuses a self-only creator handing the booking to another member", async () => {
    asCreatorWhoSeesBookings();
    booking({ creatorId: "user-1" });
    vi.mocked(getTeamMember).mockResolvedValue({
      id: "tm-other",
      name: "Other",
      userId: "user-other",
    } as never);

    const response = await post({ custodianTeamMemberId: "tm-other" });

    expect(response.init?.status).toBe(403);
    expect(updateBasicBooking).not.toHaveBeenCalled();
  });

  it("refuses someone else's draft even to its custodian", async () => {
    booking({
      status: "DRAFT",
      custodianUserId: "user-1",
      custodianTeamMemberId: "tm-me",
    });
    vi.mocked(getTeamMember).mockResolvedValue({
      id: "tm-me",
      name: "Me",
      userId: "user-1",
    } as never);

    const response = await post({ custodianTeamMemberId: "tm-me" });

    expect(response.init?.status).toBe(403);
    expect(updateBasicBooking).not.toHaveBeenCalled();
  });
});
