/**
 * The kits list.
 *
 * - Its status filter offers "Out of service" beside the stored statuses, in
 *   the badge's words, and puts the chosen value in the URL.
 * - A row's status badge carries a tooltip that opens on focus, so it sits
 *   beside the row's link, never inside it.
 * - The row's link hands the kit page the list it came from.
 * - Its rows carry each member's `type`, which the bulk "Assign custody" check
 *   reads through an untyped selection.
 *
 * @see {@link file://../../../app/routes/_layout+/kits._index.tsx}
 * @see {@link file://../../../app/components/kits/bulk-assign-custody-disabled-reason.ts}
 */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRoutesStub, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLayoutLoaderData } from "@factories";
import { TooltipProvider } from "~/components/shared/tooltip";
import { getPaginatedAndFilterableKits } from "~/modules/kit/service.server";
import KitsIndexPage, { loader } from "~/routes/_layout+/kits._index";
import { requirePermission } from "~/utils/roles.server";

// why: no database in unit tests; the loader's own queries are the custodian
// picker's
vi.mock("~/database/db.server", () => ({
  db: {
    teamMember: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
  },
}));

// why: the permission resolver needs a session and a database
vi.mock("~/utils/roles.server", () => ({ requirePermission: vi.fn() }));

// why: the kit query runs against the database; what it is asked for is under
// test
vi.mock("~/modules/kit/service.server", () => ({
  getPaginatedAndFilterableKits: vi.fn(),
  updateKitsWithBookingCustodians: (kits: unknown[]) => Promise.resolve(kits),
}));

// why: the location picker's options come from the database
vi.mock("~/modules/asset/service.server", () => ({
  getLocationsForCreateAndEdit: vi
    .fn()
    .mockResolvedValue({ locations: [], totalLocations: 0 }),
}));

// why: the bulk menu and its dialogs have their own tests, and the custodian
// picker loads its options through its own fetcher
vi.mock("~/components/kits/bulk-actions-dropdown", () => ({
  default: () => null,
}));
vi.mock("~/components/dynamic-dropdown/dynamic-dropdown", () => ({
  default: () => null,
}));

// why: the sticky header's effect reads `thead.rows[0].cells`, which happy-dom
// does not provide; the header still renders with a bare ref
vi.mock("~/components/assets/assets-index/use-advanced-sticky-header", () => ({
  useStickyHeaderPortal: () => ({ originalHeaderRef: { current: null } }),
}));

/** An available kit with an out-of-service member, as the loader returns it. */
const CAMERA_KIT = {
  id: "kit-camera",
  name: "ZZ Camera Kit",
  description: null,
  status: "AVAILABLE",
  image: null,
  imageExpiration: null,
  category: null,
  location: null,
  custody: null,
  qrCodes: [{ id: "qr-1" }],
  barcodes: [],
  _count: { assetKits: 1 },
  assetKits: [
    {
      id: "ak-1",
      asset: {
        id: "asset-lens",
        title: "ZZ Lens",
        archivedAt: null,
        outOfServiceAt: "2026-12-01T09:30:00.000Z",
        availableToBook: true,
        status: "AVAILABLE",
        type: "INDIVIDUAL",
      },
    },
  ],
};

/** Shows the current query string, where the filter keeps its value. */
function CurrentSearch() {
  return <output>{useLocation().search}</output>;
}

/** Stands in for the kit page: shows the list context the link handed it. */
function OpenedKit() {
  const state = useLocation().state as {
    listContext?: { entity: string; search: string };
  } | null;
  return (
    <p>
      Opened from {state?.listContext?.entity} {state?.listContext?.search}
    </p>
  );
}

/** Renders the page for an administrator, listing {@link CAMERA_KIT}. */
async function renderPage() {
  const Stub = createRoutesStub([
    {
      id: "root",
      loader: () => ({
        requestInfo: { hints: { timeZone: "UTC", locale: "en-US" } },
      }),
      children: [
        {
          id: "routes/_layout+/_layout",
          loader: () => createLayoutLoaderData(),
          children: [
            {
              path: "/kits",
              Component: () => (
                <TooltipProvider>
                  <CurrentSearch />
                  <KitsIndexPage />
                </TooltipProvider>
              ),
              loader: () => ({
                header: { title: "Kits" },
                items: [CAMERA_KIT],
                page: 1,
                perPage: 20,
                totalItems: 1,
                totalPages: 1,
                modelName: { singular: "kit", plural: "kits" },
                search: null,
                teamMembers: [],
                totalTeamMembers: 0,
              }),
            },
            { path: "/kits/:kitId/assets", Component: OpenedKit },
          ],
        },
      ],
    },
  ]);
  render(<Stub initialEntries={["/kits"]} />);
  await screen.findByText("ZZ Camera Kit");
}

describe("kits list", () => {
  it("offers Out of service in the status filter, in the badge's words", async () => {
    const user = userEvent.setup();
    await renderPage();

    await user.click(
      screen.getByRole("combobox", { name: "Filter by status" })
    );
    expect(
      screen.getAllByRole("option").map((option) => option.textContent)
    ).toEqual(["ALL", "Available", "In custody", "Out of service"]);

    await user.click(screen.getByRole("option", { name: "Out of service" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "?status=OUT_OF_SERVICE"
      )
    );
  });

  it("keeps the badge, which takes focus, out of the row's link", async () => {
    await renderPage();

    const badge = screen.getByText("Out of service");
    expect(badge.closest("[tabindex='0']")).not.toBeNull();
    expect(badge.closest("a")).toBeNull();
    expect(screen.getByRole("link", { name: "ZZ Camera Kit" })).toHaveAttribute(
      "href",
      "/kits/kit-camera/assets"
    );
  });
});

describe("kits list row link", () => {
  it("hands the kit page this list, which previous and next step through", async () => {
    const user = userEvent.setup();
    await renderPage();

    await user.click(screen.getByRole("link", { name: "ZZ Camera Kit" }));

    expect(
      await screen.findByText("Opened from kit ?per_page=20")
    ).toBeInTheDocument();
  });
});

describe("kits list loader", () => {
  beforeEach(() => {
    vi.mocked(requirePermission).mockResolvedValue({
      organizationId: "org-1",
      access: { custody: { assign: "anyone", seeAll: true } },
    } as never);
    vi.mocked(getPaginatedAndFilterableKits).mockResolvedValue({
      kits: [],
      totalKits: 0,
      perPage: 20,
      page: 1,
      totalPages: 0,
      search: null,
    } as never);
  });

  it("asks for each member's status and type, which the bulk custody check reads", async () => {
    await loader({
      request: new Request("http://localhost/kits"),
      params: {},
      context: { getSession: () => ({ userId: "user-1" }) },
    } as never);

    expect(getPaginatedAndFilterableKits).toHaveBeenCalledWith(
      expect.objectContaining({
        extraInclude: expect.objectContaining({
          assetKits: expect.objectContaining({
            select: expect.objectContaining({
              asset: {
                select: expect.objectContaining({ status: true, type: true }),
              },
            }),
          }),
        }),
      })
    );
  });
});
