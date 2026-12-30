/**
 * ActionsDropdown, the asset page's actions menu.
 *
 * Two behaviours are pinned here:
 *
 * - The mobile Close button and status notices sit outside the `asset:update`
 *   group. A SELF_SERVICE member holds `asset:custody` but not `asset:update`,
 *   so most of the menu is gated away; without a way to dismiss it on mobile
 *   they would be stuck, and without the notice they would have no
 *   explanation for a disabled custody action.
 * - "Assign custody" is disabled for an individually tracked kit member, with
 *   the reason. Custody of a kit member comes from its kit; the server refuses
 *   the request (`assertNotKitMembers`) and the menu says so before the click.
 *   A quantity-tracked asset in a kit keeps its quantity custody action,
 *   because the units outside every kit can still be handed over on their own.
 * - "Update location" stays enabled while the asset is checked out. A booking
 *   owns status and custody, not location, and no server path refuses the
 *   move. A kit member stays disabled, because its kit owns its location.
 * - A Manager edits the asset (Edit, Update location) only while "Managers can
 *   edit assets" is on, and never sees Delete: the switch adds `asset:update`,
 *   not `asset:delete`.
 * - "Take out of service" / "Put back in service" follow `asset: out-of-service`
 *   alone: Owner, Admin and Manager (switch off too) see them, Base and Self
 *   service do not, and only on an individual asset that is not archived.
 * - "Create assets from stock" shows on a quantity-tracked asset only, and only
 *   to a caller who may both create and update assets.
 *
 * @see {@link file://./actions-dropdown.tsx}
 * @see {@link file://./../../modules/asset/utils.ts} isIndividualKitMember
 */
import type { ReactNode } from "react";
import { OrganizationRoles } from "@prisma/client";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withWorkspaceGrants } from "~/utils/permissions/member-roles";
import ActionsDropdown from "./actions-dropdown";

/** The caller each suite renders as: roles for the matrix, access for reach. */
const caller = vi.hoisted(() => ({
  roles: [] as string[],
  assign: "anyone" as "anyone" | "self" | "none",
  workspaceType: "TEAM" as "TEAM" | "PERSONAL",
}));

/** The asset the route loader returns for the current render. */
let mockAsset: Record<string, unknown> = {};

// why: the component reads the asset straight off the route loader; there is
// no prop seam to inject it through. The rest of react-router stays real so
// the link-style menu items can render inside a MemoryRouter.
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    // `custodySources` is the layout loader's source summary for the Assign
    // and Adjust dialogs; an asset at one location (or none) has a single pool.
    useLoaderData: () => ({
      asset: mockAsset,
      custodySources: { multiSource: false, options: [], poolAvailable: 0 },
    }),
    // why: the Archive / Reinstate item posts through a fetcher, which needs a
    // data router; these tests never submit it, so an idle stub is enough.
    useFetcher: () => ({ state: "idle", submit: vi.fn() }),
    // why: `useDisabled` reads the navigation state alongside the fetcher's;
    // nothing is navigating in these tests.
    useNavigation: () => ({ state: "idle" }),
  };
});

// why: the default export renders a static placeholder until hydrated; the
// popover content under test only exists past that point.
vi.mock("remix-utils/use-hydrated", () => ({ useHydrated: () => true }));

// why: forces the popover open without simulating a click; the real hook
// reads search params through a router context we don't mount.
vi.mock("~/hooks/use-controlled-dropdown-menu", () => ({
  useControlledDropdownMenu: () => ({
    ref: { current: null },
    open: true,
    setOpen: vi.fn(),
  }),
}));

// why: the role under test. The real hook reads the `_layout` route loader,
// which is not mounted here.
vi.mock("~/hooks/use-organization-roles", () => ({
  useOrganizationRoles: () => caller.roles,
}));

// why: the workspace type hides "Report an issue" in a Personal workspace;
// the real hook reads the `_layout` loader, which is not mounted here.
vi.mock("~/hooks/use-current-organization", () => ({
  useCurrentOrganization: () => ({ type: caller.workspaceType }),
}));

// why: drives `assignsSelfOnly`; the real hook reads the `_layout` loader.
vi.mock("~/hooks/use-role-access", () => ({
  useRoleAccess: () => ({ custody: { assign: caller.assign } }),
}));

// why: the real hook reads the root loader; a fixed id is enough to compute
// "assigned to me" without mounting a router.
vi.mock("~/hooks/use-user-data", () => ({
  useUserData: () => ({ id: "user-1" }),
}));

// why: these items and dialogs each bring their own fetchers and loaders, and
// nothing here asserts on them. The relink dialog also pulls in the QR/barcode
// scanner, which touches canvas APIs Happy DOM does not implement. The delete
// dialog renders only the trigger the menu hands it, which is the menu item.
vi.mock("./delete-asset", () => ({
  DeleteAsset: ({ trigger }: { trigger: ReactNode }) => trigger,
}));
vi.mock("./update-gps-coordinates-form", () => ({
  UpdateGpsCoordinatesForm: () => null,
}));
vi.mock("./quantity-custody-dialog", () => ({
  QuantityCustodyDialog: () => null,
}));
vi.mock("./quick-adjust-dialog", () => ({ QuickAdjustDialog: () => null }));
vi.mock("./relink-qr-code-dialog", () => ({ default: () => null }));
// why: the report dialog brings its own fetcher form; here the question is
// only whether the menu row opens it
vi.mock("./report-problem-dialog", () => ({
  ReportProblemDialog: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="Report an issue dialog" /> : null,
}));
vi.mock("../asset-reminder/set-or-edit-reminder-dialog", () => ({
  default: () => null,
}));
// why: the two out-of-service dialogs bring their own fetchers and the impact
// query; here the question is only which row opens which dialog
vi.mock("./take-out-of-service-dialog", () => ({
  TakeOutOfServiceDialog: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="Take out of service dialog" /> : null,
}));
vi.mock("./put-back-in-service-dialog", () => ({
  PutBackInServiceDialog: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="Put back in service dialog" /> : null,
}));

/** A bookable, INDIVIDUAL asset with no custody and no kit membership. */
const baseAsset = {
  id: "asset-1",
  title: "Tripod",
  type: "INDIVIDUAL",
  status: "AVAILABLE",
  quantity: null as number | null,
  unitOfMeasure: null,
  custody: [] as unknown[],
  assetKits: [] as unknown[],
  qrCodes: [],
};

const IN_CAMERA_KIT = [
  { kit: { id: "kit-camera", name: "Camera Kit", status: "AVAILABLE" } },
];

function renderMenu(overrides: Partial<typeof baseAsset> = {}) {
  mockAsset = { ...baseAsset, ...overrides };
  return render(
    <MemoryRouter>
      <ActionsDropdown />
    </MemoryRouter>
  );
}

describe("ActionsDropdown: custody-only caller (SELF_SERVICE)", () => {
  beforeEach(() => {
    caller.roles = [OrganizationRoles.SELF_SERVICE];
    caller.assign = "self";
  });

  it("opens the menu and offers the mobile Close button", () => {
    renderMenu();

    expect(screen.getByRole("button", { name: /^close$/i })).toBeTruthy();
    expect(
      screen.queryByText(
        /some actions are disabled due to the asset being checked out/i
      )
    ).toBeNull();
  });

  it("also shows the checked-out notice when the asset is checked out", () => {
    renderMenu({ status: "CHECKED_OUT" });

    expect(screen.getByRole("button", { name: /^close$/i })).toBeTruthy();
    expect(
      screen.getByText(
        /some actions are disabled due to the asset being checked out/i
      )
    ).toBeTruthy();
  });
});

describe("ActionsDropdown: custody of kit members", () => {
  it("explains the actions a kit in use disables", () => {
    caller.roles = [OrganizationRoles.ADMIN];
    renderMenu({
      assetKits: [
        { kit: { id: "kit-1", name: "Camera Kit", status: "CHECKED_OUT" } },
      ],
    });

    expect(
      screen.getByText(/disabled due to the asset being part of a kit/i)
    ).toBeInTheDocument();
  });

  beforeEach(() => {
    // An admin sees every item.
    caller.roles = [OrganizationRoles.ADMIN];
    caller.assign = "anyone";
  });

  it("disables Assign custody for an individually tracked kit member, naming the kit", () => {
    renderMenu({ assetKits: IN_CAMERA_KIT });

    const item = screen.getByRole("link", { name: /assign custody/i });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAccessibleDescription(
      'This asset is part of kit "Camera Kit". Assign custody to the kit, or remove the asset from the kit first.'
    );
  });

  it("disables Assign custody for an out-of-service asset, in the server's sentence", () => {
    renderMenu({
      title: "Drill",
      outOfServiceAt: new Date("2026-11-20T09:00:00.000Z"),
    } as Partial<typeof baseAsset>);

    const item = screen.getByRole("link", { name: /assign custody/i });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAccessibleDescription(
      '"Drill" is out of service and cannot be put into custody. Put it back in service first.'
    );
  });

  it("keeps Assign custody enabled for an asset in no kit", () => {
    renderMenu();

    const item = screen.getByRole("link", { name: /assign custody/i });
    expect(item).not.toHaveAttribute("aria-disabled");
    expect(item).toHaveAttribute("href", "/overview/assign-custody");
  });

  it("keeps the quantity custody action enabled for a quantity-tracked asset in a kit", () => {
    renderMenu({
      type: "QUANTITY_TRACKED",
      quantity: 10,
      assetKits: IN_CAMERA_KIT,
    });

    const item = screen.getByRole("button", { name: /assign custody/i });
    expect(item).toBeEnabled();
    expect(item).not.toHaveAttribute("aria-disabled");
  });

  it("still disables Update location for a kit member, pointing at the kit", () => {
    renderMenu({ assetKits: IN_CAMERA_KIT });

    const item = screen.getByRole("link", { name: /update location/i });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAccessibleDescription(
      /location is managed by its parent kit/i
    );
  });
});

describe("ActionsDropdown: location of a checked-out asset", () => {
  beforeEach(() => {
    caller.roles = [OrganizationRoles.ADMIN];
    caller.assign = "anyone";
  });

  it("keeps Update location enabled for a checked-out asset", () => {
    renderMenu({ status: "CHECKED_OUT" });

    const item = screen.getByRole("link", { name: /update location/i });
    // A bare `disabled` renders the attribute, a reasoned one `aria-disabled`.
    expect(item).not.toHaveAttribute("disabled");
    expect(item).not.toHaveAttribute("aria-disabled");
    expect(item).toHaveAttribute("href", "/overview/update-location");
  });

  it("keeps Manage placements enabled for a checked-out quantity-tracked asset", () => {
    renderMenu({
      status: "CHECKED_OUT",
      type: "QUANTITY_TRACKED",
      quantity: 10,
    });

    const item = screen.getByRole("link", { name: /manage placements/i });
    expect(item).not.toHaveAttribute("disabled");
    expect(item).not.toHaveAttribute("aria-disabled");
    expect(item).toHaveAttribute("href", "/overview/manage-placements");
  });

  it("still disables Update location for a checked-out kit member, pointing at the kit", () => {
    renderMenu({ status: "CHECKED_OUT", assetKits: IN_CAMERA_KIT });

    const item = screen.getByRole("link", { name: /update location/i });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAccessibleDescription(
      /location is managed by its parent kit/i
    );
  });
});

describe('ActionsDropdown: a Manager under "Managers can edit assets"', () => {
  beforeEach(() => {
    caller.assign = "anyone";
  });

  it("offers a Manager Edit and Update location but not Delete once the switch is on", () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.MANAGER], {
      managersCanEditAssets: true,
    });

    renderMenu();

    expect(screen.getByRole("link", { name: "Edit" })).toHaveAttribute(
      "href",
      "/edit"
    );
    expect(
      screen.getByRole("link", { name: "Update location" })
    ).toHaveAttribute("href", "/overview/update-location");
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("offers a Manager neither Edit nor Update location while the switch is off", () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.MANAGER], {
      managersCanEditAssets: false,
    });

    renderMenu();

    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Update location" })).toBeNull();
  });

  it("offers an Administrator Delete", () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.ADMIN], {
      managersCanEditAssets: true,
    });

    renderMenu();

    expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
  });
});

describe("ActionsDropdown: Base member", () => {
  beforeEach(() => {
    caller.roles = [OrganizationRoles.BASE];
    caller.assign = "none";
  });

  /** Every row the open menu offers, by its accessible name. */
  function menuRows() {
    return [
      ...screen.queryAllByRole("button"),
      ...screen.queryAllByRole("link"),
    ]
      .map((row) => row.textContent?.trim() ?? "")
      .filter((name) => name && !/^actions/i.test(name));
  }

  it("offers only Report an issue, plus the mobile Close button", () => {
    renderMenu();

    expect(menuRows().sort()).toEqual(["Close", "Report an issue"]);
  });

  it("opens the report dialog from the row", () => {
    renderMenu();

    fireEvent.click(screen.getByRole("button", { name: /report an issue/i }));

    expect(
      screen.getByRole("dialog", { name: "Report an issue dialog" })
    ).toBeInTheDocument();
  });

  it("shows no notice about a kit that holds actions it does not have", () => {
    renderMenu({
      assetKits: [
        { kit: { id: "kit-1", name: "Camera Kit", status: "CHECKED_OUT" } },
      ],
    });

    expect(
      screen.queryByText(/disabled due to the asset being part of a kit/i)
    ).not.toBeInTheDocument();
  });

  it("shows no notice about disabled actions it does not have", () => {
    renderMenu({ status: "CHECKED_OUT" });

    expect(
      screen.queryByText(/some actions are disabled/i)
    ).not.toBeInTheDocument();
  });

  it("disables Report an issue on an archived asset, with the reason", () => {
    renderMenu({ archivedAt: new Date() } as Partial<typeof baseAsset>);

    const item = screen.getByRole("button", { name: /report an issue/i });
    expect(item).toHaveAttribute("aria-disabled", "true");
  });
});

describe("ActionsDropdown: Personal workspace", () => {
  beforeEach(() => {
    // The one person in a Personal workspace is its owner.
    caller.roles = [OrganizationRoles.OWNER];
    caller.assign = "anyone";
    caller.workspaceType = "PERSONAL";
  });

  afterEach(() => {
    caller.workspaceType = "TEAM";
  });

  it("does not offer Report an issue, since there is no one else to report to", () => {
    renderMenu();

    expect(
      screen.queryByRole("button", { name: /report an issue/i })
    ).not.toBeInTheDocument();
    // The owner's own actions are unchanged.
    expect(screen.getByRole("link", { name: /^edit$/i })).toBeTruthy();
  });
});

describe("ActionsDropdown: out of service", () => {
  beforeEach(() => {
    caller.assign = "anyone";
  });

  it.each([
    ["an Owner", [OrganizationRoles.OWNER]],
    ["an Administrator", [OrganizationRoles.ADMIN]],
  ])("offers %s Take out of service", (_who, roles) => {
    caller.roles = roles;

    renderMenu();

    expect(
      screen.getByRole("button", { name: "Take out of service" })
    ).toBeEnabled();
  });

  it('offers a Manager Take out of service with "Managers can edit assets" off', () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.MANAGER], {
      managersCanEditAssets: false,
    });

    renderMenu();

    expect(
      screen.getByRole("button", { name: "Take out of service" })
    ).toBeEnabled();
    // The switch is off: the asset edits stay hidden beside it
    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
  });

  it.each([
    ["a Base member", [OrganizationRoles.BASE], "none" as const],
    [
      "a Self service member",
      [OrganizationRoles.SELF_SERVICE],
      "self" as const,
    ],
  ])("offers %s neither action", (_who, roles, assign) => {
    caller.roles = roles;
    caller.assign = assign;

    renderMenu({ outOfServiceAt: null } as Partial<typeof baseAsset>);
    expect(
      screen.queryByRole("button", { name: "Take out of service" })
    ).toBeNull();

    renderMenu({ outOfServiceAt: new Date() } as Partial<typeof baseAsset>);
    expect(
      screen.queryByRole("button", { name: "Put back in service" })
    ).toBeNull();
  });

  it("offers Put back in service for an asset out of service, opening its dialog", () => {
    caller.roles = [OrganizationRoles.ADMIN];

    renderMenu({ outOfServiceAt: new Date() } as Partial<typeof baseAsset>);
    expect(
      screen.queryByRole("button", { name: "Take out of service" })
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Put back in service" })
    );

    expect(
      screen.getByRole("dialog", { name: "Put back in service dialog" })
    ).toBeInTheDocument();
  });

  it("opens the take-out dialog from the row", () => {
    caller.roles = [OrganizationRoles.ADMIN];

    renderMenu();
    fireEvent.click(
      screen.getByRole("button", { name: "Take out of service" })
    );

    expect(
      screen.getByRole("dialog", { name: "Take out of service dialog" })
    ).toBeInTheDocument();
  });

  it("offers neither action on a quantity-tracked or an archived asset", () => {
    caller.roles = [OrganizationRoles.ADMIN];

    const { unmount } = renderMenu({ type: "QUANTITY_TRACKED", quantity: 10 });
    expect(
      screen.queryByRole("button", { name: "Take out of service" })
    ).toBeNull();
    unmount();

    renderMenu({
      archivedAt: new Date(),
      outOfServiceAt: new Date(),
    } as Partial<typeof baseAsset>);
    expect(
      screen.queryByRole("button", { name: "Put back in service" })
    ).toBeNull();
  });
});

describe("ActionsDropdown: create assets from stock", () => {
  const pool = { type: "QUANTITY_TRACKED", quantity: 10 };

  beforeEach(() => {
    caller.assign = "anyone";
  });

  it("links an Administrator to the dialog on a quantity-tracked asset", () => {
    caller.roles = [OrganizationRoles.ADMIN];

    renderMenu(pool);

    expect(
      screen.getByRole("link", { name: "Create assets from stock" })
    ).toHaveAttribute("href", "/overview/create-from-stock");
  });

  it("is not offered on an individually tracked asset", () => {
    caller.roles = [OrganizationRoles.ADMIN];

    renderMenu();

    expect(
      screen.queryByRole("link", { name: "Create assets from stock" })
    ).toBeNull();
  });

  it("is not offered on an archived stock, which cannot change", () => {
    caller.roles = [OrganizationRoles.ADMIN];

    renderMenu({ ...pool, archivedAt: new Date() } as Partial<
      typeof baseAsset
    >);

    expect(
      screen.queryByRole("link", { name: "Create assets from stock" })
    ).toBeNull();
  });

  it("follows the Manager edit switch", () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.MANAGER], {
      managersCanEditAssets: true,
    });
    renderMenu(pool);
    expect(
      screen.getByRole("link", { name: "Create assets from stock" })
    ).toBeInTheDocument();
  });

  it("is not offered to a Manager while the edit switch is off", () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.MANAGER], {
      managersCanEditAssets: false,
    });
    renderMenu(pool);
    expect(
      screen.queryByRole("link", { name: "Create assets from stock" })
    ).toBeNull();
  });

  it("is not offered to a member who may not create assets", () => {
    caller.roles = [OrganizationRoles.BASE];

    renderMenu(pool);

    expect(
      screen.queryByRole("link", { name: "Create assets from stock" })
    ).toBeNull();
  });
});

describe("ActionsDropdown: archiving", () => {
  const archiveItem = () => screen.getByRole("button", { name: /^archive$/i });

  beforeEach(() => {
    caller.roles = [OrganizationRoles.ADMIN];
  });

  it("offers Archive for an available asset, in an available kit too", () => {
    renderMenu({ assetKits: IN_CAMERA_KIT });
    expect(archiveItem()).toBeEnabled();
    expect(archiveItem()).not.toHaveAttribute("aria-disabled", "true");
  });

  it.each([
    [
      "a quantity-tracked asset",
      { type: "QUANTITY_TRACKED", quantity: 5 },
      /quantity-tracked assets can't be archived yet/i,
    ],
    [
      "a checked-out asset",
      { status: "CHECKED_OUT" },
      /check the asset in and release any custody/i,
    ],
    [
      "an asset in custody",
      { status: "IN_CUSTODY", custody: [{ id: "custody-1" }] },
      /check the asset in and release any custody/i,
    ],
    [
      "a member of a kit in use",
      {
        assetKits: [
          { kit: { id: "kit-1", name: "Camera Kit", status: "IN_CUSTODY" } },
        ],
      },
      /part of a kit that's currently in use/i,
    ],
  ])("disables Archive for %s, with its reason", (_, asset, reason) => {
    renderMenu(asset);
    expect(archiveItem()).toHaveAttribute("aria-disabled", "true");
    expect(archiveItem()).toHaveAccessibleDescription(reason);
  });
});
