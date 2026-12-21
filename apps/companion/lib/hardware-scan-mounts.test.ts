/**
 * Source checks for where hardware scans are caught. The screens cannot be
 * mounted under Node's test runner, so this reads their source: each scan
 * screen mounts one catcher, sends hardware scans through its own scan
 * handler marked as hardware, and hands its queue to every units or count
 * sheet a scan can open, so a trigger press never types into those fields.
 *
 * @see {@link file://./hardware-scanner.ts}
 * @see {@link file://../components/scanner/hardware-scan-catcher.tsx}
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

/** Reads a companion source file by its path from the app root. */
function read(relativePath: string): string {
  return readFileSync(path.resolve(__dirname, "..", relativePath), "utf8");
}

/** Every `<QuantityInputSheet ... />` element in a file, as text. */
function quantitySheets(source: string): string[] {
  return source.match(/<QuantityInputSheet\b[\s\S]*?\/>/g) ?? [];
}

const SCREENS = [
  "components/scanner/scanner-screen.tsx",
  "app/(tabs)/audits/scan.tsx",
];

describe("hardware scan catchers on the scan screens", () => {
  for (const file of SCREENS) {
    describe(file, () => {
      const source = read(file);

      it("mounts one catcher fed by the screen's queue", () => {
        assert.equal(source.match(/<HardwareScanCatcher\b/g)?.length, 1);
        assert.match(source, /onCode=\{hardwareScans\.push\}/);
        assert.match(source, /useHardwareScanQueue\(/);
      });

      it("drops typed text on a workspace switch", () => {
        assert.match(source, /resetKey=\{/);
      });

      it("sends hardware scans through the scan handler marked as hardware", () => {
        assert.match(
          source,
          /handleBarCodeScanned\(\{ data: code, source: "hardware" \}\)/
        );
      });

      it("hands the queue to every units or count sheet", () => {
        const sheets = quantitySheets(source);
        assert.ok(sheets.length > 0);
        for (const sheet of sheets) {
          assert.match(sheet, /onHardwareScan=\{hardwareScans\.push\}/);
          // A switch must reach the sheet's catcher too, before it unmounts.
          assert.match(sheet, /hardwareScanScope=\{/);
        }
      });

      it("sets every count with the pad, never a text field", () => {
        for (const sheet of quantitySheets(source)) {
          assert.match(sheet, /entry="pad"/);
        }
      });
    });
  }
});

describe("a scan never opens a sheet", () => {
  // A quantity row counts 1 per scan, so no units or count sheet opens on a
  // scan: the operator opens the pad from the row's count, and a scanner's
  // next trigger press can never type into a field.
  it("on the booking scanner", () => {
    const source = read("components/scanner/scanner-screen.tsx");
    assert.doesNotMatch(source, /setQtyPrompt|promptQuantityForScan/);
  });

  it("on the audit scanner", () => {
    const source = read("app/(tabs)/audits/scan.tsx");
    assert.doesNotMatch(source, /setCountFromHardware|pendingCommitRef/);
  });
});

describe("audit completion", () => {
  const source = read("app/(tabs)/audits/scan.tsx");

  it("counts scanner codes not looked up yet in both completion guards", () => {
    assert.match(source, /const hardwarePending = hardwareScans\.backlog\(\);/);
    assert.match(
      source,
      /scanQueueRef\.current\.length > 0 \|\| hardwarePending > 0/
    );
    assert.match(
      source,
      /const pendingCount =\s*scanQueueRef\.current\.length \+ hardwareScans\.backlog\(\);/
    );
  });
});

describe("waiting codes and switches", () => {
  it("are cleared on a workspace or action switch", () => {
    const scan = read("components/scanner/scanner-screen.tsx");
    assert.match(
      scan,
      /hardwareScans\.clear\(\);\s*\}, \[currentOrg\?\.id, action, hardwareScans\]\);/
    );
    assert.match(scan, /resetKey=\{hardwareScanScope\}/);
    assert.match(
      scan,
      /const hardwareScanScope = `\$\{currentOrg\?\.id \?\? ""\}:\$\{action\}`;/
    );
    const audit = read("app/(tabs)/audits/scan.tsx");
    assert.match(
      audit,
      /hardwareScans\.clear\(\);\s*\}, \[currentOrg\?\.id, hardwareScans\]\);/
    );
  });
});

describe("booking submits on the scan screen", () => {
  const source = read("components/scanner/scanner-screen.tsx");

  it("holds scanner codes while a send or its result dialog is open", () => {
    const start = source.indexOf("const canTakeHardwareScan = useCallback(");
    const predicate = source.slice(start, start + 600);
    for (const guard of [
      // A quantity row's units lookup runs under the processing lock.
      "!isProcessingRef.current",
      "!ackPendingRef.current",
      "!sendingRef.current",
      "!bookingRefreshPendingRef.current",
    ]) {
      assert.ok(predicate.includes(guard), guard);
    }
    // Each booking result dialog sets the hold before it shows and its OK
    // releases it: four dialogs, four pairs.
    assert.equal(source.match(/ackPendingRef\.current = true;/g)?.length, 4);
    assert.equal(source.match(/ackPendingRef\.current = false;/g)?.length, 4);
    // The send hold is set in the commit that starts the send.
    assert.match(
      source,
      /useLayoutEffect\(\(\) => \{\s*sendingRef\.current = isSubmitting \|\| isBookingSubmitting;/
    );
  });

  it("drops camera frames while the post-send refresh is pending", () => {
    assert.match(
      source,
      /if \(bookingRefreshPendingRef\.current\) return;\s*if \(!tryBeginScan/
    );
  });

  it("reads again when a later read owns the booking", () => {
    // The hold lifts only after a post-send read applied; a superseded one
    // is re-issued as the newest read instead of lifting it.
    assert.match(
      source,
      /if \(result === "superseded"\) \{[\s\S]{0,300}refreshAfterSend\(\);\s*return;/
    );
  });

  it("refuses every booking submit while a scan is still looked up", () => {
    for (const handler of [
      "handleBookingAdd",
      "handleBookingFulfil",
      "handleBookingCheckin",
      "handleBookingCheckout",
      "submitBookingFulfil",
      "submitBookingCheckout",
    ]) {
      const start = source.indexOf(`const ${handler} = `);
      assert.ok(start >= 0, handler);
      const head = source.slice(start, start + 600);
      assert.match(head, /refuseWhileScanning\(\)/, handler);
    }
  });

  it("reads a quantity row's booking units under the scan lock", () => {
    // The lookup keeps the scan lock until the row is added, so submits and
    // scanner input wait for it, and a second scan of the same asset counts
    // on the row instead of starting a second lookup.
    assert.match(
      source,
      /await addBookingQuantityRow\([^)]*\);\s+finalizeScan\(\);/
    );
  });

  it("stays on the scanner while scanner codes are still waiting", () => {
    // Every finished flow leaves through leaveAfterSubmit
    // (booking-scan-route.test.ts), so the check lives there.
    const start = source.indexOf("const leaveAfterSubmit = ");
    const body = source.slice(start, source.indexOf("returnToBooking", start));
    assert.match(body, /queue\.backlog\(\) > 0/);
    assert.match(source, /hardwareQueueRef\.current = hardwareScans;/);
  });

  it("holds waiting codes until the refreshed booking is applied", () => {
    const start = source.indexOf("const leaveAfterSubmit = ");
    const body = source.slice(start, source.indexOf("\n  };\n", start));
    assert.match(body, /bookingRefreshPendingRef\.current = true;/);
    assert.match(source, /!bookingRefreshPendingRef\.current,/);
    // Submits are held too, and the wait is visible.
    assert.match(
      source,
      /const refuseWhileScanning = \(\) => \{\s*if \(bookingRefreshPendingRef\.current\)/
    );
    assert.match(source, /Refreshing booking\.\.\./);
    // Only the post-send refresh itself lifts the hold, not an older read.
    assert.match(
      source,
      /if \(!postSendBookingAppliedRef\.current\) return;\s*postSendBookingAppliedRef\.current = false;\s*bookingRefreshPendingRef\.current = false;/
    );
    // The failed-refresh alert cannot be dismissed without a choice.
    assert.match(source, /\{ cancelable: false \}/);
  });

  it("applies only the newest booking read", () => {
    // Every read takes a number; an older answer never replaces a newer one.
    assert.equal(source.match(/= \+\+bookingReadSeqRef\.current;/g)?.length, 3);
    assert.match(
      source,
      /if \(read !== bookingReadSeqRef\.current\) return "superseded";/
    );
    assert.equal(
      source.match(/if \(freshRead === bookingReadSeqRef\.current\) \{/g)
        ?.length,
      2
    );
  });

  it("drops the post-send hold on a workspace switch", () => {
    const start = source.indexOf("activeOrgIdRef.current = currentOrg?.id;");
    const effect = source.slice(start - 1200, start);
    assert.match(effect, /bookingRefreshPendingRef\.current = false;/);
    assert.match(effect, /postSendBookingAppliedRef\.current = false;/);
  });

  it("never leaves the scanner open on the pre-send booking", () => {
    // A failed refresh offers only a retry (the same refresh again) or going
    // back; it does not drop the waiting codes and reopen scanning.
    const start = source.indexOf("const leaveAfterSubmit = ");
    const body = source.slice(start, source.indexOf("\n  };\n", start));
    assert.match(body, /\{ text: "Try again", onPress: refreshAfterSend \}/);
    assert.doesNotMatch(body, /queue\.clear\(\)/);
    assert.match(body, /if \(!scannerMountedRef\.current\) return;/);
    assert.match(body, /activeOrgIdRef\.current !== originOrgId/);
  });
});

describe("QuantityInputSheet", () => {
  const source = read("components/quantity-input-sheet.tsx");

  it("focuses its field on open only when asked to, and never on the pad", () => {
    assert.match(
      source,
      /if \(focusOnOpen && !isPad\) inputRef\.current\?\.focus\(\)/
    );
  });

  it("drops a code still settling in the sheet when the scope changes", () => {
    assert.match(source, /resetKey=\{hardwareScanScope\}/);
  });

  it("catches hardware scans inside the sheet when given a queue", () => {
    assert.match(
      source,
      /<HardwareScanCatcher\b[\s\S]*?onCode=\{onHardwareScan\}/
    );
  });
});

describe("HardwareScanCatcher", () => {
  const source = read("components/scanner/hardware-scan-catcher.tsx");

  it("never opens the on-screen keyboard and keeps focus after Enter", () => {
    assert.match(source, /showSoftInputOnFocus=\{false\}/);
    assert.match(source, /submitBehavior="submit"/);
  });

  it("lets go of focus while the app is in the background", () => {
    // A focused field gets the on-screen keyboard when the app returns.
    assert.match(source, /setAppActive\(next === "active"\)/);
    assert.match(source, /const holdsFocus = active && appActive;/);
    assert.match(source, /keeper\.setActive\(holdsFocus\)/);
  });

  it("hands over a finished code when keys stop arriving", () => {
    // A sheet closing or the screen going inactive must not lose a code
    // whose Enter already arrived.
    assert.match(source, /if \(!holdsFocus\) collector\.flush\(\);/);
  });

  it("releases the field when Android shows a keyboard for it anyway", () => {
    assert.match(source, /Keyboard\.addListener\(\s*"keyboardDidShow"/);
    assert.match(source, /now - lastRelease < 1_000/);
  });

  it("reopens the input connection after releasing an unwanted keyboard", () => {
    // Android can refocus the field natively without a connection; a JS
    // blur and focus afterwards opens a fresh one.
    assert.match(source, /field\.blur\(\);\s*field\.focus\(\);/);
  });

  it("takes focus back when another field's keyboard closes", () => {
    assert.match(source, /Keyboard\.addListener\(\s*"keyboardDidHide"/);
  });
});
