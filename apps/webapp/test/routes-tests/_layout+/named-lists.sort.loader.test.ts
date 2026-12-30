/**
 * The tags, categories and custom fields pages hand the URL's sort to their
 * service as it was written, and nothing when the URL names none: the default
 * of `getParamsValues` (newest first) is not the default of these lists.
 *
 * @see {@link file://../../../app/routes/_layout+/tags.tsx}
 * @see {@link file://../../../app/routes/_layout+/categories.tsx}
 * @see {@link file://../../../app/routes/_layout+/settings.custom-fields.index.tsx}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCategories } from "~/modules/category/service.server";
import { getFilteredAndPaginatedCustomFields } from "~/modules/custom-field/service.server";
import { getTags } from "~/modules/tag/service.server";
import { loader as categoriesLoader } from "~/routes/_layout+/categories";
import { loader as customFieldsLoader } from "~/routes/_layout+/settings.custom-fields.index";
import { loader as tagsLoader } from "~/routes/_layout+/tags";
import { requirePermission } from "~/utils/roles.server";
import { createLoaderArgs } from "@mocks/remix";

// @vitest-environment node

// why: permission resolution reads the membership from the database
vi.mock("~/utils/roles.server", () => ({ requirePermission: vi.fn() }));

// why: the list services read Prisma and have their own order tests; here they
// record the sort each page asks for
vi.mock("~/modules/tag/service.server", () => ({
  getTags: vi.fn(),
  assertTagDeleteConfirmed: vi.fn(),
  deleteTag: vi.fn(),
}));
vi.mock("~/modules/category/service.server", () => ({
  getCategories: vi.fn(),
  assertCategoryDeleteConfirmed: vi.fn(),
  deleteCategory: vi.fn(),
}));
vi.mock("~/modules/custom-field/service.server", () => ({
  getFilteredAndPaginatedCustomFields: vi.fn(),
  countActiveCustomFields: vi.fn().mockResolvedValue(0),
}));

// why: a database read that decides the count links, not the sort
vi.mock("~/modules/asset-index-settings/service.server", () => ({
  getAssetIndexModeForUser: vi.fn().mockResolvedValue("SIMPLE"),
}));

// why: the plan limit is a database read and the billing config loads Stripe;
// neither has a part in the sort
vi.mock("~/modules/tier/service.server", () => ({
  getOrganizationTierLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("~/utils/subscription.server", () => ({
  canCreateMoreCustomFields: vi.fn(() => true),
}));

const PAGES = [
  { path: "tags", loader: tagsLoader, service: vi.mocked(getTags) },
  {
    path: "categories",
    loader: categoriesLoader,
    service: vi.mocked(getCategories),
  },
  {
    path: "settings/custom-fields",
    loader: customFieldsLoader,
    service: vi.mocked(getFilteredAndPaginatedCustomFields),
  },
];

describe.each(PAGES)("/$path loader", ({ path, loader, service }) => {
  const load = (query: string) =>
    loader(
      createLoaderArgs({
        request: new Request(`http://localhost/${path}${query}`),
        context: {
          getSession: () => ({ userId: "user-1" }),
        } as unknown as Parameters<typeof loader>[0]["context"],
      })
    );

  beforeEach(() => {
    vi.mocked(requirePermission).mockResolvedValue({
      organizationId: "org-1",
      organizations: [],
      access: { policy: { ui: {} } },
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);
    service.mockReset();
    service.mockResolvedValue({
      tags: [],
      totalTags: 0,
      categories: [],
      totalCategories: 0,
      customFields: [],
      totalCustomFields: 0,
    } as never);
  });

  it("passes the sort of the URL together with its search", async () => {
    await load("?s=zone&orderBy=updatedAt&orderDirection=asc");

    expect(service).toHaveBeenCalledWith(
      expect.objectContaining({
        search: "zone",
        orderBy: "updatedAt",
        orderDirection: "asc",
      })
    );
  });

  it("asks for no sort when the URL names none", async () => {
    await load("");

    expect(service).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: null, orderDirection: null })
    );
  });
});
