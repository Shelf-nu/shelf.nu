/**
 * The kit picker of a location: its status filter offers every kit status plus
 * "Out of service", in the words the kit badge uses, and its form never
 * submits as removed a kit someone else placed here while it was open.
 *
 * @see {@link file://../../../app/routes/_layout+/locations.$locationId.kits.manage-kits.tsx}
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { createLayoutLoaderData } from "@factories";
import { selectedBulkItemsAtom, setSelectedBulkItemAtom } from "~/atoms/list";
import ManageLocationKits from "~/routes/_layout+/locations.$locationId.kits.manage-kits";

// why: importing the route reaches the Prisma client through its loader and
// action imports; only the component is under test, against a stubbed route
vi.mock("~/database/db.server", () => ({ db: {} }));

/** A kit of the location, as the loader lists it under `location.kits`. */
type LocationKit = { id: string; name: string };

/** Values of the hidden form inputs whose name starts with `prefix`. */
function submittedIds(prefix: string): string[] {
  return Array.from(
    document.querySelectorAll<HTMLInputElement>(`input[name^="${prefix}["]`)
  ).map((input) => input.value);
}

/**
 * Renders the picker for a location.
 *
 * @param kitsAtLocation - Read on every loader run, so a test can change what
 *   the next reload returns
 */
async function renderPicker(kitsAtLocation: () => LocationKit[] = () => []) {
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
            location: {
              id: "loc-1",
              kits: kitsAtLocation(),
              assetLocations: [],
            },
          }),
        },
      ],
    },
  ]);
  // The selection atom clears itself when its first reader mounts. In the app
  // the list under the picker reads it first; a reader held here stands in
  // for that list, so the picker's opening selection is kept.
  const store = createStore();
  store.sub(selectedBulkItemsAtom, () => {});
  render(
    <Provider store={store}>
      <Stub initialEntries={["/locations/loc-1/kits/manage-kits"]} />
    </Provider>
  );
  await screen.findByRole("combobox", { name: "Filter by status" });
  return {
    /** Ticks or unticks a kit, as a click on its row does. */
    toggle: (id: string) =>
      act(() => {
        store.set(setSelectedBulkItemAtom, { id });
      }),
  };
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

  it("keeps a kit a colleague placed here while the picker was open", async () => {
    const user = userEvent.setup();
    let kits: LocationKit[] = [{ id: "kit-a", name: "ZZ Kit A" }];
    const picker = await renderPicker(() => kits);
    expect(submittedIds("kitIds")).toEqual(["kit-a"]);

    // A colleague places a second kit here; a filter change reloads the rows.
    kits = [...kits, { id: "kit-b", name: "ZZ Kit B" }];
    await user.click(
      screen.getByRole("combobox", { name: "Filter by status" })
    );
    await user.click(screen.getByRole("option", { name: "Available" }));

    await waitFor(() =>
      expect(submittedIds("kitIds")).toEqual(["kit-a", "kit-b"])
    );
    expect(submittedIds("removedKitIds")).toEqual([]);

    // A kit the user unticks is the only one submitted as removed.
    picker.toggle("kit-a");
    expect(submittedIds("removedKitIds")).toEqual(["kit-a"]);
    expect(submittedIds("kitIds")).toEqual(["kit-b"]);
  });
});
