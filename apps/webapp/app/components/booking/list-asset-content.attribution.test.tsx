/**
 * The "Checked out on / by" and "Checked in on / by" cells of a booking row.
 *
 * The cells name the person and time recorded on the row's own slice markers,
 * whatever path moved the asset, and fall back to the progressive session
 * records for a slice without markers.
 *
 * @see {@link file://./list-asset-content.tsx}
 */
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessFor } from "@helpers/role-access";

import type { AssetWithBooking } from "~/routes/_layout+/bookings.$bookingId.overview.manage-assets";
import ListAssetContent from "./list-asset-content";

// why: the status badge pulls in tooltip and out-of-service rendering this
// test does not look at
vi.mock("../assets/asset-status-badge", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  AssetStatusBadge: () => <span>status</span>,
}));

// why: image resolution fetches signed URLs, irrelevant to the cells under test
vi.mock("../assets/asset-image", () => ({
  AssetImage: () => <span />,
}));

// why: DateS reads the user's locale and time zone from the root loader,
// which is not mounted here; render the raw value so the test can match it
vi.mock("../shared/date", () => ({
  DateS: ({ date }: { date: string }) => <span>{String(date)}</span>,
}));

// why: the bulk checkbox reads list selection atoms outside this row's concern
vi.mock("../list/bulk-actions/bulk-list-item-checkbox", () => ({
  default: () => <td />,
}));

// why: the actions dropdown pulls in dialogs and fetchers this test does not use
vi.mock("./asset-row-actions-dropdown", () => ({
  AssetRowActionsDropdown: () => <span />,
}));

const mockUseLoaderData = vi.fn();

// why: the row reads the booking and its attribution from the overview loader
vi.mock("react-router", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("react-router")),
  useLoaderData: () => mockUseLoaderData(),
}));

// why: the hook reads the `_layout` loader, which is not mounted here
vi.mock("~/hooks/use-organization-roles", () => ({
  useOrganizationRoles: () => [],
}));

// why: the hook reads the `_layout` loader, which is not mounted here
vi.mock("~/hooks/use-role-access", () => ({
  useRoleAccess: () => accessFor([]),
}));

// why: the hook reads the session user from the root loader
vi.mock("~/hooks/use-user-data", () => ({
  useUserData: () => ({ id: "user-viewer" }),
}));

// why: the hook reads the current workspace from the `_layout` loader
vi.mock("~/hooks/use-current-organization", () => ({
  useCurrentOrganization: () => ({
    barcodesEnabled: false,
    qrIdDisplayPreference: "QR_ID",
  }),
}));

const checkedOutBy = {
  id: "user-out",
  firstName: "Olivia",
  lastName: "Legal",
  displayName: "Liv Out",
  profilePicture: null,
};
const checkedInBy = {
  id: "user-in",
  firstName: "Ivan",
  lastName: "Legal",
  displayName: "Van In",
  profilePicture: null,
};

const camera = {
  id: "asset-camera",
  bookingAssetId: "ba-camera",
  title: "ZZ Test Camera",
  type: "INDIVIDUAL",
  status: "AVAILABLE",
  bookings: [],
  bookingAssets: [],
  availableToBook: true,
  archivedAt: null,
  outOfServiceAt: null,
  outOfServiceReason: null,
  outOfServiceUntil: null,
  category: null,
  tags: [],
  qrCodes: [],
  barcodes: [],
  assetKits: [],
} as unknown as AssetWithBooking;

/** Renders one row with every attribution column shown, as on a finished booking. */
function renderRow({
  partialCheckinDetails = {},
  partialCheckoutDetails = {},
}: {
  partialCheckinDetails?: Parameters<
    typeof ListAssetContent
  >[0]["partialCheckinDetails"];
  partialCheckoutDetails?: Parameters<
    typeof ListAssetContent
  >[0]["partialCheckoutDetails"];
} = {}) {
  render(
    <MemoryRouter>
      <table>
        <tbody>
          <tr data-testid="row">
            <ListAssetContent
              item={camera}
              partialCheckinDetails={partialCheckinDetails}
              shouldShowCheckinColumns
              partialCheckoutDetails={partialCheckoutDetails}
              shouldShowCheckoutColumns
            />
          </tr>
        </tbody>
      </table>
    </MemoryRouter>
  );
  return within(screen.getByTestId("row"));
}

describe("ListAssetContent attribution cells", () => {
  beforeEach(() => {
    mockUseLoaderData.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("names who checked the slice out and in, and when, from its markers when no session was recorded", () => {
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-1", status: "COMPLETE", custodianUser: null },
      sliceAttribution: {
        "ba-camera": {
          checkedOut: { at: "2026-12-01T09:00:00.000Z", by: checkedOutBy },
          checkedIn: { at: "2026-12-03T17:30:00.000Z", by: checkedInBy },
        },
      },
    });

    const row = renderRow();

    expect(row.getByText("2026-12-01T09:00:00.000Z")).toBeInTheDocument();
    expect(row.getByText("Liv Out")).toBeInTheDocument();
    expect(row.getByText("2026-12-03T17:30:00.000Z")).toBeInTheDocument();
    expect(row.getByText("Van In")).toBeInTheDocument();
    expect(row.queryByText("Olivia Legal")).not.toBeInTheDocument();
  });

  it("still names the progressive session's user and time for a slice with no markers", () => {
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-2", status: "ONGOING", custodianUser: null },
      sliceAttribution: {},
    });

    const row = renderRow({
      partialCheckoutDetails: {
        "asset-camera": {
          checkoutDate: "2026-11-20T08:00:00.000Z",
          checkedOutBy,
        },
      },
      partialCheckinDetails: {
        "asset-camera": {
          checkinDate: "2026-11-21T12:00:00.000Z",
          checkedInBy,
        },
      },
    });

    expect(row.getByText("2026-11-20T08:00:00.000Z")).toBeInTheDocument();
    expect(row.getByText("Liv Out")).toBeInTheDocument();
    expect(row.getByText("2026-11-21T12:00:00.000Z")).toBeInTheDocument();
    expect(row.getByText("Van In")).toBeInTheDocument();
  });
});
