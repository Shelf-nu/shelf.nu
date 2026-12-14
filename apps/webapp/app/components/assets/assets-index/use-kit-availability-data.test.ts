/**
 * Kit availability-calendar data hook tests.
 *
 * The calendar's kit rows hand `extendedProps` to `KitStatusBadge`, and
 * FullCalendar types those props loosely, so the compiler cannot see the
 * badge's out-of-service list go missing. This pins the projection.
 *
 * @see {@link file://./use-kit-availability-data.ts}
 */
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useKitAvailabilityData } from "./use-kit-availability-data";

// why: useOrganizationRoles reads the `_layout` route loader, which a hook
// test does not mount
vi.mock("~/hooks/use-organization-roles", () => ({
  useOrganizationRoles: () => ["ADMIN"],
}));

// why: useCurrentOrganization reads the `_layout` route loader too; the
// custody-view helper below is stubbed, so a plain object is enough
vi.mock("~/hooks/use-current-organization", () => ({
  useCurrentOrganization: () => ({ id: "org-1" }),
}));

// why: useHints reads client hints from the root loader; pin the zone
vi.mock("~/utils/client-hints", () => ({
  useHints: () => ({ timeZone: "UTC" }),
}));

// why: custody visibility only changes event titles, which this test ignores
vi.mock(
  "~/utils/permissions/custody-and-bookings-permissions.validator.client",
  () => ({ userHasCustodyViewPermission: () => false })
);

type Items = Parameters<typeof useKitAvailabilityData>[0];

/** One member asset as the kits index selects it. */
function member(overrides: {
  id: string;
  title: string;
  outOfServiceAt?: string | null;
  archivedAt?: string | null;
}) {
  return {
    asset: {
      availableToBook: true,
      status: "AVAILABLE",
      outOfServiceAt: null,
      archivedAt: null,
      ...overrides,
    },
  };
}

describe("useKitAvailabilityData", () => {
  it("names the kit's out-of-service members for the row's badge, archived ones left out", () => {
    const items = [
      {
        id: "kit-1",
        name: "Camera kit",
        status: "AVAILABLE",
        assetKits: [
          member({ id: "a-1", title: "Body" }),
          member({
            id: "a-2",
            title: "Lens",
            outOfServiceAt: "2026-12-01T09:30:00.000Z",
          }),
          member({
            id: "a-3",
            title: "Old flash",
            outOfServiceAt: "2026-11-01T09:30:00.000Z",
            archivedAt: "2026-11-02T09:30:00.000Z",
          }),
        ],
      },
    ] as unknown as Items;

    const { result } = renderHook(() => useKitAvailabilityData(items));

    expect(
      result.current.resources[0].extendedProps.outOfServiceMembers
    ).toEqual([{ id: "a-2", title: "Lens" }]);
  });
});
