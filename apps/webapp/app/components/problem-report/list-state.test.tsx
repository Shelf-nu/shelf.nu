/**
 * Tests for {@link useProblemReportsListState}: the rules listed at the top
 * of `list-state.ts`, one group per rule.
 *
 * @see {@link file://./list-state.ts}
 */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useProblemReportsListState } from "./list-state";

const ROWS = ["report-a", "report-b", "report-c"];

function listState(scope = "?status=all", rowIds: string[] = ROWS) {
  return renderHook((props) => useProblemReportsListState(props), {
    initialProps: { scope, rowIds },
  });
}

describe("rule 1: at most one report dialog is open", () => {
  it("starts with none", () => {
    expect(listState().result.current.openReportId).toBeNull();
  });

  it("opening one replaces any other", () => {
    const { result } = listState();

    act(() => result.current.openDialog("report-a"));
    act(() => result.current.openDialog("report-b"));

    expect(result.current.openReportId).toBe("report-b");
  });

  it("closes on request", () => {
    const { result } = listState();
    act(() => result.current.openDialog("report-a"));

    act(() => result.current.closeDialog());

    expect(result.current.openReportId).toBeNull();
  });
});

describe("rule 2: every answer closes the open dialog and is said in the line", () => {
  it("closes the dialog of the report that was answered", () => {
    const { result } = listState();
    act(() => result.current.openDialog("report-a"));

    act(() => result.current.answer("Report marked resolved.", "done"));

    expect(result.current.openReportId).toBeNull();
    expect(result.current.message).toBe("Report marked resolved.");
    expect(result.current.tone).toBe("done");
  });

  it("closes another report's dialog too", () => {
    // Report A was acted on from its row; B's dialog was opened before the
    // answer came.
    const { result } = listState();
    act(() => result.current.openDialog("report-b"));

    act(() => result.current.answer("Report marked resolved.", "done"));

    expect(result.current.openReportId).toBeNull();
  });

  it("shows a refusal as an error", () => {
    const { result } = listState();
    act(() => result.current.openDialog("report-a"));

    act(() =>
      result.current.answer("This problem report no longer exists.", "refused")
    );

    expect(result.current.openReportId).toBeNull();
    expect(result.current.message).toBe(
      "This problem report no longer exists."
    );
    expect(result.current.tone).toBe("refused");
  });

  it("says the answer when no dialog is open", () => {
    const { result } = listState();

    act(() => result.current.answer("Report reopened.", "done"));

    expect(result.current.message).toBe("Report reopened.");
  });
});

describe("rule 3: where focus goes when the dialog closes", () => {
  it("goes back to the opener on an ordinary close", () => {
    const { result } = listState();
    act(() => result.current.openDialog("report-a"));

    act(() => result.current.closeDialog());

    expect(result.current.returnsFocusOnClose()).toBe(true);
  });

  it("stays on the line when an answer closed it", () => {
    const { result } = listState();
    act(() => result.current.openDialog("report-a"));

    act(() => result.current.answer("Report marked resolved.", "done"));

    expect(result.current.returnsFocusOnClose()).toBe(false);
  });

  it("goes back to the opener again for the next dialog", () => {
    const { result } = listState();
    act(() => result.current.answer("Report marked resolved.", "done"));

    act(() => result.current.openDialog("report-b"));
    act(() => result.current.closeDialog());

    expect(result.current.returnsFocusOnClose()).toBe(true);
  });
});

describe("rule 4: a dialog and a line end with their view", () => {
  it("closes the dialog and clears the line when the view changes", () => {
    const { result, rerender } = listState();
    act(() => result.current.answer("Report marked resolved.", "done"));
    act(() => result.current.openDialog("report-a"));

    rerender({ scope: "?status=all&page=2", rowIds: ROWS });

    expect(result.current.openReportId).toBeNull();
    expect(result.current.message).toBeNull();
  });

  it("brings neither back when the member returns to the view", () => {
    const { result, rerender } = listState();
    act(() => result.current.answer("Report marked resolved.", "done"));
    act(() => result.current.openDialog("report-a"));

    rerender({ scope: "?status=all&page=2", rowIds: ROWS });
    rerender({ scope: "?status=all", rowIds: ROWS });

    expect(result.current.openReportId).toBeNull();
    expect(result.current.message).toBeNull();
  });
});

describe("rule 5: a dialog ends with its row", () => {
  it("closes when its report is no longer listed", () => {
    const { result, rerender } = listState();
    act(() => result.current.openDialog("report-a"));

    rerender({ scope: "?status=all", rowIds: ["report-b", "report-c"] });

    expect(result.current.openReportId).toBeNull();
  });

  it("does not open by itself when the report is listed again", () => {
    const { result, rerender } = listState();
    act(() => result.current.openDialog("report-a"));

    rerender({ scope: "?status=all", rowIds: ["report-b", "report-c"] });
    rerender({ scope: "?status=all", rowIds: ROWS });

    expect(result.current.openReportId).toBeNull();
  });

  it("leaves another report's dialog open when a different row leaves", () => {
    const { result, rerender } = listState();
    act(() => result.current.openDialog("report-b"));

    rerender({ scope: "?status=all", rowIds: ["report-b", "report-c"] });

    expect(result.current.openReportId).toBe("report-b");
  });
});
