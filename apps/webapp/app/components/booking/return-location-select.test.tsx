/**
 * The check-in "Return to" select: the origin comes first and posts nothing,
 * any other location posts one `returnLocation[<slice>]` field.
 *
 * @see {@link file://./return-location-select.tsx}
 */

import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  RETURN_TO_ORIGIN,
  ReturnLocationFields,
  ReturnLocationSelect,
} from "./return-location-select";

const LOCATIONS = [
  { id: "loc-shelf", name: "ZZ Shelf" },
  { id: "loc-wh", name: "ZZ Warehouse" },
];

/** The select and its hidden field, wired the way the drawer wires them. */
function Harness({
  origin = { locationId: "loc-shelf", label: "ZZ Shelf" },
}: {
  origin?: { locationId: string | null; label: string };
}) {
  const [value, setValue] = useState(RETURN_TO_ORIGIN);
  return (
    <form data-testid="form">
      <ReturnLocationSelect
        sliceId="ba-1"
        origin={origin}
        options={LOCATIONS}
        value={value}
        onChange={setValue}
      />
      <ReturnLocationFields
        choices={[{ sliceId: "ba-1", locationId: value }]}
      />
    </form>
  );
}

/** The hidden field carrying the slice's return location, if any. */
function returnField() {
  return document.querySelector<HTMLInputElement>(
    'input[type="hidden"][name="returnLocation[ba-1]"]'
  );
}

describe("ReturnLocationSelect", () => {
  it("shows the origin first, with its label, and posts nothing for it", () => {
    render(<Harness />);
    const trigger = screen.getByLabelText("Return to");
    expect(trigger).toHaveTextContent("ZZ Shelf (where they came from)");

    fireEvent.click(trigger);
    const options = screen.getAllByRole("option").map((o) => o.textContent);
    // The origin's own location is not offered a second time.
    expect(options).toEqual([
      "ZZ Shelf (where they came from)",
      "ZZ Warehouse",
    ]);
    expect(returnField()).toBeNull();
  });

  it("posts the picked location under the slice's key", () => {
    render(<Harness />);
    fireEvent.click(screen.getByLabelText("Return to"));
    fireEvent.click(screen.getByRole("option", { name: "ZZ Warehouse" }));

    expect(returnField()?.value).toBe("loc-wh");
    expect(screen.getByLabelText("Return to")).toHaveAccessibleDescription(
      "The returned units move to this location."
    );
  });

  it("posts nothing again once the origin is picked back", () => {
    render(<Harness />);
    fireEvent.click(screen.getByLabelText("Return to"));
    fireEvent.click(screen.getByRole("option", { name: "ZZ Warehouse" }));
    fireEvent.click(screen.getByLabelText("Return to"));
    fireEvent.click(
      screen.getByRole("option", { name: "ZZ Shelf (where they came from)" })
    );

    expect(returnField()).toBeNull();
  });

  it("finds a location by typing part of its name", () => {
    render(<Harness />);
    fireEvent.click(screen.getByLabelText("Return to"));
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search locations" }),
      {
        target: { value: "ware" },
      }
    );

    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "ZZ Warehouse",
    ]);
  });

  it("says only 'Where they came from' when the origin has no single name", () => {
    render(
      <Harness origin={{ locationId: null, label: "Where they came from" }} />
    );

    expect(screen.getByLabelText("Return to")).toHaveTextContent(
      /^Where they came from$/
    );
  });
});
