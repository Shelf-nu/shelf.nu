/**
 * Location Manage assets and Manage kits actions: where a save sends the user.
 *
 * Each picker can save and hand over to the other one, by posting a
 * `redirectTo` field with the other picker's path. That field arrives with the
 * request, so the actions may follow it only to a destination inside the app.
 * Anything else lands on the location's own list page.
 *
 * @see {@link file://./../../../app/routes/_layout+/locations.$locationId.assets.manage-assets.tsx}
 * @see {@link file://./../../../app/routes/_layout+/locations.$locationId.kits.manage-kits.tsx}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { action as assetsAction } from "~/routes/_layout+/locations.$locationId.assets.manage-assets";
import { action as kitsAction } from "~/routes/_layout+/locations.$locationId.kits.manage-kits";

// why: importing the routes reaches the Prisma client through their loader and
// service imports; only the redirect choice is under test.
vi.mock("~/database/db.server", () => ({ db: {} }));
// why: the saves write to the database; the redirect is decided after them.
vi.mock("~/modules/location/service.server", () => ({
  getLocation: vi.fn(),
  updateLocationAssets: vi.fn(),
  updateLocationKits: vi.fn(),
}));
// why: the permission resolver reads the session and the database.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

import { requirePermission } from "~/utils/roles.server";

type Action = typeof assetsAction | typeof kitsAction;

/**
 * Posts a save with the given `redirectTo` and returns the `Location` header.
 *
 * why: happy-dom drops empty FormData fields on the Request round-trip, so the
 * body is built as URLSearchParams.
 */
async function savedDestination(
  action: Action,
  path: string,
  redirectTo?: string
) {
  const body = new URLSearchParams(redirectTo ? { redirectTo } : {});
  const request = new Request(`http://localhost${path}`, {
    method: "POST",
    body,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });

  const response = await action({
    request,
    params: { locationId: "location-1" },
    context: { getSession: () => ({ userId: "user-1" }) },
  } as unknown as Parameters<Action>[0]);

  expect(response).toBeInstanceOf(Response);
  expect((response as Response).status).toBe(302);
  return (response as Response).headers.get("location");
}

const PICKERS = [
  {
    name: "Manage assets",
    action: assetsAction,
    path: "/locations/location-1/assets/manage-assets",
    listPage: "/locations/location-1/assets",
    otherPicker: "/locations/location-1/kits/manage-kits",
  },
  {
    name: "Manage kits",
    action: kitsAction,
    path: "/locations/location-1/kits/manage-kits",
    listPage: "/locations/location-1/kits",
    otherPicker: "/locations/location-1/assets/manage-assets",
  },
];

describe.each(PICKERS)(
  "location $name: redirect after a save",
  ({ action, path, listPage, otherPicker }) => {
    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(requirePermission).mockResolvedValue({
        organizationId: "org-1",
      } as never);
    });

    it("goes to the location's list page when no destination is posted", async () => {
      expect(await savedDestination(action, path)).toBe(listPage);
    });

    it("follows a posted path inside the app", async () => {
      expect(await savedDestination(action, path, otherPicker)).toBe(
        otherPicker
      );
    });

    it.each([
      "https://evil.example/login",
      "//evil.example/login",
      "/\\evil.example/login",
    ])("falls back to the list page for %s", async (redirectTo) => {
      expect(await savedDestination(action, path, redirectTo)).toBe(listPage);
    });
  }
);
