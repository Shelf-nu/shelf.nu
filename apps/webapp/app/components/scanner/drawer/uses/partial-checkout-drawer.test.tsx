/**
 * Smoke tests for {@link PartialCheckoutDrawer} qty-input rendering.
 *
 * These contract-level tests cover only the drawer-side behaviour Wave B
 * introduces: the qty-input block appears for QUANTITY_TRACKED scanned
 * assets (defaulted to the slice's full remaining), is absent for
 * INDIVIDUAL scanned assets, and the input's `max` clamps via the
 * constraint-validation API the same way `MoveUnitsDialog` does. Server-
 * side semantics (per-slice atomicity, recordEvent emission) are covered
 * by Wave 2 service-level tests on `partialCheckoutBooking`.
 *
 * Tests mount the drawer inside a scoped jotai `Provider` with a
 * `createStore()` instance so each case starts from a clean atom tree.
 * The mock surface mirrors `partial-checkin-drawer.test.tsx` — same
 * react-router stubs, same DateS / code-scanner / list-header
 * neutralisations.
 *
 * @see {@link file://./partial-checkout-drawer.tsx}
 */

import type { ReactNode } from "react";
import { AssetStatus, BookingStatus } from "@prisma/client";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Provider } from "jotai";
import { createStore } from "jotai/vanilla";
import { useLoaderData } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type BookingExpectedAsset,
  bookingExpectedAssetsAtom,
  QUICK_CHECKOUT_QR_PREFIX,
  scannedItemsAtom,
} from "~/atoms/qr-scanner";
import type { CheckoutSourceQuestion } from "~/modules/booking/checkout-source-location";
import PartialCheckoutDrawer, {
  partialCheckoutAssetsSchema,
} from "./partial-checkout-drawer";

// why: react-router's `useLoaderData` runs outside a real Remix route
// context here — we stub it with deterministic data per test. `Link` /
// `Form` are reduced to native equivalents so transitive components
// don't require a data router.
// why: the check-out dialog proposes an expired reservation's new end date in
// the user's resolved timezone, read from root loader data this test does not
// mount. No expired booking is rendered here.
vi.mock("~/hooks/use-date-formatter", () => ({
  useDateFormatter: () => ({
    prefs: {
      dateFormat: "MM_DD_YYYY",
      timeFormat: "H12",
      weekStartsOn: 0,
      timeZone: "UTC",
    },
    formatDate: (value: string | Date) => String(value),
    formatTime: (value: string | Date) => String(value),
    formatDateTime: (value: string | Date) => String(value),
  }),
}));

// why: the drawer reads the sidebar's state to sit beside it, and the real hook
// throws without the app shell's provider.
vi.mock("~/components/layout/sidebar/sidebar", () => ({
  useSidebar: () => ({ state: "expanded" }),
}));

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
    useLocation: vi.fn(() => ({
      pathname: "/bookings/booking-1/overview/checkout-assets",
      search: "",
      hash: "",
      state: null,
      key: "test",
    })),
    useSearchParams: vi.fn(() => [new URLSearchParams(), vi.fn()]),
    useFetchers: vi.fn(() => []),
    Link: ({ to, children, ...rest }: any) => (
      <a href={typeof to === "string" ? to : undefined} {...rest}>
        {children}
      </a>
    ),
    Form: ({ children, ...props }: any) => <form {...props}>{children}</form>,
  };
});

// why: DateS renders behind its own date provider chain we don't need
// here — the booking-header just shows from/to in a non-asserted region.
vi.mock("~/components/shared/date", () => ({
  DateS: ({ date }: { date: Date | string }) => <time>{String(date)}</time>,
}));

// why: the scanner-mode MutationObserver hook used by `base-drawer`
// reads the DOM for the live code scanner — no value here, and
// stubbing avoids pulling the full scanner module graph into the test.
vi.mock("~/components/scanner/code-scanner", () => ({
  useGlobalModeViaObserver: () => "scanner",
}));

// why: ListHeader uses `useStickyHeaderPortal`, whose mount effect
// reads `thead.rows[0].cells` — fine in a browser but happy-dom's
// HTMLCollection crashes the render. A minimal stub preserves the
// semantic structure without the portal machinery. Mirrors the
// partial-checkin-drawer test.
vi.mock("~/components/list/list-header", () => ({
  ListHeader: ({ children }: { children: any }) => (
    <thead>
      <tr>{children}</tr>
    </thead>
  ),
}));

// why: Radix Popover doesn't reliably open in happy-dom (portal +
// pointer-events plumbing). Mirrors the canonical mock pattern used by
// `move-units-dialog.test.tsx` and `sort-by.test.tsx`. The drawer's
// transitive consumers (asset-index view-state hooks etc.) compose with
// popovers in places we don't assert against.
vi.mock("@radix-ui/react-popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  PopoverPortal: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  PopoverContent: ({ children, ...props }: any) => (
    <div {...props}>{children}</div>
  ),
}));

const useLoaderDataMock = vi.mocked(useLoaderData);

/* ------------------------- fixture helpers ------------------------- */

type AssetKind = "INDIVIDUAL" | "QUANTITY_TRACKED";

type ScannedAssetFixture = {
  id: string;
  title: string;
  kind: AssetKind;
  /** Booked qty for the slice. Only meaningful for QUANTITY_TRACKED. */
  bookedQuantity?: number;
  unitOfMeasure?: string | null;
  /** Live asset status on the booking row and the scan (default: AVAILABLE). */
  status?: AssetStatus;
};

/**
 * Build a minimal loader-data payload matching what the partial-checkout
 * drawer reads. Mirrors the shape of the checkout-assets route loader
 * return: `{ booking, checkedOutAssetIds, checkedInAssetIds,
 * remainingToCheckOutByAsset }`.
 *
 * @param assets Scanned-asset fixtures the booking holds.
 * @param overrides Optional loader-field overrides. `checkedOutAssetIds`
 *   simulates a prior partial-checkout record; `remainingToCheckOutByAsset`
 *   feeds the QT top-off path the drawer uses to gate eligibility on
 *   per-asset units-still-to-check-out (vs the binary "already checked
 *   out" flag).
 */
function makeLoaderData(
  assets: ScannedAssetFixture[],
  overrides: {
    checkedOutAssetIds?: string[];
    checkedInAssetIds?: string[];
    remainingToCheckOutByAsset?: Record<string, number>;
    /** Override per-asset live status (default: AVAILABLE). */
    statusByAssetId?: Record<string, AssetStatus>;
    /** Pools at two or more locations still to go out, see the loader. */
    checkoutSourceQuestions?: CheckoutSourceQuestion[];
    /** Pools whose slice is short at its source, see the loader. */
    shortSourceAssetIds?: string[];
  } = {}
) {
  const bookingAssets = assets.map((a) => ({
    id: `ba-${a.id}`,
    assetId: a.id,
    assetKitId: null as string | null,
    quantity: a.kind === "QUANTITY_TRACKED" ? a.bookedQuantity ?? 1 : 1,
    asset: {
      id: a.id,
      title: a.title,
      status:
        overrides.statusByAssetId?.[a.id] ?? a.status ?? AssetStatus.AVAILABLE,
      kitId: null,
      type: a.kind,
      unitOfMeasure: a.unitOfMeasure ?? null,
      assetKits: [],
    },
  }));

  return {
    booking: {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.RESERVED,
      // A live reservation: started yesterday, ends in four days. A window
      // already behind us would be an expired reservation, which gets the
      // reschedule-or-overdue prompt instead of the plain submit.
      from: new Date(Date.now() - 24 * 60 * 60 * 1000),
      to: new Date(Date.now() + 4 * 24 * 60 * 60 * 1000),
      custodianUserId: "user-1",
      bookingAssets,
    },
    checkedOutAssetIds: overrides.checkedOutAssetIds ?? ([] as string[]),
    checkedInAssetIds: overrides.checkedInAssetIds ?? ([] as string[]),
    remainingToCheckOutByAsset: overrides.remainingToCheckOutByAsset ?? {},
    checkoutSourceQuestions: overrides.checkoutSourceQuestions ?? [],
    kitsBookedElsewhere: [] as { id: string; assetIds: string[] }[],
    shortSourceAssetIds: overrides.shortSourceAssetIds ?? ([] as string[]),
  };
}

/**
 * Build a scanned-item payload mirroring what the get-scanned-item API
 * hydrates into the atom — `type: "asset"` plus `data` carrying the
 * AssetFromQr shape the AssetRow renderer reads.
 */
function scannedAsset(asset: ScannedAssetFixture) {
  return {
    type: "asset" as const,
    codeType: "qr" as const,
    data: {
      id: asset.id,
      title: asset.title,
      status: asset.status ?? AssetStatus.AVAILABLE,
      type: asset.kind,
      unitOfMeasure: asset.unitOfMeasure ?? null,
      assetKits: [],
    },
  };
}

/**
 * The full `AssetFromQr` Prisma payload includes many relations the drawer
 * never reads (assetLocations, custody, etc.); modelling them in every test
 * fixture would be churn for zero coverage. Mirrors the sibling
 * `partial-checkin-drawer.test.tsx` pattern of typing the scanned-items
 * map loosely so a minimal fixture is acceptable.
 *
 * @param scanned   Pre-seeded scanned-items map (qrId → item shape).
 * @param expected  Pre-seeded expected-assets list (drives the
 *   pending-items renderer). Passed through to `bookingExpectedAssetsAtom`
 *   so the drawer's `useAtomValue(bookingExpectedAssetsAtom)` returns it.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function seedStore(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  scanned: Record<string, any>,
  expected: BookingExpectedAsset[] = []
) {
  const store = createStore();
  store.set(scannedItemsAtom, scanned);
  store.set(bookingExpectedAssetsAtom, expected);
  return store;
}

/* -------- pending-list expected-asset fixture helpers ---------- */

/**
 * Build an INDIVIDUAL expected-asset fixture in the shape the loader
 * emits (`BookingExpectedAsset` discriminated union, `kind: "INDIVIDUAL"`).
 * Defaults match a pristine, never-checked-out asset; overrides flip
 * fields per test.
 */
function individualExpected(
  overrides: Partial<Extract<BookingExpectedAsset, { kind: "INDIVIDUAL" }>> = {}
): Extract<BookingExpectedAsset, { kind: "INDIVIDUAL" }> {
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

/**
 * Build a QUANTITY_TRACKED expected-asset fixture. `booked`/`logged`/
 * `remaining` default to a pristine 20-unit slice; overrides flip them
 * per test (Polish-7b multi-slice tests override `bookingAssetId` so two
 * slices of the same asset are independent).
 */
function qtyExpected(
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
    consumptionType: null,
    ...overrides,
  };
}

/**
 * Build a loader-data payload driven by an expected-assets list. Used by
 * the pending-list contract tests: the drawer's `useLoaderData()` returns
 * `booking.bookingAssets` derived from each expected entry so its
 * eligibility / blocker pipelines stay consistent with what the pending
 * list shows.
 *
 * Mirrors the checkin test's `makeLoaderData(expectedAssets)` shape but
 * keyed off `BookingExpectedAsset` — the checkout-specific loader fields
 * (`checkedOutAssetIds`, `checkedInAssetIds`, `remainingToCheckOutByAsset`)
 * are derived from the qty entries so a partial top-off renders correctly.
 */
function makeLoaderDataFromExpected(
  expectedAssets: BookingExpectedAsset[],
  overrides: {
    checkedOutAssetIds?: string[];
    checkedInAssetIds?: string[];
    remainingToCheckOutByAsset?: Record<string, number>;
  } = {}
) {
  const bookingAssets = expectedAssets.map((a) => ({
    id: a.bookingAssetId,
    assetId: a.id,
    quantity: a.kind === "QUANTITY_TRACKED" ? a.booked : 1,
    asset: {
      id: a.id,
      title: a.title,
      status: AssetStatus.AVAILABLE,
      kitId: a.kitId ?? null,
      type: a.kind === "QUANTITY_TRACKED" ? "QUANTITY_TRACKED" : "INDIVIDUAL",
      unitOfMeasure: null,
      assetKits: [],
    },
  }));

  // Default the remaining map from the qty entries so per-slice top-off
  // works without callers having to hand-roll the map for every test.
  const remainingToCheckOutByAsset =
    overrides.remainingToCheckOutByAsset ??
    expectedAssets.reduce<Record<string, number>>((acc, a) => {
      if (a.kind === "QUANTITY_TRACKED") {
        acc[a.id] = (acc[a.id] ?? 0) + a.remaining;
      }
      return acc;
    }, {});

  return {
    booking: {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.RESERVED,
      // A live reservation: started yesterday, ends in four days. A window
      // already behind us would be an expired reservation, which gets the
      // reschedule-or-overdue prompt instead of the plain submit.
      from: new Date(Date.now() - 24 * 60 * 60 * 1000),
      to: new Date(Date.now() + 4 * 24 * 60 * 60 * 1000),
      custodianUserId: "user-1",
      bookingAssets,
    },
    checkedOutAssetIds: overrides.checkedOutAssetIds ?? ([] as string[]),
    checkedInAssetIds: overrides.checkedInAssetIds ?? ([] as string[]),
    remainingToCheckOutByAsset,
    checkoutSourceQuestions: [] as CheckoutSourceQuestion[],
    kitsBookedElsewhere: [] as { id: string; assetIds: string[] }[],
    shortSourceAssetIds: [] as string[],
  };
}

function renderDrawer(store: ReturnType<typeof createStore>) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  return render(<PartialCheckoutDrawer defaultExpanded />, { wrapper });
}

/* ---------------------------- tests -------------------------------- */

describe("PartialCheckoutDrawer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders without crashing for a booking with mixed asset types", () => {
    const assets: ScannedAssetFixture[] = [
      { id: "asset-ind", title: "Camera body", kind: "INDIVIDUAL" },
      {
        id: "asset-qty",
        title: "Battery pack",
        kind: "QUANTITY_TRACKED",
        bookedQuantity: 8,
        unitOfMeasure: "pcs",
      },
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderData(assets));

    const store = seedStore({
      "qr-ind": scannedAsset(assets[0]),
      "qr-qty": scannedAsset(assets[1]),
    });

    renderDrawer(store);

    // Both titles render in their respective AssetRow blocks.
    expect(screen.getByText("Camera body")).toBeInTheDocument();
    expect(screen.getByText("Battery pack")).toBeInTheDocument();
  });

  it("shows a qty input with default = full remaining for each QUANTITY_TRACKED scanned asset", () => {
    const assets: ScannedAssetFixture[] = [
      {
        id: "asset-qty-a",
        title: "Battery pack",
        kind: "QUANTITY_TRACKED",
        bookedQuantity: 8,
        unitOfMeasure: "pcs",
      },
      {
        id: "asset-qty-b",
        title: "Gaffer tape",
        kind: "QUANTITY_TRACKED",
        bookedQuantity: 3,
        unitOfMeasure: null,
      },
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderData(assets));

    const store = seedStore({
      "qr-qty-a": scannedAsset(assets[0]),
      "qr-qty-b": scannedAsset(assets[1]),
    });

    renderDrawer(store);

    const inputs = screen.getAllByLabelText(
      /check out quantity/i
    ) as HTMLInputElement[];

    // One qty input per QUANTITY_TRACKED scanned asset.
    expect(inputs).toHaveLength(2);

    // Default value mirrors the slice's full remaining qty.
    const values = inputs.map((i) => i.value).sort();
    expect(values).toEqual(["3", "8"]);

    // Each input is clamped to the slice's remaining via `max`.
    const maxes = inputs.map((i) => Number(i.max)).sort((a, b) => a - b);
    expect(maxes).toEqual([3, 8]);
  });

  it("asks where a pool at two locations leaves from, beside its quantity", () => {
    const assets: ScannedAssetFixture[] = [
      {
        id: "asset-qty-a",
        title: "Battery pack",
        kind: "QUANTITY_TRACKED",
        bookedQuantity: 8,
        unitOfMeasure: "pcs",
      },
    ];
    useLoaderDataMock.mockReturnValue(
      makeLoaderData(assets, {
        checkoutSourceQuestions: [
          {
            sliceId: "ba-asset-qty-a",
            assetId: "asset-qty-a",
            title: "Battery pack",
            unitOfMeasure: "pcs",
            quantity: 8,
            placements: [
              {
                locationId: "loc-store",
                name: "Store Room",
                placed: 5,
                inCustody: 0,
                onBooking: 0,
                left: 5,
              },
              {
                locationId: "loc-studio",
                name: "Studio",
                placed: 20,
                inCustody: 0,
                onBooking: 0,
                left: 20,
              },
            ],
            unplaced: 3,
            defaultLocationId: "loc-studio",
          },
        ],
      })
    );
    const store = seedStore({ "qr-qty-a": scannedAsset(assets[0]) });

    renderDrawer(store);

    const picker = screen.getByRole("button", {
      name: "From location for Battery pack",
    });
    expect(picker).toHaveTextContent("Studio · 20 pcs");
    // Unchanged, it posts nothing and the server records its own default.
    expect(document.querySelector('input[name^="sourceLocation."]')).toBeNull();

    fireEvent.click(picker);
    expect(
      screen.getAllByRole("option").map((option) => option.textContent)
    ).toEqual(["Store Room · 5 pcs", "Studio · 20 pcs", "Unplaced · 3 pcs"]);
    fireEvent.click(screen.getByRole("option", { name: "Store Room · 5 pcs" }));

    // Once the operator picks, the answer is posted under the slice's key.
    // The row sits outside the footer form; `form=` joins it to the submit.
    const answer = document.querySelector<HTMLInputElement>(
      'input[name="sourceLocation.ba-asset-qty-a"]'
    );
    expect(answer?.value).toBe("loc-store");
    expect(answer?.getAttribute("form")).toBe("partial-checkout-form");
  });

  it("does NOT show a qty input for INDIVIDUAL scanned assets", () => {
    const assets: ScannedAssetFixture[] = [
      { id: "asset-ind-1", title: "Camera body", kind: "INDIVIDUAL" },
      { id: "asset-ind-2", title: "Tripod", kind: "INDIVIDUAL" },
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderData(assets));

    const store = seedStore({
      "qr-ind-1": scannedAsset(assets[0]),
      "qr-ind-2": scannedAsset(assets[1]),
    });

    renderDrawer(store);

    // Asset titles render, but no qty inputs are present anywhere.
    expect(screen.getByText("Camera body")).toBeInTheDocument();
    expect(screen.getByText("Tripod")).toBeInTheDocument();
    expect(
      screen.queryByLabelText(/check out quantity/i)
    ).not.toBeInTheDocument();
  });

  it("sets validity.rangeOverflow=true when the qty input exceeds max", () => {
    const assets: ScannedAssetFixture[] = [
      {
        id: "asset-qty",
        title: "Battery pack",
        kind: "QUANTITY_TRACKED",
        bookedQuantity: 5,
        unitOfMeasure: "pcs",
      },
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderData(assets));

    const store = seedStore({
      "qr-qty": scannedAsset(assets[0]),
    });

    renderDrawer(store);

    const input = screen.getByLabelText(
      /check out quantity/i
    ) as HTMLInputElement;

    // why: assert what's actually testable in happy-dom — the input
    // surfaces the over-max condition via the constraint-validation
    // API. Real browsers then block form submission on the `invalid`
    // event; happy-dom doesn't model that event-cycle, so asserting
    // submission was blocked would be brittle. Mirrors the same
    // approach used in `move-units-dialog.test.tsx`.
    fireEvent.change(input, { target: { value: "10" } });

    expect(input.validity.rangeOverflow).toBe(true);
    expect(Number(input.max)).toBe(5);
  });

  /**
   * Partial top-off contract for QUANTITY_TRACKED assets.
   *
   * When a QT asset has a prior partial-checkout record for this booking
   * but still has units left to check out (loader-computed
   * `remainingToCheckOutByAsset[asset.id] > 0`), the drawer MUST:
   *
   *  - suppress the "Already checked out" badge on the scanned row;
   *  - render the qty input pre-filled with the remaining units and
   *    clamped by `max=remaining` — NOT `bookingAsset.quantity`, since
   *    the booked total would let the operator over-commit;
   *  - keep the asset OUT of the "already checked out" blocker list.
   *
   * Pre-fix the asset's presence in `checkedOutAssetIds` flipped both the
   * badge and the blocker, hiding the qty input and forcing operators to
   * use the bulk dialog (which had the same limitation).
   *
   * INDIVIDUAL assets are intentionally unchanged — see the singular
   * check-out test above; they reject on second scan.
   */
  it("renders the qty input for a QT asset with a partial top-off pending", () => {
    const pencils: ScannedAssetFixture = {
      id: "pencils-id",
      title: "Pencils",
      kind: "QUANTITY_TRACKED",
      bookedQuantity: 50,
      unitOfMeasure: "pcs",
    };
    useLoaderDataMock.mockReturnValue(
      makeLoaderData([pencils], {
        // Prior checkout recorded for this booking (e.g. operator
        // checked out 5 of 50 units yesterday).
        checkedOutAssetIds: ["pencils-id"],
        // 45 units still bookable — the operator is here to top off.
        remainingToCheckOutByAsset: { "pencils-id": 45 },
      })
    );

    const store = seedStore({ "qr-pencils": scannedAsset(pencils) });
    renderDrawer(store);

    // The row renders without the "Already checked out" badge — the
    // asset still has units left, so the binary blocker label must not
    // surface here.
    expect(screen.getByText("Pencils")).toBeInTheDocument();
    expect(screen.queryByText(/already checked out/i)).not.toBeInTheDocument();

    // The qty input is present, defaulted to and capped at the
    // loader-supplied remaining (45) — NOT the booked quantity (50),
    // which would let the operator over-commit.
    const input = screen.getByLabelText(
      /check out quantity/i
    ) as HTMLInputElement;
    expect(input.value).toBe("45");
    expect(Number(input.max)).toBe(45);
  });

  it("shows 'Already checked out' and hides the qty input when remaining = 0", () => {
    const pencils: ScannedAssetFixture = {
      id: "pencils-id",
      title: "Pencils",
      kind: "QUANTITY_TRACKED",
      bookedQuantity: 50,
      unitOfMeasure: "pcs",
    };
    useLoaderDataMock.mockReturnValue(
      makeLoaderData([pencils], {
        checkedOutAssetIds: ["pencils-id"],
        // Fully reconciled — no more units to check out.
        remainingToCheckOutByAsset: { "pencils-id": 0 },
      })
    );

    const store = seedStore({ "qr-pencils": scannedAsset(pencils) });
    renderDrawer(store);

    // The asset renders, BUT the "Already checked out" badge surfaces
    // (remaining = 0 → fully out) and the qty input is suppressed.
    expect(screen.getByText("Pencils")).toBeInTheDocument();
    expect(screen.getAllByText(/already checked out/i).length).toBeGreaterThan(
      0
    );
    expect(
      screen.queryByLabelText(/check out quantity/i)
    ).not.toBeInTheDocument();
  });

  /**
   * A pool reads IN_CUSTODY while ANY of its units is held. The server
   * exempts it from the custody refusal and caps it by its units left on this
   * booking, so the scanned row must stay usable: quantity input, no
   * "In custody" badge, no blocker, and the asset in the submission.
   */
  it("lets a quantity-tracked pool with some units in custody go out", () => {
    const sandbag: ScannedAssetFixture = {
      id: "sandbag-id",
      title: "Sandbag",
      kind: "QUANTITY_TRACKED",
      bookedQuantity: 1,
      unitOfMeasure: "pcs",
      status: AssetStatus.IN_CUSTODY,
    };
    useLoaderDataMock.mockReturnValue(
      makeLoaderData([sandbag], {
        remainingToCheckOutByAsset: { "sandbag-id": 1 },
      })
    );

    const store = seedStore({ "qr-sandbag": scannedAsset(sandbag) });
    renderDrawer(store);

    expect(screen.getByText("Sandbag")).toBeInTheDocument();
    expect(screen.queryByText("In custody")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/release custody first/i)
    ).not.toBeInTheDocument();

    const input = screen.getByLabelText(
      /check out quantity/i
    ) as HTMLInputElement;
    expect(input.value).toBe("1");
    expect(Number(input.max)).toBe(1);

    // The footer form renders outside the drawer's container.
    expect(
      document.querySelector<HTMLInputElement>('input[name="assetIds[0]"]')
        ?.value
    ).toBe("sandbag-id");
    expect(
      screen.getByRole("button", { name: "Check out assets" })
    ).not.toBeDisabled();
  });

  it("still blocks an individual asset in custody", () => {
    const camera: ScannedAssetFixture = {
      id: "camera-id",
      title: "Camera body",
      kind: "INDIVIDUAL",
      status: AssetStatus.IN_CUSTODY,
    };
    useLoaderDataMock.mockReturnValue(makeLoaderData([camera]));

    const store = seedStore({ "qr-camera": scannedAsset(camera) });
    renderDrawer(store);

    expect(screen.getByText("In custody")).toBeInTheDocument();
    expect(screen.getByText(/release custody first/i)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Check out assets" })
    ).toBeDisabled();
  });

  it("blocks a scanned pool the loader reports short at its source", () => {
    const sandbag: ScannedAssetFixture = {
      id: "sandbag-id",
      title: "Sandbag",
      kind: "QUANTITY_TRACKED",
      bookedQuantity: 4,
      unitOfMeasure: "pcs",
    };
    useLoaderDataMock.mockReturnValue(
      makeLoaderData([sandbag], {
        remainingToCheckOutByAsset: { "sandbag-id": 4 },
        shortSourceAssetIds: ["sandbag-id"],
      })
    );

    const store = seedStore({ "qr-sandbag": scannedAsset(sandbag) });
    renderDrawer(store);

    expect(
      screen.getByText(/short at its source location/i)
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Check out assets" })
    ).toBeDisabled();
  });

  /* ---- a scanned pool's quantity ----------------------------------- */

  /**
   * A QR scan names the asset, not a slice. Unless the drawer ties the scan
   * to the slice its quantity input edits, the form posts only the asset id
   * and the server checks out every remaining unit, whatever was typed.
   */
  describe("a scanned pool's quantity", () => {
    const sandbag: ScannedAssetFixture = {
      id: "sandbag-id",
      title: "Sandbag",
      kind: "QUANTITY_TRACKED",
      bookedQuantity: 3,
      unitOfMeasure: "pcs",
    };

    /** The `checkouts` payload the footer form posts, parsed. */
    function postedCheckouts() {
      const field = document.querySelector<HTMLInputElement>(
        'input[name="checkouts"]'
      );
      return field ? JSON.parse(field.value) : null;
    }

    /** Asset ids the footer form posts. */
    function postedAssetIds() {
      return [
        ...document.querySelectorAll<HTMLInputElement>(
          'input[name^="assetIds["]'
        ),
      ].map((field) => field.value);
    }

    it("posts the quantity typed on the scanned row, for its slice", () => {
      useLoaderDataMock.mockReturnValue(
        makeLoaderData([sandbag], {
          remainingToCheckOutByAsset: { "sandbag-id": 3 },
        })
      );
      renderDrawer(seedStore({ "qr-sandbag": scannedAsset(sandbag) }));

      // Untouched, the row posts its default: every remaining unit.
      expect(postedCheckouts()).toEqual([
        { assetId: "sandbag-id", bookingAssetId: "ba-sandbag-id", quantity: 3 },
      ]);

      fireEvent.change(screen.getByLabelText(/check out quantity/i), {
        target: { value: "1" },
      });

      expect(postedCheckouts()).toEqual([
        { assetId: "sandbag-id", bookingAssetId: "ba-sandbag-id", quantity: 1 },
      ]);
    });

    it("takes the scanned pool off the pending list", () => {
      const expected = [
        qtyExpected({
          id: "sandbag-id",
          bookingAssetId: "ba-sandbag-id",
          title: "Sandbag",
          booked: 3,
          remaining: 3,
        }),
      ];
      useLoaderDataMock.mockReturnValue(makeLoaderDataFromExpected(expected));
      renderDrawer(
        seedStore({ "qr-sandbag": scannedAsset(sandbag) }, expected)
      );

      expect(
        screen.queryByRole("button", { name: /check out without scanning/i })
      ).not.toBeInTheDocument();
    });

    it("posts the quantity typed for the slice a row names, not the asset's first slice", () => {
      // One pool on two slices: 2 units on `ba-a`, 3 on `ba-b`. The operator
      // checks out `ba-b` without scanning, so the row names its slice.
      const loaderData = makeLoaderData([sandbag], {
        remainingToCheckOutByAsset: { "sandbag-id": 5 },
      });
      const [slice] = loaderData.booking.bookingAssets;
      loaderData.booking.bookingAssets = [
        { ...slice, id: "ba-a", quantity: 2 },
        { ...slice, id: "ba-b", quantity: 3 },
      ];
      useLoaderDataMock.mockReturnValue(loaderData);
      renderDrawer(
        seedStore({
          [`${QUICK_CHECKOUT_QR_PREFIX}ba-b`]: {
            type: "asset",
            codeType: "qr",
            data: {
              id: "sandbag-id",
              bookingAssetId: "ba-b",
              title: "Sandbag",
              type: "QUANTITY_TRACKED",
            },
          },
        })
      );

      const input = screen.getByLabelText(
        /check out quantity/i
      ) as HTMLInputElement;
      // The row edits `ba-b`: its own 3 units, not `ba-a`'s 2.
      expect(Number(input.max)).toBe(3);

      fireEvent.change(input, { target: { value: "1" } });

      expect(postedCheckouts()).toEqual([
        { assetId: "sandbag-id", bookingAssetId: "ba-b", quantity: 1 },
      ]);
    });

    it("claims a scanned pool's standalone slice before a kit-driven one", () => {
      // One pool on two slices: `ba-a` (sorts first) is the kit's, `ba-b` is
      // loose. A bare QR scan is a free-pool claim, so it edits `ba-b`; the
      // kit's units go out when the kit is scanned.
      const loaderData = makeLoaderData([sandbag], {
        remainingToCheckOutByAsset: { "sandbag-id": 5 },
      });
      const [slice] = loaderData.booking.bookingAssets;
      loaderData.booking.bookingAssets = [
        { ...slice, id: "ba-a", quantity: 2, assetKitId: "ak-1" },
        { ...slice, id: "ba-b", quantity: 3, assetKitId: null },
      ];
      useLoaderDataMock.mockReturnValue(loaderData);
      renderDrawer(seedStore({ "qr-sandbag": scannedAsset(sandbag) }));

      const input = screen.getByLabelText(
        /check out quantity/i
      ) as HTMLInputElement;
      expect(Number(input.max)).toBe(3);
      expect(postedCheckouts()).toEqual([
        { assetId: "sandbag-id", bookingAssetId: "ba-b", quantity: 3 },
      ]);
    });

    it("caps each slice at what the loader says that slice has left, not a greedy split", () => {
      // One pool on two slices: the kit's `ba-a` (sorts first) booked 3 and
      // all 3 already out, the loose `ba-b` booked 2 and none out. The pool
      // has 2 left, and they belong to `ba-b`. Splitting the asset's 2 in
      // slice-id order would hand them to the exhausted kit slice, which the
      // server refuses.
      const loaderData = makeLoaderData([sandbag], {
        remainingToCheckOutByAsset: { "sandbag-id": 2 },
      });
      const [slice] = loaderData.booking.bookingAssets;
      loaderData.booking.bookingAssets = [
        { ...slice, id: "ba-a", quantity: 3, assetKitId: "ak-1" },
        { ...slice, id: "ba-b", quantity: 2, assetKitId: null },
      ];
      useLoaderDataMock.mockReturnValue(loaderData);
      const expected = [
        qtyExpected({
          id: "sandbag-id",
          bookingAssetId: "ba-a",
          title: "Sandbag",
          kitId: "kit-1",
          booked: 3,
          logged: 3,
          remaining: 0,
        }),
        qtyExpected({
          id: "sandbag-id",
          bookingAssetId: "ba-b",
          title: "Sandbag",
          booked: 2,
          remaining: 2,
        }),
      ];
      renderDrawer(
        seedStore({ "qr-sandbag": scannedAsset(sandbag) }, expected)
      );

      const input = screen.getByLabelText(
        /check out quantity/i
      ) as HTMLInputElement;
      expect(Number(input.max)).toBe(2);
      expect(postedCheckouts()).toEqual([
        { assetId: "sandbag-id", bookingAssetId: "ba-b", quantity: 2 },
      ]);
    });

    it("posts nothing for a pool whose quantity is cleared", () => {
      useLoaderDataMock.mockReturnValue(
        makeLoaderData([sandbag], {
          remainingToCheckOutByAsset: { "sandbag-id": 3 },
        })
      );
      renderDrawer(seedStore({ "qr-sandbag": scannedAsset(sandbag) }));

      fireEvent.change(screen.getByLabelText(/check out quantity/i), {
        target: { value: "" },
      });

      // A bare asset id would read as "every remaining unit" on the server.
      expect(postedAssetIds()).toEqual([]);
      expect(postedCheckouts()).toBeNull();
      // Nothing of it goes out, so it does not count towards the progress.
      expect(screen.getByText(/0\/1 Assets/)).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Check out assets" })
      ).toBeDisabled();
    });
  });

  /**
   * A keyboard barcode scanner types into whatever has focus. A scanned
   * pool's row must leave focus in the scan box, or the next scan lands in
   * its quantity field. Only a row added without scanning takes focus.
   */
  describe("focus after a row is added", () => {
    /** Waits for the frame `useAutoFocus` defers its focus to. */
    async function nextFrame() {
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
    }

    /** The stand-in scan box a test added, removed even when it fails. */
    let scanBox: HTMLInputElement | null = null;

    afterEach(() => {
      scanBox?.remove();
      scanBox = null;
    });

    /** Stands in for the scanner's text field, focused like after a scan. */
    function focusScanBox() {
      scanBox = document.createElement("input");
      scanBox.setAttribute("aria-label", "Scan box");
      document.body.appendChild(scanBox);
      scanBox.focus();
      return scanBox;
    }

    it("keeps focus in the scan box when a scanned pool's row appears", async () => {
      const battery: ScannedAssetFixture = {
        id: "asset-qty-focus",
        title: "Battery pack",
        kind: "QUANTITY_TRACKED",
        bookedQuantity: 8,
        unitOfMeasure: "pcs",
      };
      useLoaderDataMock.mockReturnValue(makeLoaderData([battery]));
      const focusedScanBox = focusScanBox();

      renderDrawer(seedStore({ "qr-qty-focus": scannedAsset(battery) }));
      await nextFrame();

      expect(screen.getByLabelText(/check out quantity/i)).toBeInTheDocument();
      expect(document.activeElement).toBe(focusedScanBox);
    });

    it("focuses the quantity of a row checked out without scanning", async () => {
      const assets: BookingExpectedAsset[] = [
        qtyExpected({
          id: "asset-qty-quick-focus",
          title: "Tripod",
          booked: 5,
          remaining: 5,
        }),
      ];
      useLoaderDataMock.mockReturnValue(makeLoaderDataFromExpected(assets));
      renderDrawer(seedStore({}, assets));

      await userEvent
        .setup()
        .click(
          screen.getByRole("button", { name: /check out without scanning/i })
        );
      await nextFrame();

      expect(document.activeElement).toBe(
        screen.getByLabelText(/check out quantity/i)
      );
    });
  });

  /* ---- pending-items-list contract (mirrors check-in tests) ----- */

  /**
   * Mirror of `partial-checkin-drawer.test.tsx` test "exposes 'Check in
   * without scanning' only on pending qty-tracked rows".
   *
   * The pending-list renderer surfaces a quick-action button on each
   * QUANTITY_TRACKED pending row (no physical barcode → can't be
   * scanned) but NEVER on INDIVIDUAL rows (each is a discrete physical
   * object that must be physically confirmed). Already-checked-out
   * individuals are dropped from the pending bucket entirely.
   */
  it("exposes 'Check out without scanning' only on pending qty-tracked rows", () => {
    const assets: BookingExpectedAsset[] = [
      individualExpected({ id: "asset-ind-1", title: "Camera body" }),
      qtyExpected({ id: "asset-qty-1", title: "Battery" }),
      // already-checked-out individual: drops out of pending entirely
      // (no row, no button — checkout direction is terminal for that
      // asset on this booking).
      individualExpected({
        id: "asset-ind-done",
        title: "Lens",
        alreadyCheckedIn: true,
      }),
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderDataFromExpected(assets));

    const store = seedStore({}, assets);
    renderDrawer(store);

    const buttons = screen.queryAllByRole("button", {
      name: /check out without scanning/i,
    });
    // Exactly one — the qty-tracked pending row.
    expect(buttons).toHaveLength(1);

    // The pending-qty row title must be adjacent to the button.
    const row = buttons[0].closest("tr");
    expect(row).not.toBeNull();
    expect(within(row!).getByText("Battery")).toBeInTheDocument();

    // The pending INDIVIDUAL row still renders, but exposes no button.
    expect(screen.getByText("Camera body")).toBeInTheDocument();
  });

  /**
   * Mirror of check-in's "click inserts a synthetic-keyed entry into
   * scannedItemsAtom". Asserts the key shape — Polish-7b requires the
   * key be the slice's `bookingAssetId` so two pending slices of the
   * same asset get independent synthetic entries.
   */
  it("click inserts a synthetic-keyed entry into scannedItemsAtom under qty-checkout: prefix", async () => {
    const assets: BookingExpectedAsset[] = [
      qtyExpected({
        id: "asset-qty-click",
        title: "Tripod",
        booked: 5,
        remaining: 5,
      }),
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderDataFromExpected(assets));

    const store = seedStore({}, assets);
    renderDrawer(store);

    // Pre-condition: no synthetic entries yet.
    expect(Object.keys(store.get(scannedItemsAtom))).toHaveLength(0);

    const button = screen.getByRole("button", {
      name: /check out without scanning/i,
    });
    const user = userEvent.setup();
    await user.click(button);

    const items = store.get(scannedItemsAtom);
    const keys = Object.keys(items);
    expect(keys).toHaveLength(1);
    // Polish-7b: synthetic key is the slice's bookingAssetId (`ba-<id>`),
    // namespaced under the checkout prefix so the synthetic-key probe
    // in AssetRow can distinguish direction.
    expect(keys[0]).toBe(`${QUICK_CHECKOUT_QR_PREFIX}ba-asset-qty-click`);
    expect(items[keys[0]]?.type).toBe("asset");
  });

  /**
   * Polish-6 multi-row sanity (mirror of check-in's identical test):
   * an asset with two BookingAsset slices (same asset.id, different
   * bookingAssetId) renders two independently checkable rows. Neither
   * synthetic entry overwrites the other; both end up in
   * `scannedItemsAtom` keyed by their respective slice ids.
   */
  it("renders independent quick-checkout rows for two pending slices of the same asset", async () => {
    const assets: BookingExpectedAsset[] = [
      qtyExpected({
        id: "asset-multi",
        bookingAssetId: "ba-slice-a",
        title: "AA batteries",
        booked: 50,
        remaining: 50,
      }),
      qtyExpected({
        id: "asset-multi",
        bookingAssetId: "ba-slice-b",
        title: "AA batteries",
        booked: 33,
        remaining: 33,
      }),
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderDataFromExpected(assets));

    const store = seedStore({}, assets);
    renderDrawer(store);

    // Both slices render their own button — independent rows.
    expect(
      screen.getAllByRole("button", { name: /check out without scanning/i })
    ).toHaveLength(2);

    const user = userEvent.setup();
    // Click the first slice's button; that activates it in the scanned
    // bucket (its button disappears from pending), so re-query for the
    // second.
    await user.click(
      screen.getAllByRole("button", {
        name: /check out without scanning/i,
      })[0]
    );
    await user.click(
      screen.getByRole("button", { name: /check out without scanning/i })
    );

    const keys = Object.keys(store.get(scannedItemsAtom)).sort();
    expect(keys).toEqual(
      [
        `${QUICK_CHECKOUT_QR_PREFIX}ba-slice-a`,
        `${QUICK_CHECKOUT_QR_PREFIX}ba-slice-b`,
      ].sort()
    );
  });

  /**
   * Regression for the checkout-drawer twin of the check-in fix at
   * `partial-checkin-drawer.tsx:1060-1097`: scanning a kit must remove
   * its INDIVIDUAL members from the Pending section so the kit doesn't
   * double-render (once under "Scanned this session" via `KitRow`
   * AND again as a pending kit-group whose 3 members are still loose).
   *
   * Pre-fix `scannedAssetIds` was built from `assets` only (no kit-
   * member contribution), so the pending bucket filter at the `buckets`
   * memo treated the kit's members as still pending and re-grouped them
   * under the kit name in the muted Pending section. Post-fix the kit's
   * `assetKits[].asset.id` contributions populate `scannedAssetIds`,
   * the members drop out of `pendingIndividuals`, and the Pending
   * section disappears entirely.
   */
  it("scanning a kit removes its INDIVIDUAL members from the Pending section", () => {
    const kitId = "kit-defense";
    const kitName = "Defense Equipment";
    const members: BookingExpectedAsset[] = [
      individualExpected({
        id: "asset-elysian",
        title: "Elysian",
        kitId,
        kitName,
      }),
      individualExpected({
        id: "asset-justiciar",
        title: "Justiciar",
        kitId,
        kitName,
      }),
      individualExpected({
        id: "asset-spectral",
        title: "Spectral",
        kitId,
        kitName,
      }),
    ];
    useLoaderDataMock.mockReturnValue(makeLoaderDataFromExpected(members));

    // Seed the kit as scanned this session. `data.assetKits[].asset.id`
    // mirrors the `KIT_INCLUDE` payload shape (see
    // `~/utils/scanner-includes.server.ts`) — the same shape the
    // production scanner API hydrates into `scannedItemsAtom`.
    const store = seedStore(
      {
        "qr-kit-defense": {
          type: "kit" as const,
          codeType: "qr" as const,
          data: {
            id: kitId,
            name: kitName,
            status: AssetStatus.AVAILABLE,
            assetKits: members.map((m) => ({
              id: `ak-${m.id}`,
              asset: {
                id: m.id,
                status: AssetStatus.AVAILABLE,
                type: "INDIVIDUAL" as const,
                availableToBook: true,
                custody: null,
              },
            })),
          },
        },
      },
      members
    );

    renderDrawer(store);

    // The kit's name renders ONCE (in the scanned-this-session bucket
    // via `KitRow`). Pre-fix it would also have appeared inside the
    // muted Pending section as a kit-group header.
    expect(screen.getAllByText(kitName)).toHaveLength(1);

    // The Pending section header is absent entirely — when every member
    // is covered by the kit scan, `pendingCount` collapses to 0 and
    // `PendingItemsList` skips its `Pending (N)` header.
    expect(screen.queryByText(/^Pending \(/)).not.toBeInTheDocument();

    // Defensive: none of the kit's INDIVIDUAL members surface as loose
    // pending rows either (the original bug rendered each as a
    // pending child under the kit group).
    expect(screen.queryByText("Elysian")).not.toBeInTheDocument();
    expect(screen.queryByText("Justiciar")).not.toBeInTheDocument();
    expect(screen.queryByText("Spectral")).not.toBeInTheDocument();
  });
});

describe("partialCheckoutAssetsSchema: rows checked without scanning", () => {
  it("accepts the ticked slices, by BookingAsset id, next to the scanned rows", () => {
    // The same asset can be scanned on its kit slice and ticked on its
    // standalone slice, so the form names the slice, never the asset.
    const parsed = partialCheckoutAssetsSchema.parse({
      assetIds: ["asset-1", "asset-2"],
      selectedBookingAssetIds: ["ba-standalone"],
    });
    expect(parsed.selectedBookingAssetIds).toEqual(["ba-standalone"]);
  });

  it("needs no ticked slices, so the list dialogs post as before", () => {
    const parsed = partialCheckoutAssetsSchema.parse({ assetIds: ["asset-1"] });
    expect(parsed.selectedBookingAssetIds).toBeUndefined();
  });
});
