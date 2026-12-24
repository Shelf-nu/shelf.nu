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
  createBookingLoad,
  createHeldAlert,
  editedRowListed,
  postSendNextStep,
  readBookingForScanner,
  refreshFailedMessage,
  runPostSendRefresh,
  scanListTaps,
  sourceSheetStays,
  submitRefusalAlert,
  submitListChanged,
  whenAppActive,
  type AlertHold,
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
    bookingLoading: false,
    refusalShown: false,
  };

  it("holds the next code while anything is running", () => {
    eachBlocks(bookingScannerCanTakeScan, clear, {
      processing: true,
      qtyLookups: 1,
      qtyPromptOpening: true,
      ackPending: true,
      sending: true,
      refreshPending: true,
      bookingLoading: true,
      refusalShown: true,
    });
  });

  it("holds while any units-sheet lookup is still running", () => {
    assert.equal(bookingScannerCanTakeScan({ ...clear, qtyLookups: 2 }), false);
  });
});

describe("createBookingLoad", () => {
  /** A booking read that ends when told to. */
  function read() {
    let end!: (result: "applied" | "superseded" | "failed") => void;
    const promise = new Promise<"applied" | "superseded" | "failed">(
      (resolve) => {
        end = resolve;
      }
    );
    return {
      promise,
      end: async (result: "applied" | "superseded" | "failed") => {
        end(result);
        await promise;
      },
    };
  }

  it("holds codes only while the booking can still arrive", async () => {
    const load = createBookingLoad();
    assert.equal(load.onItsWay(), false, "nothing was asked for");
    const first = read();
    load.track(first.promise);
    assert.equal(load.onItsWay(), true, "running");
    await first.end("failed");
    assert.equal(load.onItsWay(), false, "a failed read must not hold codes");
    const again = read();
    load.track(again.promise);
    assert.equal(load.onItsWay(), true, "read again");
    await again.end("applied");
    assert.equal(load.onItsWay(), true, "set, but maybe not on screen yet");
  });

  it("does not hold codes for a read that was overtaken", async () => {
    const load = createBookingLoad();
    const only = read();
    load.track(only.promise);
    await only.end("superseded");
    assert.equal(load.onItsWay(), false);
  });

  it("ignores an older read that ends late", async () => {
    const load = createBookingLoad();
    const old = read();
    const newer = read();
    load.track(old.promise);
    load.track(newer.promise);
    await old.end("failed");
    assert.equal(load.onItsWay(), true, "the newer read still runs");
    await newer.end("failed");
    assert.equal(load.onItsWay(), false);
  });
});

describe("auditCanTakeScan", () => {
  const clear: AuditScannerBusyState = {
    processing: false,
    recoveryPending: false,
    completing: false,
    refusalShown: false,
  };

  it("holds the next code during a lookup, the Resume prompt, completion and a fresh error", () => {
    eachBlocks(auditCanTakeScan, clear, {
      processing: true,
      recoveryPending: true,
      completing: true,
      refusalShown: true,
    });
  });
});

describe("bookingSubmitRefusal", () => {
  const clear = {
    refreshPending: false,
    processing: false,
    cameraLookupAtTap: false,
    qtyLookups: 0,
    unitsSheetOpen: false,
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

  it("lets the tap pass a camera lookup, whose new item the confirm refuses", () => {
    const lens = { type: "asset", targetId: "lens" };
    const tripod = { type: "asset", targetId: "tripod" };
    const shown = [lens];
    const running = { ...clear, processing: true };
    assert.equal(
      bookingSubmitRefusal({ ...running, cameraLookupAtTap: true }),
      null
    );
    // Confirmed while it still runs, and after it ended: a listed label read
    // again changes nothing, a new item does.
    assert.equal(bookingSubmitRefusal(running), "scanning");
    const confirmed = (now: (typeof lens)[]) =>
      bookingSubmitRefusal({
        ...clear,
        listChanged: submitListChanged(shown, now),
      });
    assert.equal(confirmed([lens]), null);
    assert.equal(confirmed([lens, tripod]), "list-changed");
  });

  it("holds the tap for other scans while a camera lookup runs", () => {
    const tap = { ...clear, processing: true, cameraLookupAtTap: true };
    for (const other of [
      { qtyLookups: 1 },
      { unitsSheetOpen: true },
      { backlog: 1 },
    ]) {
      assert.equal(bookingSubmitRefusal({ ...tap, ...other }), "scanning");
    }
  });

  it("waits for the units sheet a scan opened", () => {
    // Its row is not in the list yet: the request would leave it out.
    assert.equal(
      bookingSubmitRefusal({ ...clear, unitsSheetOpen: true }),
      "scanning"
    );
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
        cameraLookupAtTap: true,
        qtyLookups: 1,
        unitsSheetOpen: true,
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

describe("sourceSheetStays", () => {
  it("keeps the answers only while a running lookup is all it waits for", () => {
    assert.equal(sourceSheetStays("scanning", 0), true);
    // A waiting code runs only once the sheet is closed.
    assert.equal(sourceSheetStays("scanning", 1), false);
    assert.equal(sourceSheetStays("list-changed", 0), false);
    assert.equal(sourceSheetStays("refreshing", 0), false);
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
    workspaceChanged = false,
    overtaken = false,
  }: {
    answer: () => Promise<{ data?: string | null }>;
    workspaceChanged?: boolean;
    overtaken?: boolean;
  }) {
    const applied: string[] = [];
    const result = await readBookingForScanner({
      read: answer,
      workspaceChanged: () => workspaceChanged,
      apply: (data) => {
        if (overtaken) return false;
        applied.push(data);
        return true;
      },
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

  it("says so when a newer read or a patch overtook the answer", async () => {
    assert.deepEqual(
      await run({ answer: async () => ({ data: "OLD" }), overtaken: true }),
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
    const pending: ((r: BookingReadResultForTest) => void)[] = [];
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

  it("changes nothing when the operator tries again after a switch", async () => {
    // The new workspace has no send of its own that would lift a hold.
    const r = rig(["failed"]);
    await r.answer();
    r.switchWorkspace();
    const before = [...r.log];
    r.retry();
    assert.deepEqual(r.log, before);
  });

  it("leaves the new workspace's hold and spinner alone after a switch", async () => {
    // The switch lifted this refresh's hold; one set since is another send's.
    const r = rig(["failed"]);
    r.switchWorkspace();
    await r.answer();
    assert.deepEqual(r.log, ["hold", "spinner", "read"]);
  });

  it("does nothing more once the scanner closed", async () => {
    const r = rig(["failed"]);
    r.unmount();
    await r.answer();
    assert.deepEqual(r.log, ["hold", "spinner", "read"]);
  });
});

/** An app whose state the test changes, and the alerts it was asked to show. */
function fakeApp(currentState: string) {
  const listeners = new Set<(next: string) => void>();
  const shown: {
    title: string;
    buttons: { text?: string; onPress?: () => void }[];
    onDismiss: () => void;
  }[] = [];
  const app = {
    currentState,
    addEventListener: (_: "change", listener: (next: string) => void) => {
      listeners.add(listener);
      return { remove: () => void listeners.delete(listener) };
    },
  };
  return {
    app,
    shown,
    listeners,
    become(next: string) {
      app.currentState = next;
      for (const listener of [...listeners]) listener(next);
    },
    show: createHeldAlert(app, (title, _message, buttons, { onDismiss }) => {
      shown.push({ title, buttons, onDismiss });
    }),
  };
}

describe("createHeldAlert", () => {
  it("holds until a button is pressed, and releases before its action", () => {
    const { show, shown } = fakeApp("active");
    const hold: AlertHold = { current: null };
    const seen: boolean[] = [];
    show(hold, "Done", "", [
      { text: "Cancel" },
      { text: "OK", onPress: () => seen.push(hold.current === null) },
    ]);
    assert.notEqual(hold.current, null);
    shown[0].buttons[1].onPress?.();
    assert.deepEqual(seen, [true]);

    show(hold, "Done", "", [{ text: "Cancel" }]);
    shown[1].buttons[0].onPress?.();
    assert.equal(hold.current, null);
  });

  it("releases when Android replaces the alert, but only its own hold", () => {
    const { show, shown } = fakeApp("active");
    const hold: AlertHold = { current: null };
    show(hold, "First", "", [{ text: "OK" }]);
    show(hold, "Second", "", [{ text: "OK" }]);
    // The replaced alert reports after the next one is up.
    shown[0].onDismiss();
    assert.notEqual(hold.current, null);
    shown[1].onDismiss();
    assert.equal(hold.current, null);
  });

  it("shows an alert asked for in the background on return, once", () => {
    for (const away of ["background", "inactive"]) {
      const phone = fakeApp(away);
      const hold: AlertHold = { current: null };
      phone.show(hold, "Checked In", "", [{ text: "OK" }]);
      assert.equal(phone.shown.length, 0);
      // A waiting scanner code must not run before the result is read.
      assert.notEqual(hold.current, null);

      phone.become("inactive");
      assert.equal(phone.shown.length, 0);
      phone.become("active");
      assert.deepEqual(
        phone.shown.map((alert) => alert.title),
        ["Checked In"]
      );
      phone.shown[0].buttons[0].onPress?.();
      assert.equal(hold.current, null);

      phone.become("background");
      phone.become("active");
      assert.equal(phone.shown.length, 1);
      assert.equal(phone.listeners.size, 0);
    }
  });
});

describe("whenAppActive", () => {
  it("runs at once in front, or while the state is not known yet", () => {
    for (const state of ["active", "unknown"]) {
      let runs = 0;
      whenAppActive(fakeApp(state).app, () => (runs += 1));
      assert.equal(runs, 1, state);
    }
  });
});
