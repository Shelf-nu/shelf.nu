/**
 * The kit picker of a location: its status filter offers every kit status plus
 * "Out of service", in the words the kit badge uses.
 *
 * @see {@link file://../../../app/routes/_layout+/locations.$locationId.kits.manage-kits.tsx}
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { createLayoutLoaderData } from "@factories";
import ManageLocationKits from "~/routes/_layout+/locations.$locationId.kits.manage-kits";

// why: importing the route reaches the Prisma client through its loader and
// action imports; only the component is under test, against a stubbed route
vi.mock("~/database/db.server", () => ({ db: {} }));

/** Renders the picker for a location without kits. */
async function renderPicker() {
  const Stub = createRoutesStub([
    {
      id: "routes/_layout+/_layout",
      loader: () => createLayoutLoaderData(),
      children: [
        {
          path: "/locations/:locationId/kits/manage-kits",
          Component: ManageLocationKits,
          loader: () => ({
            header: { title: "Move kits to 'ZZ Studio' location" },
            items: [],
            page: 1,
            perPage: 20,
            totalItems: 0,
            totalPages: 0,
            modelName: { singular: "kit", plural: "kits" },
            search: null,
            location: { id: "loc-1", kits: [], assetLocations: [] },
          }),
        },
      ],
    },
  ]);
  render(<Stub initialEntries={["/locations/loc-1/kits/manage-kits"]} />);
  await screen.findByRole("combobox", { name: "Filter by status" });
}

describe("location kit picker", () => {
  it("offers Out of service in the status filter, in the badge's words", async () => {
    const user = userEvent.setup();
    await renderPicker();

    await user.click(
      screen.getByRole("combobox", { name: "Filter by status" })
    );

    expect(
      screen.getAllByRole("option").map((option) => option.textContent)
    ).toEqual([
      "ALL",
      "Available",
      "In custody",
      "Checked out",
      "Out of service",
    ]);
  });
});
