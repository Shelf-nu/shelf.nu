/**
 * When the booking assets table shows its "Checked out on / by" and
 * "Checked in on / by" columns: once a slice marker or a session record says
 * something on the booking went out, or came back.
 *
 * @see {@link file://./booking-assets-column.tsx}
 */
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accessFor } from "@helpers/role-access";

import { BookingAssetsColumn } from "./booking-assets-column";

const mockUseLoaderData = vi.fn();

// why: the column reads the booking, its rows and their attribution from the
// overview loader, which is not mounted here
vi.mock("react-router", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("react-router")),
  useLoaderData: () => mockUseLoaderData(),
}));

// why: the hook reads the `_layout` loader, which is not mounted here
vi.mock("~/hooks/use-role-access", () => ({
  useRoleAccess: () => accessFor([]),
}));

// why: bulk actions read workspace roles and selection atoms, outside the
// column gate under test
vi.mock("~/hooks/use-booking-bulk-actions", () => ({
  useBookingBulkActions: () => ({ hasAny: false }),
}));

// why: the hook measures the window, which the gate does not depend on
vi.mock("~/hooks/use-viewport-height", () => ({
  useViewportHeight: () => ({ isMd: true }),
}));

// why: the row renders cells this test does not look at; the gate is the header
vi.mock("./list-asset-content", () => ({
  default: () => <td />,
}));

// why: the reservations section, filters, pagination, title and bulk menu
// each read loaders or atoms outside the column gate under test
vi.mock("./booking-model-reservations-section", () => ({
  BookingModelReservationsSection: () => null,
}));
vi.mock("./booking-assets-filters", () => ({
  BookingAssetsFilters: () => null,
}));
vi.mock("./booking-pagination", () => ({
  BookingPagination: () => null,
}));
vi.mock("./list-bulk-actions-dropdown", () => ({
  default: () => null,
}));
vi.mock("../list/list-title", () => ({
  default: () => null,
}));

// why: the shared list header reads the asset index view settings; a plain
// header row keeps the column headings this test reads
vi.mock("../list/list-header", () => ({
  ListHeader: ({ children }: { children: ReactNode }) => (
    <thead>
      <tr>{children}</tr>
    </thead>
  ),
}));

// why: the shared list item reads list selection state; a plain row is enough
vi.mock("../list/list-item", () => ({
  ListItem: ({ children }: { children: ReactNode }) => <tr>{children}</tr>,
}));

/** One standalone asset row on the booking. */
const items = [
  {
    id: "asset-camera",
    type: "asset",
    assets: [{ id: "asset-camera", bookingAssetId: "ba-camera" }],
  },
];

/**
 * Renders the column for a booking, by default COMPLETE with no progressive
 * session records.
 */
function renderColumn(
  sliceAttribution: unknown,
  {
    status = "COMPLETE",
    hasPartialCheckins = false,
    checkedOutAssetIds = [] as string[],
  }: {
    status?: string;
    hasPartialCheckins?: boolean;
    checkedOutAssetIds?: string[];
  } = {}
) {
  mockUseLoaderData.mockReturnValue({
    userId: "user-viewer",
    booking: {
      id: "booking-1",
      status,
      from: "2026-12-01T09:00:00.000Z",
      to: "2026-12-03T17:00:00.000Z",
      custodianUser: null,
      modelRequests: [],
    },
    items,
    partialCheckinDetails: {},
    partialCheckinProgress: { hasPartialCheckins },
    partialCheckoutDetails: {},
    checkedOutAssetIds,
    sliceAttribution,
    modelShortfalls: [],
  });
  render(
    <MemoryRouter>
      <BookingAssetsColumn />
    </MemoryRouter>
  );
}

describe("BookingAssetsColumn attribution columns", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows the check-out and check-in columns from slice markers alone", () => {
    renderColumn({
      slices: {
        "ba-camera": {
          checkedOut: { at: "2026-12-01T09:00:00.000Z", byId: "user-out" },
          checkedIn: { at: "2026-12-03T17:30:00.000Z", byId: "user-in" },
        },
      },
      users: {},
    });

    expect(screen.getByText(/Checked out on/)).toBeInTheDocument();
    expect(screen.getByText(/Checked out by/)).toBeInTheDocument();
    expect(screen.getByText(/Checked in on/)).toBeInTheDocument();
    expect(screen.getByText(/Checked in by/)).toBeInTheDocument();
  });

  it("shows the check-out columns but not the check-in ones while the slice is still out", () => {
    renderColumn({
      slices: {
        "ba-camera": {
          checkedOut: { at: "2026-12-01T09:00:00.000Z", byId: "user-out" },
          checkedIn: null,
        },
      },
      users: {},
    });

    expect(screen.getByText(/Checked out on/)).toBeInTheDocument();
    expect(screen.queryByText(/Checked in on/)).not.toBeInTheDocument();
  });

  it("shows neither on a DRAFT booking, even when its slices carry markers", () => {
    renderColumn(
      {
        slices: {
          "ba-camera": {
            checkedOut: { at: "2026-12-01T09:00:00.000Z", byId: "user-out" },
            checkedIn: { at: "2026-12-03T17:30:00.000Z", byId: "user-in" },
          },
        },
        users: {},
      },
      { status: "DRAFT" }
    );

    expect(screen.queryByText(/Checked out on/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Checked in on/)).not.toBeInTheDocument();
  });

  it("shows both from the session records alone when no slice has an entry", () => {
    renderColumn(
      { slices: {}, users: {} },
      { hasPartialCheckins: true, checkedOutAssetIds: ["asset-camera"] }
    );

    expect(screen.getByText(/Checked out on/)).toBeInTheDocument();
    expect(screen.getByText(/Checked in on/)).toBeInTheDocument();
  });

  it("hides both when neither a marker nor a session record says anything moved", () => {
    renderColumn({ slices: {}, users: {} });

    expect(screen.queryByText(/Checked out on/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Checked in on/)).not.toBeInTheDocument();
  });
});
