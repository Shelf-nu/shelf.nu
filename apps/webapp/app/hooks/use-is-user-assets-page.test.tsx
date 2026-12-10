/**
 * Tests for {@link useUserAssetsPageHolderId}: which person a user Assets tab
 * lists the holdings of. The Quantity cell counts that person's units, so the
 * wrong id shows someone else's units, and no id shows the pool total.
 *
 * @see {@link file://./use-is-user-assets-page.ts}
 * @see {@link file://./../components/assets/assets-index/quantity-cell-text.ts}
 */
import { renderHook } from "@testing-library/react";
import { useMatches, useParams, useRouteLoaderData } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { useUserAssetsPageHolderId } from "./use-is-user-assets-page";

// why: the hook reads the matched route's handle, the URL params and the
// `_layout` loader's user, which need a data router; those three are the
// input under test.
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    useMatches: vi.fn(),
    useParams: vi.fn(),
    useRouteLoaderData: vi.fn(),
  };
});

/**
 * Puts the hook on a page: the deepest route's handle name, the `$userId` in
 * the URL when the route has one, and the signed-in user.
 */
function givenPage({
  routeName,
  urlUserId,
  signedInUserId,
}: {
  routeName: string;
  urlUserId?: string;
  signedInUserId: string;
}) {
  vi.mocked(useMatches).mockReturnValue([
    { handle: { name: routeName } },
  ] as unknown as ReturnType<typeof useMatches>);
  vi.mocked(useParams).mockReturnValue(urlUserId ? { userId: urlUserId } : {});
  vi.mocked(useRouteLoaderData).mockImplementation((routeId: string) =>
    routeId === "routes/_layout+/_layout"
      ? { user: { id: signedInUserId } }
      : undefined
  );
}

describe("useUserAssetsPageHolderId", () => {
  it("is the signed-in user on My account", () => {
    givenPage({ routeName: "me.assets", signedInUserId: "user-sam" });

    const { result } = renderHook(() => useUserAssetsPageHolderId());

    expect(result.current).toBe("user-sam");
  });

  it("is the team member in the URL on their profile, not the viewer", () => {
    givenPage({
      routeName: "$userId.assets",
      urlUserId: "user-alex",
      signedInUserId: "user-sam",
    });

    const { result } = renderHook(() => useUserAssetsPageHolderId());

    expect(result.current).toBe("user-alex");
  });

  it("is nobody on the asset index", () => {
    givenPage({ routeName: "assets.index", signedInUserId: "user-sam" });

    const { result } = renderHook(() => useUserAssetsPageHolderId());

    expect(result.current).toBeUndefined();
  });
});
