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
  editedRowListed,
  postSendNextStep,
  readBookingForScanner,
  refreshFailedMessage,
  runPostSendRefresh,
  scanListTaps,
  submitRefusalAlert,
  submitListChanged,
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
  const clear = {
    refreshPending: false,
    processing: false,
    qtyLookups: 0,
    backlog: 0,
    listChanged: false,
  };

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

  it("waits for a scanner code that is not looked up yet", () => {
    assert.equal(bookingSubmitRefusal({ ...clear, backlog: 1 }), "scanning");
  });

  it("refuses a confirm when the list changed behind its dialog", () => {
    assert.equal(
      bookingSubmitRefusal({ ...clear, listChanged: true }),
      "list-changed"
    );
  });

  it("names the refresh first, then a running scan", () => {
    assert.equal(
      bookingSubmitRefusal({
        refreshPending: true,
        processing: true,
        qtyLookups: 1,
        backlog: 1,
        listChanged: true,
      }),
      "refreshing"
    );
    assert.equal(
      bookingSubmitRefusal({ ...clear, backlog: 1, listChanged: true }),
      "scanning"
    );
  });
});

describe("submitListChanged", () => {
  const lens = { type: "asset", targetId: "a1", bookingQuantity: null };
  const kit = { type: "kit", targetId: "k1" };
  const cable = { type: "asset", targetId: "a2", bookingQuantity: 3 };

  it("sees no change in the same rows, in any order", () => {
    assert.equal(submitListChanged([lens, kit], [kit, lens]), false);
    assert.equal(submitListChanged([], []), false);
  });

  it("sees a row added behind the dialog", () => {
    assert.equal(submitListChanged([lens], [cable, lens]), true);
  });

  it("sees a row removed", () => {
    assert.equal(submitListChanged([lens, kit], [lens]), true);
  });

  it("sees a row swapped for another at the same length", () => {
    assert.equal(submitListChanged([lens, kit], [lens, cable]), true);
  });

  it("sees a units change on a listed row", () => {
    assert.equal(
      submitListChanged([cable], [{ ...cable, bookingQuantity: 4 }]),
      true
    );
  });

  it("tells an asset from a kit with the same id", () => {
    assert.equal(
      submitListChanged([lens], [{ type: "kit", targetId: "a1" }]),
      true
    );
  });

  it("counts a repeated row as many times as it is listed", () => {
    assert.equal(submitListChanged([lens, lens], [lens, kit]), true);
    assert.equal(submitListChanged([lens, kit], [lens, lens]), true);
    assert.equal(submitListChanged([lens, lens], [lens, lens]), false);
  });
});

describe("editedRowListed", () => {
  const items = [{ qrId: "q1" }, { qrId: "q2" }];

  it("is true while the edited row is listed", () => {
    assert.equal(editedRowListed("q2", items), true);
  });

  it("is false once the row left the list", () => {
    assert.equal(editedRowListed("q3", items), false);
  });

  it("is false when no units sheet is open", () => {
    assert.equal(editedRowListed(null, items), false);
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

describe("scanListTaps", () => {
  it("keeps taps while the hidden field may hold focus", () => {
    assert.equal(scanListTaps(true), "always");
  });

  it("lets the first tap close the keyboard while another field is open", () => {
    assert.equal(scanListTaps(false), "never");
  });
});

describe("submitRefusalAlert", () => {
  it("names each reason to wait", () => {
    assert.deepEqual(submitRefusalAlert("refreshing"), {
      title: "Refreshing booking",
      message: "Wait for the booking to refresh, then try again.",
    });
    assert.deepEqual(submitRefusalAlert("list-changed"), {
      title: "The list changed",
      message:
        "A scan was added after you tapped submit. Check the list, then submit again.",
    });
    assert.deepEqual(submitRefusalAlert("scanning"), {
      title: "Still reading a scan",
      message: "Wait for the last scan to finish, then try again.",
    });
  });
});

describe("refreshFailedMessage", () => {
  const base =
    "Scans made during the send are waiting and run once it refreshes. Going back discards them";

  it("says only the waiting scans go when nothing else was scanned", () => {
    assert.equal(refreshFailedMessage(0), `${base}.`);
  });

  it("counts the rows scanned since the send", () => {
    assert.equal(
      refreshFailedMessage(1),
      `${base} and the 1 item scanned since.`
    );
    assert.equal(
      refreshFailedMessage(3),
      `${base} and the 3 items scanned since.`
    );
  });
});

describe("readBookingForScanner", () => {
  /** Runs one read; returns its result and what was applied. */
  async function run({
    answer,
    reads = createReadSequence(),
    workspaceChanged = false,
    before,
  }: {
    answer: () => Promise<{ data?: string | null }>;
    reads?: ReturnType<typeof createReadSequence>;
    workspaceChanged?: boolean;
    before?: () => void;
  }) {
    const applied: string[] = [];
    const result = await readBookingForScanner({
      read: () => {
        before?.();
        return answer();
      },
      reads,
      workspaceChanged: () => workspaceChanged,
      apply: (data) => applied.push(data),
    });
    return { result, applied };
  }

  it("applies a successful read", async () => {
    assert.deepEqual(await run({ answer: async () => ({ data: "B1" }) }), {
      result: "applied",
      applied: ["B1"],
    });
  });

  it("fails without data, on an error, or after a workspace switch", async () => {
    for (const answer of [
      async () => ({ data: null }),
      async () => ({}),
      async () => {
        throw new Error("offline");
      },
    ]) {
      assert.deepEqual(await run({ answer }), {
        result: "failed",
        applied: [],
      });
    }
    assert.deepEqual(
      await run({
        answer: async () => ({ data: "B1" }),
        workspaceChanged: true,
      }),
      { result: "failed", applied: [] }
    );
  });

  it("gives a failed read's number back", async () => {
    const reads = createReadSequence();
    const earlier = reads.begin();
    await run({ answer: async () => ({ data: null }), reads });
    assert.equal(reads.isLatest(earlier), true);
  });

  it("does not apply an answer a later read superseded", async () => {
    const reads = createReadSequence();
    assert.deepEqual(
      await run({
        answer: async () => ({ data: "OLD" }),
        reads,
        before: () => reads.begin(),
      }),
      { result: "superseded", applied: [] }
    );
  });
});

describe("runPostSendRefresh", () => {
  /** A refresh whose reads answer from a script; records what it did. */
  function rig(results: BookingReadResultForTest[]) {
    const log: string[] = [];
    let mounted = true;
    let switched = false;
    let retry: (() => void) | null = null;
    const pending: Array<(r: BookingReadResultForTest) => void> = [];
    runPostSendRefresh({
      read: () => {
        log.push("read");
        return new Promise((resolve) => pending.push(resolve));
      },
      hold: (on) => log.push(on ? "hold" : "release"),
      setRefreshing: (on) => log.push(on ? "spinner" : "no spinner"),
      stillMounted: () => mounted,
      workspaceChanged: () => switched,
      ask: (again) => {
        log.push("ask");
        retry = again;
      },
    });
    return {
      log,
      async answer() {
        const next = results.shift();
        assert.ok(next, "a scripted answer");
        pending.shift()?.(next);
        await new Promise((resolve) => setImmediate(resolve));
      },
      unmount: () => {
        mounted = false;
      },
      switchWorkspace: () => {
        switched = true;
      },
      retry: () => retry?.(),
    };
  }
  type BookingReadResultForTest = "applied" | "superseded" | "failed";

  it("holds input and shows the spinner, then waits for the commit when applied", async () => {
    const r = rig(["applied"]);
    await r.answer();
    assert.deepEqual(r.log, ["hold", "spinner", "read", "no spinner"]);
  });

  it("reads again when a newer read owns the booking", async () => {
    const r = rig(["superseded", "applied"]);
    await r.answer();
    await r.answer();
    assert.deepEqual(r.log, [
      "hold",
      "spinner",
      "read",
      "no spinner",
      "hold",
      "spinner",
      "read",
      "no spinner",
    ]);
  });

  it("asks after a failed read, and its retry reads again", async () => {
    const r = rig(["failed", "applied"]);
    await r.answer();
    assert.deepEqual(r.log.slice(-2), ["no spinner", "ask"]);
    r.retry();
    await r.answer();
    assert.deepEqual(r.log.slice(4), [
      "ask",
      "hold",
      "spinner",
      "read",
      "no spinner",
    ]);
  });

  it("releases the hold without asking after a workspace switch", async () => {
    const r = rig(["failed"]);
    r.switchWorkspace();
    await r.answer();
    assert.deepEqual(r.log.slice(-2), ["no spinner", "release"]);
  });

  it("does nothing more once the scanner closed", async () => {
    const r = rig(["failed"]);
    r.unmount();
    await r.answer();
    assert.deepEqual(r.log, ["hold", "spinner", "read"]);
  });
});
