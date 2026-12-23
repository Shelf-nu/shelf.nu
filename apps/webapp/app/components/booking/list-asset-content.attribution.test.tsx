/**
 * The "Checked out on / by" and "Checked in on / by" cells of a booking row.
 *
 * The cells name the person and time recorded on the row's own slice markers,
 * whatever path moved the asset, and fall back to the progressive session
 * records only for a slice the markers do not answer for. The same markers
 * decide whether a finished booking's row reads Returned.
 *
 * @see {@link file://./list-asset-content.tsx}
 */
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessFor } from "@helpers/role-access";

import { buildSliceAttribution } from "~/modules/booking/slice-attribution";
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

/** The loader's attribution with the users named once. */
const users = { "user-out": checkedOutBy, "user-in": checkedInBy };

/** Renders one row with every attribution column shown, as on a finished booking. */
function renderRow({
  item = camera,
  partialCheckinDetails = {},
  partialCheckoutDetails = {},
  hasCheckoutSessions = false,
}: {
  item?: AssetWithBooking;
  /** Whether the booking has any check-out session; stated by each case. */
  hasCheckoutSessions?: boolean;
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
              item={item}
              partialCheckinDetails={partialCheckinDetails}
              shouldShowCheckinColumns
              partialCheckoutDetails={partialCheckoutDetails}
              hasCheckoutSessions={hasCheckoutSessions}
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
        slices: {
          "ba-camera": {
            checkedOut: { at: "2026-12-01T09:00:00.000Z", byId: "user-out" },
            checkedIn: { at: "2026-12-03T17:30:00.000Z", byId: "user-in" },
          },
        },
        users,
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
      sliceAttribution: { slices: {}, users: {} },
    });

    const row = renderRow({
      hasCheckoutSessions: true,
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

  it("does not show an earlier session check-in beside a new check-out", () => {
    // Checked in by a progressive batch, then sent out again with the header
    // Check out button, which stamps a new check-out marker and clears the
    // check-in marker. (A progressive re-checkout keeps the first marker; its
    // session dates the new trip, see the test below.)
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-3", status: "ONGOING", custodianUser: null },
      sliceAttribution: {
        slices: {
          "ba-camera": {
            checkedOut: { at: "2026-12-05T10:00:00.000Z", byId: "user-out" },
            checkedIn: null,
          },
        },
        users,
      },
    });

    const row = renderRow({
      partialCheckinDetails: {
        "asset-camera": {
          checkinDate: "2026-12-02T12:00:00.000Z",
          checkedInBy,
        },
      },
    });

    expect(row.getByText("2026-12-05T10:00:00.000Z")).toBeInTheDocument();
    expect(row.queryByText("2026-12-02T12:00:00.000Z")).not.toBeInTheDocument();
    expect(row.queryByText("Van In")).not.toBeInTheDocument();
  });

  it("takes the marker over the session record when both exist", () => {
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-4", status: "ONGOING", custodianUser: null },
      sliceAttribution: {
        slices: {
          "ba-camera": {
            checkedOut: { at: "2026-12-05T10:00:00.000Z", byId: "user-in" },
            checkedIn: null,
          },
        },
        users,
      },
    });

    const row = renderRow({
      hasCheckoutSessions: true,
      partialCheckoutDetails: {
        "asset-camera": {
          checkoutDate: "2026-11-20T08:00:00.000Z",
          checkedOutBy,
        },
      },
    });

    expect(row.getByText("2026-12-05T10:00:00.000Z")).toBeInTheDocument();
    expect(row.getByText("Van In")).toBeInTheDocument();
    expect(row.queryByText("2026-11-20T08:00:00.000Z")).not.toBeInTheDocument();
    expect(row.queryByText("Liv Out")).not.toBeInTheDocument();
  });

  it("names the later session's user and time for a slice scanned out again", () => {
    // User A scanned the camera's slice out; it came back; user B scanned the
    // same slice out again. Progressive check-out keeps A's first marker, and
    // B's session dates the trip that is out now.
    const attribution = buildSliceAttribution(
      [
        {
          id: "ba-camera",
          assetId: "asset-camera",
          checkedOutAt: new Date("2026-12-01T09:00:00.000Z"),
          checkedOutById: "user-out",
          checkedInAt: null,
          checkedInById: null,
        },
      ],
      [checkedOutBy, checkedInBy],
      [
        {
          bookingAssetIds: ["ba-camera"],
          assetIds: ["asset-camera"],
          at: new Date("2026-12-01T09:00:00.000Z"),
          byId: "user-out",
        },
        {
          bookingAssetIds: ["ba-camera"],
          assetIds: ["asset-camera"],
          at: new Date("2026-12-05T10:00:00.000Z"),
          byId: "user-in",
        },
      ]
    );
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-8", status: "ONGOING", custodianUser: null },
      // As the loader serializes it: dates arrive as ISO strings.
      sliceAttribution: JSON.parse(JSON.stringify(attribution)),
    });

    const row = renderRow({
      hasCheckoutSessions: true,
      partialCheckoutDetails: {
        "asset-camera": {
          checkoutDate: "2026-12-01T09:00:00.000Z",
          checkedOutBy,
        },
      },
    });

    expect(row.getByText("2026-12-05T10:00:00.000Z")).toBeInTheDocument();
    expect(row.getByText("Van In")).toBeInTheDocument();
    expect(row.queryByText("Liv Out")).not.toBeInTheDocument();
  });

  // A deleted user's id stays on the marker, so the move is still dated; a
  // backfilled marker carries no id and builds no move at all.
  it("dates a move whose user no longer exists and names no one, not the session's user", () => {
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-5", status: "ONGOING", custodianUser: null },
      sliceAttribution: {
        slices: {
          "ba-camera": {
            checkedOut: {
              at: "2026-12-05T10:00:00.000Z",
              byId: "user-deleted",
            },
            checkedIn: null,
          },
        },
        users,
      },
    });

    const row = renderRow({
      hasCheckoutSessions: true,
      partialCheckoutDetails: {
        "asset-camera": {
          checkoutDate: "2026-11-20T08:00:00.000Z",
          checkedOutBy,
        },
      },
    });

    expect(row.getByText("2026-12-05T10:00:00.000Z")).toBeInTheDocument();
    expect(row.queryByText("Liv Out")).not.toBeInTheDocument();
  });

  it("reads Returned on a finished booking for a slice that went out, though the sessions never named its asset", () => {
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-6", status: "COMPLETE", custodianUser: null },
      sliceAttribution: {
        slices: {
          "ba-camera": {
            checkedOut: { at: "2026-12-01T09:00:00.000Z", byId: "user-out" },
            checkedIn: { at: "2026-12-03T17:30:00.000Z", byId: "user-in" },
          },
        },
        users,
      },
    });

    // Another asset was scanned out progressively; the camera went out with
    // the header button, which records no session.
    const row = renderRow({
      hasCheckoutSessions: true,
      partialCheckoutDetails: {
        "asset-other": {
          checkoutDate: "2026-12-01T08:00:00.000Z",
          checkedOutBy,
        },
      },
    });

    expect(row.getByText("Returned")).toBeInTheDocument();
  });

  it("reads Returned on a finished booking for a slice whose check-out marker is a placeholder", () => {
    // Sent out with the header button before the markers existed: the marker
    // has a time and no user, and no session names the slice.
    // The camera fills two slices of the booking (loose and in a kit), so the
    // asset-keyed session records cannot answer for this one.
    const placeholder = {
      assetId: "asset-camera",
      checkedOutAt: new Date("2026-11-20T08:00:00.000Z"),
      checkedOutById: null,
      checkedInAt: null,
      checkedInById: null,
    };
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-9", status: "COMPLETE", custodianUser: null },
      sliceAttribution: JSON.parse(
        JSON.stringify(
          buildSliceAttribution(
            [
              { ...placeholder, id: "ba-camera" },
              { ...placeholder, id: "ba-camera-kit" },
            ],
            []
          )
        )
      ),
    });

    const row = renderRow();

    expect(row.getByText("Returned")).toBeInTheDocument();
  });

  it("gives a never-sent slice of a multi-slice asset neither the asset's session record nor Returned", () => {
    // The camera's standalone slice went out; this kit slice of the same
    // camera never did. The session record is keyed by the asset and cannot
    // tell the two apart.
    mockUseLoaderData.mockReturnValue({
      booking: { id: "booking-7", status: "COMPLETE", custodianUser: null },
      sliceAttribution: {
        slices: {
          "ba-camera": {
            checkedOut: { at: "2026-12-01T09:00:00.000Z", byId: "user-out" },
            checkedIn: { at: "2026-12-03T17:30:00.000Z", byId: "user-in" },
          },
          "ba-camera-kit": { checkedOut: null, checkedIn: null },
        },
        users,
      },
    });

    const row = renderRow({
      item: { ...camera, bookingAssetId: "ba-camera-kit" },
      hasCheckoutSessions: true,
      partialCheckoutDetails: {
        "asset-camera": {
          checkoutDate: "2026-12-01T09:00:00.000Z",
          checkedOutBy,
        },
      },
    });

    expect(row.queryByText("2026-12-01T09:00:00.000Z")).not.toBeInTheDocument();
    expect(row.queryByText("Liv Out")).not.toBeInTheDocument();
    expect(row.queryByText("Returned")).not.toBeInTheDocument();
  });
});
