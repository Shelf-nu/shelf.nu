/**
 * Tests that {@link BaseDrawer} leaves room for the sidebar.
 *
 * The drawer is fixed to the window, so it has to start where the sidebar
 * ends. The sidebar shows from 768px up, and below 1280px it starts collapsed
 * whatever the saved preference says, so these tests run the drawer inside the
 * real `SidebarProvider` at the widths where the two can disagree.
 *
 * @see {@link file://./base-drawer.tsx}
 * @see {@link file://./../../layout/sidebar/sidebar.tsx}
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SidebarProvider,
  SidebarTrigger,
} from "~/components/layout/sidebar/sidebar";

import BaseDrawer from "./base-drawer";

// why: the real hook watches the live scanner's `data-mode` node, which does
// not exist here.
vi.mock("~/components/scanner/code-scanner", () => ({
  useGlobalModeViaObserver: () => "camera",
}));

/** Left offset that clears the collapsed sidebar, from 768px up. */
const BESIDE_COLLAPSED = "md:left-[68px]";
/** Left offset that clears the expanded sidebar, from 768px up. */
const BESIDE_EXPANDED = "md:left-[278px]";

/**
 * Renders the drawer next to the sidebar toggle.
 *
 * @param viewportWidth - Window width the sidebar decides its state from
 * @param savedOpen - The saved preference: sidebar expanded or collapsed
 */
function renderDrawer(viewportWidth: number, savedOpen: boolean) {
  window.innerWidth = viewportWidth;
  window.dispatchEvent(new Event("resize"));

  const Stub = createRoutesStub([
    {
      id: "routes/_layout+/_layout",
      path: "/",
      loader: () => ({ minimizedSidebar: !savedOpen }),
      Component: () => (
        <SidebarProvider defaultOpen={savedOpen}>
          <SidebarTrigger />
          <BaseDrawer hasItems title="Scanned items">
            <span>item</span>
          </BaseDrawer>
        </SidebarProvider>
      ),
    },
    { path: "/api/user/prefs/minimized-sidebar", action: () => null },
  ]);
  render(<Stub initialEntries={["/"]} />);
}

/** The drawer's outermost element, the one fixed to the window. */
async function findDrawer() {
  const title = await screen.findByText("Scanned items");
  return title.closest(".fixed");
}

describe("BaseDrawer next to the sidebar", () => {
  afterEach(() => {
    window.innerWidth = 1024;
  });

  it.each([768, 1023, 1024, 1279])(
    "sits beside the collapsed sidebar at %ipx, whatever the saved preference",
    async (width) => {
      renderDrawer(width, true);

      const drawer = await findDrawer();
      await waitFor(() => expect(drawer).toHaveClass(BESIDE_COLLAPSED));
      expect(drawer).not.toHaveClass(BESIDE_EXPANDED);
    }
  );

  it("makes room when the sidebar is opened at a width that never saves it", async () => {
    renderDrawer(994, false);
    const drawer = await findDrawer();
    await waitFor(() => expect(drawer).toHaveClass(BESIDE_COLLAPSED));

    fireEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));

    expect(drawer).toHaveClass(BESIDE_EXPANDED);
    expect(drawer).not.toHaveClass(BESIDE_COLLAPSED);
  });

  it("follows the saved preference on a wide window", async () => {
    renderDrawer(1280, true);

    expect(await findDrawer()).toHaveClass(BESIDE_EXPANDED);
  });
});
