/**
 * The Manage kits picker of a booking: what its form submits after the rows
 * reload with a kit someone else added while it was open.
 *
 * Pins that such a kit is ticked and never submitted as removed, and that
 * only a kit the user unticks is.
 *
 * @see {@link file://../../../app/routes/_layout+/bookings.$bookingId.overview.manage-kits.tsx}
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { createRoutesStub, useRevalidator } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { createLayoutLoaderData } from "@factories";
import { selectedBulkItemsAtom, setSelectedBulkItemAtom } from "~/atoms/list";
import AddKitsToBooking from "~/routes/_layout+/bookings.$bookingId.overview.manage-kits";

// why: importing the route reaches the Prisma client through its loader and
// action imports; only the component is under test, against a stubbed route
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: lottie-web draws on a canvas at import time, which happy-dom lacks
vi.mock("lottie-react", () => ({ default: () => null }));

/** Values of the hidden form inputs whose name starts with `prefix`. */
function submittedIds(prefix: string): string[] {
  return Array.from(
    document.querySelectorAll<HTMLInputElement>(`input[name^="${prefix}["]`)
  ).map((input) => input.value);
}

/** The picker with a button that runs its loader again. */
function PickerWithReload() {
  const revalidator = useRevalidator();
  return (
    <>
      <button type="button" onClick={() => revalidator.revalidate()}>
        Reload rows
      </button>
      <AddKitsToBooking />
    </>
  );
}

/**
 * Renders the picker for a booking with no kit rows listed.
 *
 * @param kitIdsOnBooking - Read on every loader run, so a test can change
 *   what the next reload returns
 */
async function renderPicker(kitIdsOnBooking: () => string[]) {
  const Stub = createRoutesStub([
    {
      id: "routes/_layout+/_layout",
      loader: () => createLayoutLoaderData(),
      children: [
        {
          path: "/bookings/:bookingId/overview/manage-kits",
          Component: PickerWithReload,
          loader: () => ({
            header: { title: "Manage kits for 'ZZ Test Booking'" },
            items: [],
            page: 1,
            perPage: 20,
            totalItems: 0,
            totalPages: 0,
            modelName: { singular: "kit", plural: "kits" },
            search: null,
            booking: {
              id: "booking-zz-1",
              name: "ZZ Test Booking",
              status: "DRAFT",
              from: new Date("2026-12-20T09:00:00Z"),
              to: new Date("2026-12-21T17:00:00Z"),
              bookingAssets: [],
            },
            bookingKitIds: kitIdsOnBooking(),
            showModelsTab: false,
            assetModels: [],
            modelRequests: [],
            matchedAssetModels: 0,
            modelsPage: 1,
            modelsPerPage: 20,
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
      <Stub initialEntries={["/bookings/booking-zz-1/overview/manage-kits"]} />
    </Provider>
  );
  const reloadButton = await screen.findByRole("button", {
    name: "Reload rows",
  });
  const user = userEvent.setup();
  return {
    /** Runs the loader again, as a search or filter change does. */
    reload: () => user.click(reloadButton),
    /** Ticks or unticks a kit, as a click on its row does. */
    toggle: (id: string) =>
      act(() => {
        store.set(setSelectedBulkItemAtom, { id });
      }),
  };
}

describe("booking Manage kits picker", () => {
  it("keeps a kit a colleague added while the picker was open", async () => {
    let kitIds = ["kit-a"];
    const picker = await renderPicker(() => kitIds);
    expect(submittedIds("kitIds")).toEqual(["kit-a"]);

    kitIds = ["kit-a", "kit-b"];
    await picker.reload();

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
