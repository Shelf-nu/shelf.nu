/**
 * The "Create assets from stock" dialog: the warning when bookings plan to
 * take the units from the chosen place, the "Start at" number for several
 * assets, what it says for a stock with no units or an archived one, and what
 * a refused submit changes on screen.
 *
 * The warning never blocks: only the free units and what the place has left
 * limit the number, and a booking left with too few there is flagged.
 *
 * @see {@link file://../../../app/routes/_layout+/assets.$assetId.overview.create-from-stock.tsx}
 * @see {@link file://./assets.$assetId.overview.create-from-stock.test.ts} the action
 */
import { OrganizationRoles } from "@prisma/client";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRoutesStub, data } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { AssetsFromStockSource } from "~/modules/asset/create-from-stock";

// why: importing the route reaches the Prisma client through its loader and
// action imports; only the component is under test, against a stubbed route
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: the roles come from the `_layout` loader; they only word the message
// on an archived stock
vi.mock("~/hooks/use-organization-roles", () => ({
  useOrganizationRoles: () => [OrganizationRoles.ADMIN],
}));

// why: the model picker loads its options through its own fetcher
vi.mock("~/components/dynamic-select/dynamic-select", () => ({
  default: () => <div>model picker</div>,
}));

const { default: CreateAssetsFromStock, shouldRevalidate } = await import(
  "~/routes/_layout+/assets.$assetId.overview.create-from-stock"
);

/** 8 reels in the van, 6 of them planned by bookings. */
const van: AssetsFromStockSource = {
  value: "loc-van",
  locationId: "loc-van",
  label: "Van",
  placed: 8,
  inCustody: 0,
  onBooking: 0,
  left: 8,
  planned: 6,
};

/** 5 more reels on the shelf, that no booking plans to take from there. */
const shelf: AssetsFromStockSource = {
  value: "loc-shelf",
  locationId: "loc-shelf",
  label: "Shelf",
  placed: 5,
  inCustody: 0,
  onBooking: 0,
  left: 5,
  planned: 0,
};

/** 13 reels in two places, 6 of them reserved. The van is pre-selected. */
const stock = { total: 13, free: 7, options: [van, shelf] };

/** The source of every submit that reached the action. */
let postedSources: FormDataEntryValue[] = [];

/** What the loader answers once the caller has lost their permission. */
const forbidden = () =>
  data({ error: { message: "No permission" } }, { status: 403 });

/**
 * Renders the dialog for a stock, and waits for its loader. Every submit is
 * refused with `status`, after which the loader answers with `afterRefusal`,
 * or refuses too when that is "forbidden".
 */
async function renderDialog(
  numbers: typeof stock,
  {
    unitOfMeasure = "reels",
    archivedAt = null,
    status = 400,
    afterRefusal = numbers,
  }: {
    unitOfMeasure?: string | null;
    archivedAt?: Date | null;
    status?: number;
    afterRefusal?: typeof stock | "forbidden";
  } = {}
) {
  let current: typeof stock | "forbidden" = numbers;
  postedSources = [];
  const path = "/assets/pool-1/overview/create-from-stock";
  const Stub = createRoutesStub([
    {
      path: "/assets/:assetId/overview/create-from-stock",
      Component: CreateAssetsFromStock,
      shouldRevalidate,
      action: async ({ request }) => {
        postedSources.push((await request.formData()).get("source") ?? "");
        current = afterRefusal;
        return data(
          {
            error: {
              title: "Not enough units at this location",
              message: "Van has only 2 reels.",
            },
          },
          { status }
        );
      },
      loader: () => {
        if (current === "forbidden") throw forbidden();
        return {
          header: { title: "Create assets from stock" },
          asset: {
            id: "pool-1",
            title: "Reel",
            unitOfMeasure,
            archivedAt,
          },
          assetModels: [],
          totalAssetModels: 0,
          ...current,
        };
      },
    },
  ]);
  render(<Stub initialEntries={[path]} />);
  return screen.findByLabelText(/Number of assets/, { selector: "input" });
}

const submitButton = () =>
  screen.getByRole("button", { name: "Create assets" });

const sourcePicker = () =>
  screen.getByRole("button", { name: /From location/ });

/** Picks a source in the "From location" list. */
async function pickSource(name: RegExp) {
  const user = userEvent.setup();
  await user.click(sourcePicker());
  await user.click(screen.getByRole("option", { name }));
}

describe("create assets from stock dialog", () => {
  it("warns, without blocking, once too few units are left for the bookings", async () => {
    const count = await renderDialog(stock);
    const submit = screen.getByRole("button", { name: "Create assets" });

    fireEvent.change(count, { target: { value: "2" } });
    expect(screen.queryByText(/Bookings plan/)).not.toBeInTheDocument();

    fireEvent.change(count, { target: { value: "3" } });
    expect(screen.getByRole("status")).toHaveTextContent(
      'Bookings plan up to 6 reels from Van at one time. Taking 3 leaves 5 for them, so a booking may show "Short at Van".'
    );
    expect(submit).toBeEnabled();
    expect(submit).toHaveAccessibleDescription(/Bookings plan up to 6 reels/);
  });

  it("asks where the numbers start only when several assets are made", async () => {
    const count = await renderDialog(stock);
    expect(screen.queryByLabelText(/Start at/)).not.toBeInTheDocument();

    fireEvent.change(count, { target: { value: "5" } });
    const start = screen.getByLabelText(/Start at/, { selector: "input" });
    expect(start).toHaveValue(1);
    expect(start).toHaveAttribute("min", "0");
    expect(start).toHaveAttribute("max", "999999");
    expect(
      screen.getByText("Each name gets a number after it, from 1 to 5.")
    ).toBeInTheDocument();

    fireEvent.change(start, { target: { value: "26" } });
    expect(
      screen.getByText("Each name gets a number after it, from 26 to 30.")
    ).toBeInTheDocument();
  });

  it("says that the step cannot be undone, and what the new assets copy", async () => {
    await renderDialog(stock);

    expect(screen.getByText(/This cannot be undone\./)).toHaveTextContent(
      "New assets copy the description, category, tags, value, custom fields, image and booking availability."
    );
  });

  it("counts one unit as a unit when the stock has no unit name", async () => {
    await renderDialog(
      { total: 5, free: 1, options: [shelf] },
      { unitOfMeasure: null }
    );

    expect(screen.getByText(/are free|is free/)).toHaveTextContent(
      "1 unit of Reel is free."
    );
  });

  it("shows the current numbers after a refused submit", async () => {
    const count = await renderDialog(stock, {
      afterRefusal: {
        total: 7,
        free: 2,
        options: [{ ...van, placed: 2, left: 2 }, shelf],
      },
    });
    fireEvent.change(count, { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Create assets" }));

    expect(
      await screen.findByText("Van has only 2 reels.")
    ).toBeInTheDocument();
    expect(
      await screen.findByText("Up to 2 at a time from Van.")
    ).toBeInTheDocument();
  });

  it("keeps the pre-selected source after a refusal, even when another one now has more", async () => {
    await renderDialog(stock, {
      afterRefusal: {
        total: 7,
        free: 7,
        options: [{ ...van, placed: 2, left: 2 }, shelf],
      },
    });
    expect(sourcePicker()).toHaveTextContent("Van");

    fireEvent.click(submitButton());

    expect(
      await screen.findByText("Up to 2 at a time from Van.")
    ).toBeInTheDocument();
    expect(sourcePicker()).toHaveTextContent("Van");
  });

  it.each([
    { how: "pre-selected", gone: van, left: shelf },
    { how: "picked", gone: shelf, left: van },
  ])(
    "asks again when the $how source is gone, and takes nothing from the only one left",
    async ({ gone, left }) => {
      await renderDialog(stock, {
        afterRefusal: { total: left.placed, free: 4, options: [left] },
      });
      if (gone === shelf) await pickSource(/^Shelf/);
      expect(sourcePicker()).toHaveTextContent(gone.label);
      fireEvent.click(submitButton());

      expect(
        await screen.findByText(
          `${gone.label} has no reels of this stock left. Choose where the units come from.`
        )
      ).toBeInTheDocument();
      expect(screen.getByText("Van has only 2 reels.")).toBeInTheDocument();
      expect(sourcePicker()).toHaveTextContent("Select a location");
      expect(submitButton()).toBeDisabled();

      // A submit that gets past the disabled button posts nothing either.
      fireEvent.submit(submitButton().closest("form")!);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(postedSources).toEqual([gone.value]);

      await pickSource(new RegExp(`^${left.label}`));
      expect(screen.queryByText(/of this stock left/)).not.toBeInTheDocument();
      expect(sourcePicker()).toHaveTextContent(left.label);
      expect(
        screen.getByText(`Up to 4 at a time from ${left.label}.`)
      ).toBeInTheDocument();
      expect(submitButton()).toBeEnabled();
      fireEvent.click(submitButton());
      await waitFor(() =>
        expect(postedSources).toEqual([gone.value, left.value])
      );
    }
  );

  it("takes a used picker away when the refusal finds no place left", async () => {
    await renderDialog(stock, {
      afterRefusal: { total: 0, free: 0, options: [] },
    });
    await pickSource(/^Shelf/);
    fireEvent.click(submitButton());

    expect(
      await screen.findByText(
        "This stock has no reels. Add some with Adjust quantity first."
      )
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /From location/ })
    ).not.toBeInTheDocument();
    expect(submitButton()).toBeDisabled();
  });

  it("drops the refusal once the number or the source changes, and shows the next one", async () => {
    const count = await renderDialog(stock);
    const refusal = "Van has only 2 reels.";
    const submit = () => fireEvent.submit(submitButton().closest("form")!);

    submit();
    expect(await screen.findByText(refusal)).toBeInTheDocument();

    fireEvent.change(count, { target: { value: "2" } });
    expect(screen.queryByText(refusal)).not.toBeInTheDocument();

    submit();
    expect(await screen.findByText(refusal)).toBeInTheDocument();

    await pickSource(/Shelf/);
    expect(screen.queryByText(refusal)).not.toBeInTheDocument();
  });

  it("keeps the dialog and the refusal when the permission is gone", async () => {
    await renderDialog(stock, { status: 403, afterRefusal: "forbidden" });
    fireEvent.click(submitButton());

    expect(
      await screen.findByText("Van has only 2 reels.")
    ).toBeInTheDocument();
    await waitFor(() => expect(submitButton()).toBeEnabled());
    expect(screen.getByText("Van has only 2 reels.")).toBeInTheDocument();
  });

  it("names the unplaced units when they are the only source", async () => {
    await renderDialog({
      total: 5,
      free: 5,
      options: [
        { ...shelf, value: "unplaced", locationId: null, label: "Unplaced" },
      ],
    });

    expect(
      screen.getByText("Up to 5 at a time from the unplaced units.")
    ).toBeInTheDocument();
  });

  it("says an empty stock has no units, and offers no submit", async () => {
    await renderDialog({ total: 0, free: 0, options: [] });

    expect(
      screen.getByText(
        "This stock has no reels. Add some with Adjust quantity first."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/in custody, in a kit/)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Create assets" })
    ).toBeDisabled();
  });

  it("asks to reinstate an archived stock, and offers no submit", async () => {
    await renderDialog(stock, { archivedAt: new Date("2026-12-01") });

    expect(
      screen.getByText("This asset is archived. Reinstate it to make changes.")
    ).toBeInTheDocument();
    expect(submitButton()).toBeDisabled();
    expect(submitButton()).toHaveAccessibleDescription(
      "This asset is archived. Reinstate it to make changes."
    );
  });
});
