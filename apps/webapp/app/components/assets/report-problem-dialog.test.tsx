/**
 * Tests for {@link ReportProblemDialog}.
 *
 * The dialog answers only the report sent from the current opening: an old
 * success or refusal held by the keyed fetcher must not show on a fresh
 * opening. It also refuses text the schema refuses and photos the server
 * would refuse before anything is sent, and hides a server refusal once the
 * member edits the report.
 *
 * @see {@link file://./report-problem-dialog.tsx}
 */
import type React from "react";
import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ReportProblemDialog } from "./report-problem-dialog";

type FetcherState = {
  state: "idle" | "submitting" | "loading";
  data: { emailed?: boolean; error?: { message?: string } | null } | undefined;
};

let mockFetcherState: FetcherState = { state: "idle", data: undefined };
/** Called with the form's data each time a report actually goes out. */
const mockSubmit = vi.fn<(form: FormData) => void>();

/** The form data of the one report sent so far. */
function sentForm(): FormData {
  expect(mockSubmit).toHaveBeenCalledTimes(1);
  return mockSubmit.mock.calls[0][0];
}

/** The largest photo the server takes: 4 MB, counted in 1024s. */
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;

/**
 * A picked photo of a given size.
 *
 * @param name - The file name, to tell the sent files apart
 * @param size - Its size in bytes
 */
function photo(name: string, size = 1024) {
  return new File([new Uint8Array(size)], name, { type: "image/jpeg" });
}

function photoInput() {
  return screen.getByLabelText("Photos (optional)") as HTMLInputElement;
}

/**
 * Picks files the way the browser's file picker does: replaces the input's
 * files, then fires `change`. Set through `DataTransfer` so the form's own
 * data carries them too, as it does in a browser.
 *
 * @param files - The files the member picked
 */
function pickPhotos(files: File[]) {
  const picked = new DataTransfer();
  for (const file of files) picked.items.add(file);
  const input = photoInput();
  input.files = picked.files;
  fireEvent.change(input);
}

// why: the dialog reads a keyed fetcher; each test sets what it holds and
// re-renders to move it through submitting and idle without a data router
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  // One component for every render, as the fetcher's own `Form` is: a new
  // one each render would remount the form and drop what was typed and
  // picked.
  function Form({
    children,
    onSubmit,
    ...rest
  }: {
    children: ReactNode;
    onSubmit?: (e: React.FormEvent<HTMLFormElement>) => void;
    [key: string]: unknown;
  }) {
    return (
      <form
        {...rest}
        onSubmit={(e) => {
          onSubmit?.(e);
          if (!e.defaultPrevented) {
            mockSubmit(new FormData(e.currentTarget));
          }
          e.preventDefault();
        }}
      >
        {children}
      </form>
    );
  }
  return {
    ...actual,
    useFetcher: () => ({
      ...mockFetcherState,
      Form,
      submit: mockSubmit,
      load: vi.fn(),
    }),
    useNavigation: () => ({ state: "idle" }),
  };
});

// why: useDisabled reads the router's navigation state; the buttons' own
// state is not under test here
vi.mock("~/hooks/use-disabled", () => ({ useDisabled: () => false }));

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
  };
});

function dialog(open = true) {
  return (
    <ReportProblemDialog
      assetId="asset-1"
      assetTitle="ZZ Camera"
      open={open}
      onOpenChange={vi.fn()}
    />
  );
}

function typeReport(text: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "What is wrong?" }), {
    target: { value: text },
  });
}

describe("ReportProblemDialog", () => {
  beforeEach(() => {
    mockFetcherState = { state: "idle", data: undefined };
    mockSubmit.mockClear();
  });

  it("does not show an earlier opening's success on a fresh opening", () => {
    mockFetcherState = {
      state: "idle",
      data: { emailed: true, error: null },
    };

    render(dialog());

    expect(
      screen.getByRole("heading", { name: "Report an issue" })
    ).toBeInTheDocument();
    expect(screen.queryByText("Issue reported")).not.toBeInTheDocument();
  });

  it("says where the report went once this opening's report is accepted", () => {
    const { rerender } = render(dialog());
    typeReport("Lens is cracked");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(sentForm().get("content")).toBe("Lens is cracked");

    mockFetcherState = { state: "submitting", data: undefined };
    rerender(dialog());
    mockFetcherState = {
      state: "idle",
      data: { emailed: true, error: null },
    };
    rerender(dialog());

    expect(
      screen.getByRole("heading", { name: "Issue reported" })
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "The issue is saved in the asset's history and is being emailed to the owners, administrators and managers of this workspace."
    );
  });

  it("says only that no email was sent when nobody was emailed", () => {
    const { rerender } = render(dialog());
    typeReport("Lens is cracked");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    mockFetcherState = { state: "submitting", data: undefined };
    rerender(dialog());
    mockFetcherState = {
      state: "idle",
      data: { emailed: false, error: null },
    };
    rerender(dialog());

    expect(screen.getByRole("status")).toHaveTextContent(
      "The issue is saved in the asset's history. No email was sent."
    );
  });

  it("refuses text that is too short without sending it", () => {
    render(dialog());
    typeReport("ab");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(mockSubmit).not.toHaveBeenCalled();
    expect(
      screen.getByText("Describe the issue in at least 3 characters.")
    ).toBeInTheDocument();
  });

  it("sends the text and the picked photos as one multipart form", () => {
    render(dialog());

    expect(
      screen.getByRole("button", { name: "Send" }).closest("form")
    ).toHaveAttribute("enctype", "multipart/form-data");
    expect(photoInput()).toHaveAccessibleDescription(
      "Up to 3 photos, 4 MB each."
    );
    // The visible label is tied to the input, so clicking it opens the picker.
    const label = screen.getByText("Photos (optional)").closest("label");
    expect(document.getElementById(label?.htmlFor ?? "")).toBe(photoInput());

    typeReport("Lens is cracked");
    pickPhotos([
      photo("at-the-limit.jpg", MAX_PHOTO_BYTES),
      photo("small.jpg"),
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const sent = sentForm();
    expect(sent.get("content")).toBe("Lens is cracked");
    expect(
      sent
        .getAll("photo")
        .map((file) => [(file as File).name, (file as File).size])
    ).toEqual([
      ["at-the-limit.jpg", MAX_PHOTO_BYTES],
      ["small.jpg", 1024],
    ]);
  });

  it("refuses more than 3 photos without sending, until fewer are picked", () => {
    render(dialog());
    typeReport("Lens is cracked");

    pickPhotos([
      photo("1.jpg"),
      photo("2.jpg"),
      photo("3.jpg"),
      photo("4.jpg"),
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(mockSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Attach at most 3 photos."
    );
    expect(photoInput()).toHaveAccessibleDescription(
      "Up to 3 photos, 4 MB each. Attach at most 3 photos."
    );
    expect(photoInput()).toHaveAttribute("aria-invalid", "true");

    pickPhotos([photo("1.jpg"), photo("2.jpg"), photo("3.jpg")]);

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(sentForm().getAll("photo")).toHaveLength(3);
  });

  it("refuses a photo over 4 MB without sending", () => {
    render(dialog());
    typeReport("Lens is cracked");

    pickPhotos([photo("big.jpg", MAX_PHOTO_BYTES + 1)]);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(mockSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Each photo must be 4 MB or smaller."
    );
  });

  it("shows a server refusal until the member edits the text", () => {
    const { rerender } = render(dialog());
    typeReport("Lens is cracked");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    mockFetcherState = { state: "submitting", data: undefined };
    rerender(dialog());
    mockFetcherState = {
      state: "idle",
      data: { error: { message: "ZZ Camera is archived." } },
    };
    rerender(dialog());

    expect(screen.getByText("ZZ Camera is archived.")).toBeInTheDocument();

    typeReport("Lens is cracked and loose");

    expect(
      screen.queryByText("ZZ Camera is archived.")
    ).not.toBeInTheDocument();
  });
});
