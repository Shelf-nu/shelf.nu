/**
 * The search box and the sort control of the tags, categories and custom fields
 * pages. The control has to show the sort the loader falls back to: by name A
 * to Z, and the date sorts newest first.
 *
 * @see {@link file://../../../app/routes/_layout+/tags.tsx}
 * @see {@link file://../../../app/routes/_layout+/categories.tsx}
 * @see {@link file://../../../app/routes/_layout+/settings.custom-fields.index.tsx}
 */
import type { ComponentType } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { createLayoutLoaderData } from "@factories";
import { TooltipProvider } from "~/components/shared/tooltip";
import CategoriesPage from "~/routes/_layout+/categories";
import CustomFieldsPage from "~/routes/_layout+/settings.custom-fields.index";
import TagsPage from "~/routes/_layout+/tags";

// why: importing the routes loads their services, which open a database client
vi.mock("~/database/db.server", () => ({ db: {} }));

/** Renders a page over an empty list, inside the layout it reads roles from. */
function renderPage(Page: ComponentType, singular: string) {
  const Stub = createRoutesStub([
    {
      id: "routes/_layout+/_layout",
      loader: () => createLayoutLoaderData(),
      children: [
        {
          path: "/",
          Component: () => (
            <TooltipProvider>
              <Page />
            </TooltipProvider>
          ),
          loader: () => ({
            header: { title: "List" },
            items: [],
            search: null,
            page: 1,
            perPage: 20,
            totalItems: 0,
            totalPages: 0,
            modelName: { singular, plural: `${singular}s` },
            canCreateMoreCustomFields: true,
          }),
        },
      ],
    },
  ]);
  render(<Stub initialEntries={["/"]} />);
}

describe.each([
  { singular: "tag", Page: TagsPage },
  { singular: "category", Page: CategoriesPage },
  { singular: "custom field", Page: CustomFieldsPage },
])("$singular list", ({ singular, Page }) => {
  it("offers a search and shows the default sort of its loader", async () => {
    const user = userEvent.setup();
    renderPage(Page as ComponentType, singular);

    expect(
      await screen.findByPlaceholderText(`Search by ${singular}`)
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Sorted by: Name" }));
    expect(screen.getByDisplayValue("Ascending")).toBeInTheDocument();

    await user.selectOptions(screen.getByDisplayValue("Name"), "Last updated");
    expect(await screen.findByDisplayValue("Descending")).toBeInTheDocument();
  });
});
