/**
 * Asset Inventory report table: sorting by Status orders the rows by the
 * state the column shows, so an out-of-service asset sorts with the other
 * out-of-service assets and not among the available ones.
 *
 * @see {@link file://./asset-inventory-content.tsx}
 */
import { AssetStatus, AssetType } from "@prisma/client";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { AssetInventoryRow } from "~/modules/reports/types";

import { AssetInventoryContent } from "./asset-inventory-content";

// why: the hero and the value cells read the workspace currency from the
// layout loader, which is not mounted in a unit test.
vi.mock("~/hooks/use-current-organization", () => ({
  useCurrentOrganization: () => ({ currency: "USD" }),
}));

// why: the locale comes from the root loader's client hints.
vi.mock("~/utils/client-hints", () => ({
  useHints: () => ({ locale: "en-US", timeZone: "UTC" }),
}));

// why: the Created cell formats through this hook, which reads the root
// route loader; dates are not what this case is about.
vi.mock("~/hooks/use-date-formatter", () => ({
  useDateFormatter: () => ({
    formatDate: () => "01/12/2026",
    formatTime: () => "10:00",
    formatDateTime: () => "01/12/2026, 10:00",
  }),
}));

const BROKEN_SINCE = new Date("2026-11-30T09:00:00Z");

/** An inventory row with its status and, when given, its out-of-service date. */
function row(
  assetName: string,
  status: AssetStatus,
  outOfServiceAt: Date | null = null
): AssetInventoryRow {
  return {
    id: assetName,
    assetId: assetName,
    assetName,
    thumbnailImage: null,
    mainImage: null,
    assetModel: null,
    category: null,
    location: null,
    status,
    outOfServiceAt,
    outOfServiceReason: outOfServiceAt ? "Cracked" : null,
    outOfServiceUntil: null,
    custodian: null,
    valuation: null,
    type: AssetType.INDIVIDUAL,
    quantity: null,
    unitOfMeasure: null,
    createdAt: new Date("2026-11-01T09:00:00Z"),
    qrId: null,
  } as AssetInventoryRow;
}

/** The asset names in the table body, top to bottom. */
function assetNamesInOrder(names: string[]) {
  const text = Array.from(document.querySelectorAll("tbody tr")).map(
    (tr) => tr.textContent ?? ""
  );
  return text.map((line) => names.find((name) => line.includes(name)));
}

describe("AssetInventoryContent", () => {
  it("sorts Status by the state shown, so out-of-service assets sort together", async () => {
    const user = userEvent.setup();
    const rows = [
      row("Broken Drill", AssetStatus.AVAILABLE, BROKEN_SINCE),
      row("Tripod", AssetStatus.AVAILABLE),
      row("Lens", AssetStatus.IN_CUSTODY),
      row("Cracked Mic", AssetStatus.AVAILABLE, BROKEN_SINCE),
      row("Camera", AssetStatus.CHECKED_OUT),
    ];
    const names = rows.map((r) => r.assetName);
    render(<AssetInventoryContent rows={rows} kpis={[]} totalRows={5} />);

    await user.click(screen.getByText("Status"));

    expect(assetNamesInOrder(names)).toEqual([
      "Tripod",
      "Camera",
      "Lens",
      "Broken Drill",
      "Cracked Mic",
    ]);
  });
});
