/**
 * The asset picker of a location: what its form submits after the rows
 * reload with changes someone else made while it was open.
 *
 * Pins that an asset a colleague placed here is ticked and never submitted as
 * removed, that only a row the user unticks is, and that a placed row the
 * user set no quantity on shows the location's quantity and submits none.
 *
 * @see {@link file://../../../app/routes/_layout+/locations.$locationId.assets.manage-assets.tsx}
 */
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { createRoutesStub, useRevalidator } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { createLayoutLoaderData } from "@factories";
import { selectedBulkItemsAtom, setSelectedBulkItemAtom } from "~/atoms/list";
import ManageLocationAssets from "~/routes/_layout+/locations.$locationId.assets.manage-assets";

// why: importing the route reaches the Prisma client through its loader and
// action imports; only the component is under test, against a stubbed route
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: the sticky-header effect reads `thead.rows[0].cells`, which happy-dom
// does not provide. Only the ref is used by ListHeader; the real header and
// rows still render.
vi.mock("~/components/assets/assets-index/use-advanced-sticky-header", () => ({
  useStickyHeaderPortal: () => ({
    originalHeaderRef: { current: null },
    stickyHeaderRef: { current: null },
    isSticky: false,
    coords: { top: 0, left: 0, width: 0, columnCoords: [] },
  }),
}));

/** One placement of an asset at the location, as the loader returns it. */
type Placement = {
  assetId: string;
  quantity: number;
  /** Set on a kit-driven row; left out on a row placed by hand. */
  assetKitId?: string;
};

/** A quantity-tracked row of the picker's list, with its picker metadata. */
function cableRow({ maxAllowed }: { maxAllowed: number }) {
  return {
    id: "asset-cables",
    title: "ZZ Test Cables",
    type: "QUANTITY_TRACKED",
    quantity: 50,
    unitOfMeasure: null,
    status: "AVAILABLE",
    availableToBook: true,
    archivedAt: null,
    outOfServiceAt: null,
    outOfServiceReason: null,
    outOfServiceUntil: null,
    mainImage: null,
    thumbnailImage: null,
    mainImageExpiration: null,
    assetModel: null,
    category: null,
    tags: [],
    assetLocations: [],
    pickerMeta: {
      assetQuantity: 50,
      currentAtThisLocation: 0,
      inOtherLocations: [],
      maxAllowedForThisLocation: maxAllowed,
      unitOfMeasure: null,
    },
  };
}

/** Values of the hidden form inputs whose name starts with `prefix`. */
function submittedIds(prefix: string): string[] {
  return Array.from(
    document.querySelectorAll<HTMLInputElement>(`input[name^="${prefix}["]`)
  ).map((input) => input.value);
}

/** The quantities the form submits, by asset id. */
function submittedQuantities(): Record<string, number> {
  const input = document.querySelector<HTMLInputElement>(
    'input[name="assetQuantities"]'
  );
  return JSON.parse(input?.value ?? "{}");
}

/** The picker with a button that runs its loader again. */
function PickerWithReload() {
  const revalidator = useRevalidator();
  return (
    <>
      <button type="button" onClick={() => revalidator.revalidate()}>
        Reload rows
      </button>
      <ManageLocationAssets />
    </>
  );
}

/**
 * Renders the picker for a location.
 *
 * @param args.placements - Read on every loader run, so a test can change
 *   what the next reload returns
 * @param args.rows - The rows of the picker's list
 */
async function renderPicker({
  placements,
  rows = [],
}: {
  placements: () => Placement[];
  rows?: ReturnType<typeof cableRow>[];
}) {
  const Stub = createRoutesStub([
    {
      id: "routes/_layout+/_layout",
      loader: () => createLayoutLoaderData(),
      children: [
        {
          path: "/locations/:locationId/assets/manage-assets",
          Component: PickerWithReload,
          loader: () => ({
            header: { title: "Move assets to 'ZZ Studio' location" },
            items: rows,
            categories: [],
            tags: [],
            locations: [],
            totalCategories: 0,
            totalTags: 0,
            totalLocations: 0,
            page: 1,
            perPage: 20,
            totalItems: rows.length,
            totalPages: 1,
            modelName: { singular: "asset", plural: "assets" },
            search: null,
            location: {
              id: "loc-1",
              kits: [],
              assetLocations: placements().map((placement) => ({
                assetId: placement.assetId,
                quantity: placement.quantity,
                assetKitId: placement.assetKitId ?? null,
                asset: { id: placement.assetId },
              })),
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
      <Stub initialEntries={["/locations/loc-1/assets/manage-assets"]} />
    </Provider>
  );
  const reloadButton = await screen.findByRole("button", {
    name: "Reload rows",
  });
  const user = userEvent.setup();
  return {
    /** Runs the loader again, as a search or filter change does. */
    reload: () => user.click(reloadButton),
    /** Ticks or unticks an asset, as a click on its row does. */
    toggle: (id: string) =>
      act(() => {
        store.set(setSelectedBulkItemAtom, { id });
      }),
  };
}

describe("location asset picker", () => {
  it("keeps an asset a colleague placed here while the picker was open", async () => {
    let placements: Placement[] = [{ assetId: "asset-a", quantity: 1 }];
    const picker = await renderPicker({ placements: () => placements });
    expect(submittedIds("assetIds")).toEqual(["asset-a"]);

    placements = [...placements, { assetId: "asset-b", quantity: 1 }];
    await picker.reload();

    await waitFor(() =>
      expect(submittedIds("assetIds")).toEqual(["asset-a", "asset-b"])
    );
    expect(submittedIds("removedAssetIds")).toEqual([]);

    // An asset the user unticks is the only one submitted as removed.
    picker.toggle("asset-a");
    expect(submittedIds("removedAssetIds")).toEqual(["asset-a"]);
    expect(submittedIds("assetIds")).toEqual(["asset-b"]);
  });

  it("ticks and counts once an asset with two placements here", async () => {
    await renderPicker({
      placements: () => [
        { assetId: "asset-cables", quantity: 5 },
        { assetId: "asset-cables", quantity: 3 },
      ],
    });

    expect(submittedIds("assetIds")).toEqual(["asset-cables"]);
    expect(screen.getByText("1 selected")).toBeInTheDocument();
  });

  it("shows the quantity placed by hand for an asset a kit also holds here", async () => {
    // The save writes the row placed by hand, so that is the number to edit,
    // even when the kit's row loads last.
    await renderPicker({
      placements: () => [
        { assetId: "asset-cables", quantity: 5 },
        { assetId: "asset-cables", quantity: 3, assetKitId: "ak-1" },
      ],
      rows: [cableRow({ maxAllowed: 40 })],
    });

    expect(await screen.findByLabelText("Qty:")).toHaveValue(5);
  });

  it("shows the location's quantity for a row a colleague placed, and submits none", async () => {
    let placements: Placement[] = [];
    const picker = await renderPicker({
      placements: () => placements,
      rows: [cableRow({ maxAllowed: 40 })],
    });

    placements = [{ assetId: "asset-cables", quantity: 7 }];
    await picker.reload();

    // 7 is what the location holds; 40 is the most the row could take.
    expect(await screen.findByLabelText("Qty:")).toHaveValue(7);
    expect(submittedQuantities()).toEqual({});
  });

  it("follows a quantity a colleague changed, and does not write the old one back", async () => {
    let placements: Placement[] = [{ assetId: "asset-cables", quantity: 5 }];
    const picker = await renderPicker({
      placements: () => placements,
      rows: [cableRow({ maxAllowed: 40 })],
    });
    expect(await screen.findByLabelText("Qty:")).toHaveValue(5);

    placements = [{ assetId: "asset-cables", quantity: 12 }];
    await picker.reload();

    await waitFor(() => expect(screen.getByLabelText("Qty:")).toHaveValue(12));
    expect(submittedQuantities()).toEqual({});
  });

  it("submits the quantity the user set", async () => {
    await renderPicker({
      placements: () => [{ assetId: "asset-cables", quantity: 5 }],
      rows: [cableRow({ maxAllowed: 40 })],
    });

    // One change event: the input never holds an empty value, so typing
    // key by key would build on the number it shows.
    fireEvent.change(await screen.findByLabelText("Qty:"), {
      target: { value: "9" },
    });

    expect(submittedQuantities()).toEqual({ "asset-cables": 9 });
  });

  it("sends a ticked row a colleague took away back with the quantity it had", async () => {
    let placements: Placement[] = [{ assetId: "asset-cables", quantity: 5 }];
    const picker = await renderPicker({
      placements: () => placements,
      rows: [cableRow({ maxAllowed: 40 })],
    });

    placements = [];
    await picker.reload();

    // Without a quantity the save would place the asset's whole stock here.
    await waitFor(() =>
      expect(submittedQuantities()).toEqual({ "asset-cables": 5 })
    );
    expect(submittedIds("assetIds")).toEqual(["asset-cables"]);
  });
});
