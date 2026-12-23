/**
 * Tests for the QT stock-availability badges (`InsufficientStockBadge` /
 * `PendingReturnBadge`) as wired into `BookingAssetsSidebar`. Mirrors the
 * equivalent coverage in `list-asset-content.test.tsx` — the two surfaces
 * share the same decision helper (`resolveQtyStockBadgeVariant`,
 * `~/utils/booking-assets`), but each computes `contextStatus` /
 * `effectiveStatus` independently, so a wiring bug in one would not be
 * caught by the other's tests.
 *
 * The sidebar renders inside a Radix `Sheet` (closed by default), so tests
 * open it first via the default trigger button. Its rows arrive from
 * `/api/bookings/:bookingId/assets-sidebar` rather than from props, so the
 * `useFetcher` mock below is how each case supplies them — and the second
 * suite covers that loading contract itself.
 */
import type { ReactNode } from "react";
import { OrganizationRoles } from "@prisma/client";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessFor } from "@helpers/role-access";

import { BookingAssetsSidebar } from "./booking-assets-sidebar";

// why: useCurrentOrganization calls useRouteLoaderData under the hood, which
// throws outside a router context. Returning null short-circuits the
// `resolveDisplayCode` call in `AssetTitleAndStatus` (guarded on truthiness)
// so the asset-code chip is simply skipped — irrelevant to these tests.
vi.mock("~/hooks/use-current-organization", () => ({
  useCurrentOrganization: () => null,
}));

/** The viewing member's roles, per case. */
const viewer = { roles: [OrganizationRoles.ADMIN] as OrganizationRoles[] };

// why: the member's access comes from the `_layout` loader, which a
// component-only render does not run.
vi.mock("~/hooks/use-role-access", () => ({
  useRoleAccess: () => accessFor(viewer.roles),
}));

// why: the real `Button` renders a react-router `Link` for `to=`, which
// requires a Router context this component-only render doesn't provide.
// A plain anchor keeps the DOM structure close enough for these tests
// (none of which assert on navigation).
vi.mock("~/components/shared/button", () => ({
  Button: ({
    children,
    onClick,
    type,
    ...rest
  }: {
    children: ReactNode;
    onClick?: () => void;
    type?: string;
    [key: string]: unknown;
  }) =>
    onClick ? (
      <button
        type={(type as "button" | "submit") ?? "button"}
        onClick={onClick}
        {...rest}
      >
        {children}
      </button>
    ) : (
      <a href="/test" {...rest}>
        {children}
      </a>
    ),
}));

// why: isolating the sidebar's own badge-wiring logic from the real status
// badge's rendering/tooltip internals, which have their own test coverage.
vi.mock("../assets/asset-status-badge", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  AssetStatusBadge: ({ status }: { status: string }) => (
    <div data-testid="asset-status-badge">{status}</div>
  ),
}));

// why: avoiding image-loading/fallback complexity during unit tests.
vi.mock("../assets/asset-image", () => ({
  AssetImage: () => <div data-testid="asset-image" />,
}));

// why: category rendering is irrelevant to the stock-badge logic under test.
vi.mock("../assets/category-badge", () => ({
  CategoryBadge: () => <div data-testid="category-badge" />,
}));

// why: consumption-type pill is irrelevant to the stock-badge logic under test.
vi.mock("../assets/consumption-type-badge", () => ({
  ConsumptionTypeBadge: () => null,
}));

// why: avoiding native <img> loading/fallback complexity for kit rows.
vi.mock("../kits/kit-image", () => ({
  default: () => <div data-testid="kit-image" />,
}));

/**
 * The fetcher the component sees. Reassigned per test so each case can pick a
 * state (in-flight / settled payload / settled error) without a router.
 */
let fetcher: {
  load: ReturnType<typeof vi.fn>;
  state: "idle" | "loading" | "submitting";
  data: unknown;
};

// why: the drawer no longer receives its rows as props — it loads them from
// `/api/bookings/:bookingId/assets-sidebar` when the sheet opens. Mocking
// `useFetcher` is what lets these tests supply that payload. Spread the real
// module so `Link` and friends keep working.
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    // Read lazily: `fetcher` is assigned in `beforeEach`, long after this
    // factory is hoisted and run.
    useFetcher: () => fetcher,
  };
});

/** Minimal QT asset row satisfying `SidebarAssetBase` for these tests. */
function makeQtAsset(overrides: Record<string, unknown> = {}) {
  return {
    id: "asset-boards",
    title: "Boards",
    type: "QUANTITY_TRACKED",
    consumptionType: null,
    availableToBook: true,
    custody: null,
    status: "AVAILABLE",
    // The status badge requires what BOOKINGS_LIST_ASSETS_INCLUDE selects
    archivedAt: null,
    outOfServiceAt: null,
    outOfServiceReason: null,
    outOfServiceUntil: null,
    mainImage: null,
    thumbnailImage: null,
    mainImageExpiration: null,
    sequentialId: null,
    preferredBarcodeId: null,
    qrCodes: [],
    barcodes: [],
    category: null,
    assetKits: [],
    ...overrides,
  };
}

/**
 * Minimal list row: a count and a status, which is all the drawer trigger
 * needs. The asset rows themselves arrive from the fetcher.
 */
function makeBooking({
  status,
  assetCount = 1,
}: {
  status: string;
  assetCount?: number;
}) {
  return {
    id: "booking-1",
    name: "Test booking",
    status,
    _count: { bookingAssets: assetCount },
  } as unknown as Parameters<typeof BookingAssetsSidebar>[0]["booking"];
}

/**
 * The settled resource-route payload for a single standalone QT row.
 *
 * `error: null` is NOT decoration — the route wraps its response in `payload()`
 * (`~/utils/http.server`), which returns `{ error: null, ...data }`. A fixture
 * without that key does not describe any response this route can produce, and a
 * success/failure guard written against it can be wrong in production while
 * every test here passes.
 */
function makePayload({
  asset,
  bookedQuantity,
  extraSlices = [],
  dispositionedBySlice = {},
  dispositionBreakdownBySlice = {},
  checkedOutBySlice = {},
}: {
  asset: ReturnType<typeof makeQtAsset>;
  bookedQuantity: number;
  /** More slices of the booking, after the standalone slice `ba-1`. */
  extraSlices?: {
    id: string;
    quantity: number;
    assetKitId: string | null;
    asset: ReturnType<typeof makeQtAsset>;
  }[];
  /** Units back per `BookingAsset.id`; the row above is slice `ba-1`. */
  dispositionedBySlice?: Record<string, number>;
  /** The same units, split by category, per `BookingAsset.id`. */
  dispositionBreakdownBySlice?: Record<
    string,
    { returned: number; consumed: number; lost: number; damaged: number }
  >;
  /** Units checked out so far per `BookingAsset.id`. */
  checkedOutBySlice?: Record<string, number>;
}) {
  return {
    error: null,
    bookingAssets: [
      { id: "ba-1", quantity: bookedQuantity, assetKitId: null, asset },
      ...extraSlices,
    ],
    dispositionedBySlice,
    dispositionBreakdownBySlice,
    checkedOutBySlice,
  };
}

/** Opens the sidebar sheet via its default trigger and returns once settled. */
async function openSidebar() {
  const user = userEvent.setup();
  await user.click(screen.getByText(/assets?$/i));
}

beforeEach(() => {
  fetcher = { load: vi.fn(), state: "idle", data: undefined };
  viewer.roles = [OrganizationRoles.ADMIN];
});

describe("BookingAssetsSidebar QT stock badges", () => {
  it("renders the red InsufficientStockBadge when bookedQuantity exceeds bookable", async () => {
    const asset = makeQtAsset();
    const booking = makeBooking({ status: "ONGOING" });
    fetcher.data = makePayload({ asset, bookedQuantity: 10 });

    render(
      <BookingAssetsSidebar
        booking={booking}
        availableUnitsByAsset={{
          [asset.id]: { bookable: 3, physicalNow: 3, reserved: 7 },
        }}
      />
    );

    await openSidebar();

    const trigger = await screen.findByText("Insufficient stock");
    expect(trigger).toBeInTheDocument();
    expect(trigger).toHaveClass("bg-red-50");
  });

  it("renders no stock badge for a kit-driven row even when the loose pool is empty", async () => {
    // A kit holding the asset's last units: the loose pool reads 0/0, and the
    // row is booked through the kit (`assetKitId` set), so neither badge
    // applies. The same figures on a standalone row are the red case above.
    const kit = {
      id: "kit-1",
      name: "Projector case",
      image: null,
      imageExpiration: null,
      category: null,
    };
    const asset = makeQtAsset({ assetKits: [{ id: "ak-1", kit }] });
    const booking = makeBooking({ status: "RESERVED" });
    fetcher.data = {
      ...makePayload({ asset, bookedQuantity: 1 }),
      bookingAssets: [{ id: "ba-kit", quantity: 1, assetKitId: "ak-1", asset }],
    };

    render(
      <BookingAssetsSidebar
        booking={booking}
        availableUnitsByAsset={{
          [asset.id]: { bookable: 0, physicalNow: 0, reserved: 0 },
        }}
      />
    );

    await openSidebar();

    // Kit groups start collapsed; the member row only exists once expanded.
    await userEvent.click(
      await screen.findByRole("button", { name: "Toggle kit expand" })
    );

    expect(await screen.findByText("Boards")).toBeInTheDocument();
    expect(screen.queryByText("Insufficient stock")).not.toBeInTheDocument();
    expect(screen.queryByText("Checked out elsewhere")).not.toBeInTheDocument();
  });

  it("renders the amber PendingReturnBadge on a not-started booking when rowQty fits bookable but exceeds physicalNow, with an explanatory tooltip", async () => {
    // "Boards" real case: 10 total, 7 needed; 7 return before this RESERVED
    // booking's window opens (bookable=10) but only 3 are on the shelf
    // right now (physicalNow=3).
    const asset = makeQtAsset();
    const booking = makeBooking({ status: "RESERVED" });
    fetcher.data = makePayload({ asset, bookedQuantity: 7 });

    render(
      <BookingAssetsSidebar
        booking={booking}
        availableUnitsByAsset={{
          [asset.id]: { bookable: 10, physicalNow: 3, reserved: 0 },
        }}
      />
    );

    await openSidebar();

    expect(screen.queryByText("Insufficient stock")).not.toBeInTheDocument();

    const trigger = await screen.findByText("Checked out elsewhere");
    expect(trigger).toBeInTheDocument();
    expect(trigger).toHaveClass("bg-warning-50");

    await userEvent.hover(trigger);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toMatch(/7 units/);
    expect(tooltip.textContent).toMatch(/only 3/);
  });

  it("does NOT render any stock badge when bookedQuantity fits within physicalNow", async () => {
    const asset = makeQtAsset();
    const booking = makeBooking({ status: "RESERVED" });
    fetcher.data = makePayload({ asset, bookedQuantity: 2 });

    render(
      <BookingAssetsSidebar
        booking={booking}
        availableUnitsByAsset={{
          [asset.id]: { bookable: 10, physicalNow: 5, reserved: 0 },
        }}
      />
    );

    await openSidebar();
    // Wait for the sheet content to be present via a stable element first.
    await screen.findByTestId("asset-status-badge");

    expect(screen.queryByText("Insufficient stock")).not.toBeInTheDocument();
    expect(screen.queryByText("Checked out elsewhere")).not.toBeInTheDocument();
  });

  it("does NOT render any stock badge for an asset that is already CHECKED_OUT, even though bookedQuantity exceeds bookable", async () => {
    // Global asset.status CHECKED_OUT (quick-checkout, all-at-once path) —
    // `effectiveStatus` falls through to this raw status since none of the
    // sidebar's own qty-progress branches apply (no checkedOutBySlice /
    // dispositionedBySlice entries supplied).
    const asset = makeQtAsset({ status: "CHECKED_OUT" });
    const booking = makeBooking({ status: "ONGOING" });
    fetcher.data = makePayload({ asset, bookedQuantity: 22 });

    render(
      <BookingAssetsSidebar
        booking={booking}
        availableUnitsByAsset={{
          [asset.id]: { bookable: 3, physicalNow: 3, reserved: 19 },
        }}
      />
    );

    await openSidebar();
    await screen.findByTestId("asset-status-badge");

    expect(screen.queryByText("Insufficient stock")).not.toBeInTheDocument();
    expect(screen.queryByText("Checked out elsewhere")).not.toBeInTheDocument();
  });

  it("renders a quantity-tracked asset with units in custody as Available on an ONGOING booking", async () => {
    // Custody on a quantity-tracked asset is held by a team member outside
    // this booking, so the row reads by this booking's own progress and must
    // not inherit the pool's custody label.
    const asset = makeQtAsset({ status: "IN_CUSTODY" });
    const booking = makeBooking({ status: "ONGOING" });
    fetcher.data = makePayload({ asset, bookedQuantity: 2 });

    render(
      <BookingAssetsSidebar
        booking={booking}
        availableUnitsByAsset={{
          [asset.id]: { bookable: 10, physicalNow: 5, reserved: 0 },
        }}
      />
    );

    await openSidebar();
    // The badge stub renders the status it was handed, so the assertion is on
    // the resolved status rather than on the user-facing label.
    const badge = await screen.findByTestId("asset-status-badge");

    expect(badge).toHaveTextContent("AVAILABLE");
    expect(badge).not.toHaveTextContent("IN_CUSTODY");
  });
});

describe("BookingAssetsSidebar units back per slice", () => {
  it("compares a row's booked units with the units back on that slice", async () => {
    // The pool is also booked through a kit on this booking, where 1 more
    // unit came back. That unit belongs to the kit's row, not this one.
    const asset = makeQtAsset({ status: "CHECKED_OUT" });
    fetcher.data = makePayload({
      asset,
      bookedQuantity: 2,
      dispositionedBySlice: { "ba-1": 2, "ba-2-kit": 1 },
    });

    render(
      <BookingAssetsSidebar booking={makeBooking({ status: "ONGOING" })} />
    );

    await openSidebar();
    await screen.findByTestId("asset-status-badge");

    expect(screen.getByText("/ 2")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.queryByText("3")).not.toBeInTheDocument();
  });

  it("splits the units back by category from the row's own slice", async () => {
    const asset = makeQtAsset({ status: "CHECKED_OUT" });
    fetcher.data = makePayload({
      asset,
      bookedQuantity: 5,
      dispositionedBySlice: { "ba-1": 3, "ba-2-kit": 4 },
      dispositionBreakdownBySlice: {
        "ba-1": { returned: 2, consumed: 0, lost: 0, damaged: 1 },
        "ba-2-kit": { returned: 0, consumed: 0, lost: 4, damaged: 0 },
      },
    });

    render(
      <BookingAssetsSidebar booking={makeBooking({ status: "ONGOING" })} />
    );

    await openSidebar();
    await screen.findByTestId("asset-status-badge");
    await userEvent.setup().hover(screen.getByText("/ 5"));

    // Radix renders the tooltip twice (visible + screen-reader copy).
    const damaged = await screen.findAllByText("Damaged");
    expect(damaged.length).toBeGreaterThan(0);
    // The other slice's 4 lost units are not this row's.
    expect(screen.queryByText("Lost")).not.toBeInTheDocument();
  });

  it("counts units checked out so far on the row's own slice", async () => {
    // 1 of this slice's 5 units is out. The 2 out on the pool's kit slice
    // belong to that row.
    const asset = makeQtAsset({ status: "AVAILABLE" });
    fetcher.data = makePayload({
      asset,
      bookedQuantity: 5,
      checkedOutBySlice: { "ba-1": 1, "ba-2-kit": 2 },
    });

    render(
      <BookingAssetsSidebar booking={makeBooking({ status: "ONGOING" })} />
    );

    await openSidebar();
    await screen.findByTestId("asset-status-badge");

    expect(screen.getByText("/ 5")).toBeInTheDocument();
    expect(screen.getByText("1")).toBeInTheDocument();
    expect(screen.queryByText("3")).not.toBeInTheDocument();
  });

  it("reads a slice with all of its units out as checked out", async () => {
    // The pool's kit slice is still in, so the asset itself stays AVAILABLE;
    // this row's 2 of 2 units are out with none back.
    const asset = makeQtAsset({ status: "AVAILABLE" });
    fetcher.data = makePayload({
      asset,
      bookedQuantity: 2,
      checkedOutBySlice: { "ba-1": 2 },
    });

    render(
      <BookingAssetsSidebar booking={makeBooking({ status: "ONGOING" })} />
    );

    await openSidebar();
    const badge = await screen.findByTestId("asset-status-badge");

    expect(badge).toHaveTextContent("CHECKED_OUT");
  });

  it("draws one row per slice when two slices of an asset are both loose", async () => {
    // A loose slice, and a kit slice whose kit is no longer among the asset's
    // memberships: both land in the loose bucket and must not overwrite each
    // other.
    const asset = makeQtAsset({ status: "AVAILABLE" });
    fetcher.data = makePayload({
      asset,
      bookedQuantity: 2,
      extraSlices: [
        { id: "ba-2-kit", quantity: 3, assetKitId: "ak-gone", asset },
      ],
    });

    render(
      <BookingAssetsSidebar
        booking={makeBooking({ status: "RESERVED", assetCount: 2 })}
      />
    );

    await openSidebar();
    await screen.findAllByTestId("asset-status-badge");

    expect(screen.getAllByTestId("asset-status-badge")).toHaveLength(2);
    expect(screen.getByText(/×\s*2/)).toBeInTheDocument();
    expect(screen.getByText(/×\s*3/)).toBeInTheDocument();
  });

  it("shows the plain booked count for a slice with nothing back", async () => {
    const asset = makeQtAsset({ status: "CHECKED_OUT" });
    fetcher.data = makePayload({
      asset,
      bookedQuantity: 2,
      dispositionedBySlice: { "ba-2-kit": 1 },
    });

    render(
      <BookingAssetsSidebar booking={makeBooking({ status: "ONGOING" })} />
    );

    await openSidebar();
    await screen.findByTestId("asset-status-badge");

    expect(screen.queryByText("/ 2")).not.toBeInTheDocument();
    expect(screen.getByText(/×\s*2/)).toBeInTheDocument();
  });
});

describe("BookingAssetsSidebar lazy loading", () => {
  it("fetches this booking's payload when the sheet opens", async () => {
    render(
      <BookingAssetsSidebar booking={makeBooking({ status: "RESERVED" })} />
    );

    expect(fetcher.load).not.toHaveBeenCalled();

    await openSidebar();

    expect(fetcher.load).toHaveBeenCalledTimes(1);
    expect(fetcher.load).toHaveBeenCalledWith(
      "/api/bookings/booking-1/assets-sidebar"
    );
  });

  it("does not stack a second request while one is in flight", async () => {
    fetcher.state = "loading";

    render(
      <BookingAssetsSidebar booking={makeBooking({ status: "RESERVED" })} />
    );
    await openSidebar();

    expect(fetcher.load).not.toHaveBeenCalled();
  });

  it("shows a spinner until the payload lands", async () => {
    render(
      <BookingAssetsSidebar booking={makeBooking({ status: "RESERVED" })} />
    );
    await openSidebar();

    expect(await screen.findByRole("status")).toBeInTheDocument();
    expect(screen.queryByTestId("asset-status-badge")).not.toBeInTheDocument();
  });

  it("treats a success envelope carrying `error: null` as success, not failure", async () => {
    // Regression: the guard used to ask `!("error" in fetcher.data)`. Every
    // successful response goes through `payload()`, which returns
    // `{ error: null, ...data }`, so that test was false for good payloads and
    // the drawer showed its retry state 100% of the time. The discriminant is
    // the presence of `bookingAssets`.
    const asset = makeQtAsset();
    fetcher.data = makePayload({ asset, bookedQuantity: 3 });
    expect(fetcher.data).toHaveProperty("error", null);

    render(
      <BookingAssetsSidebar booking={makeBooking({ status: "RESERVED" })} />
    );
    await openSidebar();

    expect(await screen.findByTestId("asset-status-badge")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /try again/i })
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("offers a retry instead of spinning forever when the fetch fails", async () => {
    // The fetch is only retried on a user action, so a settled error has to
    // replace the spinner or the drawer spins until the page is reloaded.
    fetcher.data = { error: { message: "Booking not found." } };

    render(
      <BookingAssetsSidebar booking={makeBooking({ status: "RESERVED" })} />
    );
    await openSidebar();

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    const retry = await screen.findByRole("button", { name: /try again/i });

    fetcher.load.mockClear();
    await userEvent.click(retry);

    expect(fetcher.load).toHaveBeenCalledTimes(1);
    expect(fetcher.load).toHaveBeenCalledWith(
      "/api/bookings/booking-1/assets-sidebar"
    );
  });

  it("counts assets from the list row, not from the fetched payload", () => {
    // The count revalidates with every navigation; a payload fetched on an
    // earlier open can be stale, and before the first open there is none.
    const booking = makeBooking({ status: "RESERVED", assetCount: 12 });

    render(<BookingAssetsSidebar booking={booking} />);

    expect(screen.getByText("12 assets")).toBeInTheDocument();
  });

  it("does not open, or fetch, for a booking with nothing in it", async () => {
    const booking = makeBooking({ status: "RESERVED", assetCount: 0 });

    render(<BookingAssetsSidebar booking={booking} />);
    await openSidebar();

    expect(fetcher.load).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});

describe("BookingAssetsSidebar scan-to-assign link", () => {
  /** A RESERVED booking with one model reservation still to assign. */
  function bookingWithOpenModelRequest() {
    return {
      ...makeBooking({ status: "RESERVED", assetCount: 0 }),
      modelRequests: [
        {
          id: "req-1",
          assetModelId: "model-1",
          quantity: 2,
          fulfilledQuantity: 0,
          fulfilledAt: null,
          assetModel: { id: "model-1", name: "Tripod" },
        },
      ],
    } as Parameters<typeof BookingAssetsSidebar>[0]["booking"];
  }

  it("offers an Administrator the scanner on a reserved booking", async () => {
    render(
      <MemoryRouter>
        <BookingAssetsSidebar booking={bookingWithOpenModelRequest()} />
      </MemoryRouter>
    );
    await openSidebar();

    expect(
      screen.getByRole("link", { name: "Scan to assign" })
    ).toHaveAttribute("href", "/bookings/booking-1/overview/scan-assets");
  });

  it.each([OrganizationRoles.SELF_SERVICE, OrganizationRoles.BASE])(
    "offers %s no scanner on a reserved booking, which the page refuses",
    async (role) => {
      viewer.roles = [role];

      render(
        <MemoryRouter>
          <BookingAssetsSidebar booking={bookingWithOpenModelRequest()} />
        </MemoryRouter>
      );
      await openSidebar();

      expect(screen.getByText("Tripod")).toBeInTheDocument();
      expect(
        screen.queryByRole("link", { name: "Scan to assign" })
      ).not.toBeInTheDocument();
    }
  );
});
