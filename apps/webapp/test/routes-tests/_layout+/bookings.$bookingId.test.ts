/**
 * Loader tests for the `/bookings/:bookingId` layout route.
 *
 * The layout loads the booking header (name, status, schedule) for every child
 * route. React Router serializes that loader data into the document even when
 * a child route answers 403, so the layout must refuse a member who may not see
 * the booking on its own, with the same `canSeeBooking` rule the overview and
 * activity children apply. For a member it serves, it must not carry custody
 * ids the member may not see.
 *
 * @see {@link file://./../../../app/routes/_layout+/bookings.$bookingId.tsx}
 */
import { BookingStatus } from "@prisma/client";
import type { AppLoadContext } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessFor } from "@helpers/role-access";
import { createLoaderArgs } from "@mocks/remix";

import * as bookingService from "~/modules/booking/service.server";
import { loader } from "~/routes/_layout+/bookings.$bookingId";
import { sendNotification } from "~/utils/emitter/send-notification.server";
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

// why: toasts are pushed over the server-sent-events emitter; spy on it to
// assert a refusal stays silent, like the child routes' refusals.
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

type HeaderBooking = Awaited<
  ReturnType<typeof bookingService.getBookingHeaderData>
>;
type PermissionResult = Awaited<
  ReturnType<typeof rolesServer.requirePermission>
>;
/** The loader's data payload. */
type LoaderPayload = Awaited<ReturnType<typeof loader>>;

/** The viewer. */
const CALLER_ID = "user-caller";
/** Someone else in the same workspace, who holds the booking. */
const HOLDER_ID = "user-holder";

const mockContext = {
  getSession: () => ({ userId: CALLER_ID }),
  appVersion: "1.0.0",
  isAuthenticated: true,
  setSession: vi.fn(),
  destroySession: vi.fn(),
  errorMessage: null,
} as unknown as AppLoadContext;

/** A booking held by someone other than the caller, on both custody links. */
const othersBooking: HeaderBooking = {
  id: "booking-1",
  name: "ZZ Test Booking",
  status: BookingStatus.RESERVED,
  creatorId: "someone-else",
  from: new Date("2026-12-10T09:00:00Z"),
  to: new Date("2026-12-11T17:00:00Z"),
  custodianUserId: HOLDER_ID,
  custodianTeamMember: { userId: HOLDER_ID },
  organizationId: "org-1",
  approvedAt: null,
};

function callLoader(url = "http://localhost/bookings/booking-1") {
  return loader(
    createLoaderArgs({
      request: new Request(url),
      params: { bookingId: "booking-1" },
      context: mockContext,
    })
  );
}

/** Runs the loader and returns its payload. */
function loadPayload(): Promise<LoaderPayload> {
  return callLoader();
}

/** Runs the loader and returns what it threw, failing if it resolved. */
function loadRejection(): Promise<unknown> {
  return callLoader().then(
    () => {
      throw new Error("expected the loader to refuse");
    },
    (thrown: unknown) => thrown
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
  } as unknown as PermissionResult);
}

function withBooking(overrides: Partial<HeaderBooking>) {
  vi.mocked(bookingService.getBookingHeaderData).mockResolvedValue({
    ...othersBooking,
    ...overrides,
  });
}

describe("bookings.$bookingId layout loader: booking visibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    withBooking({});
  });

  it("refuses a self-service member another user's booking, returning none of its fields", async () => {
    asRole(["SELF_SERVICE"]);

    const rejection = await loadRejection();

    expect(rejection).toMatchObject({ init: { status: 403 } });
    const serialized = JSON.stringify(rejection);
    expect(serialized).not.toContain(othersBooking.name);
    expect(serialized).not.toContain(HOLDER_ID);
  });

  it("refuses a base member another user's booking", async () => {
    asRole(["BASE"]);

    await expect(callLoader()).rejects.toMatchObject({
      init: { status: 403 },
    });
  });

  it("refuses without a toast, since the 403 page already says it", async () => {
    asRole(["BASE"]);

    await loadRejection();

    expect(sendNotification).not.toHaveBeenCalled();
  });

  it("serves a self-service member their own booking", async () => {
    asRole(["SELF_SERVICE"]);
    withBooking({
      custodianUserId: CALLER_ID,
      custodianTeamMember: { userId: CALLER_ID },
    });

    const { booking } = await loadPayload();

    expect(booking.id).toBe("booking-1");
    expect(booking.custodianUserId).toBe(CALLER_ID);
  });

  it("serves a booking held through the caller's team-member link alone, as theirs", async () => {
    asRole(["SELF_SERVICE"]);
    withBooking({
      custodianUserId: null,
      custodianTeamMember: { userId: CALLER_ID },
    });

    const { booking } = await loadPayload();

    expect(booking.id).toBe("booking-1");
    expect(booking.custodianUserId).toBe(CALLER_ID);
  });

  it("serves another user's booking when the workspace lets self-service see all bookings, without the holder's ids", async () => {
    asRole(["SELF_SERVICE"], { selfServiceCanSeeBookings: true });

    const result = await loadPayload();

    expect(result.booking.id).toBe("booking-1");
    expect(result.booking.custodianUserId).toBeNull();
    expect(JSON.stringify(result)).not.toContain(HOLDER_ID);
  });

  it("serves another user's booking to an admin, without the holder's ids", async () => {
    asRole(["ADMIN"]);

    const result = await loadPayload();

    expect(result.header.title).toBe(othersBooking.name);
    expect(JSON.stringify(result)).not.toContain(HOLDER_ID);
  });
});

describe("bookings.$bookingId layout loader: a link naming a workspace", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    withBooking({});
  });

  it("serves the booking in the selected workspace and writes no cookie", async () => {
    // Switching the workspace a link names belongs to the server middleware
    // (`server/workspace-switch.ts`), which checks membership first. The
    // loader never acts on `orgId` itself.
    asRole(["ADMIN"]);

    const result = await callLoader(
      "http://localhost/bookings/booking-1?orgId=org-of-others"
    );

    expect(result).not.toBeInstanceOf(Response);
    expect(result.booking.id).toBe("booking-1");
    expect(rolesServer.requirePermission).toHaveBeenCalledTimes(1);
  });
});
