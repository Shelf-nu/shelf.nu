/**
 * Tests that {@link AssetIndexPagination} leaves room for the sidebar.
 *
 * From 768px up the bar is fixed to the bottom of the window, so it has to
 * start where the sidebar ends.
 *
 * @see {@link file://./asset-index-pagination.tsx}
 */
import { render, screen } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AssetIndexPagination } from "./asset-index-pagination";

const sidebar = vi.hoisted(() => ({ state: "collapsed" }));

// why: the sidebar's own rules for its state are tested with the sidebar; the
// bar only needs each state in turn.
vi.mock("~/components/layout/sidebar/sidebar", () => ({
  useSidebar: () => sidebar,
}));

// why: page numbers come from the asset index loader, which is not under test.
vi.mock("~/components/list/pagination", () => ({
  Pagination: () => null,
}));

// why: the mode comes from the asset index loader.
vi.mock("~/hooks/use-asset-index-view-state", () => ({
  useAssetIndexViewState: () => ({ modeIsSimple: true, modeIsAdvanced: false }),
}));

// why: roles come from the layout loader; none are needed to place the bar.
vi.mock("~/hooks/use-organization-roles", () => ({
  useOrganizationRoles: () => [],
}));

/** Renders the bar at 768px and returns its outermost element. */
async function renderBar() {
  window.innerWidth = 768;
  const Stub = createRoutesStub([
    { path: "/", Component: AssetIndexPagination },
  ]);
  render(<Stub initialEntries={["/"]} />);

  const button = await screen.findByRole("button", { name: "Scroll to top" });
  return button.closest(".fixed");
}

describe("AssetIndexPagination next to the sidebar", () => {
  afterEach(() => {
    window.innerWidth = 1024;
  });

  it("starts beside the collapsed sidebar from 768px up", async () => {
    sidebar.state = "collapsed";

    expect(await renderBar()).toHaveClass("md:left-[48px]");
  });

  it("starts beside the open sidebar and wraps instead of cutting off its buttons", async () => {
    sidebar.state = "expanded";

    expect(await renderBar()).toHaveClass("md:left-[256px]", "md:flex-wrap");
  });
});
