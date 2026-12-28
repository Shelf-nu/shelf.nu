/**
 * Focus around {@link AuditCountDialog}.
 *
 * A keyboard barcode scanner types into whatever has focus. When the dialog
 * closes, focus must land in the scan box whenever there is one, however the
 * dialog was opened, or the next scanned code goes nowhere. Only in camera
 * mode, with no scan box, does focus go back to the row's "Edit count" button.
 *
 * @see {@link file://./audit-count-dialog.tsx}
 */
import { useEffect } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Provider, useSetAtom } from "jotai";
import { createStore } from "jotai/vanilla";
import { describe, expect, it } from "vitest";
import type { AuditCountPrompt } from "~/atoms/qr-scanner";
import { auditCountPromptAtom } from "~/atoms/qr-scanner";
import { AuditCountDialog } from "./audit-count-dialog";

// @vitest-environment happy-dom

const prompt: AuditCountPrompt = {
  assetId: "asset-batteries",
  qrId: "qr-batteries",
  assetTitle: "Batteries",
  expectedQuantity: 10,
  foundQuantity: null,
  unitOfMeasure: null,
  isExpected: true,
  mode: "first",
};

/** A second pool, scanned while the first one's count is open. */
const queuedPrompt: AuditCountPrompt = {
  ...prompt,
  assetId: "asset-tape",
  qrId: "qr-tape",
  assetTitle: "Tape",
};

/** The same pool counted already, reopened from its row's "Edit count". */
const recountPrompt: AuditCountPrompt = {
  ...prompt,
  foundQuantity: 10,
  mode: "recount",
};

/** How the test scan page is set up. */
type ScanPageOptions = {
  /** Saving the first count opens the next one straight away. */
  queue?: boolean;
  /** Scanner mode renders the scan box; camera mode has none. */
  scanBox?: boolean;
};

/**
 * The scan page: a scan box (Scanner mode only), a counted row's "Edit count"
 * button, and the dialog the scan route mounts. With `queue`, saving the first
 * count opens the next one straight away, the way the route hands on to the
 * next quantity scan waiting for its count.
 */
function ScanPage({ queue = false, scanBox = true }: ScanPageOptions) {
  const setPrompt = useSetAtom(auditCountPromptAtom);
  const close = () =>
    setPrompt((open) =>
      queue && open?.assetId === prompt.assetId ? queuedPrompt : null
    );

  useEffect(() => {
    document.querySelector<HTMLInputElement>('[name="code"]')?.focus();
  }, []);

  return (
    <>
      {scanBox ? (
        <input
          name="code"
          aria-label="Scan box"
          className="scanner-mode-input"
        />
      ) : null}
      <button type="button" onClick={() => setPrompt(recountPrompt)}>
        Edit count
      </button>
      <AuditCountDialog onSave={close} onCancel={close} />
    </>
  );
}

function renderScanPage(options: ScanPageOptions = {}) {
  const store = createStore();
  render(
    <Provider store={store}>
      <ScanPage {...options} />
    </Provider>
  );
  return store;
}

/** Opens the recount from the row's button, so the button is the opener. */
async function openRecountFromRow() {
  const user = userEvent.setup();
  const editCount = screen.getByRole("button", { name: "Edit count" });
  await user.click(editCount);
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByLabelText("Units found"))
  );
  return { user, editCount };
}

describe("AuditCountDialog focus", () => {
  it("gives focus back to the scan box after the count is saved", async () => {
    const store = renderScanPage();
    const scanBox = screen.getByLabelText("Scan box");
    expect(document.activeElement).toBe(scanBox);

    // A scan opens the dialog while the scan box has focus.
    act(() => store.set(auditCountPromptAtom, prompt));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Units found"))
    );

    await userEvent.setup().keyboard("{Enter}");

    await waitFor(() => expect(store.get(auditCountPromptAtom)).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(scanBox));
  });

  it("gives focus back to the scan box after the scan is discarded", async () => {
    const store = renderScanPage();
    const scanBox = screen.getByLabelText("Scan box");

    act(() => store.set(auditCountPromptAtom, prompt));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Units found"))
    );

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Discard scan" }));

    await waitFor(() => expect(store.get(auditCountPromptAtom)).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(scanBox));
  });

  it("gives focus back to the scan box after a queued count is saved", async () => {
    const store = renderScanPage({ queue: true });
    const scanBox = screen.getByLabelText("Scan box");
    const user = userEvent.setup();

    act(() => store.set(auditCountPromptAtom, prompt));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Units found"))
    );

    // Saving the first count opens the next one in its place.
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(store.get(auditCountPromptAtom)?.assetId).toBe("asset-tape")
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Units found"))
    );

    await user.keyboard("{Enter}");

    await waitFor(() => expect(store.get(auditCountPromptAtom)).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(scanBox));
  });

  describe("after a recount opened from Edit count", () => {
    it("puts focus in the scan box after the count is saved", async () => {
      const store = renderScanPage();
      const { user } = await openRecountFromRow();

      await user.keyboard("{Enter}");

      await waitFor(() => expect(store.get(auditCountPromptAtom)).toBeNull());
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByLabelText("Scan box"))
      );
    });

    it("puts focus in the scan box after the recount is cancelled", async () => {
      const store = renderScanPage();
      const { user } = await openRecountFromRow();

      await user.click(screen.getByRole("button", { name: "Cancel" }));

      await waitFor(() => expect(store.get(auditCountPromptAtom)).toBeNull());
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByLabelText("Scan box"))
      );
    });

    it("gives focus back to Edit count in camera mode, with no scan box", async () => {
      const store = renderScanPage({ scanBox: false });
      const { user, editCount } = await openRecountFromRow();

      await user.keyboard("{Enter}");

      await waitFor(() => expect(store.get(auditCountPromptAtom)).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(editCount));
    });
  });

  it("leaves focus alone in camera mode when nothing had focus at open", async () => {
    const store = renderScanPage({ scanBox: false });
    (document.activeElement as HTMLElement | null)?.blur();

    act(() => store.set(auditCountPromptAtom, prompt));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Units found"))
    );

    await userEvent.setup().keyboard("{Enter}");

    await waitFor(() => expect(store.get(auditCountPromptAtom)).toBeNull());
    // Radix runs its close-focus step in a setTimeout after unmount: let it
    // run before asserting where focus ended.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(screen.queryByLabelText("Units found")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  });
});
