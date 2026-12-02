/**
 * Tests for {@link ProblemReportStatusButton} and the request state it
 * submits through, {@link useProblemReportStatusRequest}.
 *
 * The button offers the one change the report's state allows, sends the form
 * the action parses and shows a refusal next to itself. The request state
 * reports each answer to the report's owner once, and reloads the page data
 * after a refusal.
 *
 * @see {@link file://./status-button.tsx}
 * @see {@link file://./status-request.ts}
 */
import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ProblemReportStatusFormSchema } from "./status";
import { ProblemReportStatusButton } from "./status-button";
import { useProblemReportStatusRequest } from "./status-request";

type FetcherState = {
  state: "idle" | "submitting" | "loading";
  data: { changed?: boolean; error?: { message?: string } | null } | undefined;
};

let fetcherState: FetcherState = { state: "idle", data: undefined };
const submitted = vi.fn();
/** The router's "reload this page's data", recorded per call. */
const revalidate = vi.fn();

// why: the button submits through a fetcher; each test sets what it holds
// and re-renders to move it through its states without a data router
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    useFetcher: () => ({
      ...fetcherState,
      Form: ({
        children,
        onSubmit,
        action,
        ...rest
      }: {
        children: ReactNode;
        onSubmit?: () => void;
        action?: string;
        [key: string]: unknown;
      }) => (
        <form
          {...rest}
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit?.();
            submitted(
              action,
              Object.fromEntries(new FormData(event.currentTarget))
            );
          }}
        >
          {children}
        </form>
      ),
    }),
    useNavigation: () => ({ state: "idle" }),
    useRevalidator: () => ({ revalidate, state: "idle" }),
  };
});

const onChanged = vi.fn();
const onRefused = vi.fn();

/** A report's owner: it keeps the request state and hears the answer. */
function Owner({ resolved }: { resolved: boolean }) {
  const request = useProblemReportStatusRequest({ onChanged, onRefused });
  return (
    <ProblemReportStatusButton
      reportId="report-1"
      resolved={resolved}
      reportLabel="ZZ Camera"
      request={request}
    />
  );
}

function button(resolved = false) {
  return <Owner resolved={resolved} />;
}

beforeEach(() => {
  vi.clearAllMocks();
  fetcherState = { state: "idle", data: undefined };
});

describe("ProblemReportStatusButton", () => {
  it("offers Mark resolved on an open report and sends what the action parses", () => {
    render(button());

    fireEvent.click(
      screen.getByRole("button", {
        name: "Mark resolved: report on ZZ Camera",
      })
    );

    const [action, fields] = submitted.mock.calls[0];
    // The list is an index route: its action only answers with `?index`.
    expect(action).toBe("/problem-reports?index");
    expect(ProblemReportStatusFormSchema.parse(fields)).toEqual({
      reportId: "report-1",
      intent: "resolve",
    });
  });

  it("offers Reopen on a resolved report", () => {
    render(button(true));

    fireEvent.click(
      screen.getByRole("button", { name: "Reopen: report on ZZ Camera" })
    );

    expect(submitted.mock.calls[0][1]).toMatchObject({ intent: "reopen" });
  });

  it("cannot be pressed again while the request is on its way", () => {
    fetcherState = { state: "submitting", data: undefined };

    render(button());

    expect(screen.getByRole("button")).toBeDisabled();
  });

  it("reports an accepted change once, as soon as the server has answered", () => {
    const { rerender } = render(button());
    fireEvent.click(screen.getByRole("button"));

    // Answered, list still reloading: the row is about to go.
    fetcherState = { state: "loading", data: { changed: true, error: null } };
    rerender(button());
    rerender(button());
    fetcherState = { ...fetcherState, state: "idle" };
    rerender(button(true));

    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledWith("Report marked resolved.");
  });

  it("says when a colleague got there first", () => {
    const { rerender } = render(button());
    fireEvent.click(screen.getByRole("button"));

    fetcherState = { state: "loading", data: { changed: false, error: null } };
    rerender(button());

    expect(onChanged).toHaveBeenCalledWith("This report was already resolved.");
  });

  it("shows the server's refusal next to the button and reports no change", () => {
    const { rerender } = render(button());
    fireEvent.click(screen.getByRole("button"));

    fetcherState = {
      state: "idle",
      data: { error: { message: "This problem report no longer exists." } },
    };
    rerender(button());

    // Not an alert of its own: the owner's status line announces the refusal.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button")).toHaveAccessibleDescription(
      "This problem report no longer exists."
    );
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("reloads the page data after a refusal, once per answer", () => {
    // The report was deleted elsewhere: the row is stale, and the router
    // does not reload after a refused request on its own.
    const { rerender } = render(button());
    fireEvent.click(screen.getByRole("button"));

    fetcherState = {
      state: "idle",
      data: { error: { message: "This problem report no longer exists." } },
    };
    rerender(button());
    rerender(button());

    expect(revalidate).toHaveBeenCalledTimes(1);
    // The owner gets the sentence too: the reload can remove this button.
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(onRefused).toHaveBeenCalledWith(
      "This problem report no longer exists."
    );
  });

  it("leaves the reload to the router after an accepted change", () => {
    const { rerender } = render(button());
    fireEvent.click(screen.getByRole("button"));

    fetcherState = { state: "loading", data: { changed: true, error: null } };
    rerender(button());

    expect(revalidate).not.toHaveBeenCalled();
  });

  it("reports the answer even when the button that asked has left the screen", () => {
    // The owner outlives its buttons: the dialog can be closed, or the
    // layout can swap the button out, before the server answers.
    function OwnerWithOptionalButton({ showButton }: { showButton: boolean }) {
      const request = useProblemReportStatusRequest({ onChanged, onRefused });
      return showButton ? (
        <ProblemReportStatusButton
          reportId="report-1"
          resolved={false}
          reportLabel="ZZ Camera"
          request={request}
        />
      ) : null;
    }
    const { rerender } = render(<OwnerWithOptionalButton showButton />);
    fireEvent.click(screen.getByRole("button"));

    fetcherState = { state: "submitting", data: undefined };
    rerender(<OwnerWithOptionalButton showButton={false} />);
    fetcherState = { state: "loading", data: { changed: true, error: null } };
    rerender(<OwnerWithOptionalButton showButton={false} />);

    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledWith("Report marked resolved.");
  });

  it("always says something when a refusal carries no text", () => {
    fetcherState = { state: "idle", data: { error: {} } };

    render(button());

    expect(
      screen.getByText("The report could not be updated. Try again.")
    ).toBeInTheDocument();
  });
});
