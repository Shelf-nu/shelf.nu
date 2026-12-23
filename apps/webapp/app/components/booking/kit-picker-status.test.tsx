/**
 * KitPickerStatus: a kit row in the booking's kit picker never calls a kit
 * with an out-of-service member available. Its badge reads "Out of service",
 * as on the kit lists, and the label beside it says what that means for the
 * booking.
 *
 * @see {@link file://./kit-picker-status.tsx}
 */
import type { ReactNode } from "react";
import { AssetStatus, AssetType, BookingStatus } from "@prisma/client";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KitForBooking } from "~/routes/_layout+/bookings.$bookingId.overview.manage-kits";
import { KitPickerStatus } from "./kit-picker-status";

const mockUseLoaderData = vi.fn();

// why: the availability label reads the current booking from route loader
// data, and there is no router around a component rendered on its own.
vi.mock("react-router", async () => {
  const actual = (await vi.importActual("react-router")) as Record<
    string,
    unknown
  >;
  return {
    ...actual,
    useLoaderData: () => mockUseLoaderData(),
  };
});

// why: the label's tooltip links through the shared Button, which needs
// router context this test does not mount.
vi.mock("../shared/button", () => ({
  Button: ({ children }: { children: ReactNode }) => (
    <a href="/test">{children}</a>
  ),
}));

/**
 * Camera Kit, available, holding a tripod in service and a drill.
 *
 * @param drillOutOfServiceAt - When the drill was taken out of service, null
 *   while it is in service
 */
function cameraKit(drillOutOfServiceAt: Date | null): KitForBooking {
  const member = (id: string, title: string, outOfServiceAt: Date | null) => ({
    id: `ak-${id}`,
    asset: {
      id,
      title,
      type: AssetType.INDIVIDUAL,
      status: AssetStatus.AVAILABLE,
      availableToBook: true,
      archivedAt: null,
      outOfServiceAt,
      custody: null,
      bookingAssets: [],
    },
  });
  return {
    id: "kit-1",
    name: "Camera Kit",
    status: "AVAILABLE",
    assetKits: [
      member("a1", "Tripod", null),
      member("a2", "Drill", drillOutOfServiceAt),
    ],
  } as unknown as KitForBooking;
}

describe("KitPickerStatus", () => {
  beforeEach(() => {
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-1", status: BookingStatus.DRAFT },
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("reads Out of service, not Available, for a kit with an out-of-service member", () => {
    render(
      <KitPickerStatus
        kit={cameraKit(new Date("2026-11-20T09:00:00.000Z"))}
        isCheckedOutInCurrentBooking={false}
      />
    );

    expect(screen.getByText("Out of service")).toBeInTheDocument();
    expect(screen.queryByText("Available")).not.toBeInTheDocument();
    expect(
      screen.getByText("Contains out-of-service assets")
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Has out-of-service asset")
    ).not.toBeInTheDocument();
  });

  it("reads Available, with no label, for a kit whose members are all in service", () => {
    render(
      <KitPickerStatus
        kit={cameraKit(null)}
        isCheckedOutInCurrentBooking={false}
      />
    );

    expect(screen.getByText("Available")).toBeInTheDocument();
    expect(screen.queryByText("Out of service")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Contains out-of-service assets")
    ).not.toBeInTheDocument();
  });
});
