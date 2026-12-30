/**
 * Tests where the mention menu opens: below the caret when its list fits,
 * above it near the bottom of the visible area, and never taller than the
 * room, also with a phone's on-screen keyboard over the window.
 *
 * @see {@link file://../../../app/components/editor-v2/components/mention-menu.tsx}
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verticalPlacement } from "~/components/editor-v2/components/mention-menu";
import type { MentionState } from "~/components/editor-v2/types";

/** An open menu whose caret line spans `caretTop` to `caretTop + 20`. */
function stateAt(caretTop: number): MentionState {
  return {
    active: true,
    query: "",
    from: 0,
    to: 0,
    left: 0,
    top: caretTop + 26,
    caretTop,
  };
}

/**
 * Sets the window's height and its visible part.
 *
 * why: happy-dom does no layout and has no on-screen keyboard. The numbers in
 * the keyboard tests are the ones an iPhone's Safari reported.
 */
function stubWindow(
  innerHeight: number,
  viewport?: { height: number; offsetTop: number; pageTop: number },
  scrollY = 0
) {
  vi.stubGlobal("innerHeight", innerHeight);
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("scrollY", scrollY);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  ["without visualViewport", false],
  ["with nothing covering the window", true],
])("verticalPlacement %s", (_name, hasViewport) => {
  const stub = (height: number) =>
    stubWindow(
      height,
      hasViewport ? { height, offsetTop: 0, pageTop: 500 } : undefined,
      500
    );

  it("opens below the caret when the list fits there", () => {
    stub(800);

    expect(verticalPlacement(stateAt(100))).toEqual({
      style: { top: "126px" },
      maxHeight: 256,
    });
  });

  it("opens above the caret near the bottom of the window", () => {
    stub(800);

    expect(verticalPlacement(stateAt(700))).toEqual({
      style: { top: "694px", transform: "translateY(-100%)" },
      maxHeight: 256,
    });
  });

  it("keeps the list within the room on the roomier side", () => {
    stub(300);

    // 300 - 126 - 8 = 166 below, 100 - 6 - 8 = 86 above.
    expect(verticalPlacement(stateAt(100))).toEqual({
      style: { top: "126px" },
      maxHeight: 166,
    });
  });
});

describe("verticalPlacement with an on-screen keyboard", () => {
  it("opens above a caret that is low in the visible area", () => {
    stubWindow(746, { height: 397, offsetTop: 0, pageTop: 0 });

    // 397 - 366 - 8 = 23 below, 340 - 6 - 8 = 326 above.
    expect(verticalPlacement(stateAt(340))).toEqual({
      style: { top: "334px", transform: "translateY(-100%)" },
      maxHeight: 256,
    });
  });

  describe("after Safari scrolled the page under it", () => {
    beforeEach(() => {
      stubWindow(746, { height: 397, offsetTop: 289, pageTop: 289 }, 289);
    });

    it("moves a menu below the caret down by the scrolled distance", () => {
      // 126 + 289; the visible area ends at 289 + 397, so 263 fits.
      expect(verticalPlacement(stateAt(100))).toEqual({
        style: { top: "415px" },
        maxHeight: 256,
      });
    });

    it("moves a menu above the caret down by the scrolled distance", () => {
      expect(verticalPlacement(stateAt(340))).toEqual({
        style: { top: "623px", transform: "translateY(-100%)" },
        maxHeight: 256,
      });
    });

    it("stays in the visible area when the caret is below it", () => {
      // The visible area ends at 686.
      expect(verticalPlacement(stateAt(600))).toEqual({
        style: { top: "678px", transform: "translateY(-100%)" },
        maxHeight: 256,
      });
    });

    it("stays in the visible area when the caret is above it", () => {
      expect(verticalPlacement(stateAt(-200))).toEqual({
        style: { top: "297px" },
        maxHeight: 256,
      });
    });
  });

  it("does not shift where measuring and placing start at the same point", () => {
    // A zoomed-in browser that measures from the layout viewport: the visible
    // area starts 100 down, and the page is not scrolled.
    stubWindow(800, { height: 400, offsetTop: 100, pageTop: 100 });

    expect(verticalPlacement(stateAt(150))).toEqual({
      style: { top: "176px" },
      maxHeight: 256,
    });
  });

  it("keeps a scrollable list inside the strip a turned phone leaves", () => {
    stubWindow(420, { height: 96, offsetTop: 303, pageTop: 456 }, 456);

    // The strip runs from 303 to 399; the caret's line starts at 72 in it.
    expect(verticalPlacement(stateAt(72))).toEqual({
      style: { top: "369px", transform: "translateY(-100%)" },
      maxHeight: 58,
    });
  });

  it("keeps one option in a strip with no room beside the caret", () => {
    stubWindow(420, { height: 60, offsetTop: 303, pageTop: 456 }, 456);

    // The strip runs from 303 to 363: the option takes 319 to 355.
    expect(verticalPlacement(stateAt(20))).toEqual({
      style: { top: "319px" },
      maxHeight: 36,
    });
  });
});
