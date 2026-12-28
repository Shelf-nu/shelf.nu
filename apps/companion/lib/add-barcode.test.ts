/**
 * Tests for the pure logic behind the "add a code" screen: access, camera
 * symbology mapping, typed and scanned value checks, error text and the
 * screen's reducer.
 *
 * Runs under Node's test runner via tsx, so this file and the module it tests
 * must not import React Native, Expo, or `@/`-aliased paths.
 *
 * @see ./add-barcode.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getExternalQrValueWarning } from "@shelf/barcodes";

import {
  addBarcodeErrorText,
  addBarcodeReducer,
  addCodeAccess,
  addFailedAfterLeavingAlert,
  noAddonNote,
  barcodeTypeFromCamera,
  checkTypedCode,
  initialAddBarcodeState,
  resolveAddBarcodeScan,
  type AddBarcodeScanOutcome,
} from "./add-barcode";

const S = "https://app.example.test";

test("addCodeAccess hides without update permission and disables without the add-on", () => {
  assert.equal(
    addCodeAccess({ canUpdate: false, barcodesEnabled: true }),
    "hidden"
  );
  assert.equal(
    addCodeAccess({ canUpdate: false, barcodesEnabled: false }),
    "hidden"
  );
  assert.equal(
    addCodeAccess({ canUpdate: true, barcodesEnabled: false }),
    "disabled"
  );
  assert.equal(
    addCodeAccess({ canUpdate: true, barcodesEnabled: true }),
    "enabled"
  );
});

test("barcodeTypeFromCamera maps every camera name, case-insensitively", () => {
  assert.equal(barcodeTypeFromCamera("code128"), "Code128");
  assert.equal(barcodeTypeFromCamera("CODE39"), "Code39");
  assert.equal(barcodeTypeFromCamera("datamatrix"), "DataMatrix");
  assert.equal(barcodeTypeFromCamera("ean13"), "EAN13");
  assert.equal(barcodeTypeFromCamera("qr"), "ExternalQR");
  assert.equal(barcodeTypeFromCamera("org.iso.QRCode"), "ExternalQR");
  assert.equal(barcodeTypeFromCamera("org.iso.Code128"), "Code128");
  assert.equal(barcodeTypeFromCamera("org.iso.Code39"), "Code39");
  assert.equal(barcodeTypeFromCamera("org.iso.DataMatrix"), "DataMatrix");
  assert.equal(barcodeTypeFromCamera("org.gs1.EAN-13"), "EAN13");
  assert.equal(barcodeTypeFromCamera("pdf417"), null);
});

test("checkTypedCode normalizes then validates", () => {
  assert.deepEqual(checkTypedCode("Code39", "abc123"), {
    ok: true,
    barcodeType: "Code39",
    value: "ABC123",
    warning: null,
  });
  assert.deepEqual(checkTypedCode("Code128", "AB"), {
    ok: false,
    message: "Code128 barcode must be at least 4 characters",
  });
});

test("checkTypedCode refuses an empty or blank value with the rule's message", () => {
  assert.deepEqual(checkTypedCode("Code128", ""), {
    ok: false,
    message: "Barcode value is required",
  });
  // Code128 does not trim: a blank value fails on its length.
  assert.deepEqual(checkTypedCode("Code128", "   "), {
    ok: false,
    message: "Code128 barcode must be at least 4 characters",
  });
});

test("checkTypedCode warns about a long Code128 value", () => {
  const result = checkTypedCode("Code128", "A".repeat(31));
  assert.equal(result.ok, true);
  if (result.ok) assert.notEqual(result.warning, null);
});

test("checkTypedCode passes the bare-web-address warning for ExternalQR", () => {
  const result = checkTypedCode("ExternalQR", "example.com/abc");
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.warning, getExternalQrValueWarning("example.com/abc"));
    assert.notEqual(result.warning, null);
  }
});

test("resolveAddBarcodeScan normalizes a recognised linear code", () => {
  assert.deepEqual(
    resolveAddBarcodeScan({ data: "abc-1234", type: "code128" }, S),
    { kind: "barcode", barcodeType: "Code128", value: "ABC-1234" }
  );
});

test("resolveAddBarcodeScan refuses an unmapped symbology", () => {
  const outcome = resolveAddBarcodeScan({ data: "x", type: "pdf417" }, S);
  assert.deepEqual(outcome, {
    kind: "refused",
    title: "Code not recognized",
    message: "This code cannot be added. Scan a different code.",
  });
});

test("resolveAddBarcodeScan refuses a value that fails its type's rule", () => {
  const outcome = resolveAddBarcodeScan({ data: "12", type: "code128" }, S);
  assert.equal(outcome.kind, "refused");
  if (outcome.kind === "refused") {
    assert.equal(outcome.title, "Code not valid");
    assert.equal(
      outcome.message,
      "Code128 barcode must be at least 4 characters"
    );
  }
});

test("resolveAddBarcodeScan refuses a Shelf QR link on the active server", () => {
  assert.deepEqual(
    resolveAddBarcodeScan({ data: `${S}/qr/clx1abcdefghij`, type: "qr" }, S),
    {
      kind: "refused",
      title: "Shelf QR code detected",
      message: "This is a Shelf QR code. It cannot be added as an extra code.",
    }
  );
});

test("resolveAddBarcodeScan keeps a QR link on another server as an external QR", () => {
  const data = "https://other.example/qr/clx1abcdefghij";
  assert.deepEqual(resolveAddBarcodeScan({ data, type: "qr" }, S), {
    kind: "barcode",
    barcodeType: "ExternalQR",
    value: data,
  });
});

test("resolveAddBarcodeScan leaves a bare id QR to the server", () => {
  const outcome = resolveAddBarcodeScan(
    { data: "clx1abcdefghij", type: "qr" },
    S
  );
  assert.equal(outcome.kind, "barcode");
  if (outcome.kind === "barcode")
    assert.equal(outcome.barcodeType, "ExternalQR");
});

test("addBarcodeErrorText explains a 404, passes server text and falls back", () => {
  assert.equal(
    addBarcodeErrorText(404, "Not Found"),
    "This server does not support adding codes yet."
  );
  const used = 'This barcode value is already used by "ZZ Test Camera"';
  assert.equal(addBarcodeErrorText(400, used), used);
  assert.equal(
    addBarcodeErrorText(undefined, null),
    "Could not add the code. Try again."
  );
});

test("noAddonNote points everyone but the owner at the owner", () => {
  assert.equal(
    noAddonNote(false),
    "Needs the Alternative Barcodes add-on. Ask your workspace owner."
  );
  assert.equal(
    noAddonNote(true),
    "Needs the Alternative Barcodes add-on. Turn it on in Shelf on the web."
  );
});

test("addFailedAfterLeavingAlert says not added only when the server refused", () => {
  const used = 'This barcode value is already used by "ZZ Test Kit"';
  assert.deepEqual(addFailedAfterLeavingAlert("ZZ Test Camera", used, 400), {
    title: "Code not added",
    body: `The code was not added to ZZ Test Camera. ${used}`,
  });
  assert.equal(
    addFailedAfterLeavingAlert("", used, 400).body,
    `The code was not added to the record. ${used}`
  );
  assert.equal(
    addFailedAfterLeavingAlert("ZZ Test Camera", "Not found", 404).title,
    "Code not added"
  );
});

test("addFailedAfterLeavingAlert treats a timeout status and server errors as unknown", () => {
  for (const status of [408, 500, 502, 504]) {
    assert.equal(
      addFailedAfterLeavingAlert(
        "ZZ Test Camera",
        `Server error (${status})`,
        status
      ).title,
      "Could not confirm the code",
      `status ${status}`
    );
  }
});

test("addFailedAfterLeavingAlert does not claim a result when no answer came back", () => {
  const timedOut = "Request timed out. Check your connection.";
  assert.deepEqual(
    addFailedAfterLeavingAlert("ZZ Test Camera", timedOut, undefined),
    {
      title: "Could not confirm the code",
      body: `Shelf could not confirm the code was added to ZZ Test Camera. Check it before adding the code again. ${timedOut}`,
    }
  );
  assert.equal(
    addFailedAfterLeavingAlert("", timedOut, undefined).body,
    `Shelf could not confirm the code was added to the record. Check it before adding the code again. ${timedOut}`
  );
});

test("reducer: submit is guarded against a double submit", () => {
  const failed = addBarcodeReducer(
    { ...initialAddBarcodeState, submitError: "old" },
    { type: "submit" }
  );
  assert.equal(failed.submitting, true);
  assert.equal(failed.submitError, null);
  assert.equal(addBarcodeReducer(failed, { type: "submit" }), failed);
});

test("reducer: submit_failed, scanned and scan_again", () => {
  const submitting = addBarcodeReducer(initialAddBarcodeState, {
    type: "submit",
  });
  const failed = addBarcodeReducer(submitting, {
    type: "submit_failed",
    message: "nope",
  });
  assert.equal(failed.submitting, false);
  assert.equal(failed.submitError, "nope");

  const outcome: AddBarcodeScanOutcome = {
    kind: "barcode",
    barcodeType: "Code128",
    value: "ABCD",
  };
  const scanned = addBarcodeReducer(failed, { type: "scanned", outcome });
  assert.deepEqual(scanned.scan, outcome);

  const again = addBarcodeReducer(scanned, { type: "scan_again" });
  assert.equal(again.scan, null);
  assert.equal(again.submitError, null);
});

test("reducer: starts with nothing added", () => {
  assert.equal(initialAddBarcodeState.added, false);
});

test("reducer: submitted clears submitting and the error and records the add", () => {
  const submitting = addBarcodeReducer(
    { ...initialAddBarcodeState, submitError: "old" },
    { type: "submit" }
  );
  const added = addBarcodeReducer(
    { ...submitting, submitError: "stale" },
    { type: "submitted" }
  );
  assert.equal(added.submitting, false);
  assert.equal(added.added, true);
  assert.equal(added.submitError, null);
});

test("reducer: submit_failed is the same action whether or not the screen is focused", () => {
  // The reducer has no focus input: one action, one result, so a failure that
  // lands while the person is on another tab still clears the spinner.
  const submitting = addBarcodeReducer(initialAddBarcodeState, {
    type: "submit",
  });
  const action = { type: "submit_failed", message: "nope" } as const;
  assert.deepEqual(addBarcodeReducer(submitting, action), {
    ...submitting,
    submitting: false,
    submitError: "nope",
    added: false,
  });
});

test("reducer: editing the form clears a submit error", () => {
  const withError = { ...initialAddBarcodeState, submitError: "boom" };
  assert.equal(initialAddBarcodeState.barcodeType, "Code128");
  const actions = [
    { type: "set_value", value: "x" },
    { type: "set_type", barcodeType: "Code39" },
    { type: "tab", tab: "scan" },
  ] as const;
  for (const action of actions) {
    assert.equal(addBarcodeReducer(withError, action).submitError, null);
  }
  assert.equal(
    addBarcodeReducer(withError, { type: "set_value", value: "x" }).value,
    "x"
  );
  assert.equal(
    addBarcodeReducer(withError, { type: "tab", tab: "scan" }).tab,
    "scan"
  );
});
