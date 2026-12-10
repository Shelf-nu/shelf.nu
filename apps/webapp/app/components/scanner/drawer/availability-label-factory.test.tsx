/**
 * The scanner row labels for the two states kept beside an asset's status:
 * Archived and Out of service.
 *
 * Archived assets are never called "out of service": that is a state of its
 * own, with its own label. The out-of-service label reads the same in every
 * drawer, and its tooltip follows what the drawer does with the asset, so a
 * drawer that lets the asset through (check-in, release, moving, audits) never
 * tells the operator to remove it.
 *
 * @see {@link file://./availability-label-factory.tsx}
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  assetLabelPresets,
  createAvailabilityLabels,
  kitLabelPresets,
} from "./availability-label-factory";

describe("assetLabelPresets: archived wording", () => {
  it("says an archived asset in an audit is archived, not out of service", () => {
    expect(assetLabelPresets.archivedInAudit(true).tooltipContent).toBe(
      "This asset is archived, but it still counts in this audit."
    );
  });

  it("says an archived asset being returned is archived, not out of service", () => {
    expect(assetLabelPresets.archivedReturning(true).tooltipContent).toBe(
      "This asset is archived. It can still be returned."
    );
  });
});

describe("assetLabelPresets.outOfService", () => {
  it("is shown only for an out-of-service asset", () => {
    expect(assetLabelPresets.outOfService(true).condition).toBe(true);
    expect(assetLabelPresets.outOfService(false).condition).toBe(false);
  });

  it("asks for the row to be removed where the drawer refuses it", () => {
    expect(assetLabelPresets.outOfService(true)).toMatchObject({
      badgeText: "Out of service",
      tooltipTitle: "Asset is out of service",
      tooltipContent:
        "Nothing new can start on an out-of-service asset. Remove it from the list to continue.",
    });
  });

  it("asks for nothing where the drawer lets it through", () => {
    expect(
      assetLabelPresets.outOfService(true, "returning").tooltipContent
    ).toBe("This asset is out of service. It can still be returned.");
    expect(assetLabelPresets.outOfService(true, "moving").tooltipContent).toBe(
      "This asset is out of service. It can still be moved."
    );
    expect(assetLabelPresets.outOfService(true, "audit").tooltipContent).toBe(
      "This asset is out of service, but it still counts in this audit."
    );
    expect(
      assetLabelPresets.outOfService(true, "joining-kit").tooltipContent
    ).toBe(
      "This asset is out of service. It can join a kit that is not in custody or on an active booking."
    );
  });

  it("sits after Archived, which wins when both are shown", () => {
    const [, Labels] = createAvailabilityLabels(
      [
        assetLabelPresets.unavailable(true),
        assetLabelPresets.outOfService(true),
        assetLabelPresets.archived(true),
      ],
      { maxLabels: 2 }
    );
    render(<Labels />);

    expect(
      Array.from(document.querySelectorAll(".availability-badge")).map(
        (badge) => badge.textContent
      )
    ).toEqual(["Archived", "Out of service"]);
  });
});

describe("kitLabelPresets.containsOutOfServiceAssets", () => {
  it("names the out-of-service members", () => {
    expect(
      kitLabelPresets.containsOutOfServiceAssets(["Drill", "Ladder"])
    ).toMatchObject({
      condition: true,
      badgeText: "Contains out-of-service assets",
      tooltipContent:
        '"Drill", "Ladder" are out of service. The kit goes whole, so remove it from the list to continue.',
    });
  });

  it("is not shown for a kit with none", () => {
    const [hasLabels] = createAvailabilityLabels([
      kitLabelPresets.containsOutOfServiceAssets([]),
    ]);
    expect(hasLabels).toBe(false);
  });

  it("renders its badge on the row", () => {
    const [, Labels] = createAvailabilityLabels([
      kitLabelPresets.containsOutOfServiceAssets(["Drill"]),
    ]);
    render(<Labels />);
    expect(
      screen.getByText("Contains out-of-service assets")
    ).toBeInTheDocument();
  });
});
