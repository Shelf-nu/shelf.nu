/**
 * Sidebar items per membership: admin areas, Team and Workspace settings show
 * with the matrix grant of the page they open, so a membership that holds
 * ADMIN or OWNER beside a restricted role sees the admin areas.
 *
 * @see {@link file://./use-sidebar-nav-items.tsx}
 */
import type { OrganizationRoles } from "@prisma/client";
import { renderHook } from "@testing-library/react";
import { useLoaderData } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCurrentOrganization } from "./use-current-organization";
import { useOrganizationRoles } from "./use-organization-roles";
import type { NavItem } from "./use-sidebar-nav-items";
import { useSidebarNavItems } from "./use-sidebar-nav-items";

// why: the layout loader supplies nav data; no data router is mounted here
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    useLoaderData: vi.fn(() => ({
      isAdmin: false,
      canUseBookings: true,
      subscription: null,
      unreadUpdatesCount: 0,
    })),
  };
});

// why: organization comes from layout data, which is not mounted here
vi.mock("./use-current-organization", () => ({
  useCurrentOrganization: vi.fn(() => ({ type: "TEAM" })),
}));

// why: roles come from the layout loader, which is not mounted here
vi.mock("./use-organization-roles", () => ({
  useOrganizationRoles: vi.fn(),
}));

/** Titles of the visible top items, plus `Parent/Child` for visible children. */
function titles(items: NavItem[]): string[] {
  return items
    .filter((item) => !item.hidden)
    .flatMap((item) =>
      item.type === "parent"
        ? [
            item.title,
            ...item.children
              .filter((child) => !child.hidden)
              .map((child) => `${item.title}/${child.title}`),
          ]
        : [item.title]
    );
}

function sidebarFor(roles: OrganizationRoles[]): string[] {
  vi.mocked(useOrganizationRoles).mockReturnValue(roles);
  return titles(
    renderHook(() => useSidebarNavItems()).result.current.topMenuItems
  );
}

const ADMIN_VIEW = [
  "Asset management",
  "Home",
  "Assets",
  "Kits",
  "Categories",
  "Tags",
  "Locations",
  "Audits",
  "Bookings",
  "Bookings/View Bookings",
  "Bookings/Calendar",
  "Reminders",
  "Problem reports",
  "Reports",
  "Organization",
  "Team",
  "Team/Users",
  "Team/Pending invites",
  "Team/Non-registered members",
  "Workspace settings",
  "Workspace settings/General",
  "Workspace settings/Bookings",
  "Workspace settings/Custom fields",
  "Workspace settings/Asset models",
];

const RESTRICTED_VIEW = [
  "Asset management",
  "Assets",
  "Kits",
  "Audits",
  "Bookings",
  "Bookings/View Bookings",
  "Bookings/Calendar",
];

describe("useSidebarNavItems", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([[["OWNER"]], [["ADMIN"]]] as OrganizationRoles[][][])(
    "%s sees every admin area",
    (roles) => {
      expect(sidebarFor(roles)).toEqual(ADMIN_VIEW);
    }
  );

  it.each([[["SELF_SERVICE"]], [["BASE"]]] as OrganizationRoles[][][])(
    "%s sees assets, kits, audits and bookings only",
    (roles) => {
      expect(sidebarFor(roles)).toEqual(RESTRICTED_VIEW);
    }
  );

  it("a membership holding ADMIN beside SELF_SERVICE sees what ADMIN sees", () => {
    expect(sidebarFor(["SELF_SERVICE", "ADMIN"])).toEqual(ADMIN_VIEW);
  });

  it("MANAGER sees Problem reports right after Reminders", () => {
    const items = sidebarFor(["MANAGER"]);

    expect(items[items.indexOf("Reminders") + 1]).toBe("Problem reports");
  });

  it("a Personal workspace has no Problem reports entry", () => {
    vi.mocked(useCurrentOrganization).mockReturnValueOnce({
      type: "PERSONAL",
    } as ReturnType<typeof useCurrentOrganization>);

    const items = sidebarFor(["OWNER"]);

    expect(items).toContain("Reminders");
    expect(items).not.toContain("Problem reports");
  });
});

describe("useSidebarNavItems pending approval badge", () => {
  /** The "View Bookings" child's badge for a layout payload. */
  function viewBookingsBadge(pendingApprovalCount: number | undefined) {
    vi.mocked(useOrganizationRoles).mockReturnValue(["ADMIN"]);
    vi.mocked(useLoaderData).mockReturnValue({
      isAdmin: false,
      canUseBookings: true,
      subscription: null,
      unreadUpdatesCount: 0,
      pendingApprovalCount,
    });
    const bookings = renderHook(() =>
      useSidebarNavItems()
    ).result.current.topMenuItems.find((item) => item.title === "Bookings");
    if (bookings?.type !== "parent")
      throw new Error("Bookings has no children");
    return bookings.children.find((child) => child.title === "View Bookings")
      ?.badge;
  }

  it("counts the requests the layout loader found", () => {
    expect(viewBookingsBadge(3)).toEqual({ show: true, count: 3 });
  });

  it("shows nothing at zero or when the loader sends no count", () => {
    expect(viewBookingsBadge(0)?.show).toBe(false);
    expect(viewBookingsBadge(undefined)?.show).toBe(false);
  });
});
