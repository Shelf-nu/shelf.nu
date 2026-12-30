/**
 * Render tests for `AvailabilityLabel`'s "Reserved by model" badge: when it
 * shows, when it stays hidden, and which reasons outrank it.
 *
 * @see {@link file://./availability-label.tsx}
 */
import type { ReactNode } from "react";
import { AssetStatus, AssetType, BookingStatus } from "@prisma/client";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AssetWithBooking } from "~/routes/_layout+/bookings.$bookingId.overview.manage-assets";
import type { KitForBooking } from "~/routes/_layout+/bookings.$bookingId.overview.manage-kits";
import { AvailabilityLabel, KitAvailabilityLabel } from "./availability-label";

const mockUseLoaderData = vi.fn();

// why: the label reads the current booking from route loader data, and there
// is no router around a component rendered on its own.
vi.mock("react-router", async () => {
  const actual = (await vi.importActual("react-router")) as Record<
    string,
    unknown
  >;
  return {
    ...actual,
    useLoaderData: () => mockUseLoaderData(),
    Link: ({ to, children, ...rest }: any) => (
      <a {...rest} href={typeof to === "string" ? to : undefined}>
        {children}
      </a>
    ),
  };
});

// why: the "Already booked" tooltip links to the conflicting booking through
// the shared Button, which needs router context this test does not mount.
vi.mock("../shared/button", () => ({
  Button: ({
    children,
    to,
    target,
  }: {
    children: ReactNode;
    to?: string;
    target?: string;
  }) => (
    <a href={to ?? "/test"} target={target}>
      {children}
    </a>
  ),
}));

/** A bookable, unheld, kit-free INDIVIDUAL unit. Overrides shape each case. */
function unit(overrides: Partial<AssetWithBooking> = {}): AssetWithBooking {
  return {
    id: "asset-1",
    title: "Suturing Practice Pad",
    type: AssetType.INDIVIDUAL,
    status: AssetStatus.AVAILABLE,
    availableToBook: true,
    custody: null,
    assetKits: [],
    bookingAssets: [],
    ...overrides,
  } as unknown as AssetWithBooking;
}

describe("AvailabilityLabel — reserved by model", () => {
  beforeEach(() => {
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-1", status: BookingStatus.DRAFT },
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows the badge when the unit's model is reserved elsewhere", () => {
    render(
      <AvailabilityLabel
        asset={unit({ modelReservedElsewhere: true })}
        isCheckedOut={false}
      />
    );

    expect(screen.getByText("Reserved by model")).toBeInTheDocument();
  });

  it("shows nothing for an available unit without the flag", () => {
    const { container } = render(
      <AvailabilityLabel asset={unit()} isCheckedOut={false} />
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("lets an administrator's unbookable flag outrank it", () => {
    render(
      <AvailabilityLabel
        asset={unit({ availableToBook: false, modelReservedElsewhere: true })}
        isCheckedOut={false}
      />
    );

    expect(screen.getByText("Unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Reserved by model")).not.toBeInTheDocument();
  });

  it("lets a concrete overlapping booking outrank it", () => {
    render(
      <AvailabilityLabel
        asset={unit({
          modelReservedElsewhere: true,
          bookingAssets: [
            {
              booking: {
                id: "other-booking",
                name: "Other booking",
                status: BookingStatus.RESERVED,
              },
            },
          ] as unknown as AssetWithBooking["bookingAssets"],
        })}
        isCheckedOut={false}
      />
    );

    expect(screen.getByText("Already booked")).toBeInTheDocument();
    expect(screen.queryByText("Reserved by model")).not.toBeInTheDocument();
  });

  it("lets a unit that is checked out outrank it", () => {
    render(
      <AvailabilityLabel
        asset={unit({
          status: AssetStatus.CHECKED_OUT,
          modelReservedElsewhere: true,
        })}
        isCheckedOut
      />
    );

    // The unit-level reason describes this unit; the pool reason does not.
    expect(screen.getByText("Checked out")).toBeInTheDocument();
    expect(screen.queryByText("Reserved by model")).not.toBeInTheDocument();
  });
});

describe("AvailabilityLabel: the booking that holds the asset", () => {
  beforeEach(() => {
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-1", status: BookingStatus.DRAFT },
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  /** A unit held by another booking in the given status. */
  function heldBy(status: BookingStatus, overrides = {}) {
    return unit({
      ...overrides,
      bookingAssets: [
        { booking: { id: "other-booking", name: "Other booking", status } },
      ] as unknown as AssetWithBooking["bookingAssets"],
    });
  }

  it("links an already booked asset to that booking, in a popover the keyboard can enter", async () => {
    render(
      <AvailabilityLabel
        asset={heldBy(BookingStatus.RESERVED)}
        isCheckedOut={false}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Already booked" }));

    const link = await screen.findByRole("link", { name: "Other booking" });
    expect(link).toHaveAttribute("href", "/bookings/other-booking");
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("links a checked out asset to the booking it is out on", async () => {
    // A booking that is itself out reads "Checked out", not "Already booked".
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-1", status: BookingStatus.ONGOING },
    });
    render(
      <AvailabilityLabel
        asset={heldBy(BookingStatus.ONGOING, {
          status: AssetStatus.CHECKED_OUT,
        })}
        isCheckedOut
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Checked out" }));

    const link = await screen.findByRole("link", { name: "Other booking" });
    expect(link).toHaveAttribute("href", "/bookings/other-booking");
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("keeps a plain tooltip chip when no booking is named", () => {
    render(
      <AvailabilityLabel
        asset={unit({ status: AssetStatus.CHECKED_OUT })}
        isCheckedOut
      />
    );

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Checked out")).toHaveAttribute("tabindex", "0");
  });
});

describe("AvailabilityLabel: out of service", () => {
  const OUT = new Date("2026-11-20T09:00:00.000Z");
  const OUT_OF_SERVICE_SENTENCE =
    "An out-of-service asset can't be added to a booking, reserved or checked out until it is put back in service.";

  /** Opens the badge's tooltip the way keyboard focus does, and returns it. */
  function tooltipOf(badgeText: string) {
    fireEvent.focus(screen.getByText(badgeText));
    return screen.getByRole("tooltip");
  }

  beforeEach(() => {
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-1", status: BookingStatus.DRAFT },
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("reads Unavailable and explains the out-of-service state, before an administrator's unbookable flag", () => {
    render(
      <AvailabilityLabel
        asset={unit({ outOfServiceAt: OUT, availableToBook: false })}
        isCheckedOut={false}
      />
    );

    // The status slot already says "Out of service"; the label does not repeat it.
    expect(screen.queryByText("Out of service")).not.toBeInTheDocument();
    const tooltip = tooltipOf("Unavailable");
    expect(tooltip).toHaveTextContent("Asset is out of service");
    expect(tooltip).toHaveTextContent(OUT_OF_SERVICE_SENTENCE);
    expect(tooltip).not.toHaveTextContent("Asset is unavailable for bookings");
  });

  it("keeps the unbookable explanation for a unit that is only unbookable", () => {
    render(
      <AvailabilityLabel
        asset={unit({ availableToBook: false })}
        isCheckedOut={false}
      />
    );

    expect(tooltipOf("Unavailable")).toHaveTextContent(
      "Asset is unavailable for bookingsThis asset is marked as unavailable for bookings by an administrator."
    );
  });

  it("outranks custody, which an out-of-service unit may still be in", () => {
    render(
      <AvailabilityLabel
        asset={unit({
          outOfServiceAt: OUT,
          status: AssetStatus.IN_CUSTODY,
          custody: [{ id: "c1" }],
        } as unknown as Partial<AssetWithBooking>)}
        isCheckedOut={false}
      />
    );

    expect(tooltipOf("Unavailable")).toHaveTextContent(
      "Asset is out of service"
    );
    expect(screen.queryByText("In custody")).not.toBeInTheDocument();
  });

  it("says nothing about a unit this booking already sent out: it may come back", () => {
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-1", status: BookingStatus.ONGOING },
    });
    const { container } = render(
      <AvailabilityLabel
        asset={unit({
          outOfServiceAt: OUT,
          status: AssetStatus.CHECKED_OUT,
          bookingAssets: [
            {
              checkedOutAt: OUT,
              booking: {
                id: "booking-1",
                name: "This booking",
                status: BookingStatus.ONGOING,
              },
            },
          ] as unknown as AssetWithBooking["bookingAssets"],
        })}
        isCheckedOut={false}
      />
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("leaves an archived unit to the archived rule", () => {
    const { container } = render(
      <AvailabilityLabel
        asset={unit({ outOfServiceAt: OUT, archivedAt: OUT })}
        isCheckedOut={false}
      />
    );

    expect(screen.queryByText("Out of service")).not.toBeInTheDocument();
    expect(container).toBeEmptyDOMElement();
  });

  it("is still outranked by a row already on this booking", () => {
    render(
      <AvailabilityLabel
        asset={unit({ outOfServiceAt: OUT })}
        isCheckedOut={false}
        isAlreadyAdded
      />
    );

    expect(
      screen.getByText("Already added to this booking")
    ).toBeInTheDocument();
    expect(screen.queryByText("Unavailable")).not.toBeInTheDocument();
  });
});

describe("KitAvailabilityLabel: out of service", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("labels a kit with an out-of-service member and names it", () => {
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-1", status: BookingStatus.DRAFT },
    });
    const kit = {
      id: "kit-1",
      status: "AVAILABLE",
      assetKits: [
        {
          id: "ak-1",
          asset: {
            id: "m1",
            title: "Drill",
            type: AssetType.INDIVIDUAL,
            status: AssetStatus.IN_CUSTODY,
            availableToBook: true,
            archivedAt: null,
            outOfServiceAt: new Date("2026-11-20T09:00:00.000Z"),
            custody: [{ id: "c1" }],
            bookingAssets: [],
          },
        },
      ],
    } as unknown as KitForBooking;

    render(<KitAvailabilityLabel kit={kit} />);

    // Before "In custody": the member being out of service is the reason the
    // kit cannot be booked at all.
    expect(
      screen.getByText("Contains out-of-service assets")
    ).toBeInTheDocument();
    expect(screen.queryByText("In custody")).not.toBeInTheDocument();
  });
});
