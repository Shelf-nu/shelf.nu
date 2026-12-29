/**
 * The assets index bulk menu.
 *
 * - It disables "Assign custody" while the selection holds an individually
 *   tracked kit member, and says why. Custody of a kit member comes from its
 *   kit. The server refuses the request (`assertNotKitMembers`); the menu says
 *   so before the click. Selected rows arrive in two shapes, `assetKits` from
 *   simple mode and a flattened `kit` from advanced mode, and both must disable
 *   the action.
 * - It offers a Manager only the bulk edits the server lets them run. With
 *   "Managers can edit assets" on, that is bulk location alone; every other
 *   bulk edit and Delete stay with Administrators, as their routes do.
 * - "Take out of service" and "Put back in service" follow
 *   `asset: out-of-service` alone, so a Manager has them whatever the switch
 *   says, and Base and Self service never do.
 *
 * @see {@link file://./bulk-actions-dropdown.tsx}
 * @see {@link file://./../../modules/asset/utils.ts} isIndividualKitMember
 */
import { OrganizationRoles } from "@prisma/client";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as BulkUpdateDialogModule from "~/components/bulk-update-dialog/bulk-update-dialog";
import type { DisabledProp } from "~/components/shared/button";
import type { MemberRoles } from "~/utils/permissions/member-roles";
import { withWorkspaceGrants } from "~/utils/permissions/member-roles";
import BulkActionsDropdown from "./bulk-actions-dropdown";

/** The selection the mocked `useAtomValue` returns. */
let mockSelectedAssets: Record<string, unknown>[] = [];

/**
 * The `disabled` decision the menu handed each bulk trigger on the last
 * render, keyed by trigger type.
 *
 * why: the trigger is the component's output contract for these items; what
 * the trigger does with `disabled` (the hover card and its accessible
 * description) is the shared Button's job and is covered there.
 */
let capturedDisabled: Record<string, DisabledProp | undefined> = {};

/** The roles `useOrganizationRoles` hands the menu for the current render. */
const caller = vi.hoisted(() => ({
  roles: undefined as MemberRoles | OrganizationRoles[] | undefined,
}));

// why: the selection lives in a jotai atom whose `onMount` resets it at
// subscription time, so a seeded selection would be wiped before render.
vi.mock("jotai", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("jotai");
  return { ...actual, useAtomValue: () => mockSelectedAssets };
});

// why: the menu reads navigation state to disable items mid-submit; idle here.
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return { ...actual, useNavigation: () => ({ state: "idle" }) };
});

// why: the menu reads the Active/Archived/All view from the URL to freeze an
// archived selection (issue #382); the real hook needs a router. Active view.
vi.mock("~/hooks/search-params", () => ({
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));

// why: `useHydrated` is false on the first render, which renders a placeholder
// button instead of the menu.
vi.mock("remix-utils/use-hydrated", () => ({ useHydrated: () => true }));

// why: the menu's open state comes from this hook, which reads search params;
// forcing it open renders the items the tests read.
vi.mock("~/hooks/use-controlled-dropdown-menu", () => ({
  useControlledDropdownMenu: () => ({
    ref: { current: null },
    defaultApplied: true,
    open: true,
    defaultOpen: true,
    setOpen: vi.fn(),
    onOpenChange: vi.fn(),
  }),
}));

// why: the roles, the role access and the user all read the `_layout` route
// loader, which is not mounted here. The roles carry the workspace's switches
// the way the real hook hands them out; by default an admin, who sees every
// item and assigns custody to anyone.
vi.mock("~/hooks/use-organization-roles", () => ({
  useOrganizationRoles: () => caller.roles,
}));
vi.mock("~/hooks/use-role-access", () => ({
  useRoleAccess: () => ({
    custody: { assign: "anyone" },
    policy: { assets: { seeArchived: true } },
  }),
}));
vi.mock("~/hooks/use-user-data", () => ({
  useUserData: () => ({ id: "user-1" }),
}));

// why: captures each trigger's `disabled` decision (see `capturedDisabled`),
// then renders the real trigger so the menu items can be read by name.
vi.mock("../bulk-update-dialog/bulk-update-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof BulkUpdateDialogModule>();
  return {
    ...actual,
    BulkUpdateDialogTrigger: (
      props: Parameters<typeof actual.BulkUpdateDialogTrigger>[0]
    ) => {
      capturedDisabled[props.type] = props.disabled;
      return <actual.BulkUpdateDialogTrigger {...props} />;
    },
    // The Set min quantity dialog renders its content straight from this module.
    BulkUpdateDialogContent: () => null,
  };
});

// why: every dialog brings its own form, loader and atom chain, renders
// outside the menu, and is not under test.
vi.mock("./bulk-add-to-audit-dialog", () => ({ default: () => null }));
vi.mock("./bulk-archive-dialog", () => ({ default: () => null }));
vi.mock("./bulk-add-to-kit-dialog", () => ({ default: () => null }));
vi.mock("./bulk-asset-model-remove-dialog", () => ({ default: () => null }));
vi.mock("./bulk-asset-model-update-dialog", () => ({ default: () => null }));
vi.mock("./bulk-assign-custody-dialog", () => ({ default: () => null }));
vi.mock("./bulk-assign-tags-dialog", () => ({ default: () => null }));
vi.mock("./bulk-category-update-dialog", () => ({ default: () => null }));
vi.mock("./bulk-delete-dialog", () => ({ default: () => null }));
vi.mock("./bulk-location-update-dialog", () => ({ default: () => null }));
vi.mock("./bulk-mark-availability-dialog", () => ({ default: () => null }));
vi.mock("./bulk-out-of-service-dialog", () => ({ default: () => null }));
vi.mock("./bulk-release-custody-dialog", () => ({ default: () => null }));
vi.mock("./bulk-remove-from-kits", () => ({ default: () => null }));
vi.mock("./bulk-remove-tags-dialog", () => ({ default: () => null }));
vi.mock("./bulk-start-audit-dialog", () => ({ default: () => null }));
vi.mock("./bulk-download-qr-dialog", () => ({ default: () => null }));
vi.mock("./assets-index/book-selected-assets-dropdown", () => ({
  default: () => null,
}));

const KIT_MEMBERS_REASON =
  "Some of the selected assets are part of a kit. Assign custody to the kit, or remove them from the kit first.";

/** An available asset row as the index loads it. */
function row(overrides: Record<string, unknown>) {
  return {
    id: "asset-1",
    title: "Drill",
    status: "AVAILABLE",
    type: "INDIVIDUAL",
    custody: [],
    ...overrides,
  };
}

function renderWithSelection(selection: Record<string, unknown>[]) {
  mockSelectedAssets = selection;
  render(<BulkActionsDropdown />);
}

beforeEach(() => {
  caller.roles = [OrganizationRoles.ADMIN];
});

describe("assets index bulk menu: custody of kit members", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedDisabled = {};
  });

  it("disables Assign custody when a selected simple-mode row is an individual kit member", () => {
    renderWithSelection([
      row({ id: "drill" }),
      row({
        id: "tripod",
        title: "Tripod",
        assetKits: [{ kit: { id: "kit-camera", name: "Camera Kit" } }],
      }),
    ]);

    expect(capturedDisabled["assign-custody"]).toEqual({
      reason: KIT_MEMBERS_REASON,
    });
  });

  it("disables Assign custody when a selected advanced-mode row is an individual kit member", () => {
    renderWithSelection([
      row({
        id: "tripod",
        title: "Tripod",
        kit: { id: "kit-camera", name: "Camera Kit", status: "AVAILABLE" },
      }),
    ]);

    expect(capturedDisabled["assign-custody"]).toEqual({
      reason: KIT_MEMBERS_REASON,
    });
  });

  it("leaves Assign custody enabled for a quantity-tracked asset in a kit, beside an individual one", () => {
    renderWithSelection([
      row({ id: "drill" }),
      row({
        id: "batteries",
        title: "Batteries",
        type: "QUANTITY_TRACKED",
        assetKits: [{ kit: { id: "kit-camera", name: "Camera Kit" } }],
      }),
    ]);

    expect(capturedDisabled["assign-custody"]).toBe(false);
  });

  it("leaves Assign custody enabled for assets in no kit", () => {
    renderWithSelection([row({ id: "drill" }), row({ id: "saw" })]);

    expect(capturedDisabled["assign-custody"]).toBe(false);
  });
});

describe("assets index bulk menu: custody of out-of-service assets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedDisabled = {};
  });

  it("disables Assign custody up front and names the out-of-service asset", () => {
    renderWithSelection([
      row({ id: "drill" }),
      row({
        id: "zz-lens",
        title: "ZZ Lens",
        outOfServiceAt: "2026-12-01T09:30:00.000Z",
      }),
    ]);

    expect(capturedDisabled["assign-custody"]).toEqual({
      reason:
        '"ZZ Lens" is out of service and cannot be put into custody. Remove it from the list and try again.',
    });
  });

  it("tells the reader of a single out-of-service asset how it gets back", () => {
    const lens = row({
      id: "zz-lens",
      title: "ZZ Lens",
      outOfServiceAt: "2026-12-01T09:30:00.000Z",
    });

    // An Administrator can put it back; a Self service member asks for it.
    renderWithSelection([lens]);
    expect(capturedDisabled["assign-custody"]).toEqual({
      reason:
        '"ZZ Lens" is out of service and cannot be put into custody. Put it back in service first.',
    });

    caller.roles = [OrganizationRoles.SELF_SERVICE];
    renderWithSelection([lens]);
    expect(capturedDisabled["assign-custody"]).toEqual({
      reason:
        '"ZZ Lens" is out of service and cannot be put into custody. Ask an admin or manager to put it back in service.',
    });
  });

  it("names the out-of-service asset beside the kit-member reason", () => {
    renderWithSelection([
      row({
        id: "tripod",
        title: "Tripod",
        assetKits: [{ kit: { id: "kit-camera", name: "Camera Kit" } }],
      }),
      row({
        id: "zz-lens",
        title: "ZZ Lens",
        outOfServiceAt: "2026-12-01T09:30:00.000Z",
      }),
    ]);

    expect(capturedDisabled["assign-custody"]).toEqual({
      reason: `${KIT_MEMBERS_REASON} "ZZ Lens" is out of service and cannot be put into custody. Remove it from the list and try again.`,
    });
  });
});

/**
 * The older "custody assigned via a kit" reason must fire in both index modes.
 * Simple-mode rows carry the kit only in `assetKits`; reading `row.kit` alone
 * left this reason dead there.
 */
describe("assets index bulk menu: assets whose kit is not available", () => {
  const KIT_CUSTODY_REASON =
    "Some of the selected assets have custody assigned via a kit. If you want to change their custody, please update the kit instead.";

  beforeEach(() => {
    vi.clearAllMocks();
    capturedDisabled = {};
  });

  it("explains Release custody for a simple-mode row whose kit is in custody", () => {
    renderWithSelection([
      row({
        id: "tripod",
        title: "Tripod",
        status: "IN_CUSTODY",
        assetKits: [
          {
            kit: { id: "kit-camera", name: "Camera Kit", status: "IN_CUSTODY" },
          },
        ],
      }),
    ]);

    expect(capturedDisabled["release-custody"]).toEqual({
      reason: KIT_CUSTODY_REASON,
    });
  });

  it("explains Release custody for an advanced-mode row whose kit is in custody", () => {
    renderWithSelection([
      row({
        id: "tripod",
        title: "Tripod",
        status: "IN_CUSTODY",
        kit: { id: "kit-camera", name: "Camera Kit", status: "IN_CUSTODY" },
      }),
    ]);

    expect(capturedDisabled["release-custody"]).toEqual({
      reason: KIT_CUSTODY_REASON,
    });
  });

  it("does not use that reason for a row whose kit is available", () => {
    renderWithSelection([
      row({
        id: "tripod",
        title: "Tripod",
        status: "IN_CUSTODY",
        assetKits: [
          {
            kit: { id: "kit-camera", name: "Camera Kit", status: "AVAILABLE" },
          },
        ],
      }),
    ]);

    expect(capturedDisabled["release-custody"]).not.toEqual({
      reason: KIT_CUSTODY_REASON,
    });
  });
});

/**
 * "Managers can edit assets" opens bulk location to a Manager and nothing
 * else: the other bulk edits answer from the matrix alone on the server
 * (`matrixOnly: true`), and Delete is a grant the switch never adds.
 */
describe("assets index bulk menu: what a Manager may edit in bulk", () => {
  /** Every bulk edit that stays with Administrators whatever the switch. */
  const ADMIN_ONLY_ITEMS = [
    "Assign tags",
    "Remove tags",
    "Update category",
    "Update asset model",
    "Remove from asset model",
    "Add to kit",
    "Remove from kit",
    "Mark as available",
    "Mark as unavailable",
    "Delete",
  ];

  /** The bulk menu items the current render shows, by visible name. */
  function shownItems() {
    return ["Update location", ...ADMIN_ONLY_ITEMS].filter(
      (name) => screen.queryByRole("button", { name }) !== null
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    capturedDisabled = {};
  });

  it("shows a Manager only Update location once the switch is on", () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.MANAGER], {
      managersCanEditAssets: true,
    });

    renderWithSelection([row({ id: "drill" })]);

    expect(shownItems()).toEqual(["Update location"]);
  });

  it("shows a Manager none of the bulk edits while the switch is off", () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.MANAGER], {
      managersCanEditAssets: false,
    });

    renderWithSelection([row({ id: "drill" })]);

    expect(shownItems()).toEqual([]);
  });

  it("shows an Administrator every bulk edit and Delete", () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.ADMIN], {
      managersCanEditAssets: true,
    });

    renderWithSelection([row({ id: "drill" })]);

    expect(shownItems()).toEqual([
      "Update location",
      "Assign tags",
      "Remove tags",
      "Update category",
      "Update asset model",
      "Remove from asset model",
      "Add to kit",
      "Remove from kit",
      "Mark as available",
      "Mark as unavailable",
      "Delete",
    ]);
  });
});

describe("assets index bulk menu: out of service", () => {
  /** The two items, as the current render shows them. */
  function shownOutOfServiceItems() {
    return ["Take out of service", "Put back in service"].filter(
      (name) => screen.queryByRole("button", { name }) !== null
    );
  }

  it.each([
    ["an Owner", [OrganizationRoles.OWNER], false],
    ["an Administrator", [OrganizationRoles.ADMIN], false],
    ["a Manager with the switch off", [OrganizationRoles.MANAGER], false],
    ["a Manager with the switch on", [OrganizationRoles.MANAGER], true],
  ])("offers %s both items", (_who, roles, managersCanEditAssets) => {
    caller.roles = withWorkspaceGrants(roles, { managersCanEditAssets });

    renderWithSelection([row({ id: "drill" })]);

    expect(shownOutOfServiceItems()).toEqual([
      "Take out of service",
      "Put back in service",
    ]);
  });

  it.each([
    ["a Base user", [OrganizationRoles.BASE]],
    ["a Self service user", [OrganizationRoles.SELF_SERVICE]],
  ])("offers %s neither item", (_who, roles) => {
    caller.roles = withWorkspaceGrants(roles, { managersCanEditAssets: true });

    renderWithSelection([row({ id: "drill" })]);

    expect(shownOutOfServiceItems()).toEqual([]);
  });

  it("disables both for an archived selection, with the reason", () => {
    renderWithSelection([row({ id: "drill", archivedAt: new Date() })]);

    expect(capturedDisabled["take-out-of-service"]).toEqual({
      reason: "Archived assets are read-only. Reinstate them to make changes.",
    });
    expect(capturedDisabled["put-back-in-service"]).toEqual({
      reason: "Archived assets are read-only. Reinstate them to make changes.",
    });
  });
});

/**
 * On a phone the menu is a sheet with its own "Close" button. Everyone who
 * can open the menu needs it, whatever bulk actions their role offers.
 */
describe("assets index bulk menu: closing it on a phone", () => {
  it.each([
    ["an Administrator", [OrganizationRoles.ADMIN], true],
    ["a Manager with the switch on", [OrganizationRoles.MANAGER], true],
    ["a Manager with the switch off", [OrganizationRoles.MANAGER], false],
    ["a Base user", [OrganizationRoles.BASE], false],
    ["a Self service user", [OrganizationRoles.SELF_SERVICE], false],
  ])("offers %s the Close button", (_who, roles, managersCanEditAssets) => {
    caller.roles = withWorkspaceGrants(roles, { managersCanEditAssets });

    renderWithSelection([row({ id: "drill" })]);

    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });
});
