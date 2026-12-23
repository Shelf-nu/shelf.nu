/**
 * The kits index bulk menu.
 *
 * - What a Manager may change in bulk: "Managers can edit assets" adds
 *   `kit: update` to a Manager, which opens bulk location
 *   (`api+/kits.bulk-actions.ts`, `bulk-update-location`). Bulk delete is
 *   `kit: delete`, a grant the switch never adds, so it stays with
 *   Administrators.
 * - "Assign custody" is disabled for a kit with an out-of-service member, with
 *   the sentence the server refuses with, worded for the reader's role.
 *
 * @see {@link file://./bulk-actions-dropdown.tsx}
 * @see {@link file://./../../../../../packages/permissions/src/workspace-grants.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as BulkUpdateDialogModule from "~/components/bulk-update-dialog/bulk-update-dialog";
import type { DisabledProp } from "~/components/shared/button";
import type { MemberRoles } from "~/utils/permissions/member-roles";
import { withWorkspaceGrants } from "~/utils/permissions/member-roles";
import BulkActionsDropdown from "./bulk-actions-dropdown";

/** An available kit in service, as the index loads it. */
const READY_KIT = {
  id: "kit-1",
  name: "ZZ Ready Kit",
  status: "AVAILABLE",
  assetKits: [
    {
      asset: {
        id: "asset-tripod",
        title: "ZZ Tripod",
        status: "AVAILABLE",
        type: "INDIVIDUAL",
        archivedAt: null,
        outOfServiceAt: null,
      },
    },
  ],
};

/** The selection the mocked `useAtomValue` returns. */
let mockSelectedKits: Record<string, unknown>[] = [READY_KIT];

/**
 * The `disabled` decision the menu handed each bulk trigger on the last
 * render, keyed by trigger type. The trigger is the menu's output contract;
 * what it does with `disabled` is the shared Button's job.
 */
let capturedDisabled: Record<string, DisabledProp | undefined> = {};

/** The roles `useOrganizationRoles` hands the menu for the current render. */
const caller = vi.hoisted(() => ({
  roles: undefined as MemberRoles | undefined,
}));

// why: the selection lives in a jotai atom whose `onMount` resets it at
// subscription time, so a seeded selection would be wiped before render.
vi.mock("jotai", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("jotai");
  return { ...actual, useAtomValue: () => mockSelectedKits };
});

// why: the menu reads navigation state to disable items mid-submit; idle here.
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return { ...actual, useNavigation: () => ({ state: "idle" }) };
});

// why: `useHydrated` is false on the first render, which renders a placeholder
// button instead of the menu.
vi.mock("remix-utils/use-hydrated", () => ({ useHydrated: () => true }));

// why: the menu's open state comes from this hook, which reads search params;
// forcing it open renders the items the tests read.
vi.mock("~/hooks/use-controlled-dropdown-menu", () => ({
  useControlledDropdownMenu: () => ({
    ref: { current: null },
    open: true,
    defaultOpen: true,
    setOpen: vi.fn(),
    onOpenChange: vi.fn(),
  }),
}));

// why: the roles, the role access and the user all read the `_layout` route
// loader, which is not mounted here. The roles carry the workspace's switches
// the way the real hook hands them out.
vi.mock("~/hooks/use-organization-roles", () => ({
  useOrganizationRoles: () => caller.roles,
}));
vi.mock("~/hooks/use-role-access", () => ({
  useRoleAccess: () => ({ custody: { assign: "anyone" } }),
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
  };
});

// why: every dialog brings its own form, loader and atom chain, renders
// outside the menu, and is not under test.
vi.mock("./bulk-assign-custody-dialog", () => ({ default: () => null }));
vi.mock("./bulk-delete-dialog", () => ({ default: () => null }));
vi.mock("./bulk-location-update-dialog", () => ({ default: () => null }));
vi.mock("./bulk-release-custody-dialog", () => ({ default: () => null }));
vi.mock("./bulk-start-audit-dialog", () => ({ default: () => null }));

/** Whether the open menu shows each of the two items the switch decides. */
function shownItems() {
  return ["Update location", "Delete"].filter(
    (name) => screen.queryByRole("button", { name }) !== null
  );
}

beforeEach(() => {
  mockSelectedKits = [READY_KIT];
  capturedDisabled = {};
});

describe("kits index bulk menu: what a Manager may change in bulk", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows a Manager Update location but not Delete once the switch is on", () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.MANAGER], {
      managersCanEditAssets: true,
    });

    render(<BulkActionsDropdown />);

    expect(shownItems()).toEqual(["Update location"]);
  });

  it("shows a Manager neither while the switch is off", () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.MANAGER], {
      managersCanEditAssets: false,
    });

    render(<BulkActionsDropdown />);

    expect(shownItems()).toEqual([]);
  });

  it("shows an Administrator both", () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.ADMIN], {
      managersCanEditAssets: false,
    });

    render(<BulkActionsDropdown />);

    expect(shownItems()).toEqual(["Update location", "Delete"]);
  });
});

describe("kits index bulk menu: custody of kits with an out-of-service member", () => {
  const CAMERA_KIT = {
    id: "kit-2",
    name: "ZZ Camera Kit",
    status: "AVAILABLE",
    assetKits: [
      {
        asset: {
          id: "asset-lens",
          title: "ZZ Lens",
          status: "AVAILABLE",
          type: "INDIVIDUAL",
          archivedAt: null,
          outOfServiceAt: "2026-12-01T09:30:00.000Z",
        },
      },
    ],
  };

  it("leaves Assign custody enabled while every member is in service", () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.ADMIN], {
      managersCanEditAssets: false,
    });

    render(<BulkActionsDropdown />);

    expect(capturedDisabled["assign-custody"]).toBe(false);
  });

  it.each([
    [
      "an Administrator to put it back",
      OrganizationRoles.ADMIN,
      "Put it back in service or remove it from the kit first.",
    ],
    [
      "a Self service member whom to ask",
      OrganizationRoles.SELF_SERVICE,
      "Ask an admin or manager to put it back in service.",
    ],
  ])(
    "disables it, names the kit and member, and tells %s",
    (_who, role, wayOut) => {
      caller.roles = withWorkspaceGrants([role], {
        managersCanEditAssets: false,
      });
      mockSelectedKits = [READY_KIT, CAMERA_KIT];

      render(<BulkActionsDropdown />);

      expect(capturedDisabled["assign-custody"]).toEqual({
        reason: `Kit "ZZ Camera Kit" cannot be put into custody because "ZZ Lens" is out of service. ${wayOut}`,
      });
    }
  );
});
