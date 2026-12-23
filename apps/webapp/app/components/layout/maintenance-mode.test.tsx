/**
 * The full-page blocking screens (maintenance, unsupported browser, the
 * welcome flow) show their near-white grid pattern in Light only.
 *
 * @see {@link file://./maintenance-mode.tsx}
 * @see {@link file://../../routes/_welcome+/_layout.tsx}
 */
import { render } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import WelcomeLayout from "~/routes/_welcome+/_layout";
import BlockInteractions from "./maintenance-mode";

// why: the welcome layout loads the Crisp chat widget, an external script
// the test does not need.
vi.mock("~/components/marketing/crisp", () => ({ useCrisp: () => {} }));

describe("background pattern behind the blocking screens", () => {
  it("is shown in Light only on the maintenance screen", () => {
    const { container } = render(
      <BlockInteractions title="Down" content="Back soon" icon="tool" />
    );
    expect(container.querySelector("img")).toHaveClass("only-light-theme");
    // Without the picture (dark mode, or before it loads) the page colour
    // fills the screen around the card.
    expect(container.firstElementChild).toHaveClass("bg-canvas");
  });

  it("is shown in Light only behind the welcome card", () => {
    const Stub = createRoutesStub([{ path: "/", Component: WelcomeLayout }]);
    const { container } = render(<Stub />);
    expect(
      container.querySelector('img[src="/static/images/bg-overlay1.png"]')
    ).toHaveClass("only-light-theme");
  });
});
