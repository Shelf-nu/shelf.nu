/**
 * Loader tests for the `/bookings/:bookingId` layout route.
 *
 * The layout loads the booking header (name, status, schedule, custodian user
 * id) for every child route. React Router serializes that loader data into the
 * document even when a child route answers 403, so the layout must refuse a
 * member who may not see the booking on its own, with the same `canSeeBooking`
 * rule the overview and activity children apply.
 *
 * @see {@link file://./../../../app/routes/_layout+/bookings.$bookingId.tsx}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessFor } from "@helpers/role-access";
import { createLoaderArgs } from "@mocks/remix";

import * as bookingService from "~/modules/booking/service.server";
import { loader } from "~/routes/_layout+/bookings.$bookingId";
import * as rolesServer from "~/utils/roles.server";

// @vitest-environment node

// why: the route's visibility gate is under test; permission resolution is
// stubbed so each case controls the caller's role access directly.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: the header lookup hits the database; stub it so the booking's custody
// links are the only input driving the gate.
vi.mock("~/modules/booking/service.server", () => ({
  getBookingHeaderData: vi.fn(),
}));

const CALLER_ID = "user-caller";

const mockContext = {
  getSession: () => ({ userId: CALLER_ID }),
  appVersion: "1.0.0",
  isAuthenticated: true,
  setSession: vi.fn(),
  destroySession: vi.fn(),
  errorMessage: null,
} as any;

/** A booking whose custody belongs to someone other than the caller. */
const otherUsersBooking = {
  id: "booking-1",
  name: "ZZ Test Booking",
  status: "RESERVED",
  from: new Date("2026-12-10T09:00:00Z"),
  to: new Date("2026-12-11T17:00:00Z"),
  custodianUserId: "user-owner",
  custodianTeamMember: { userId: "user-owner" },
  organizationId: "org-1",
  approvedAt: null,
};

function callLoader() {
  return loader(
    createLoaderArgs({
      request: new Request("http://localhost/bookings/booking-1"),
      params: { bookingId: "booking-1" },
      context: mockContext,
    })
  );
}

function asRole(
  roles: Parameters<typeof accessFor>[0],
  workspace?: Parameters<typeof accessFor>[1]
) {
  vi.mocked(rolesServer.requirePermission).mockResolvedValue({
    organizationId: "org-1",
    userOrganizations: [],
    access: accessFor(roles, workspace),
  } as any);
}

describe("bookings.$bookingId layout loader: booking visibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(bookingService.getBookingHeaderData).mockResolvedValue(
      otherUsersBooking as any
    );
  });

  it("refuses a self-service member another user's booking, returning none of its fields", async () => {
    asRole(["SELF_SERVICE"]);

    const rejection = await callLoader().then(
      () => {
        throw new Error("expected the loader to refuse");
      },
      (thrown: unknown) => thrown
    );

    expect(rejection).toMatchObject({ init: { status: 403 } });
    const serialized = JSON.stringify(rejection);
    expect(serialized).not.toContain(otherUsersBooking.name);
    expect(serialized).not.toContain("user-owner");
  });

  it("refuses a base member another user's booking", async () => {
    asRole(["BASE"]);

    await expect(callLoader()).rejects.toMatchObject({
      init: { status: 403 },
    });
  });

  it("serves a self-service member their own booking", async () => {
    asRole(["SELF_SERVICE"]);
    vi.mocked(bookingService.getBookingHeaderData).mockResolvedValue({
      ...otherUsersBooking,
      custodianUserId: CALLER_ID,
      custodianTeamMember: { userId: CALLER_ID },
    } as any);

    const response = (await callLoader()) as any;

    expect(response.booking.id).toBe("booking-1");
  });

  it("serves a booking held through the caller's team-member link alone", async () => {
    asRole(["SELF_SERVICE"]);
    vi.mocked(bookingService.getBookingHeaderData).mockResolvedValue({
      ...otherUsersBooking,
      custodianUserId: null,
      custodianTeamMember: { userId: CALLER_ID },
    } as any);

    const response = (await callLoader()) as any;

    expect(response.booking.id).toBe("booking-1");
  });

  it("serves another user's booking when the workspace lets self-service see all bookings", async () => {
    asRole(["SELF_SERVICE"], { selfServiceCanSeeBookings: true });

    const response = (await callLoader()) as any;

    expect(response.booking.id).toBe("booking-1");
  });

  it("serves another user's booking to an admin", async () => {
    asRole(["ADMIN"]);

    const response = (await callLoader()) as any;

    expect(response.header.title).toBe(otherUsersBooking.name);
  });
});
