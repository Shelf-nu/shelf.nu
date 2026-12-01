/**
 * Tests for {@link useProblemReportStatusRegion}.
 *
 * An announcement belongs to the view it was made in and ends with it.
 *
 * @see {@link file://./status-region.tsx}
 */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useProblemReportStatusRegion } from "./status-region";

function region(initialScope: string) {
  return renderHook(({ scope }) => useProblemReportStatusRegion(scope), {
    initialProps: { scope: initialScope },
  });
}

describe("useProblemReportStatusRegion", () => {
  it("shows what was announced in the current view", () => {
    const { result } = region("A");

    act(() => result.current.announce("Report marked resolved."));

    expect(result.current.message).toBe("Report marked resolved.");
  });

  it("shows nothing in another view", () => {
    const { result, rerender } = region("A");
    act(() => result.current.announce("Report marked resolved."));

    rerender({ scope: "B" });

    expect(result.current.message).toBeNull();
  });

  it("does not bring the line back when the member returns to the view", () => {
    const { result, rerender } = region("A");
    act(() => result.current.announce("Report marked resolved."));

    rerender({ scope: "B" });
    rerender({ scope: "A" });

    expect(result.current.message).toBeNull();
  });

  it("announces again in a view it was cleared in", () => {
    const { result, rerender } = region("A");
    act(() => result.current.announce("Report marked resolved."));
    rerender({ scope: "B" });
    rerender({ scope: "A" });

    act(() => result.current.announce("Report reopened."));

    expect(result.current.message).toBe("Report reopened.");
  });

  it("marks a refusal so it is shown as an error", () => {
    const { result } = region("A");

    act(() =>
      result.current.announce(
        "This problem report no longer exists.",
        "refused"
      )
    );

    expect(result.current.tone).toBe("refused");
    expect(result.current.message).toBe(
      "This problem report no longer exists."
    );
  });
});
