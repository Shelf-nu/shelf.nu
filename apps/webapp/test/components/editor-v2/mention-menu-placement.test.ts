/**
 * Tests where the mention menu opens: below the caret when its list fits,
 * above it near the bottom of the viewport, and never taller than the room.
 *
 * @see {@link file://../../../app/components/editor-v2/components/mention-menu.tsx}
 */
import { afterEach, describe, expect, it } from "vitest";
import { verticalPlacement } from "~/components/editor-v2/components/mention-menu";
import type { MentionState } from "~/components/editor-v2/types";

const originalHeight = window.innerHeight;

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

describe("verticalPlacement", () => {
  afterEach(() => {
    window.innerHeight = originalHeight;
  });

  it("opens below the caret when the list fits there", () => {
    window.innerHeight = 800;

    expect(verticalPlacement(stateAt(100))).toEqual({
      style: { top: "126px" },
      maxHeight: 256,
    });
  });

  it("opens above the caret near the bottom of the viewport", () => {
    window.innerHeight = 800;

    expect(verticalPlacement(stateAt(700))).toEqual({
      style: { bottom: "106px" },
      maxHeight: 256,
    });
  });

  it("keeps the list within the room on the roomier side", () => {
    window.innerHeight = 300;

    // 300 - 126 - 8 = 166 below, 100 - 6 - 8 = 86 above.
    expect(verticalPlacement(stateAt(100))).toEqual({
      style: { top: "126px" },
      maxHeight: 166,
    });
  });
});
