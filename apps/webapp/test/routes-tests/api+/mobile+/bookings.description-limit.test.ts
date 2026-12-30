/**
 * POST /api/mobile/bookings/create and /update: a booking description over the
 * limit is refused with HTTP 400 and the same message the web form shows,
 * before anything is written.
 *
 * @see {@link file://../../../../app/routes/api+/mobile+/bookings.create.ts}
 * @see {@link file://../../../../app/routes/api+/mobile+/bookings.update.ts}
 * @see {@link file://../../../../app/utils/booking-description.ts}
 */

// why: data() must return a real Response so the status is assertable
vi.mock("react-router", async () => ({
  ...(await vi.importActual("react-router")),
  data: (body: unknown, init?: ResponseInit) =>
    new Response(JSON.stringify(body), { status: init?.status ?? 200 }),
}));

// why: external auth; the body is validated right after these pass
vi.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vi.fn().mockResolvedValue({ user: { id: "user-1" } }),
  requireOrganizationAccess: vi.fn().mockResolvedValue("org-1"),
  requireMobilePermission: vi.fn().mockResolvedValue(undefined),
  assertMobileCanUseBookings: vi.fn().mockResolvedValue(undefined),
  // why: the first step after body validation; failing it marks "the body
  // was accepted"
  getMobileUserContext: vi
    .fn()
    .mockRejectedValue(new Error("past body validation")),
}));

// why: rate limiting is infrastructure, not under test
vi.mock("~/utils/rate-limit.server", () => ({ enforceUserRateLimit: vi.fn() }));

// why: `db.server` connects at import time; nothing here queries it
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: imported at module load; the sentinel above stops the action first
vi.mock("~/modules/team-member/service.server", () => ({
  getTeamMember: vi.fn(),
}));
// why: imported at module load; never reached in these cases
vi.mock("~/modules/working-hours/service.server", () => ({
  getWorkingHoursForOrganization: vi.fn(),
}));
// why: imported at module load; never reached in these cases
vi.mock("~/modules/booking-settings/service.server", () => ({
  getBookingSettingsForOrganization: vi.fn(),
}));
// why: the write under guard; asserting it never runs for a refused body
vi.mock("~/modules/booking/service.server", () => ({
  createBooking: vi.fn(),
  updateBasicBooking: vi.fn(),
}));

import { getMobileUserContext } from "~/modules/api/mobile-auth.server";
import {
  createBooking,
  updateBasicBooking,
} from "~/modules/booking/service.server";
import { action as createAction } from "~/routes/api+/mobile+/bookings.create";
import { action as updateAction } from "~/routes/api+/mobile+/bookings.update";
import { BOOKING_DESCRIPTION_TOO_LONG_MESSAGE } from "~/utils/booking-description";
import { BOOKING_DESCRIPTION_MAX_LENGTH } from "~/utils/constants";

// @vitest-environment node

/** Each mobile booking write route, with the extra body field it needs. */
const ROUTES = [
  { name: "create", action: createAction, extra: {} },
  { name: "update", action: updateAction, extra: { bookingId: "booking-1" } },
] as const;

/**
 * Posts a booking with the given description to one of the write routes.
 *
 * @param route - The route under test
 * @param description - The description to submit
 * @returns The response status and parsed JSON body
 */
async function submit(route: (typeof ROUTES)[number], description: string) {
  const response = await (route.action({
    request: new Request(
      `http://localhost/api/mobile/bookings/${route.name}?orgId=org-1`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer t",
        },
        body: JSON.stringify({
          ...route.extra,
          name: "ZZ Test Booking",
          description,
          custodianTeamMemberId: "tm-1",
          startDate: "2099-01-01T09:00",
          endDate: "2099-01-01T17:00",
          timeZone: "UTC",
        }),
      }
    ),
    params: {},
    context: {},
  } as never) as unknown as Promise<Response>);
  return { status: response.status, body: await response.json() };
}

describe.each(ROUTES)(
  "POST /api/mobile/bookings/$name: description limit",
  (route) => {
    beforeEach(() => vi.clearAllMocks());

    it("refuses a description over the limit with the form's message", async () => {
      const { status, body } = await submit(
        route,
        "x".repeat(BOOKING_DESCRIPTION_MAX_LENGTH + 1)
      );

      expect(status).toBe(400);
      expect(body.error.message).toBe(BOOKING_DESCRIPTION_TOO_LONG_MESSAGE);
      expect(createBooking).not.toHaveBeenCalled();
      expect(updateBasicBooking).not.toHaveBeenCalled();
    });

    it("accepts a description at the limit", async () => {
      await submit(route, "x".repeat(BOOKING_DESCRIPTION_MAX_LENGTH));

      // Passing validation is proven by reaching the next step.
      expect(getMobileUserContext).toHaveBeenCalledTimes(1);
    });
  }
);
