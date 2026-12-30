/**
 * Bookings index loader: the tags the new-booking form and the tag filter
 * offer arrive A to Z.
 *
 * @see {@link file://../../../app/routes/_layout+/bookings._index.tsx}
 */
import { expect, it, vi } from "vitest";
import { permissionContext } from "@helpers/role-access";
import { db } from "~/database/db.server";
import { loader } from "~/routes/_layout+/bookings._index";
import { requirePermission } from "~/utils/roles.server";
import { createLoaderArgs } from "@mocks/remix";

// @vitest-environment node

// why: no database in unit tests; the bookings list is empty and each test
// sets the tags
vi.mock("~/database/db.server", () => ({
  db: {
    booking: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    tag: { findMany: vi.fn() },
  },
}));

// why: permission resolution reads the membership from the database
vi.mock("~/utils/roles.server", () => ({ requirePermission: vi.fn() }));

// why: the custodian options are database reads with no part in the tags
vi.mock("~/modules/team-member/service.server", () => ({
  getTeamMemberForCustodianFilter: vi
    .fn()
    .mockResolvedValue({ teamMembers: [], totalTeamMembers: 0 }),
  getTeamMemberForForm: vi.fn().mockResolvedValue({ teamMembers: [] }),
  getTeamMembersForNotify: vi.fn().mockResolvedValue({}),
}));

it("offers the booking tags A to Z", async () => {
  vi.mocked(requirePermission).mockResolvedValue({
    ...(permissionContext({ roles: ["ADMIN"] }) as object),
    currentOrganization: { id: "org-1", type: "TEAM" },
  } as unknown as Awaited<ReturnType<typeof requirePermission>>);
  vi.mocked(db.tag.findMany).mockResolvedValue([
    { id: "1", name: "ZZ Zone 10" },
    { id: "2", name: "ZZ Zone 2" },
    { id: "3", name: "zz easel" },
  ] as never);

  const result = (await loader(
    createLoaderArgs({
      request: new Request("http://localhost:3000/bookings"),
      context: {
        getSession: () => ({ userId: "user-1" }),
      } as unknown as Parameters<typeof loader>[0]["context"],
    })
  )) as unknown as { data: { tags: unknown } };

  expect(result.data.tags).toEqual([
    { id: "3", name: "zz easel" },
    { id: "2", name: "ZZ Zone 2" },
    { id: "1", name: "ZZ Zone 10" },
  ]);
});
