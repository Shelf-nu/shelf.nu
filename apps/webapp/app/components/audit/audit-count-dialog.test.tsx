/**
 * Focus around {@link AuditCountDialog}.
 *
 * A keyboard barcode scanner types into whatever has focus. The dialog opens
 * on a scan, so when it closes, focus must go back to the scan box, or the
 * next scanned code is typed into nothing.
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

/**
 * The scan page: a scan box, and the dialog the scan route mounts. With
 * `queue`, saving the first count opens the next one straight away, the way
 * the route hands on to the next quantity scan waiting for its count.
 */
function ScanPage({ queue = false }: { queue?: boolean }) {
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
      <input name="code" aria-label="Scan box" className="scanner-mode-input" />
      <AuditCountDialog onSave={close} onCancel={close} />
    </>
  );
}

function renderScanPage({ queue = false }: { queue?: boolean } = {}) {
  const store = createStore();
  render(
    <Provider store={store}>
      <ScanPage queue={queue} />
    </Provider>
  );
  return store;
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
});
