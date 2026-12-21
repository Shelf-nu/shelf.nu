/**
 * The placement breakdown says why its parts can pass the count.
 *
 * @see {@link file://./placement-breakdown.tsx}
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { PlacementBreakdown } from "./placement-breakdown";

const KIT = { kit: { id: "kit-1", name: "Field kit" }, quantity: 2 };

describe("PlacementBreakdown", () => {
  it("lists the hand-placed units and each kit's units under the count", () => {
    render(
      <PlacementBreakdown
        countText="4 units at this location"
        unit="units"
        placedByHand={2}
        kits={[KIT]}
        countsSharedUnitsOnce={false}
      />
    );

    expect(screen.getByText("4 units at this location")).toBeInTheDocument();
    expect(screen.getByText("Placed here")).toHaveTextContent("(2 units)");
    expect(screen.getByText("In kit Field kit")).toHaveTextContent("(2 units)");
  });

  it("says shared units are counted once when the parts pass the count", () => {
    render(
      <PlacementBreakdown
        countText="2 units at this location"
        unit="units"
        placedByHand={2}
        kits={[KIT]}
        countsSharedUnitsOnce
      />
    );

    expect(
      screen.getByText(/Some kit units are among the ones placed here/)
    ).toBeInTheDocument();
  });

  it("leaves the note out when the parts add up to the count", () => {
    render(
      <PlacementBreakdown
        countText="4 units at this location"
        unit="units"
        placedByHand={2}
        kits={[KIT]}
        countsSharedUnitsOnce={false}
      />
    );

    expect(
      screen.queryByText(/Some kit units are among the ones placed here/)
    ).not.toBeInTheDocument();
  });

  it("leaves out the hand-placed line for an asset here only through a kit", () => {
    render(
      <PlacementBreakdown
        countText="2 units at this location"
        unit="units"
        placedByHand={0}
        kits={[KIT]}
        countsSharedUnitsOnce={false}
      />
    );

    expect(screen.queryByText("Placed here")).not.toBeInTheDocument();
  });
});
