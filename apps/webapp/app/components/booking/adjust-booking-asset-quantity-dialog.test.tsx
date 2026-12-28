/**
 * Smoke tests for {@link AdjustBookingAssetQuantityDialog}.
 *
 * Covers the windowed-max messaging fix: the dialog used to show
 * `Max: {asset.quantity}` (the workspace TOTAL) with no explanation. It now
 * accepts an optional `totalQuantity` (booking context) that switches the
 * helper copy to "Available for these dates: {maxQuantity} of
 * {totalQuantity}" plus a "reserved by other bookings" note when
 * `reservedByOthers > 0`. The custody-list usage never passes
 * `totalQuantity`, so it must keep rendering the original "Max: N" copy
 * unchanged.
 *
 * Mocks:
 * - `react-router`'s `useFetcher` — so we can drive fetcher state per test
 *   without a data router; `Form` is swapped for a plain `<form>` whose
 *   submit is captured by `mockSubmit`.
 * - `~/hooks/use-disabled` — stable `false` so the Save button is never
 *   disabled by navigation state.
 * - `~/components/shared/modal` — Radix `AlertDialog` portals content and
 *   gates on internally-managed state; swapped for a simple
 *   `open ? children : null` shell (mirrors `move-units-dialog.test.tsx`).
 *
 * @see {@link file://./adjust-booking-asset-quantity-dialog.tsx}
 */

import type React from "react";
import type { ReactNode } from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { accessFor } from "@helpers/role-access";
import { useDisabled } from "~/hooks/use-disabled";
import type { SourceEditorData } from "~/modules/booking/sources/source-editor";
import { VALIDATION_ERROR } from "~/utils/error";
import type { RoleAccess } from "~/utils/permissions/role-access";
import { AdjustBookingAssetQuantityDialog } from "./adjust-booking-asset-quantity-dialog";

/** Mutable per-test fetcher state, reassigned in `beforeEach`. */
type FetcherState = {
  state: "idle" | "submitting" | "loading";
  data:
    | {
        success?: boolean;
        error?: {
          message?: string;
          additionalData?: Record<string, unknown>;
        } | null;
      }
    | undefined;
};

let mockFetcherState: FetcherState = { state: "idle", data: undefined };
let mockSubmit = vi.fn();
/** Controls the viewer's access per test. Default: an admin. */
let mockAccess: RoleAccess = accessFor(["ADMIN"]);

// why: useFetcher returns a Form component + state we need to control per
// test, and a `submit` we assert against for the happy-path case.
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  // One component identity for every render: a new one per render would
  // remount the form and wipe what the operator typed.
  const FormShell = ({
    children,
    onSubmit,
    ...rest
  }: {
    children: ReactNode;
    onSubmit?: (e: React.FormEvent<HTMLFormElement>) => void;
    [key: string]: unknown;
  }) => (
    <form {...rest} onSubmit={onSubmit}>
      {children}
    </form>
  );
  return {
    ...actual,
    // why: the real <Link> needs a Router context we don't set up here; render
    // a plain <a> so the owner "View bookings" link is queryable by href.
    Link: ({
      to,
      children,
      ...rest
    }: {
      to: string;
      children: ReactNode;
      [key: string]: unknown;
    }) => (
      <a href={to} {...rest}>
        {children}
      </a>
    ),
    useFetcher: () => ({
      ...mockFetcherState,
      Form: FormShell,
      submit: mockSubmit,
    }),
  };
});

// why: useDisabled depends on useNavigation/fetcher plumbing; stabilise to
// `false` so the Save button is always clickable in these tests.
vi.mock("~/hooks/use-disabled", () => ({
  useDisabled: vi.fn(() => false),
}));

// why: the dialog reads the viewer's booking visibility from the layout data
vi.mock("~/hooks/use-role-access", () => ({
  useRoleAccess: () => mockAccess,
}));

// why: AlertDialog from `~/components/shared/modal` uses Radix's portal +
// internally-managed open state. Swap for a simple shell so the controlled
// `open` prop directly drives visibility, matching the pattern in
// `move-units-dialog.test.tsx`.
vi.mock("~/components/shared/modal", () => {
  const AlertDialog = ({
    open,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children: ReactNode;
  }) => <>{open ? children : null}</>;
  const AlertDialogTrigger = ({ children }: { children: ReactNode }) => (
    <>{children}</>
  );
  const AlertDialogContent = ({ children }: { children: ReactNode }) => (
    <div role="alertdialog">{children}</div>
  );
  const AlertDialogHeader = ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  );
  const AlertDialogTitle = ({ children }: { children: ReactNode }) => (
    <h2>{children}</h2>
  );
  const AlertDialogDescription = ({ children }: { children: ReactNode }) => (
    <p>{children}</p>
  );
  const AlertDialogFooter = ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  );
  const AlertDialogCancel = ({ children }: { children: ReactNode }) => (
    <>{children}</>
  );
  return {
    AlertDialog,
    AlertDialogTrigger,
    AlertDialogContent,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogCancel,
  };
});

describe("AdjustBookingAssetQuantityDialog", () => {
  beforeEach(() => {
    mockFetcherState = { state: "idle", data: undefined };
    mockSubmit = vi.fn();
    // Default: an admin (can view other bookings). Individual tests override.
    mockAccess = accessFor(["ADMIN"]);
  });

  describe("booking context (totalQuantity provided)", () => {
    it('leads with "3 of 10 items available" (not the old "Max: N" copy)', () => {
      render(
        <AdjustBookingAssetQuantityDialog
          bookingId="booking-1"
          assetId="asset-1"
          assetTitle="Chairs"
          currentQuantity={2}
          maxQuantity={3}
          totalQuantity={10}
          reservedByOthers={7}
          open
          onOpenChange={vi.fn()}
        />
      );

      expect(screen.getByText(/3 of 10 units available/i)).toBeInTheDocument();
      expect(screen.queryByText(/^Max: 3/)).not.toBeInTheDocument();
    });

    it('shows the owner "reserved by other bookings" note + View bookings link when reservedByOthers > 0', () => {
      render(
        <AdjustBookingAssetQuantityDialog
          bookingId="booking-1"
          assetId="asset-1"
          currentQuantity={2}
          maxQuantity={3}
          totalQuantity={10}
          reservedByOthers={7}
          open
          onOpenChange={vi.fn()}
        />
      );

      expect(
        screen.getByRole("alertdialog").textContent?.replace(/\s+/g, " ")
      ).toContain("reserved by other bookings");
      const link = screen.getByRole("link", { name: /View bookings/i });
      expect(link).toHaveAttribute("href", "/assets/asset-1/bookings");
      // Opens in a new tab so the user keeps their place in the adjust dialog.
      expect(link).toHaveAttribute("target", "_blank");
    });

    it("shows the generic note WITHOUT a link for self-service/base users", () => {
      mockAccess = accessFor(["SELF_SERVICE"]);
      render(
        <AdjustBookingAssetQuantityDialog
          bookingId="booking-1"
          assetId="asset-1"
          currentQuantity={2}
          maxQuantity={3}
          totalQuantity={10}
          reservedByOthers={7}
          open
          onOpenChange={vi.fn()}
        />
      );

      expect(
        screen.getByText(/Some units are also reserved by other bookings\./i)
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("link", { name: /View bookings/i })
      ).not.toBeInTheDocument();
    });

    it("shows the View bookings link to SELF_SERVICE when the workspace lets them see bookings", () => {
      // The link follows access.bookings.seeAll, which folds in the workspace toggle.
      mockAccess = accessFor(["SELF_SERVICE"], {
        selfServiceCanSeeBookings: true,
      });
      render(
        <AdjustBookingAssetQuantityDialog
          bookingId="booking-1"
          assetId="asset-1"
          currentQuantity={3}
          maxQuantity={3}
          totalQuantity={10}
          reservedByOthers={7}
          open
          onOpenChange={() => {}}
        />
      );
      expect(screen.getByRole("link", { name: /view bookings/i })).toBeTruthy();
    });

    it('does NOT show the "reserved by other bookings" note when reservedByOthers is 0', () => {
      render(
        <AdjustBookingAssetQuantityDialog
          bookingId="booking-1"
          assetId="asset-1"
          currentQuantity={2}
          maxQuantity={10}
          totalQuantity={10}
          reservedByOthers={0}
          open
          onOpenChange={vi.fn()}
        />
      );

      expect(
        screen.queryByText(/reserved by other bookings/i)
      ).not.toBeInTheDocument();
    });

    it("allows reducing a quantity that is already above the windowed max", () => {
      // Booking already holds 15 units, but the window now only supports 10
      // (another booking grabbed 5) — the row must stay editable-down.
      render(
        <AdjustBookingAssetQuantityDialog
          bookingId="booking-1"
          assetId="asset-1"
          currentQuantity={15}
          maxQuantity={10}
          totalQuantity={20}
          reservedByOthers={10}
          open
          onOpenChange={vi.fn()}
        />
      );

      const quantityInput = screen.getByLabelText(
        /Quantity/i
      ) as HTMLInputElement;
      fireEvent.change(quantityInput, { target: { value: "12" } });

      fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));

      expect(mockSubmit).toHaveBeenCalledTimes(1);
    });
  });

  describe("custody usage (no totalQuantity)", () => {
    it('keeps rendering the plain "Max: N" helper', () => {
      render(
        <AdjustBookingAssetQuantityDialog
          bookingId="booking-1"
          assetId="asset-1"
          assetTitle="Chairs"
          currentQuantity={2}
          maxQuantity={10}
          unitOfMeasure="pcs"
          open
          onOpenChange={vi.fn()}
        />
      );

      expect(screen.getByText("Max: 10 pcs")).toBeInTheDocument();
      expect(
        screen.queryByText(/Available for these dates/i)
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText(/reserved by other bookings/i)
      ).not.toBeInTheDocument();
    });
  });

  describe("stale submission errors", () => {
    const REFUSAL = "Only 2 units are available for these dates.";
    const CLIENT_ERROR = /whole number greater than 0/i;

    function dialog(open: boolean, onOpenChange: (v: boolean) => void) {
      return (
        <AdjustBookingAssetQuantityDialog
          bookingId="booking-1"
          assetId="asset-1"
          assetTitle="Chairs"
          currentQuantity={2}
          maxQuantity={10}
          open={open}
          onOpenChange={onOpenChange}
        />
      );
    }

    it("shows a refusal the server has just sent back", () => {
      const onOpenChange = vi.fn();
      const { rerender } = render(dialog(true, onOpenChange));

      mockFetcherState = { state: "submitting", data: undefined };
      rerender(dialog(true, onOpenChange));
      mockFetcherState = {
        state: "idle",
        data: { error: { message: REFUSAL } },
      };
      rerender(dialog(true, onOpenChange));

      expect(screen.getByText(REFUSAL)).toBeInTheDocument();
    });

    it("drops that refusal when the dialog is opened again", () => {
      const onOpenChange = vi.fn();
      const { rerender } = render(dialog(true, onOpenChange));

      mockFetcherState = { state: "submitting", data: undefined };
      rerender(dialog(true, onOpenChange));
      mockFetcherState = {
        state: "idle",
        data: { error: { message: REFUSAL } },
      };
      rerender(dialog(true, onOpenChange));
      expect(screen.getByText(REFUSAL)).toBeInTheDocument();

      // The operator closes the dialog and comes back to it later. The fetcher
      // is keyed, so it is still handing back that same refusal.
      rerender(dialog(false, onOpenChange));
      rerender(dialog(true, onOpenChange));

      expect(screen.queryByText(REFUSAL)).not.toBeInTheDocument();
    });

    it("drops a client-side validation error when the dialog is opened again", () => {
      const onOpenChange = vi.fn();
      const { rerender } = render(dialog(true, onOpenChange));

      fireEvent.change(screen.getByLabelText(/Quantity/i), {
        target: { value: "0" },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
      expect(screen.getByText(CLIENT_ERROR)).toBeInTheDocument();
      expect(mockSubmit).not.toHaveBeenCalled();

      rerender(dialog(false, onOpenChange));
      rerender(dialog(true, onOpenChange));

      expect(screen.queryByText(CLIENT_ERROR)).not.toBeInTheDocument();
    });

    it("stays open when mounted fresh while the fetcher holds an earlier success", () => {
      // A parent that renders this dialog only while open mounts it fresh on
      // every opening, with the keyed fetcher still holding the result of the
      // last change that went through.
      mockFetcherState = {
        state: "idle",
        data: { success: true, error: null },
      };
      const onOpenChange = vi.fn();

      render(dialog(true, onOpenChange));

      expect(onOpenChange).not.toHaveBeenCalled();
    });

    it("does not close itself again on reopen while the fetcher holds a success", () => {
      const onOpenChange = vi.fn();
      const { rerender } = render(dialog(true, onOpenChange));

      mockFetcherState = { state: "submitting", data: undefined };
      rerender(dialog(true, onOpenChange));
      // `payload()` stamps `error: null` onto every success, so a success is
      // told apart by the VALUE being null, never by the key being absent.
      mockFetcherState = {
        state: "idle",
        data: { success: true, error: null },
      };
      rerender(dialog(true, onOpenChange));

      // The accepted submission closes it once.
      expect(onOpenChange).toHaveBeenCalledWith(false);
      onOpenChange.mockClear();

      rerender(dialog(false, onOpenChange));
      rerender(dialog(true, onOpenChange));

      expect(onOpenChange).not.toHaveBeenCalled();
    });
  });

  describe("From section", () => {
    /**
     * A RESERVED slice of 15: 8 at the warehouse, 7 unplaced, with 20 free
     * at each, so a split is only refused when a test means it to be.
     */
    function editorData(
      overrides: Partial<SourceEditorData> = {}
    ): SourceEditorData {
      return {
        sliceId: "ba-1",
        mode: "AUTO",
        rows: [
          {
            key: "LOCATION:loc-1",
            locationId: "loc-1",
            label: "Demo Warehouse",
            pending: 8,
            out: 0,
            free: 20,
          },
          {
            key: "UNPLACED:",
            locationId: null,
            label: "Unplaced",
            pending: 7,
            out: 0,
            free: 20,
          },
        ],
        unassignedPending: 0,
        unknownOut: 0,
        stranded: [],
        ...overrides,
      };
    }

    function dialog(
      editor: SourceEditorData | null,
      currentQuantity = 15
    ): React.ReactElement {
      return (
        <AdjustBookingAssetQuantityDialog
          bookingId="booking-1"
          assetId="asset-1"
          assetTitle="Chairs"
          currentQuantity={currentQuantity}
          maxQuantity={30}
          totalQuantity={30}
          sourceEditor={editor}
          open
          onOpenChange={vi.fn()}
        />
      );
    }

    /** The `sources` field of the n-th submission, parsed. */
    function sentSources(call = 0): unknown {
      const formData = mockSubmit.mock.calls[call]?.[0] as FormData;
      const raw = formData.get("sources");
      return typeof raw === "string" ? JSON.parse(raw) : raw;
    }

    it("keeps the operator's split when the booked quantity revalidates while open", () => {
      const editor = editorData();
      const { rerender } = render(dialog(editor, 15));

      fireEvent.change(screen.getByLabelText("Demo Warehouse"), {
        target: { value: "12" },
      });
      rerender(dialog(editor, 16));

      expect(screen.getByLabelText("Demo Warehouse")).toHaveValue(12);
    });

    it("resets the split when the dialog is closed and opened again", () => {
      const editor = editorData();
      const onOpenChange = vi.fn();
      /** Same dialog as `dialog`, with the open state driven by the test. */
      const at = (open: boolean) => (
        <AdjustBookingAssetQuantityDialog
          bookingId="booking-1"
          assetId="asset-1"
          assetTitle="Chairs"
          currentQuantity={15}
          maxQuantity={30}
          totalQuantity={30}
          sourceEditor={editor}
          open={open}
          onOpenChange={onOpenChange}
        />
      );
      const { rerender } = render(at(true));

      fireEvent.change(screen.getByLabelText("Demo Warehouse"), {
        target: { value: "12" },
      });
      rerender(at(false));
      rerender(at(true));

      expect(screen.getByLabelText("Demo Warehouse")).toHaveValue(8);
    });

    it("is hidden without editor data", () => {
      render(dialog(null));

      expect(screen.queryByText("From")).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Auto" })
      ).not.toBeInTheDocument();
    });

    it("shows one input per placement plus Unplaced with free units", () => {
      const editor = editorData();
      render(dialog(editor));

      expect(screen.getByLabelText("Demo Warehouse")).toHaveValue(8);
      expect(screen.getByLabelText("Unplaced")).toHaveValue(7);
      // Both sources have 20 free in this fixture.
      expect(screen.getAllByText("20 free")).toHaveLength(2);
      expect(
        screen.getByText(/Free counts loose units only/i)
      ).toBeInTheDocument();
    });

    it("sends no sources field when the split is untouched", () => {
      const editor = editorData();
      render(dialog(editor));

      fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));

      expect(mockSubmit).toHaveBeenCalledTimes(1);
      expect(sentSources()).toBeNull();
    });

    it("posts mode AUTO from the Auto button", () => {
      const editor = editorData({ mode: "MANUAL" });
      render(dialog(editor));

      fireEvent.click(screen.getByRole("button", { name: "Auto" }));

      expect(mockSubmit).toHaveBeenCalledTimes(1);
      expect(sentSources()).toEqual({ mode: "AUTO" });
      const formData = mockSubmit.mock.calls[0][0] as FormData;
      expect(formData.get("quantity")).toBe("15");
    });

    it("posts an edited split as MANUAL planned units", () => {
      const editor = editorData();
      render(dialog(editor));

      fireEvent.change(screen.getByLabelText("Demo Warehouse"), {
        target: { value: "15" },
      });
      fireEvent.change(screen.getByLabelText("Unplaced"), {
        target: { value: "0" },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));

      expect(sentSources()).toEqual({
        mode: "MANUAL",
        sources: [{ locationId: "loc-1", quantity: 15 }],
      });
    });

    it("names the gap as the split is typed and keeps Save off until it adds up", () => {
      const editor = editorData();
      render(dialog(editor));

      // Editing Unplaced itself never rebalances, so the gap stays.
      fireEvent.change(screen.getByLabelText("Unplaced"), {
        target: { value: "1" },
      });

      expect(
        screen.getByText(
          "6 units still to assign: the sources must add up to 15"
        )
      ).toBeInTheDocument();
      const save = screen.getByRole("button", { name: /^Save$/ });
      expect(save).toBeDisabled();
      fireEvent.click(save);
      expect(mockSubmit).not.toHaveBeenCalled();
    });

    it("moves Unplaced when a location changes, so the split keeps adding up", () => {
      const editor = editorData();
      render(dialog(editor));

      fireEvent.change(screen.getByLabelText("Demo Warehouse"), {
        target: { value: "10" },
      });

      expect(screen.getByLabelText("Unplaced")).toHaveValue(5);
      expect(
        screen.getByText("Unplaced set to 5 to keep 15 units.")
      ).toBeInTheDocument();
      expect(screen.getByText("15 of 15 units placed")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /^Save$/ })).toBeEnabled();
    });

    it("blocks a location raised past its free units, under that location", () => {
      const editor = editorData({
        rows: [
          {
            key: "LOCATION:loc-2",
            locationId: "loc-2",
            label: "Demo Studio",
            pending: 0,
            out: 0,
            free: 2,
          },
          {
            key: "LOCATION:loc-1",
            locationId: "loc-1",
            label: "Demo Warehouse",
            pending: 8,
            out: 0,
            free: 20,
          },
          {
            key: "UNPLACED:",
            locationId: null,
            label: "Unplaced",
            pending: 7,
            out: 0,
            free: 20,
          },
        ],
      });
      render(dialog(editor));

      fireEvent.change(screen.getByLabelText("Demo Studio"), {
        target: { value: "4" },
      });

      // Unplaced took the difference, so only the Studio is wrong.
      expect(screen.getByLabelText("Unplaced")).toHaveValue(3);
      expect(screen.getByText("Only 2 free")).toBeInTheDocument();
      expect(screen.getByLabelText("Demo Studio")).toHaveAttribute(
        "aria-invalid",
        "true"
      );
      expect(screen.getByRole("button", { name: /^Save$/ })).toBeDisabled();
    });

    it("explains the mode in a tooltip that keyboard users can reach", async () => {
      const editor = editorData();
      render(dialog(editor));

      const trigger = screen.getByRole("button", {
        name: /Chosen automatically/,
      });
      expect(trigger).toHaveAttribute("type", "button");
      await userEvent.hover(trigger);
      expect((await screen.findByRole("tooltip")).textContent).toMatch(
        /Unplaced first if it has enough/
      );
    });

    it("measures the split against the quantity being typed", () => {
      const editor = editorData();
      render(dialog(editor));

      fireEvent.change(screen.getByLabelText(/Quantity/i), {
        target: { value: "20" },
      });
      fireEvent.change(screen.getByLabelText("Unplaced"), {
        target: { value: "12" },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));

      expect(sentSources()).toEqual({
        mode: "MANUAL",
        sources: [
          { locationId: "loc-1", quantity: 8 },
          { locationId: null, quantity: 12 },
        ],
      });
    });

    it("shows the server's sources validation error under From", () => {
      const editor = editorData();
      const { rerender } = render(dialog(editor));

      fireEvent.click(screen.getByRole("button", { name: "Auto" }));
      mockFetcherState = { state: "submitting", data: undefined };
      rerender(dialog(editor));
      mockFetcherState = {
        state: "idle",
        data: {
          error: {
            message: "Choose at least one source.",
            additionalData: {
              [VALIDATION_ERROR]: {
                sources: { message: "Choose at least one source." },
              },
            },
          },
        },
      };
      rerender(dialog(editor));

      expect(screen.getByRole("alert")).toHaveTextContent(
        "Choose at least one source."
      );
    });

    it("shows a server refusal of the split under From", () => {
      const editor = editorData();
      const { rerender } = render(dialog(editor));
      const refusal = "One of the chosen locations does not hold this asset.";

      fireEvent.change(screen.getByLabelText("Demo Warehouse"), {
        target: { value: "15" },
      });
      fireEvent.change(screen.getByLabelText("Unplaced"), {
        target: { value: "0" },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
      mockFetcherState = { state: "submitting", data: undefined };
      rerender(dialog(editor));
      mockFetcherState = {
        state: "idle",
        data: { error: { message: refusal } },
      };
      rerender(dialog(editor));

      expect(screen.getByRole("alert")).toHaveTextContent(refusal);
    });

    it("edits only units still to go out on an ongoing booking", () => {
      const editor = editorData({
        rows: [
          {
            key: "LOCATION:loc-1",
            locationId: "loc-1",
            label: "Demo Warehouse",
            pending: 6,
            out: 2,
            free: 20,
          },
          {
            key: "UNPLACED:",
            locationId: null,
            label: "Unplaced",
            pending: 7,
            out: 0,
            free: 20,
          },
        ],
      });
      render(dialog(editor));

      expect(screen.getByLabelText("Demo Warehouse")).toHaveValue(6);
      fireEvent.change(screen.getByLabelText("Demo Warehouse"), {
        target: { value: "0" },
      });
      fireEvent.change(screen.getByLabelText("Unplaced"), {
        target: { value: "13" },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));

      // The 2 units out stay at the warehouse: planned there is 2 + 0.
      expect(sentSources()).toEqual({
        mode: "MANUAL",
        sources: [
          { locationId: "loc-1", quantity: 2 },
          { locationId: null, quantity: 13 },
        ],
      });
    });

    it("offers only Auto while units sit at a former placement", () => {
      const editor = editorData({
        stranded: [
          {
            key: "LOCATION:loc-gone",
            locationId: "loc-gone",
            label: "Old Shed",
            pending: 0,
            out: 2,
          },
        ],
      });
      render(dialog(editor));

      expect(screen.queryByLabelText("Demo Warehouse")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
      expect(sentSources()).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Auto" }));
      expect(sentSources(1)).toEqual({ mode: "AUTO" });
    });

    it("gives every button an explicit type and disables through the fetcher", () => {
      const editor = editorData();
      render(dialog(editor));

      for (const button of screen.getAllByRole("button")) {
        expect(button).toHaveAttribute("type");
      }
      expect(vi.mocked(useDisabled)).toHaveBeenCalledWith(
        expect.objectContaining({ state: "idle", submit: mockSubmit })
      );
    });
  });
});
