/**
 * Behaviour tests for the hardware scan gates: each condition that switches
 * a scan screen's hidden field off, holds a waiting code, or refuses a booking
 * submit is tested on its own, so dropping any one of them fails a test.
 *
 * @see {@link file://./hardware-scan-gates.ts}
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  auditCanTakeScan,
  auditCatcherActive,
  bookingScannerCanTakeScan,
  bookingScannerCatcherActive,
  bookingSubmitRefusal,
  clearSameCodeMemory,
  createReadSequence,
  postSendNextStep,
  type AuditScannerBusyState,
  type AuditScannerFocusState,
  type BookingScannerBusyState,
  type BookingScannerFocusState,
} from "./hardware-scan-gates";
import { endScan, tryBeginScan } from "./scan-lock";

/**
 * Asserts `gate` is true for the clear state and false when any one blocking
 * field is set on its own.
 */
function eachBlocks<S extends Record<string, boolean | number>>(
  gate: (s: S) => boolean,
  clear: S,
  blocking: Partial<S>
) {
  assert.equal(gate(clear), true, "the clear state passes");
  for (const [key, value] of Object.entries(blocking)) {
    assert.equal(gate({ ...clear, [key]: value }), false, `${key} blocks`);
  }
}

describe("bookingScannerCatcherActive", () => {
  const clear: BookingScannerFocusState = {
    isFocused: true,
    manualEntryShown: false,
    showCustodyPicker: false,
    showLocationPicker: false,
    qtyPromptOpen: false,
    quantityEditOpen: false,
    sourcePromptOpen: false,
  };

  it("holds focus only while nothing else asks for input", () => {
    eachBlocks(bookingScannerCatcherActive, clear, {
      isFocused: false,
      manualEntryShown: true,
      showCustodyPicker: true,
      showLocationPicker: true,
      qtyPromptOpen: true,
      quantityEditOpen: true,
      sourcePromptOpen: true,
    });
  });
});

describe("auditCatcherActive", () => {
  const clear: AuditScannerFocusState = {
    isFocused: true,
    manualEntryShown: false,
    countSheetOpen: false,
    completeSheetOpen: false,
    completing: false,
    evidenceOpen: false,
  };

  it("holds focus only while nothing else asks for input", () => {
    eachBlocks(auditCatcherActive, clear, {
      isFocused: false,
      manualEntryShown: true,
      countSheetOpen: true,
      completeSheetOpen: true,
      completing: true,
      evidenceOpen: true,
    });
  });
});

describe("bookingScannerCanTakeScan", () => {
  const clear: BookingScannerBusyState = {
    processing: false,
    qtyLookups: 0,
    qtyPromptOpening: false,
    ackPending: false,
    sending: false,
    refreshPending: false,
  };

  it("holds the next code while anything is running", () => {
    eachBlocks(bookingScannerCanTakeScan, clear, {
      processing: true,
      qtyLookups: 1,
      qtyPromptOpening: true,
      ackPending: true,
      sending: true,
      refreshPending: true,
    });
  });

  it("holds while any units-sheet lookup is still running", () => {
    assert.equal(bookingScannerCanTakeScan({ ...clear, qtyLookups: 2 }), false);
  });
});

describe("auditCanTakeScan", () => {
  const clear: AuditScannerBusyState = {
    processing: false,
    recoveryPending: false,
    completing: false,
  };

  it("holds the next code during a lookup, the Resume prompt and completion", () => {
    eachBlocks(auditCanTakeScan, clear, {
      processing: true,
      recoveryPending: true,
      completing: true,
    });
  });
});

describe("bookingSubmitRefusal", () => {
  const clear = { refreshPending: false, processing: false, qtyLookups: 0 };

  it("lets a submit go when nothing is running", () => {
    assert.equal(bookingSubmitRefusal(clear), null);
  });

  it("waits for the booking refresh after a send", () => {
    assert.equal(
      bookingSubmitRefusal({ ...clear, refreshPending: true }),
      "refreshing"
    );
  });

  it("waits for a scan that is still being looked up", () => {
    assert.equal(
      bookingSubmitRefusal({ ...clear, processing: true }),
      "scanning"
    );
    assert.equal(bookingSubmitRefusal({ ...clear, qtyLookups: 1 }), "scanning");
  });

  it("names the refresh first when both apply", () => {
    assert.equal(
      bookingSubmitRefusal({
        refreshPending: true,
        processing: true,
        qtyLookups: 1,
      }),
      "refreshing"
    );
  });
});

describe("postSendNextStep", () => {
  it("waits for the commit when the post-send read applied", () => {
    assert.equal(postSendNextStep("applied"), "await-commit");
  });

  it("reads again when a newer read owns the booking", () => {
    assert.equal(postSendNextStep("superseded"), "read-again");
  });

  it("asks the operator when the read failed", () => {
    assert.equal(postSendNextStep("failed"), "ask");
  });
});

describe("createReadSequence", () => {
  it("applies only the newest read", () => {
    const reads = createReadSequence();
    const first = reads.begin();
    const second = reads.begin();
    assert.equal(reads.isLatest(first), false);
    assert.equal(reads.isLatest(second), true);
  });

  it("lets an earlier read apply when a later one failed", () => {
    // A check-out's fresh read fails while the screen's own read is still in
    // flight: that earlier read must not be discarded when it succeeds.
    const reads = createReadSequence();
    const screenRead = reads.begin();
    const freshRead = reads.begin();
    reads.abandon(freshRead);
    assert.equal(reads.isLatest(screenRead), true);
  });

  it("keeps a later read in charge when an earlier one is abandoned", () => {
    const reads = createReadSequence();
    const first = reads.begin();
    const second = reads.begin();
    reads.abandon(first);
    assert.equal(reads.isLatest(second), true);
    assert.equal(reads.isLatest(first), false);
  });
});

describe("createReadSequence after a send the screen applied itself", () => {
  it("lets no read started before the send replace the result", () => {
    const reads = createReadSequence();
    const before = reads.begin();
    reads.supersedeAll();
    assert.equal(reads.isLatest(before), false);
  });

  it("lets a read started after the send apply, and fall back to nothing older", () => {
    const reads = createReadSequence();
    const before = reads.begin();
    reads.supersedeAll();
    const after = reads.begin();
    assert.equal(reads.isLatest(after), true);
    reads.abandon(after);
    assert.equal(reads.isLatest(before), false);
  });
});

describe("clearSameCodeMemory", () => {
  it("lets the same code be scanned again at once", () => {
    const processing = { current: false };
    const lastScan = { current: "" };
    assert.equal(tryBeginScan(processing, lastScan, "ABC"), true);
    endScan(processing);
    // The camera's cooldown would ignore it now.
    assert.equal(tryBeginScan(processing, lastScan, "ABC"), false);

    let cancelled = 0;
    clearSameCodeMemory(lastScan, () => {
      cancelled += 1;
    });
    assert.equal(cancelled, 1, "the pending cooldown timer is cancelled");
    assert.equal(tryBeginScan(processing, lastScan, "ABC"), true);
  });
});
