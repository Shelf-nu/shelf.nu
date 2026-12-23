/**
 * Tests for {@link TakeOutOfServiceDialog} and {@link PutBackInServiceDialog}.
 *
 * Taking out: the reason is checked with the action's own schema before
 * anything is sent, the form posts the intent with the reason and date, the
 * server's field errors and refusals show in the dialog, and the sentence
 * about bookings holding the asset follows the impact route (hidden for zero,
 * with loading and failure states). Putting back: a refusal shows in the
 * server's words. Neither dialog acts on an answer an earlier opening got.
 *
 * @see {@link file://./take-out-of-service-dialog.tsx}
 * @see {@link file://./put-back-in-service-dialog.tsx}
 */
import type React from "react";
import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PutBackInServiceDialog } from "./put-back-in-service-dialog";
import {
  bookingsHoldingAssetSentence,
  TakeOutOfServiceDialog,
} from "./take-out-of-service-dialog";

type FetcherState = {
  state: "idle" | "submitting" | "loading";
  data: unknown;
};

let mockFetcherState: FetcherState = { state: "idle", data: undefined };
/** Every form the dialogs let through, as the fields it would post. */
const mockSubmit = vi.fn();

// why: the dialogs read a keyed fetcher; each test sets what it holds and
// re-renders to move it through submitting and idle without a data router
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  // One component for every render, as `fetcher.Form` is: a new one per
  // render would remount the form and drop what was typed.
  const Form = ({
    children,
    onSubmit,
    ...rest
  }: {
    children: ReactNode;
    onSubmit?: (e: React.FormEvent<HTMLFormElement>) => void;
    [key: string]: unknown;
  }) => (
    <form
      {...rest}
      onSubmit={(e) => {
        onSubmit?.(e);
        if (!e.defaultPrevented) {
          mockSubmit(Object.fromEntries(new FormData(e.currentTarget)));
        }
        e.preventDefault();
      }}
    >
      {children}
    </form>
  );
  return {
    ...actual,
    useFetcher: () => ({ ...mockFetcherState, Form }),
    useNavigation: () => ({ state: "idle" }),
  };
});

// why: useDisabled reads the router's navigation state; the buttons' own
// state is not under test here
vi.mock("~/hooks/use-disabled", () => ({ useDisabled: () => false }));

/** What the mocked impact query answers. */
let impact: { isLoading: boolean; error?: string; data?: unknown } = {
  isLoading: false,
};

// why: the impact route is the network boundary; each test sets its answer
vi.mock("~/hooks/use-api-query", () => ({
  default: () => ({ ...impact, refetch: vi.fn() }),
}));

// why: the real picker formats through the root loader's date prefs, which
// are not mounted; a plain field posting the wire string keeps the form
// readable
vi.mock("~/components/shared/date-time-picker", () => ({
  DateTimePicker: ({
    name,
    label,
    error,
  }: {
    name: string;
    label?: string;
    error?: string;
  }) => (
    <div>
      <input name={name} aria-label={label} />
      {error ? <p>{error}</p> : null}
    </div>
  ),
}));

// why: Radix AlertDialog portals out of the test root and manages `open`
// itself; a plain `open ? children : null` shell lets the controlled prop
// drive visibility, as it does in the page
vi.mock("~/components/shared/modal", () => {
  const Pass = ({ children }: { children: ReactNode }) => <>{children}</>;
  return {
    AlertDialog: ({
      open,
      children,
    }: {
      open?: boolean;
      children: ReactNode;
    }) => <>{open ? children : null}</>,
    AlertDialogContent: ({ children }: { children: ReactNode }) => (
      <div role="alertdialog">{children}</div>
    ),
    AlertDialogHeader: Pass,
    AlertDialogTitle: ({ children }: { children: ReactNode }) => (
      <h2>{children}</h2>
    ),
    AlertDialogDescription: ({ children }: { children: ReactNode }) => (
      <div>{children}</div>
    ),
    AlertDialogFooter: Pass,
    AlertDialogCancel: Pass,
  };
});

const onOpenChange = vi.fn();

function takeOutDialog() {
  return (
    <TakeOutOfServiceDialog
      assetId="asset-1"
      assetTitle="ZZ Camera"
      open
      onOpenChange={onOpenChange}
    />
  );
}

function typeReason(text: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "Reason" }), {
    target: { value: text },
  });
}

function submitTakeOut() {
  fireEvent.click(screen.getByRole("button", { name: "Take out of service" }));
}

/** Moves the mocked fetcher through a submission to `data`. */
function answer(rerender: (ui: React.ReactElement) => void, data: unknown) {
  mockFetcherState = { state: "submitting", data: undefined };
  rerender(takeOutDialog());
  mockFetcherState = { state: "idle", data };
  rerender(takeOutDialog());
}

beforeEach(() => {
  mockFetcherState = { state: "idle", data: undefined };
  impact = { isLoading: false, data: { activeBookingCount: 0, error: null } };
  mockSubmit.mockClear();
  onOpenChange.mockClear();
});

describe("bookingsHoldingAssetSentence", () => {
  it("names the bookings, in the singular for one, and nothing for none", () => {
    expect(bookingsHoldingAssetSentence(3)).toBe(
      "3 upcoming or ongoing bookings hold this asset. They are not changed, but cannot be reserved or checked out until it is back in service."
    );
    expect(bookingsHoldingAssetSentence(1)).toBe(
      "1 upcoming or ongoing booking holds this asset. It is not changed, but cannot be reserved or checked out until the asset is back in service."
    );
    expect(bookingsHoldingAssetSentence(0)).toBeNull();
  });
});

describe("TakeOutOfServiceDialog", () => {
  it("says how many bookings hold the asset", () => {
    impact = { isLoading: false, data: { activeBookingCount: 2, error: null } };
    render(takeOutDialog());

    expect(screen.getByRole("status")).toHaveTextContent(
      "2 upcoming or ongoing bookings hold this asset. They are not changed, but cannot be reserved or checked out until it is back in service."
    );
  });

  it("says nothing about bookings when none hold the asset", () => {
    render(takeOutDialog());

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("says it is checking while the count loads", () => {
    impact = { isLoading: true };
    render(takeOutDialog());

    expect(screen.getByRole("status")).toHaveTextContent(
      "Checking which bookings hold this asset..."
    );
  });

  it("says the count could not be read when the route refuses", () => {
    impact = {
      isLoading: false,
      data: { error: { message: "You are not allowed to do that." } },
    };
    render(takeOutDialog());

    expect(screen.getByRole("status")).toHaveTextContent(
      "Could not check which bookings hold this asset."
    );
  });

  it("refuses a reason that is too short without sending it", () => {
    render(takeOutDialog());
    typeReason("ab");
    submitTakeOut();

    expect(mockSubmit).not.toHaveBeenCalled();
    expect(
      screen.getByText("Give a reason of at least 3 characters.")
    ).toHaveAttribute("id", "take-out-of-service-reason-error");
    expect(screen.getByRole("textbox", { name: "Reason" })).toHaveAttribute(
      "aria-describedby",
      "take-out-of-service-reason-hint take-out-of-service-reason-error reason-character-count"
    );
  });

  it("posts the intent, the reason and the expected-back date", () => {
    render(takeOutDialog());
    typeReason("Screen cracked, sent for repair");
    fireEvent.change(
      screen.getByRole("textbox", { name: "Expected back (optional)" }),
      { target: { value: "2026-12-20" } }
    );
    submitTakeOut();

    expect(mockSubmit).toHaveBeenCalledWith({
      intent: "take-out-of-service",
      reason: "Screen cracked, sent for repair",
      until: "2026-12-20",
    });
  });

  it("shows the server's field error under the field", () => {
    const { rerender } = render(takeOutDialog());
    typeReason("Screen cracked");
    submitTakeOut();
    answer(rerender, {
      error: {
        message: "Validation failed",
        additionalData: {
          validationErrors: {
            reason: { message: "Keep the reason to 200 characters or fewer." },
          },
        },
      },
    });

    expect(
      screen.getByText("Keep the reason to 200 characters or fewer.")
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a refusal in the server's words and stays open", () => {
    const { rerender } = render(takeOutDialog());
    typeReason("Screen cracked");
    submitTakeOut();
    answer(rerender, {
      error: { message: "ZZ Camera is already out of service." },
    });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "ZZ Camera is already out of service."
    );
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("keeps a refusal hidden while the member edits, until the next submit answers", () => {
    const { rerender } = render(takeOutDialog());
    typeReason("Screen cracked");
    submitTakeOut();
    answer(rerender, {
      error: { message: "ZZ Camera is already out of service." },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "ZZ Camera is already out of service."
    );

    typeReason("Screen cracked badly");
    typeReason("Screen cracked badly, sent off");
    expect(screen.queryByRole("alert")).toBeNull();

    submitTakeOut();
    answer(rerender, { error: { message: "ZZ Camera is archived." } });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "ZZ Camera is archived."
    );
  });

  it("closes once this opening's change is accepted", () => {
    const { rerender } = render(takeOutDialog());
    typeReason("Screen cracked");
    submitTakeOut();
    answer(rerender, { success: true, error: null });

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("does not close from an earlier opening's success", () => {
    mockFetcherState = { state: "idle", data: { success: true, error: null } };
    render(takeOutDialog());

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Take out of service" })
    ).toBeInTheDocument();
  });
});

describe("PutBackInServiceDialog", () => {
  function putBackDialog() {
    return (
      <PutBackInServiceDialog
        assetId="asset-1"
        assetTitle="ZZ Camera"
        open
        onOpenChange={onOpenChange}
      />
    );
  }

  it("posts the put-back intent", () => {
    render(putBackDialog());
    fireEvent.click(
      screen.getByRole("button", { name: "Put back in service" })
    );

    expect(mockSubmit).toHaveBeenCalledWith({ intent: "put-back-in-service" });
  });

  it("shows a refusal in the server's words", () => {
    const { rerender } = render(putBackDialog());
    mockFetcherState = { state: "submitting", data: undefined };
    rerender(putBackDialog());
    mockFetcherState = {
      state: "idle",
      data: { error: { message: "ZZ Camera is already in service." } },
    };
    rerender(putBackDialog());

    expect(screen.getByRole("alert")).toHaveTextContent(
      "ZZ Camera is already in service."
    );
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
