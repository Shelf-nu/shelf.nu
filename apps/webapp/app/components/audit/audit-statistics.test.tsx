/**
 * Tests for the statistics row of an audit's overview: the fallback used when
 * the audit layout has no result, and each card being a button that opens the
 * list it counts.
 *
 * @see {@link file://./audit-statistics.tsx}
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { summarizeAudit } from "~/modules/audit/quantity";
import {
  AuditStatistics,
  auditOverviewResult,
  STAT_FILTERS,
} from "./audit-statistics";

/** The session's counters of an audit expecting 3 lines, 2 located. */
const COUNTERS = {
  expectedAssetCount: 3,
  foundAssetCount: 2,
  missingAssetCount: 1,
  unexpectedAssetCount: 1,
};

/** An audit whose one 14-unit pool was counted at 8, beside a laptop found. */
const POOL_SHORT = summarizeAudit({
  lines: { expected: 2, found: 2, missing: 0, unexpected: 0 },
  rows: [
    {
      expected: true,
      status: "FOUND",
      expectedQuantity: null,
      foundQuantity: null,
    },
    { expected: true, status: "FOUND", expectedQuantity: 14, foundQuantity: 8 },
  ],
  isAuditCompleted: false,
});

describe("auditOverviewResult", () => {
  it("shows the layout's result when there is one", () => {
    expect(
      auditOverviewResult({
        layoutResult: POOL_SHORT,
        counts: COUNTERS,
        isAuditCompleted: false,
      })
    ).toBe(POOL_SHORT);
  });

  it("keeps the layout's split when the page's read straddles a completion", () => {
    // The layout read the audit open; this page's read finds it completed.
    expect(
      auditOverviewResult({
        layoutResult: POOL_SHORT,
        counts: COUNTERS,
        isAuditCompleted: true,
      })
    ).toBe(POOL_SHORT);
  });

  it("falls back to the session's counters, every located line found and no units", () => {
    expect(
      auditOverviewResult({
        layoutResult: undefined,
        counts: COUNTERS,
        isAuditCompleted: false,
      })
    ).toEqual({
      expected: 3,
      located: 2,
      found: 2,
      countedShort: 0,
      notCounted: 0,
      missing: 1,
      unexpected: 1,
      units: null,
      unitsAtCompletion: null,
      isAuditCompleted: false,
    });
  });

  it("reads a counter the session has not set as 0", () => {
    expect(
      auditOverviewResult({
        layoutResult: null,
        counts: {
          expectedAssetCount: null,
          foundAssetCount: null,
          missingAssetCount: null,
          unexpectedAssetCount: null,
        },
        isAuditCompleted: true,
      })
    ).toMatchObject({ expected: 0, found: 0, missing: 0, unexpected: 0 });
  });
});

describe("AuditStatistics", () => {
  it("makes every card a button that applies the filter listing its rows", () => {
    // why: the route applies the filter to the URL; the spy records which
    // filter each card asks for, which is what this case checks.
    const onSelectFilter = vi.fn();
    render(
      <AuditStatistics
        result={POOL_SHORT}
        isAuditCompleted={false}
        currentFilter={null}
        onSelectFilter={onSelectFilter}
      />
    );

    const cards = screen.getAllByRole("button");
    expect(cards.map((card) => card.textContent)).toEqual([
      "Expected2",
      "Found1",
      "Counted short1",
      "Not scanned0",
      "Unexpected0",
    ]);

    fireEvent.click(screen.getByRole("button", { name: /Found/ }));
    fireEvent.click(screen.getByRole("button", { name: /Counted short/ }));
    expect(onSelectFilter.mock.calls).toEqual([
      ["FULLY_FOUND"],
      ["COUNTED_SHORT"],
    ]);
  });

  it("gives every figure a filter", () => {
    expect(Object.keys(STAT_FILTERS).sort()).toEqual(
      [
        "countedShort",
        "expected",
        "found",
        "missing",
        "notCounted",
        "unexpected",
      ].sort()
    );
  });

  it("marks the card of the filter in the URL as pressed", () => {
    render(
      <AuditStatistics
        result={POOL_SHORT}
        isAuditCompleted={false}
        currentFilter="COUNTED_SHORT"
        // why: no card is clicked in this case; the prop is required.
        onSelectFilter={vi.fn()}
      />
    );

    expect(
      screen.getByRole("button", { name: /Counted short/ })
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /Expected/ })).toHaveAttribute(
      "aria-pressed",
      "false"
    );
  });

  /** Individual assets only: no units, nothing to count short. */
  const INDIVIDUAL_ONLY = summarizeAudit({
    isAuditCompleted: false,
    lines: { expected: 2, found: 1, missing: 1, unexpected: 0 },
    rows: [],
  });

  it("opens plain Found from the Found card of an audit without quantities, and lights it for Found", () => {
    // why: the route applies the filter to the URL; the spy records which
    // filter the card asks for.
    const onSelectFilter = vi.fn();
    const { rerender } = render(
      <AuditStatistics
        result={INDIVIDUAL_ONLY}
        isAuditCompleted={false}
        currentFilter="FOUND"
        onSelectFilter={onSelectFilter}
      />
    );
    const found = screen.getByRole("button", { name: /Found/ });
    expect(found).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(found);
    expect(onSelectFilter).toHaveBeenCalledWith("FOUND");

    // A link to the fully found list lights the same card.
    rerender(
      <AuditStatistics
        result={INDIVIDUAL_ONLY}
        isAuditCompleted={false}
        currentFilter="FULLY_FOUND"
        onSelectFilter={onSelectFilter}
      />
    );
    expect(screen.getByRole("button", { name: /Found/ })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
  });

  it("prints the units line under the cards when the audit has units", () => {
    const { container } = render(
      <AuditStatistics
        result={POOL_SHORT}
        isAuditCompleted={false}
        currentFilter={null}
        // why: no card is clicked in this case; the prop is required.
        onSelectFilter={vi.fn()}
      />
    );

    expect(
      within(container).getByText("Units: 8 of 14 found, 6 short.")
    ).toBeInTheDocument();
  });

  it("puts surface-coloured text on the active card, whose fill turns pale in dark mode", () => {
    render(
      <AuditStatistics
        result={POOL_SHORT}
        isAuditCompleted={false}
        currentFilter="COUNTED_SHORT"
        // why: no card is clicked in this case; the prop is required.
        onSelectFilter={vi.fn()}
      />
    );

    const active = screen.getByRole("button", { name: /Counted short/ });
    expect(active).toHaveClass("bg-gray-900", "text-surface");
    expect(active).not.toHaveClass("text-white");
  });
});
