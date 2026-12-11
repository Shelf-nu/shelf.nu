/**
 * AssetStatusBadge — unit tests
 *
 * Verifies the rendering contract of the asset status badge, with a
 * focus on the new `suppressQtyAware` escape hatch used by booking
 * surfaces (booking-row badge cleanup):
 *
 *  - When the caller opts out via `suppressQtyAware`, the global
 *    qty-aware breakdown (custody/other-booking inference into
 *    "Partial custody" / "Partially checked out" relabels) is bypassed
 *    for QUANTITY_TRACKED assets — the caller-supplied `status` wins.
 *  - Booking-context pseudo-statuses (e.g. `PARTIALLY_CHECKED_OUT_QTY`)
 *    still render with their dedicated label + color in the suppressed
 *    path — the underlying `userFriendlyAssetStatus` /
 *    `assetStatusColorMap` mapping carries the violet pseudo-status
 *    treatment regardless of which branch renders it.
 *  - When `suppressQtyAware` is left at its default (`false`), the
 *    existing qty-aware branch is preserved for QT assets (hover-card +
 *    "Partial custody"/"Partially checked out" relabels).
 *  - When `suppressQtyAware` is set, the lazy
 *    `/api/assets/:id/quantity-breakdown` fetch is skipped — booking
 *    rows render 50+ rows at a time and must not fan out per-row HTTP
 *    requests on cursor enter.
 *  - For INDIVIDUAL assets the flag is a no-op (the
 *    `isQuantityTracked` check already short-circuits the qty-aware
 *    branch for non-QT assets).
 *  - With index-style props (server figures plus `quantityListsDeferred`)
 *    the first hover fetches the breakdown, and only its booking and kit
 *    lists join the card; the server's figures stay. With detail-page props
 *    (lists inline) the badge never fetches.
 *  - A checked-out INDIVIDUAL asset links the booking that `ongoing-booking`
 *    names when it opens for the viewer, names it without a link when it
 *    does not, and shows no booking when that route answers `booking: null`.
 *  - Out of service: replaces Available, sits as a chip beside a held or
 *    booking-context status, loses to Archived, hides "Not bookable", and the
 *    hover card lists reason, since and the bare expected-back date (marked
 *    Overdue once passed). Fields a query never fetched throw.
 *
 * @see {@link file://./asset-status-badge.tsx}
 */

import type { ReactNode } from "react";
import { act, render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import type { OngoingBookingPayload } from "~/routes/api+/assets.$assetId.ongoing-booking";
import { AssetStatusBadge } from "./asset-status-badge";
import type { OutOfServiceFields } from "./out-of-service-fields";
import type { QuantityAwareAsset, QuantityBreakdown } from "./quantity-data";

/**
 * Captures calls into the `useApiQuery` hook so each test can assert
 * whether the qty-breakdown endpoint was queried. The hook returns
 * `{ data: undefined }` so the badge renders its initial (pre-fetch)
 * state — exactly what booking rows render on first paint.
 */
const apiQueryCalls: Array<{ api: string; enabled: boolean }> = [];

/**
 * What the mocked `/quantity-breakdown` query answers once it is enabled.
 * `undefined` (the default) keeps every badge in its pre-fetch state.
 */
let lazyBreakdownResponse: QuantityAwareAsset | undefined;

/** What the mocked `/ongoing-booking` query answers once it is enabled. */
let ongoingBookingResponse: OngoingBookingPayload | undefined;

// why: AssetStatusBadge uses `useApiQuery` for two endpoints
// (`/api/assets/:id/quantity-breakdown` and
// `/api/assets/:id/ongoing-booking`). We mock the hook so the test
// runs without a network/loader, and so we can introspect the call
// shape — case (d) below asserts the breakdown endpoint is NEVER
// enabled when `suppressQtyAware` is set on a QT asset.
vi.mock("~/hooks/use-api-query", () => ({
  default: ({ api, enabled }: { api: string; enabled?: boolean }) => {
    apiQueryCalls.push({ api, enabled: !!enabled });
    const data = !enabled
      ? undefined
      : api.includes("/quantity-breakdown")
      ? lazyBreakdownResponse
      : api.includes("/ongoing-booking")
      ? ongoingBookingResponse
      : undefined;
    return { data, isLoading: false, error: undefined };
  },
}));

// why: Radix HoverCard relies on `ResizeObserver` and complex portal
// pointer-events plumbing that happy-dom doesn't fully simulate. We
// only need the trigger (Badge text) to render — wrap the Radix
// components in passthrough renderers so the badge text reaches the
// DOM without needing to drive the hover lifecycle.
// why: `DateS` reads the user's format preferences from the root loader data,
// which this component test does not mount. The dates are not under test.
vi.mock("~/components/shared/date", () => ({
  // Prints what it was handed, so a test can tell a bare calendar date from an
  // instant
  DateS: ({ date }: { date: Date | string }) => (
    <span>{date instanceof Date ? date.toISOString() : date}</span>
  ),
}));

vi.mock("../../shared/hover-card", () => ({
  HoverCard: ({ children }: { children: ReactNode }) => <>{children}</>,
  HoverCardTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  HoverCardContent: ({ children }: { children: ReactNode }) => (
    <div data-testid="hover-card">{children}</div>
  ),
}));

// why: the out-of-service details read the viewer's time zone from the root
// loader, which this component test does not mount. Pinned to UTC so "today"
// follows the pinned clock below.
vi.mock("~/hooks/use-format-prefs", () => ({
  useFormatPrefs: () => ({ timeZone: "UTC" }),
}));

/** An asset in service, as every query that feeds the badge returns it. */
const IN_SERVICE = { at: null, reason: null, until: null };

beforeEach(() => {
  apiQueryCalls.length = 0;
  lazyBreakdownResponse = undefined;
  ongoingBookingResponse = undefined;
});

/** Whether the breakdown endpoint for `id` was ever queried with `enabled`. */
function breakdownFetchEnabled(id: string) {
  return apiQueryCalls.some(
    (call) =>
      call.api === `/api/assets/${id}/quantity-breakdown` && call.enabled
  );
}

/**
 * The figures the assets index's `StatusColumn` passes: server totals, no
 * per-booking or per-kit lists. 10 owned, 2 reserved, 2 in custody, 6 free.
 */
function makeIndexFigures(): QuantityBreakdown {
  return {
    total: 10,
    inCustody: 2,
    inKits: 0,
    reserved: 2,
    checkedOut: 0,
    available: 6,
    freeNow: 6,
    bookingAssets: [],
    assetKits: [],
    nextReservedFrom: null,
  };
}

/**
 * Builds a minimal QT asset shape carrying a custody slice so the
 * default (non-suppressed) qty-aware branch would produce a "Partial
 * custody" relabel — used to prove that `suppressQtyAware` overrides
 * that inference.
 */
function makeQtAssetWithCustodyElsewhere(): QuantityAwareAsset {
  return {
    type: "QUANTITY_TRACKED",
    quantity: 10,
    // Custody held by someone else on the global asset; without
    // suppression this would relabel an AVAILABLE row to "Partial
    // custody" via `getQuantityBadgeLabelAndColor`.
    custody: [{ quantity: 4 }],
    bookingAssets: [],
    assetKits: [],
  };
}

describe("AssetStatusBadge", () => {
  describe("suppressQtyAware (booking-row escape hatch)", () => {
    it("renders 'Available' for an AVAILABLE QT row even when global custody would infer 'Partial custody'", () => {
      // Case (a): the booking-row use case. The caller knows this row
      // is AVAILABLE for THIS booking; the global custody slice on the
      // pooled asset must not bleed in as "Partial custody".
      render(
        <AssetStatusBadge
          id="asset-qt-1"
          status="AVAILABLE"
          availableToBook
          isArchived={false}
          outOfService={IN_SERVICE}
          suppressQtyAware
          asset={makeQtAssetWithCustodyElsewhere()}
        />
      );

      expect(screen.getByText("Available")).toBeInTheDocument();
      expect(screen.queryByText(/partial custody/i)).not.toBeInTheDocument();
      expect(
        screen.queryByText(/partially checked out/i)
      ).not.toBeInTheDocument();
    });

    it("renders the violet 'Partially checked out' pseudo-status for PARTIALLY_CHECKED_OUT_QTY", () => {
      // Case (b): caller-supplied pseudo-status wins. The dedicated
      // `userFriendlyAssetStatus` mapping converts the pseudo-status
      // into the user-facing "Partially checked out" label with the
      // violet color treatment — and this must survive
      // `suppressQtyAware` because the pseudo-status itself encodes
      // the row's authoritative booking-context state.
      render(
        <AssetStatusBadge
          id="asset-qt-2"
          status="PARTIALLY_CHECKED_OUT_QTY"
          availableToBook
          isArchived={false}
          outOfService={IN_SERVICE}
          suppressQtyAware
          asset={makeQtAssetWithCustodyElsewhere()}
        />
      );

      expect(screen.getByText("Partially checked out")).toBeInTheDocument();
    });

    it("preserves the qty-aware hover-card branch when suppressQtyAware is left at its default (false)", () => {
      // Case (c): regression guard for non-booking surfaces (asset
      // index, asset overview, scanner drawer). With the default
      // (`suppressQtyAware=false`), a QT asset with custody elsewhere
      // must still relabel to "Partial custody" via the qty-aware
      // branch — that's the whole point of the global breakdown.
      render(
        <AssetStatusBadge
          id="asset-qt-3"
          status="AVAILABLE"
          availableToBook
          isArchived={false}
          outOfService={IN_SERVICE}
          asset={makeQtAssetWithCustodyElsewhere()}
        />
      );

      expect(screen.getByText("Partial custody")).toBeInTheDocument();
      expect(screen.queryByText("Available")).not.toBeInTheDocument();
    });

    it("does not enable the lazy /quantity-breakdown fetch when suppressQtyAware is set on a QT asset", () => {
      // Case (d): perf guard. Booking rows render many QT assets at
      // once; enabling the lazy fetch (even on hover) would fan out
      // one HTTP request per row. The asset has NO inline
      // `bookingAssets`, so without suppression the badge would arm
      // the lazy fetch onMouseEnter.
      const { container } = render(
        <AssetStatusBadge
          id="asset-qt-4"
          status="AVAILABLE"
          availableToBook
          isArchived={false}
          outOfService={IN_SERVICE}
          suppressQtyAware
          asset={{
            type: "QUANTITY_TRACKED",
            quantity: 5,
            custody: null,
            bookingAssets: null,
            assetKits: null,
          }}
        />
      );

      // Fire the cursor-enter event that would normally arm the lazy
      // fetch — we want to prove suppression survives it.
      const root = container.querySelector("span");
      if (root) fireEvent.mouseEnter(root);

      const breakdownCalls = apiQueryCalls.filter((call) =>
        call.api.includes("/quantity-breakdown")
      );
      // The hook is invoked unconditionally (React rules of hooks),
      // but it must NEVER be `enabled` for a suppressed QT row.
      expect(breakdownCalls.every((call) => call.enabled === false)).toBe(true);
    });

    it("is a no-op for INDIVIDUAL assets (the qty-aware branch never applied to them)", () => {
      // Case (e): defensive — flipping the flag on an INDIVIDUAL
      // asset must not change the rendered output. INDIVIDUAL assets
      // always render via the standard status path.
      const individualAsset: QuantityAwareAsset = {
        type: "INDIVIDUAL",
        quantity: 1,
        custody: null,
        bookingAssets: [],
        assetKits: [],
      };

      const { rerender } = render(
        <AssetStatusBadge
          id="asset-ind-1"
          status="AVAILABLE"
          availableToBook
          isArchived={false}
          outOfService={IN_SERVICE}
          asset={individualAsset}
        />
      );
      expect(screen.getByText("Available")).toBeInTheDocument();

      // Flip the flag — output must stay identical.
      rerender(
        <AssetStatusBadge
          id="asset-ind-1"
          status="AVAILABLE"
          availableToBook
          isArchived={false}
          outOfService={IN_SERVICE}
          suppressQtyAware
          asset={individualAsset}
        />
      );
      expect(screen.getByText("Available")).toBeInTheDocument();
    });
  });

  describe("quantityListsDeferred (index figures, lists on hover)", () => {
    it("fetches the breakdown on first hover when the figures come without lists", () => {
      const { container } = render(
        <MemoryRouter>
          <AssetStatusBadge
            id="asset-idx-1"
            status="AVAILABLE"
            availableToBook
            isArchived={false}
            outOfService={IN_SERVICE}
            asset={{ type: "QUANTITY_TRACKED", quantity: 10 }}
            quantityBreakdown={makeIndexFigures()}
            quantityListsDeferred
          />
        </MemoryRouter>
      );
      // No request before anyone hovers the row
      expect(breakdownFetchEnabled("asset-idx-1")).toBe(false);

      const root = container.querySelector("span");
      if (root) fireEvent.mouseEnter(root);

      expect(breakdownFetchEnabled("asset-idx-1")).toBe(true);
    });

    it("lists the fetched bookings while keeping the server's Free now figure", () => {
      lazyBreakdownResponse = {
        type: "QUANTITY_TRACKED",
        quantity: 10,
        custody: [{ quantity: 2 }],
        bookingAssets: [
          {
            quantity: 2,
            assetKitId: null,
            booking: {
              id: "booking-9",
              name: "Spring shoot",
              status: "RESERVED",
            },
          },
        ],
        assetKits: [],
        // The fetched figure differs on purpose: the server's index figure wins
        freeNow: 9,
      };

      const { container } = render(
        <MemoryRouter>
          <AssetStatusBadge
            id="asset-idx-2"
            status="AVAILABLE"
            availableToBook
            isArchived={false}
            outOfService={IN_SERVICE}
            asset={{ type: "QUANTITY_TRACKED", quantity: 10 }}
            quantityBreakdown={makeIndexFigures()}
            quantityListsDeferred
          />
        </MemoryRouter>
      );
      const root = container.querySelector("span");
      if (root) fireEvent.mouseEnter(root);

      expect(
        screen.getByRole("link", { name: "Spring shoot" })
      ).toHaveAttribute("href", "/bookings/booking-9");
      expect(screen.getByText("6 free right now")).toBeInTheDocument();
      expect(screen.queryByText("9 free right now")).not.toBeInTheDocument();
    });

    it("does not fetch when the asset page passes the lists inline", () => {
      const { container } = render(
        <MemoryRouter>
          <AssetStatusBadge
            id="asset-detail-1"
            status="AVAILABLE"
            availableToBook
            isArchived={false}
            outOfService={IN_SERVICE}
            asset={{
              type: "QUANTITY_TRACKED",
              quantity: 10,
              custody: [{ quantity: 2 }],
              bookingAssets: [
                {
                  quantity: 2,
                  assetKitId: null,
                  booking: {
                    id: "booking-9",
                    name: "Spring shoot",
                    status: "RESERVED",
                  },
                },
              ],
              assetKits: [],
            }}
          />
        </MemoryRouter>
      );
      const root = container.querySelector("span");
      if (root) fireEvent.mouseEnter(root);

      expect(breakdownFetchEnabled("asset-detail-1")).toBe(false);
    });

    it("does not fetch for supplied figures unless the lists are marked deferred", () => {
      const { container } = render(
        <MemoryRouter>
          <AssetStatusBadge
            id="asset-idx-3"
            status="AVAILABLE"
            availableToBook
            isArchived={false}
            outOfService={IN_SERVICE}
            asset={{ type: "QUANTITY_TRACKED", quantity: 10 }}
            quantityBreakdown={makeIndexFigures()}
          />
        </MemoryRouter>
      );
      const root = container.querySelector("span");
      if (root) fireEvent.mouseEnter(root);

      expect(breakdownFetchEnabled("asset-idx-3")).toBe(false);
    });
  });
  describe("a reservation ending while the page is open", () => {
    const NOW = new Date("2026-10-20T12:00:00Z").getTime();

    beforeEach(() => {
      // why: the badge schedules its refresh against the clock, so pin and
      // advance it
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("stops counting it once its end passes, with no new data", () => {
      render(
        <MemoryRouter>
          <AssetStatusBadge
            id="asset-expiring-1"
            status="AVAILABLE"
            availableToBook
            isArchived={false}
            outOfService={IN_SERVICE}
            asset={{
              type: "QUANTITY_TRACKED",
              quantity: 10,
              custody: [],
              assetKits: [],
              bookingAssets: [
                {
                  quantity: 10,
                  assetKitId: null,
                  booking: {
                    id: "b-ending",
                    name: "Ending soon",
                    status: "RESERVED",
                    from: new Date(NOW - 60 * 60 * 1000),
                    to: new Date(NOW + 60_000),
                  },
                },
              ],
            }}
          />
        </MemoryRouter>
      );
      expect(screen.getByText("Reserved")).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(2 * 60_000);
      });

      expect(screen.queryByText("Reserved")).not.toBeInTheDocument();
      expect(screen.getByText("Available")).toBeInTheDocument();
    });
  });

  describe("out of service", () => {
    /** Taken out on 1 December, due back on 10 December. */
    const OUT = {
      at: "2026-12-01T09:30:00.000Z",
      reason: "Lens cracked, sent for repair",
      until: "2026-12-10T00:00:00.000Z",
    };
    const INDIVIDUAL = {
      type: "INDIVIDUAL" as const,
      quantity: 1,
      custody: null,
      bookingAssets: [],
      assetKits: [],
    };

    beforeEach(() => {
      // why: "Overdue" compares the expected-back date with today
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Renders an individual asset with the given status and state. */
    function renderBadge(props: {
      status:
        | "AVAILABLE"
        | "IN_CUSTODY"
        | "CHECKED_OUT"
        | "PARTIALLY_CHECKED_IN";
      outOfService?: OutOfServiceFields;
      isArchived?: boolean;
      availableToBook?: boolean;
    }) {
      return render(
        <MemoryRouter>
          <AssetStatusBadge
            id="asset-oos-1"
            status={props.status}
            availableToBook={props.availableToBook ?? true}
            isArchived={props.isArchived ?? false}
            outOfService={props.outOfService ?? OUT}
            asset={INDIVIDUAL}
          />
        </MemoryRouter>
      );
    }

    it("says Out of service in place of Available, with no chip", () => {
      renderBadge({ status: "AVAILABLE" });

      expect(screen.queryByText("Available")).not.toBeInTheDocument();
      // Once in the status slot and once as the hover card's heading
      expect(screen.getAllByText("Out of service")).toHaveLength(2);
      expect(screen.getByText("Lens cracked, sent for repair")).toBeVisible();
    });

    it("keeps In custody and adds the chip for an asset someone holds", () => {
      renderBadge({ status: "IN_CUSTODY" });

      expect(screen.getByText("In custody")).toBeInTheDocument();
      // The chip and the hover card's heading
      expect(screen.getAllByText("Out of service")).toHaveLength(2);
    });

    it("keeps Checked out and adds the chip", () => {
      renderBadge({ status: "CHECKED_OUT" });

      expect(screen.getByText("Checked out")).toBeInTheDocument();
      expect(screen.getAllByText("Out of service")).toHaveLength(2);
    });

    it("keeps a booking-context status and adds the chip", () => {
      renderBadge({ status: "PARTIALLY_CHECKED_IN" });

      expect(screen.getByText("Already checked in")).toBeInTheDocument();
      expect(screen.getAllByText("Out of service")).toHaveLength(2);
    });

    it("shows Archived alone for an archived asset that is out of service", () => {
      renderBadge({ status: "AVAILABLE", isArchived: true });

      expect(screen.getByText("Archived")).toBeInTheDocument();
      expect(screen.queryByText("Out of service")).not.toBeInTheDocument();
    });

    it("leaves Not bookable out for an out-of-service asset, and shows it otherwise", () => {
      const { unmount } = renderBadge({
        status: "AVAILABLE",
        availableToBook: false,
      });
      expect(screen.queryByText("Not bookable")).not.toBeInTheDocument();
      unmount();

      renderBadge({
        status: "AVAILABLE",
        availableToBook: false,
        outOfService: IN_SERVICE,
      });
      expect(screen.getByText("Available")).toBeInTheDocument();
      expect(screen.getByText("Not bookable")).toBeInTheDocument();
    });

    it("takes keyboard focus when its hover card has details, and not when it has none", async () => {
      const user = userEvent.setup();
      const { unmount } = renderBadge({ status: "IN_CUSTODY" });

      // Focus is what opens the hover card for a keyboard user.
      await user.tab();
      expect(document.activeElement).toHaveTextContent(
        /^In custodyOut of service$/
      );
      unmount();

      renderBadge({ status: "AVAILABLE", outOfService: IN_SERVICE });
      await user.tab();
      expect(document.activeElement).toBe(document.body);
    });

    it("lists the reason, since and the bare expected-back date", () => {
      renderBadge({ status: "AVAILABLE" });

      const card = screen.getByTestId("hover-card");
      expect(card).toHaveTextContent("ReasonLens cracked, sent for repair");
      expect(card).toHaveTextContent("Since2026-12-01T09:30:00.000Z");
      // `DateS` is mocked to print its input: the calendar date reaches it as
      // a bare day, so no time zone can move it
      expect(card).toHaveTextContent(/Expected back2026-12-10$/);
    });

    it("marks the expected-back date Overdue once it has passed", () => {
      renderBadge({
        status: "AVAILABLE",
        outOfService: { ...OUT, until: "2026-12-04" },
      });

      expect(screen.getByTestId("hover-card")).toHaveTextContent(
        "Expected back2026-12-04Overdue"
      );
    });

    it("leaves the expected-back line out when no date was given", () => {
      renderBadge({
        status: "AVAILABLE",
        outOfService: { ...OUT, until: null },
      });

      expect(screen.getByTestId("hover-card")).not.toHaveTextContent(
        "Expected back"
      );
    });

    it("throws when a caller's query did not fetch the fields", () => {
      // why: React logs the error a render throws; the throw is the assertion
      vi.spyOn(console, "error").mockImplementation(() => {});

      expect(() =>
        renderBadge({
          status: "AVAILABLE",
          outOfService: {
            at: undefined,
            reason: undefined,
            until: undefined,
          } as unknown as OutOfServiceFields,
        })
      ).toThrow(
        "AssetStatusBadge for asset asset-oos-1 got no out-of-service at, reason, until"
      );
    });
  });

  describe("ongoing booking hover card", () => {
    /** A checked-out INDIVIDUAL asset, as the asset index renders it. */
    function renderCheckedOut() {
      render(
        <MemoryRouter>
          <AssetStatusBadge
            id="asset-out-1"
            status="CHECKED_OUT"
            availableToBook
            isArchived={false}
            outOfService={IN_SERVICE}
            asset={{
              type: "INDIVIDUAL",
              quantity: 1,
              custody: null,
              bookingAssets: [],
              assetKits: [],
            }}
          />
        </MemoryRouter>
      );
    }

    it("links the booking the route names", () => {
      ongoingBookingResponse = {
        booking: { id: "booking-1", name: "Field shoot", canOpen: true },
      };

      renderCheckedOut();

      expect(screen.getByRole("link", { name: "Field shoot" })).toHaveAttribute(
        "href",
        "/bookings/booking-1"
      );
    });

    it("names the booking without a link when it does not open for the viewer", () => {
      ongoingBookingResponse = {
        booking: { id: "booking-1", name: "Field shoot", canOpen: false },
      };

      renderCheckedOut();

      expect(screen.getByText("Field shoot")).toBeInTheDocument();
      expect(screen.queryByRole("link")).not.toBeInTheDocument();
    });

    it("shows no booking when the route withholds it", () => {
      ongoingBookingResponse = { booking: null };

      renderCheckedOut();

      expect(screen.getByText("Checked out")).toBeInTheDocument();
      expect(screen.queryByRole("link")).not.toBeInTheDocument();
    });
  });
});
