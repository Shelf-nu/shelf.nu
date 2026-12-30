/**
 * Contract-level tests for {@link PartialCheckinDrawer}.
 *
 * These tests assert the behaviours the Phase 3c → expected-list
 * refactor introduced:
 *
 *  - Only QUANTITY_TRACKED pending rows expose a
 *    "Check in without scanning" button.
 *  - Clicking that button inserts a synthetic-keyed entry into
 *    `scannedItemsAtom` (so the scanned/pending buckets reclassify).
 *  - The unit-weighted progress numerator counts individuals (1) plus
 *    logged qty-tracked units + typed disposition values.
 *  - When the primary disposition input on a quick-checkin row is
 *    cleared, the zero-disposition blocker renders.
 *
 * Tests mount the drawer inside a scoped jotai `Provider` with a
 * `createStore()` instance so each case starts from a clean atom tree.
 *
 * Pending-list renderers (kit groups, loose qty/individual rows) live
 * in `pending-items-list.tsx` — these tests still exercise them via
 * the drawer's rendered output.
 *
 * @see {@link file://./partial-checkin-drawer.tsx}
 * @see {@link file://./pending-items-list.tsx}
 */

import type { ReactNode } from "react";
import { AssetStatus, BookingStatus } from "@prisma/client";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Provider } from "jotai";
import { createStore } from "jotai/vanilla";
import { useActionData, useLoaderData } from "react-router";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import {
  type BookingExpectedAsset,
  QUICK_CHECKIN_QR_PREFIX,
  bookingExpectedAssetsAtom,
  scannedItemsAtom,
} from "~/atoms/qr-scanner";
import { partialCheckinAssetsSchema } from "./partial-checkin-drawer";

import PartialCheckinDrawer from "./partial-checkin-drawer";

// why: the drawer reads the sidebar's state to sit beside it, and the real hook
// throws without the app shell's provider.
vi.mock("~/components/layout/sidebar/sidebar", () => ({
  useSidebar: () => ({ state: "expanded" }),
}));

// why: react-router's `useLoaderData` runs outside a real Remix route
// context here — we stub it with deterministic data for each test.
// `Link` is reduced to an anchor so transitive components don't require
// a router.
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    useLoaderData: vi.fn(),
    useRouteLoaderData: vi.fn(),
    useNavigation: vi.fn(() => ({ state: "idle" })),
    // why: the shared drawer reads the route's action data for its
    // save-not-confirmed notice, which needs a mounted data router.
    useActionData: vi.fn(() => undefined),
    // `useLocation` + friends are used transitively by `~/components/table`
    // and other consumers. Returning a plain object avoids the
    // `useLocation() may be used only in the context of a <Router>` error
    // without forcing us to wrap the drawer in a MemoryRouter (which
    // would bring its own side-effects — route params, data routers).
    useLocation: vi.fn(() => ({
      pathname: "/bookings/booking-1/overview/checkin-assets",
      search: "",
      hash: "",
      state: null,
      key: "test",
    })),
    useSearchParams: vi.fn(() => [new URLSearchParams(), vi.fn()]),
    // `useFetchers` requires a data router, which we don't spin up here.
    // Transitive callers (asset-index view-state hooks) are safe with an
    // empty fetcher list.
    useFetchers: vi.fn(() => []),
    Link: ({ to, children, ...rest }: any) => (
      <a href={typeof to === "string" ? to : undefined} {...rest}>
        {children}
      </a>
    ),
    Form: ({ children, ...props }: any) => <form {...props}>{children}</form>,
  };
});

// why: DateS renders with a separate date provider chain we don't need
// here — the drawer header just shows from/to dates in a non-asserted
// region.
vi.mock("~/components/shared/date", () => ({
  DateS: ({ date }: { date: Date | string }) => <time>{String(date)}</time>,
}));

// why: the scanner-mode MutationObserver hook reads from the DOM for
// the live code scanner — no value for this drawer-focused test, and
// stubbing avoids pulling in the full scanner module graph.
vi.mock("~/components/scanner/code-scanner", () => ({
  useGlobalModeViaObserver: () => "scanner",
}));

// why: ListHeader uses `useStickyHeaderPortal`, whose mount effect
// reads `thead.rows[0].cells` — fine in a browser but happy-dom's
// HTMLCollection doesn't expose `rows[0]` here and crashes the render.
// A minimal stub preserves the semantic structure (a `thead` wrapping
// its children) without the portal machinery.
vi.mock("~/components/list/list-header", () => ({
  ListHeader: ({ children }: { children: any }) => (
    <thead>
      <tr>{children}</tr>
    </thead>
  ),
}));

const useLoaderDataMock = vi.mocked(useLoaderData);

/* ------------------------- fixture helpers ------------------------- */

function individual(
  overrides: Partial<Extract<BookingExpectedAsset, { kind: "INDIVIDUAL" }>> = {}
): Extract<BookingExpectedAsset, { kind: "INDIVIDUAL" }> {
  // Default bookingAssetId derived from the overridden id so different
  // fixtures in the same suite don't accidentally share a key.
  const id = overrides.id ?? "asset-ind";
  return {
    kind: "INDIVIDUAL",
    id,
    bookingAssetId: `ba-${id}`,
    title: "Camera",
    mainImage: null,
    thumbnailImage: null,
    kitId: null,
    kitName: null,
    alreadyCheckedIn: false,
    ...overrides,
  };
}

function qty(
  overrides: Partial<
    Extract<BookingExpectedAsset, { kind: "QUANTITY_TRACKED" }>
  > = {}
): Extract<BookingExpectedAsset, { kind: "QUANTITY_TRACKED" }> {
  const id = overrides.id ?? "asset-qty";
  return {
    kind: "QUANTITY_TRACKED",
    id,
    bookingAssetId: `ba-${id}`,
    title: "Battery pack",
    mainImage: null,
    thumbnailImage: null,
    kitId: null,
    kitName: null,
    booked: 20,
    logged: 0,
    remaining: 20,
    breakdown: { returned: 0, consumed: 0, lost: 0, damaged: 0 },
    consumptionType: "TWO_WAY",
    ...overrides,
  };
}

/**
 * Build a minimal loader-data payload matching what the drawer reads.
 * Only the fields the drawer actually consumes are populated — keeps the
 * fixtures small and focused.
 */
function makeLoaderData(
  expectedAssets: BookingExpectedAsset[],
  overrides: {
    qtyRemainingByBookingAssetId?: Record<
      string,
      {
        booked: number;
        logged: number;
        remaining: number;
        out: number;
        consumptionType: "ONE_WAY" | "TWO_WAY" | null;
      }
    >;
    /** Whether the caller may move units; defaults to true. */
    canChooseReturnLocation?: boolean;
  } = {}
) {
  // Build bookingAssets mirroring expectedAssets so drawer-internal
  // lookups (e.g. `bookingAssetIds`) work.
  const bookingAssets = expectedAssets.map((a) => ({
    assetId: a.id,
    quantity: a.kind === "QUANTITY_TRACKED" ? a.booked : 1,
    asset: {
      id: a.id,
      title: a.title,
      status: AssetStatus.CHECKED_OUT,
      kitId: a.kitId ?? null,
      type: a.kind === "QUANTITY_TRACKED" ? "QUANTITY_TRACKED" : "INDIVIDUAL",
      consumptionType: a.kind === "QUANTITY_TRACKED" ? a.consumptionType : null,
      mainImage: null,
      thumbnailImage: null,
      kit: null,
    },
  }));

  // Derive a default qtyRemainingByBookingAssetId from expectedAssets
  // (keyed by the slice — Polish-7b) unless the caller overrides.
  const qtyRemainingByBookingAssetId =
    overrides.qtyRemainingByBookingAssetId ??
    expectedAssets.reduce<
      Record<
        string,
        {
          booked: number;
          logged: number;
          remaining: number;
          out: number;
          consumptionType: "ONE_WAY" | "TWO_WAY" | null;
        }
      >
    >((acc, a) => {
      if (a.kind === "QUANTITY_TRACKED") {
        acc[a.bookingAssetId] = {
          booked: a.booked,
          logged: a.logged,
          remaining: a.remaining,
          // Fixtures model slices whose unreconciled units are all out.
          out: a.remaining,
          consumptionType: a.consumptionType,
        };
      }
      return acc;
    }, {});

  return {
    booking: {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.ONGOING,
      from: new Date("2024-01-01T10:00:00Z"),
      to: new Date("2024-01-05T10:00:00Z"),
      custodianUserId: "user-1",
      bookingAssets,
    },
    partialCheckinProgress: {
      checkedInAssetIds: expectedAssets
        .filter((a) => a.kind === "INDIVIDUAL" && a.alreadyCheckedIn)
        .map((a) => a.id),
      uncheckedCount: expectedAssets.length,
    },
    partialCheckinDetails: expectedAssets
      .filter((a) => a.kind === "INDIVIDUAL" && a.alreadyCheckedIn)
      .reduce<Record<string, { id: string }>>((acc, a) => {
        acc[a.id] = { id: a.id };
        return acc;
      }, {}),
    qtyRemainingByBookingAssetId,
    qtyRemainingByAssetId: sumSlicesPerAsset(
      expectedAssets,
      qtyRemainingByBookingAssetId
    ),
    // Every pool's units out, summed across its slices, and every asset not
    // yet back, each once: what the loader derives for the final check-in
    // test from a booking checked out all at once.
    qtyUnitsOutByAssetId: expectedAssets.reduce<Record<string, number>>(
      (acc, a) => {
        if (a.kind === "QUANTITY_TRACKED") {
          acc[a.id] =
            (acc[a.id] ?? 0) +
            (qtyRemainingByBookingAssetId[a.bookingAssetId]?.out ?? 0);
        }
        return acc;
      },
      {}
    ),
    assetIdsStillOut: [
      ...new Set(
        expectedAssets
          .filter((a) =>
            a.kind === "INDIVIDUAL" ? !a.alreadyCheckedIn : a.remaining > 0
          )
          .map((a) => a.id)
      ),
    ],
    expectedKits: [],
    canChooseReturnLocation: overrides.canChooseReturnLocation ?? true,
    returnLocationOptions:
      overrides.canChooseReturnLocation === false ? [] : RETURN_LOCATIONS,
  };
}

/** The workspace locations the loader offers the "Return to" picker. */
const RETURN_LOCATIONS = [
  { id: "loc-shelf", name: "ZZ Shelf" },
  { id: "loc-wh", name: "ZZ Warehouse" },
];

/** One slice's counts as the loader sends them. */
type SliceCounts = {
  booked: number;
  logged: number;
  remaining: number;
  out: number;
  consumptionType: "ONE_WAY" | "TWO_WAY" | null;
};

/**
 * The per-asset map the loader sends beside the per-slice one: each pool's
 * slices summed. Call again after editing a slice's counts in a test.
 */
function sumSlicesPerAsset(
  expectedAssets: BookingExpectedAsset[],
  bySlice: Record<string, SliceCounts>
) {
  const byAsset: Record<string, SliceCounts> = {};
  for (const a of expectedAssets) {
    const slice = a.kind === "QUANTITY_TRACKED" && bySlice[a.bookingAssetId];
    if (!slice) continue;
    const sum = (byAsset[a.id] ??= {
      booked: 0,
      logged: 0,
      remaining: 0,
      out: 0,
      consumptionType: slice.consumptionType,
    });
    sum.booked += slice.booked;
    sum.logged += slice.logged;
    sum.remaining += slice.remaining;
    sum.out += slice.out;
  }
  return byAsset;
}

/**
 * Seed a jotai store with the drawer's atoms. Expected assets are set
 * directly — the drawer's internal hook (which seeds them from loader
 * data) is out of scope for this unit.
 */
function seedStore(
  expectedAssets: BookingExpectedAsset[],
  scannedItems: Record<string, any> = {}
) {
  const store = createStore();
  store.set(bookingExpectedAssetsAtom, expectedAssets);
  store.set(scannedItemsAtom, scannedItems);
  return store;
}

function renderDrawer(store: ReturnType<typeof createStore>) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  return render(<PartialCheckinDrawer defaultExpanded />, { wrapper });
}

/* ---------------------------- tests -------------------------------- */

describe("PartialCheckinDrawer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("exposes 'Check in without scanning' only on pending qty-tracked rows", () => {
    const assets: BookingExpectedAsset[] = [
      individual({ id: "asset-ind-1", title: "Camera body" }),
      qty({ id: "asset-qty-1", title: "Battery" }),
      individual({
        id: "asset-ind-done",
        title: "Lens",
        alreadyCheckedIn: true,
      }),
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderData(assets));

    const store = seedStore(assets);
    renderDrawer(store);

    const buttons = screen.queryAllByRole("button", {
      name: /check in without scanning/i,
    });
    // Exactly one — the qty-tracked pending row.
    expect(buttons).toHaveLength(1);

    // The pending-qty row title must be adjacent to the button. Walk up
    // to the row container and assert the Battery title lives there.
    const row = buttons[0].closest("tr");
    expect(row).not.toBeNull();
    expect(within(row!).getByText("Battery")).toBeInTheDocument();

    // The individual assets (pending + already reconciled) must not
    // surface the button. Already-reconciled rows also render under a
    // collapser (closed by default), so absence of the button is the
    // invariant we care about.
    expect(screen.queryByText("Camera body")).toBeInTheDocument();
  });

  it("click inserts a synthetic-keyed entry into scannedItemsAtom", async () => {
    const assets: BookingExpectedAsset[] = [
      qty({ id: "asset-qty-click", title: "Tripod", booked: 5, remaining: 5 }),
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderData(assets));

    const store = seedStore(assets);
    renderDrawer(store);

    // Pre-condition: no synthetic entries.
    expect(Object.keys(store.get(scannedItemsAtom))).toHaveLength(0);

    const button = screen.getByRole("button", {
      name: /check in without scanning/i,
    });
    const user = userEvent.setup();
    await user.click(button);

    const items = store.get(scannedItemsAtom);
    const keys = Object.keys(items);
    expect(keys).toHaveLength(1);
    // Polish-7b: synthetic key is the slice's bookingAssetId (`ba-<id>`).
    expect(keys[0]).toBe(`${QUICK_CHECKIN_QR_PREFIX}ba-asset-qty-click`);
    expect(items[keys[0]]?.type).toBe("asset");
  });

  it("renders independent quick-checkin rows for two pending slices of the same asset", async () => {
    // Polish-7b: an asset with two BookingAsset slices (same asset.id,
    // different bookingAssetId) must render two independently checkable
    // rows — neither synthetic entry overwrites the other.
    const assets: BookingExpectedAsset[] = [
      qty({
        id: "asset-multi",
        bookingAssetId: "ba-slice-a",
        title: "AA batteries",
        booked: 50,
        remaining: 50,
      }),
      qty({
        id: "asset-multi",
        bookingAssetId: "ba-slice-b",
        title: "AA batteries",
        booked: 33,
        remaining: 33,
      }),
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderData(assets));

    const store = seedStore(assets);
    renderDrawer(store);

    expect(
      screen.getAllByRole("button", { name: /check in without scanning/i })
    ).toHaveLength(2);

    const user = userEvent.setup();
    // Click the first slice's button; that moves it into the scanned
    // bucket (its button disappears), so re-query for the second.
    await user.click(
      screen.getAllByRole("button", {
        name: /check in without scanning/i,
      })[0]
    );
    await user.click(
      screen.getByRole("button", { name: /check in without scanning/i })
    );

    const keys = Object.keys(store.get(scannedItemsAtom)).sort();
    expect(keys).toEqual(
      [
        `${QUICK_CHECKIN_QR_PREFIX}ba-slice-a`,
        `${QUICK_CHECKIN_QR_PREFIX}ba-slice-b`,
      ].sort()
    );
  });

  it("unit-weighted progress counts individuals + logged qty + typed disposition", () => {
    // Arrange: 1 INDIVIDUAL (scanned via real key, not alreadyCheckedIn)
    // + 1 QTY_TRACKED booked=20 logged=5 remaining=15.
    // Denominator: 1 + 20 = 21.
    // Numerator: 1 (individual scanned) + 5 (logged) = 6.
    const assets: BookingExpectedAsset[] = [
      individual({ id: "asset-ind-progress", title: "Camera" }),
      qty({
        id: "asset-qty-progress",
        title: "Battery",
        booked: 20,
        logged: 5,
        remaining: 15,
      }),
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderData(assets));

    // Seed a real scan of the individual. Shape mirrors what
    // `addScannedItemAtom` + the API-hydrated row would leave in the
    // atom: `type: "asset"` with `data.id` set.
    const store = seedStore(assets, {
      "real-qr-id-for-individual": {
        type: "asset",
        codeType: "qr",
        data: {
          id: "asset-ind-progress",
          title: "Camera",
          mainImage: null,
          thumbnailImage: null,
          kitId: null,
          consumptionType: null,
        },
      },
    });

    renderDrawer(store);

    // The progress label lives in the drawer title region. We only lock
    // in the numerator/denominator pair — the suffix wording is allowed
    // to drift as UX copy evolves.
    const label = screen.getByText(/\b6\s*\/\s*21\b/);
    expect(label).toBeInTheDocument();
  });

  it("lets a pool sent out again be scanned in, though an earlier session named it", () => {
    // All 5 came back on the first trip, so that session named the pool and
    // dated it. 2 are out again, and 3 of the 5 are reconciled on this trip.
    const assets: BookingExpectedAsset[] = [
      qty({ id: "asset-pens", booked: 5, logged: 3, remaining: 2 }),
    ];
    const loaderData = makeLoaderData(assets);
    useLoaderDataMock.mockReturnValue({
      ...loaderData,
      partialCheckinDetails: { "asset-pens": { id: "asset-pens" } },
    });
    const store = seedStore(assets, {
      "qr-pens": {
        type: "asset",
        codeType: "qr",
        data: {
          id: "asset-pens",
          title: "Pens",
          status: AssetStatus.CHECKED_OUT,
          mainImage: null,
          thumbnailImage: null,
          kitId: null,
          consumptionType: "TWO_WAY",
        },
      },
    });

    renderDrawer(store);

    expect(
      screen.queryByText(/already been checked in for this booking/)
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Already checked in")).not.toBeInTheDocument();
  });

  it("blocks an asset fully checked in on the booking", () => {
    const assets: BookingExpectedAsset[] = [
      individual({ id: "asset-cam", alreadyCheckedIn: true }),
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderData(assets));
    const store = seedStore(assets, {
      "qr-cam": {
        type: "asset",
        codeType: "qr",
        data: {
          id: "asset-cam",
          title: "Camera",
          status: AssetStatus.AVAILABLE,
          mainImage: null,
          thumbnailImage: null,
          kitId: null,
          consumptionType: null,
        },
      },
    });

    renderDrawer(store);

    expect(
      screen.getByText(/already been checked in for this booking/)
    ).toBeInTheDocument();
  });

  it("zero-disposition blocker trips when the primary input is cleared on a quick-checkin row", async () => {
    const assets: BookingExpectedAsset[] = [
      qty({
        id: "asset-qty-blocker",
        title: "Battery",
        booked: 4,
        logged: 0,
        remaining: 4,
      }),
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderData(assets));

    const store = seedStore(assets);
    renderDrawer(store);

    const button = screen.getByRole("button", {
      name: /check in without scanning/i,
    });

    const user = userEvent.setup();
    await user.click(button);

    // The disposition block renders a `Returned quantity` input. The
    // seed defaults `primary` to the remaining count (4) — clearing it
    // should push the zero-disposition blocker onto the screen.
    const primaryInput = (await screen.findByLabelText(
      /returned quantity/i
    )) as HTMLInputElement;

    // `fireEvent.change` is used instead of `user.clear()` because
    // happy-dom's keyboard path can have quirks with controlled number
    // inputs. This flows through React's onChange the same way.
    fireEvent.change(primaryInput, { target: { value: "" } });

    // Substring match — the blocker copy may evolve. We key off the
    // stable phrase about "no quantity entered".
    expect(await screen.findByText(/no quantity entered/i)).toBeInTheDocument();
  });

  it("blocks a re-scan of a kit whose units are back and sends none of the pool's loose units", () => {
    // Kit A's 2 units of the pool are back; its loose slice still has 3 out.
    const assets: BookingExpectedAsset[] = [
      qty({
        id: "pool-cables",
        bookingAssetId: "ba-kit",
        kitId: "kit-a",
        kitName: "ZZ Test Kit",
        booked: 2,
        logged: 2,
        remaining: 0,
      }),
      qty({
        id: "pool-cables",
        bookingAssetId: "ba-loose",
        booked: 3,
        logged: 0,
        remaining: 3,
      }),
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderData(assets));
    const store = seedStore(assets, {
      "qr-kit-a": {
        type: "kit",
        codeType: "qr",
        data: {
          id: "kit-a",
          name: "ZZ Test Kit",
          status: "CHECKED_OUT",
          mainImage: null,
          assetKits: [
            {
              asset: {
                id: "pool-cables",
                title: "ZZ Cables",
                status: AssetStatus.CHECKED_OUT,
                type: "QUANTITY_TRACKED",
              },
            },
          ],
        },
      },
    });

    renderDrawer(store);

    expect(
      screen.getByText(/already been checked in for this booking/)
    ).toBeInTheDocument();
    // The form's hidden inputs render outside the render container.
    expect(poolIdInput("pool-cables")).toBeNull();
  });

  it("offers a slice partly checked out only the units that went out", async () => {
    // 5 booked, 2 sent: the server refuses a check-in of more than 2.
    const assets: BookingExpectedAsset[] = [
      qty({ id: "asset-partly-out", booked: 5, logged: 0, remaining: 5 }),
    ];
    const loaderData = makeLoaderData(assets);
    loaderData.qtyRemainingByBookingAssetId["ba-asset-partly-out"].out = 2;
    useLoaderDataMock.mockReturnValue(loaderData);

    renderDrawer(seedStore(assets));
    await userEvent
      .setup()
      .click(
        screen.getByRole("button", { name: /check in without scanning/i })
      );

    const primaryInput = (await screen.findByLabelText(
      /returned quantity/i
    )) as HTMLInputElement;
    expect(primaryInput.value).toBe("2");
    expect(primaryInput.max).toBe("2");

    fireEvent.change(primaryInput, { target: { value: "3" } });
    expect(
      await screen.findByText(/the units out on this booking/i)
    ).toBeInTheDocument();
  });

  it("checks a pool scan in through the slice with units out, never the one whose units never left", () => {
    // The loose slice was booked but never sent; the kit's slice has 2 out.
    const assets: BookingExpectedAsset[] = [
      qty({
        id: "pool-p",
        bookingAssetId: "ba-loose",
        booked: 3,
        remaining: 3,
      }),
      qty({
        id: "pool-p",
        bookingAssetId: "ba-kit",
        kitId: "kit-a",
        kitName: "ZZ Test Kit",
        booked: 2,
        remaining: 2,
      }),
    ];
    useLoaderDataMock.mockReturnValue(
      withSliceOut(makeLoaderData(assets), assets, { "ba-loose": 0 })
    );
    renderDrawer(seedStore(assets, { "qr-pool": poolScan("pool-p") }));

    const checkins = JSON.parse(checkinsInput()?.value ?? "[]") as Array<{
      bookingAssetId: string;
    }>;
    expect(checkins.map((c) => c.bookingAssetId)).toEqual(["ba-kit"]);
  });

  it("sends no pool id for a picked slice with nothing out, though a sibling slice has units out", () => {
    // A check-in entry for the loose slice, which was booked but never sent.
    // The bare pool id would have the server return the kit slice's 2 units.
    const assets: BookingExpectedAsset[] = [
      qty({
        id: "pool-p",
        bookingAssetId: "ba-loose",
        booked: 3,
        remaining: 3,
      }),
      qty({
        id: "pool-p",
        bookingAssetId: "ba-kit",
        kitId: "kit-a",
        kitName: "ZZ Test Kit",
        booked: 2,
        remaining: 2,
      }),
    ];
    useLoaderDataMock.mockReturnValue(
      withSliceOut(makeLoaderData(assets), assets, { "ba-loose": 0 })
    );
    const scan = poolScan("pool-p");
    renderDrawer(
      seedStore(assets, {
        "qty-checkin:ba-loose": {
          ...scan,
          data: { ...scan.data, bookingAssetId: "ba-loose" },
        },
      })
    );

    expect(poolIdInput("pool-p")).toBeNull();
    expect(checkinsInput()).toBeNull();
  });

  it("blocks a pool scan whose sent units are all back, and sends nothing for it", () => {
    // 3 booked, 1 sent and returned: 2 still to reconcile, none out.
    const assets: BookingExpectedAsset[] = [
      qty({ id: "pool-p", booked: 3, logged: 1, remaining: 2 }),
    ];
    const loaderData = withSliceOut(makeLoaderData(assets), assets, {
      "ba-pool-p": 0,
    });
    useLoaderDataMock.mockReturnValue({
      ...loaderData,
      partialCheckinDetails: { "pool-p": { id: "pc-1" } },
    });
    renderDrawer(seedStore(assets, { "qr-pool": poolScan("pool-p") }));

    expect(
      screen.getByText(/no units out on this booking/i)
    ).toBeInTheDocument();
    expect(poolIdInput("pool-p")).toBeNull();
    expect(checkinsInput()).toBeNull();
  });

  it("offers no check-in without scanning on a pending slice with nothing out", () => {
    const assets: BookingExpectedAsset[] = [
      qty({ id: "pool-p", bookingAssetId: "ba-loose", title: "ZZ Loose" }),
      qty({
        id: "pool-p",
        bookingAssetId: "ba-sent",
        title: "ZZ Sent",
      }),
    ];
    useLoaderDataMock.mockReturnValue(
      withSliceOut(makeLoaderData(assets), assets, { "ba-loose": 0 })
    );
    renderDrawer(seedStore(assets));

    const buttons = screen.getAllByRole("button", {
      name: /check in without scanning/i,
    });
    expect(buttons).toHaveLength(1);
    expect(within(buttons[0].closest("tr")!).getByText("ZZ Sent")).toBeTruthy();
    const note = screen.getByText("Nothing out to check in");
    expect(within(note.closest("tr")!).getByText("ZZ Loose")).toBeTruthy();
  });

  it("files a scanned slice filled to its units out with the complete rows, not ahead of them", async () => {
    // 5 booked, 2 out. Rows still short of their units out sort first, so a
    // pool filled to 2 stays after the camera scanned before it.
    const assets: BookingExpectedAsset[] = [
      individual({ id: "cam-1", title: "ZZ Camera" }),
      qty({ id: "pool-p", booked: 5, remaining: 5, title: "ZZ Pool" }),
    ];
    useLoaderDataMock.mockReturnValue(
      withSliceOut(makeLoaderData(assets), assets, { "ba-pool-p": 2 })
    );
    renderDrawer(
      seedStore(assets, {
        "qr-cam": {
          type: "asset",
          codeType: "qr",
          data: {
            id: "cam-1",
            title: "ZZ Camera",
            status: AssetStatus.CHECKED_OUT,
            mainImage: null,
            thumbnailImage: null,
            kitId: null,
            consumptionType: null,
          },
        },
        "qr-pool": poolScan("pool-p"),
      })
    );

    const primary = (await screen.findByLabelText(
      /returned quantity/i
    )) as HTMLInputElement;
    expect(primary.value).toBe("2");
    const titles = screen
      .getAllByText(/^ZZ (Camera|Pool)$/)
      .map((el) => el.textContent);
    expect(titles).toEqual(["ZZ Camera", "ZZ Pool"]);

    // One short of its units out: the row moves ahead.
    fireEvent.change(primary, { target: { value: "1" } });
    await waitFor(() =>
      expect(
        screen.getAllByText(/^ZZ (Camera|Pool)$/).map((el) => el.textContent)
      ).toEqual(["ZZ Pool", "ZZ Camera"])
    );
  });

  it("blocks a re-scan of a kit whose slice of a pool has nothing out", () => {
    // The kit's slice was booked but never sent.
    const assets: BookingExpectedAsset[] = [
      qty({
        id: "pool-p",
        bookingAssetId: "ba-kit",
        kitId: "kit-a",
        kitName: "ZZ Test Kit",
        booked: 2,
        remaining: 2,
      }),
      qty({
        id: "pool-p",
        bookingAssetId: "ba-loose",
        booked: 3,
        remaining: 3,
      }),
    ];
    useLoaderDataMock.mockReturnValue(
      withSliceOut(makeLoaderData(assets), assets, { "ba-kit": 0 })
    );
    renderDrawer(
      seedStore(assets, {
        "qr-kit-a": {
          type: "kit",
          codeType: "qr",
          data: {
            id: "kit-a",
            name: "ZZ Test Kit",
            status: "CHECKED_OUT",
            mainImage: null,
            assetKits: [
              {
                asset: {
                  id: "pool-p",
                  title: "ZZ Pool",
                  status: AssetStatus.CHECKED_OUT,
                  type: "QUANTITY_TRACKED",
                },
              },
            ],
          },
        },
      })
    );

    expect(
      screen.getByText(/already been checked in for this booking/)
    ).toBeInTheDocument();
    expect(
      screen.getByText(/0 of 1\s+assets to be checked in/)
    ).toBeInTheDocument();
    // The kit row's own badge, beside the blocker.
    expect(screen.getByText("Already checked in")).toBeInTheDocument();
    expect(poolIdInput("pool-p")).toBeNull();
  });

  it("blocks a kit scan whose only booked member is a pool booked loose", () => {
    // Kit B is not on the booking; its pool is, but only as a loose slice.
    const assets: BookingExpectedAsset[] = [
      qty({
        id: "pool-p",
        bookingAssetId: "ba-loose",
        booked: 3,
        remaining: 3,
      }),
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderData(assets));
    renderDrawer(
      seedStore(assets, {
        "qr-kit-b": {
          type: "kit",
          codeType: "qr",
          data: {
            id: "kit-b",
            name: "ZZ Other Kit",
            status: "CHECKED_OUT",
            mainImage: null,
            assetKits: [
              {
                asset: {
                  id: "pool-p",
                  title: "ZZ Pool",
                  status: AssetStatus.CHECKED_OUT,
                  type: "QUANTITY_TRACKED",
                },
              },
            ],
          },
        },
      })
    );

    expect(screen.getByText(/not\s+part of this booking/)).toBeInTheDocument();
    expect(screen.getByText("Not in this booking")).toBeInTheDocument();
    expect(poolIdInput("pool-p")).toBeNull();
  });
});

/** A real scan of a pool's own code: it names the asset, not a slice. */
function poolScan(assetId: string) {
  return {
    type: "asset",
    codeType: "qr",
    data: {
      id: assetId,
      title: "ZZ Pool",
      status: AssetStatus.CHECKED_OUT,
      mainImage: null,
      thumbnailImage: null,
      kitId: null,
      consumptionType: "TWO_WAY",
    },
  };
}

/** Sets some slices' units out, and re-sums the per-asset map. */
function withSliceOut(
  loaderData: ReturnType<typeof makeLoaderData>,
  assets: BookingExpectedAsset[],
  outBySlice: Record<string, number>
) {
  for (const [baId, out] of Object.entries(outBySlice)) {
    loaderData.qtyRemainingByBookingAssetId[baId].out = out;
  }
  return {
    ...loaderData,
    qtyRemainingByAssetId: sumSlicesPerAsset(
      assets,
      loaderData.qtyRemainingByBookingAssetId
    ),
  };
}

/** The form's hidden input carrying an asset id, if any. */
function poolIdInput(assetId: string) {
  return document.body.querySelector(
    `input[type="hidden"][value="${assetId}"]`
  );
}

/** The form's hidden `checkins` payload input, if any. */
function checkinsInput() {
  return document.body.querySelector<HTMLInputElement>(
    'input[type="hidden"][name="checkins"]'
  );
}

describe("PartialCheckinDrawer return location", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useRouteLoaderDataMock.mockReturnValue({ minimizedSidebar: false });
  });

  /** A standalone slice whose 4 units are out from ZZ Shelf. */
  const standalone = () =>
    qty({
      id: "asset-ret",
      title: "ZZ Cables",
      booked: 4,
      remaining: 4,
      returnOrigin: {
        sliceId: "ba-asset-ret",
        locationId: "loc-shelf",
        label: "ZZ Shelf",
      },
    });

  /** Mounts the drawer and checks the first pending slice in without scanning. */
  async function checkInWithoutScanning(
    assets: BookingExpectedAsset[],
    loaderOverrides: Parameters<typeof makeLoaderData>[1] = {}
  ) {
    useLoaderDataMock.mockReturnValue(makeLoaderData(assets, loaderOverrides));
    renderDrawer(seedStore(assets));
    await userEvent
      .setup()
      .click(
        screen.getByRole("button", { name: /check in without scanning/i })
      );
    await screen.findByLabelText(/returned quantity/i);
  }

  /** The form's hidden return location field for a slice, if any. */
  function returnField(sliceId: string) {
    return document.body.querySelector<HTMLInputElement>(
      `input[type="hidden"][name="returnLocation[${sliceId}]"]`
    );
  }

  it("offers a standalone row's origin first and posts a picked location with the form", async () => {
    await checkInWithoutScanning([standalone()]);

    const trigger = screen.getByLabelText("Return to");
    expect(trigger).toHaveTextContent("ZZ Shelf (where they came from)");
    expect(returnField("ba-asset-ret")).toBeNull();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: "ZZ Warehouse" }));

    const field = returnField("ba-asset-ret");
    expect(field?.value).toBe("loc-wh");
    expect(field?.closest("form")?.id).toBe("partial-checkin-form");
  });

  it("offers no picker on a kit row", async () => {
    await checkInWithoutScanning([
      qty({
        id: "asset-kit-ret",
        kitId: "kit-a",
        kitName: "ZZ Test Kit",
        booked: 2,
        remaining: 2,
      }),
    ]);

    expect(screen.queryByLabelText("Return to")).toBeNull();
  });

  it("offers no picker to a caller who may not move units", async () => {
    await checkInWithoutScanning([standalone()], {
      canChooseReturnLocation: false,
    });

    expect(screen.queryByLabelText("Return to")).toBeNull();
  });

  it("hides the picker at 0 returned and starts again from the origin", async () => {
    await checkInWithoutScanning([standalone()]);
    fireEvent.click(screen.getByLabelText("Return to"));
    fireEvent.click(screen.getByRole("option", { name: "ZZ Warehouse" }));

    const returned = screen.getByLabelText(/returned quantity/i);
    fireEvent.change(returned, { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText(/lost quantity/i), {
      target: { value: "4" },
    });

    // Unmounted, not hidden: no trigger is left in the DOM.
    expect(screen.queryByLabelText("Return to")).toBeNull();
    expect(returnField("ba-asset-ret")).toBeNull();

    fireEvent.change(returned, { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText(/lost quantity/i), {
      target: { value: "2" },
    });
    expect(screen.getByLabelText("Return to")).toHaveTextContent(
      "ZZ Shelf (where they came from)"
    );
    expect(returnField("ba-asset-ret")).toBeNull();
  });
});

describe("PartialCheckinDrawer after a save that got no answer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * An early final check-in submits from a dialog on top of the drawer, which
   * covers the drawer's own notice. The dialog has to show it as well, or the
   * operator confirms again without being told to check first.
   */
  it("shows the notice inside the early check-in dialog", async () => {
    const assets: BookingExpectedAsset[] = [individual({ id: "asset-early" })];
    const loaderData = makeLoaderData(assets);
    // Two days before the end: checking everything in now is an early return.
    loaderData.booking.to = new Date(Date.now() + 48 * 60 * 60 * 1000);
    useLoaderDataMock.mockReturnValue(loaderData);

    // why: a transport failure reaches the drawer as the route's action data.
    // Set for this test only, and put back so it cannot answer the others.
    const actionData = vi.mocked(useActionData);
    actionData.mockReturnValue({
      scanSubmitFailure: { kind: "timeout", status: 524 },
    });
    onTestFinished(() => {
      actionData.mockReturnValue(undefined);
    });

    const store = seedStore(assets, {
      "qr-early": {
        type: "asset",
        codeType: "qr",
        // Checked out, as an asset being checked back in is.
        data: {
          id: "asset-early",
          title: "Camera",
          status: AssetStatus.CHECKED_OUT,
        },
      },
    });
    renderDrawer(store);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Check in assets" }));

    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByRole("alert").textContent).toContain(
      "The save took too long to answer."
    );
    // With the same link as the drawer's notice, to where the result shows.
    const link = within(dialog).getByRole("link", { name: "Open the booking" });
    expect(link.getAttribute("href")).toBe("/bookings/booking-1");
    expect(link.getAttribute("target")).toBe("_blank");
  });
});

describe("partialCheckinAssetsSchema: rows checked without scanning", () => {
  it("accepts the ticked slices, by BookingAsset id, next to the scanned rows", () => {
    // The same asset can be scanned on its kit slice and ticked on its
    // standalone slice, so the form names the slice, never the asset.
    const parsed = partialCheckinAssetsSchema.parse({
      assetIds: ["asset-1", "asset-2"],
      selectedBookingAssetIds: ["ba-standalone"],
    });
    expect(parsed.selectedBookingAssetIds).toEqual(["ba-standalone"]);
  });

  it("needs no ticked slices, so the list dialogs post as before", () => {
    const parsed = partialCheckinAssetsSchema.parse({ assetIds: ["asset-1"] });
    expect(parsed.selectedBookingAssetIds).toBeUndefined();
  });
});
