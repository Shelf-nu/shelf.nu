/**
 * GET /api/mobile/categories: the companion's category picker shows the rows
 * in the order they arrive.
 *
 * @see {@link file://../../../app/routes/api+/mobile+/categories.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { findManyFake } from "@helpers/find-many-fake";
import { db } from "~/database/db.server";
import {
  requireMobileAuth,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { loader } from "~/routes/api+/mobile+/categories";
import { createLoaderArgs } from "@mocks/remix";

// @vitest-environment node

// why: `data()` outside a request context returns an internal wrapper; a real
// Response makes the body readable
vi.mock("react-router", async () => ({
  ...(await vi.importActual("react-router")),
  data: (body: unknown) => new Response(JSON.stringify(body)),
}));

// why: external auth; no Supabase in tests
vi.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vi.fn(),
  requireOrganizationAccess: vi.fn(),
}));

// why: no database in unit tests; an in-memory table answers the read
vi.mock("~/database/db.server", () => ({
  db: { category: { findMany: vi.fn() } },
}));

describe("GET /api/mobile/categories", () => {
  beforeEach(() => {
    vi.mocked(requireMobileAuth).mockResolvedValue({
      user: { id: "user-1" },
    } as Awaited<ReturnType<typeof requireMobileAuth>>);
    vi.mocked(requireOrganizationAccess).mockResolvedValue("org-1");
  });

  it("lists the organization's categories A to Z with their asset count", async () => {
    vi.mocked(db.category.findMany).mockImplementation(
      findManyFake(
        ["ZZ Zone 10", "ZZ Filter", "zz easel", "ZZ Étagère", "ZZ Zone 2"].map(
          (name, index) => ({
            id: `cat-${index}`,
            name,
            color: "#fff",
            organizationId: "org-1",
            _count: { assets: index },
          })
        )
      ) as never
    );

    const response = (await loader(
      createLoaderArgs({
        request: new Request("http://localhost/api/mobile/categories"),
      })
    )) as unknown as Response;

    expect((await response.json()).categories).toEqual([
      { id: "cat-2", name: "zz easel", color: "#fff", assetCount: 2 },
      { id: "cat-3", name: "ZZ Étagère", color: "#fff", assetCount: 3 },
      { id: "cat-1", name: "ZZ Filter", color: "#fff", assetCount: 1 },
      { id: "cat-4", name: "ZZ Zone 2", color: "#fff", assetCount: 4 },
      { id: "cat-0", name: "ZZ Zone 10", color: "#fff", assetCount: 0 },
    ]);
  });
});
