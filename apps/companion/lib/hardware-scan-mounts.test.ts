/**
 * Wiring checks for hardware scans on the scan screens.
 *
 * The decisions (when a screen's hidden field may hold focus, when it may
 * take a waiting code, why a booking submit waits, what follows a post-send
 * read) are pure functions with behaviour tests in `hardware-scan-gates.test.ts`
 * and `hardware-scanner.test.ts`. The screens cannot be mounted under Node's
 * test runner, so this file checks only that they are wired to those
 * decisions where a missing line would lose a scan silently: each check names
 * a function, a JSX element or a button's `onPress`, and reads that node's
 * own statements or attributes from the TypeScript syntax tree.
 *
 * @see {@link file://./hardware-scan-gates.ts}
 * @see {@link file://./hardware-scanner.ts}
 * @see {@link file://../components/scanner/hardware-scan-catcher.tsx}
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";

/** Parses a companion source file by its path from the app root. */
function parse(relativePath: string): ts.SourceFile {
  const file = path.resolve(__dirname, "..", relativePath);
  return ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
}

/** Every node in the tree that passes `match`. */
function findAll<T extends ts.Node>(
  root: ts.Node,
  match: (node: ts.Node) => node is T
): T[] {
  const found: T[] = [];
  const visit = (node: ts.Node) => {
    if (match(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

/** Collapses whitespace, so checks do not depend on line breaks. */
function flat(node: ts.Node): string {
  return node.getText().replace(/\s+/g, " ");
}

/** The initializer of the variable declared as `name` (exactly one). */
function constNamed(root: ts.Node, name: string): ts.Expression {
  const decls = findAll(
    root,
    (n): n is ts.VariableDeclaration =>
      ts.isVariableDeclaration(n) && n.name.getText() === name
  );
  assert.equal(decls.length, 1, `one declaration of ${name}`);
  assert.ok(decls[0].initializer, `${name} has a value`);
  return decls[0].initializer;
}

/** The body of a function value, unwrapping `useCallback(fn, deps)`. */
function functionBody(value: ts.Expression): ts.ConciseBody {
  let fn: ts.Node = value;
  if (ts.isCallExpression(fn)) fn = fn.arguments[0];
  assert.ok(
    ts.isArrowFunction(fn) || ts.isFunctionExpression(fn),
    "a function value"
  );
  return fn.body;
}

/** The statements of a function value's block body, flattened. */
function statementsOf(value: ts.Expression): string[] {
  const body = functionBody(value);
  assert.ok(ts.isBlock(body), "a block body");
  return body.statements.map(flat);
}

/** The `onPress` function of the Alert button labelled `text`. */
function onPressOf(root: ts.Node, text: string): ts.Expression {
  const buttons = findAll(
    root,
    (n): n is ts.ObjectLiteralExpression =>
      ts.isObjectLiteralExpression(n) &&
      n.properties.some(
        (p) =>
          ts.isPropertyAssignment(p) &&
          p.name.getText() === "text" &&
          p.initializer.getText() === `"${text}"`
      )
  );
  assert.equal(buttons.length, 1, `one "${text}" button`);
  const onPress = buttons[0].properties.find(
    (p): p is ts.PropertyAssignment =>
      ts.isPropertyAssignment(p) && p.name.getText() === "onPress"
  );
  assert.ok(onPress, `"${text}" has an onPress`);
  return onPress.initializer;
}

/** Every JSX element (opening or self-closing) named `tag`. */
function elements(
  root: ts.Node,
  tag: string
): (ts.JsxOpeningElement | ts.JsxSelfClosingElement)[] {
  return findAll(
    root,
    (n): n is ts.JsxOpeningElement | ts.JsxSelfClosingElement =>
      (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) &&
      n.tagName.getText() === tag
  );
}

/** The flattened value of attribute `name` on a JSX element, or null. */
function attr(
  el: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  name: string
): string | null {
  for (const a of el.attributes.properties) {
    if (ts.isJsxAttribute(a) && a.name.getText() === name) {
      return a.initializer ? flat(a.initializer) : "true";
    }
  }
  return null;
}

/** The `Alert.alert(...)` statement titled `title` inside `root`. */
function alertTitled(root: ts.Node, title: string): ts.ExpressionStatement {
  const alerts = findAll(
    root,
    (n): n is ts.ExpressionStatement =>
      ts.isExpressionStatement(n) &&
      ts.isCallExpression(n.expression) &&
      n.expression.expression.getText() === "Alert.alert" &&
      n.expression.arguments[0]?.getText() === `"${title}"`
  );
  assert.equal(alerts.length, 1, `one "${title}" alert`);
  return alerts[0];
}

/** The function declared as `name` (a `function` statement). */
function functionNamed(root: ts.Node, name: string): ts.FunctionDeclaration {
  const found = findAll(
    root,
    (n): n is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(n) && n.name?.getText() === name
  );
  assert.equal(found.length, 1, `one function ${name}`);
  return found[0];
}

/** The statement right before `node` in its block. */
function previousStatement(node: ts.Node): string | null {
  let stmt: ts.Node = node;
  while (stmt.parent && !ts.isBlock(stmt.parent)) stmt = stmt.parent;
  const block = stmt.parent as ts.Block | undefined;
  if (!block) return null;
  const i = block.statements.indexOf(stmt as ts.Statement);
  return i > 0 ? flat(block.statements[i - 1]) : null;
}

const BOOKING = "components/scanner/scanner-screen.tsx";
const AUDIT = "app/(tabs)/audits/scan.tsx";

describe("both scan screens", () => {
  for (const file of [BOOKING, AUDIT]) {
    describe(file, () => {
      const source = parse(file);

      it("mount a catcher fed by the screen's queue and touch signal", () => {
        const [catcher, ...more] = elements(source, "HardwareScanCatcher");
        assert.ok(catcher, "a catcher is mounted");
        assert.deepEqual(more, [], "and only one");
        assert.equal(attr(catcher, "active"), "{hardwareScanActive}");
        assert.equal(attr(catcher, "queue"), "{hardwareScans}");
        assert.equal(attr(catcher, "touches"), "{hardwareTouches}");
        // Text typed before a workspace (or action) switch never runs after.
        assert.ok(attr(catcher, "resetKey"), "a reset key");
        const roots = findAll(
          source,
          (n): n is ts.JsxOpeningElement =>
            ts.isJsxOpeningElement(n) &&
            attr(n, "onTouchStartCapture") === "{hardwareTouches.touched}"
        );
        assert.ok(roots.length > 0, "the screen root reports touches");
      });

      it("send hardware scans through the scan handler marked as hardware", () => {
        assert.match(
          flat(constNamed(source, "handleHardwareScan")),
          /handleBarCodeScanned\(\{ data: code, source: "hardware" \}\)/
        );
      });

      it("give the queue the screen's state, scope and same-code memory", () => {
        const call = flat(constNamed(source, "hardwareScans"));
        for (const wiring of [
          "active: hardwareScanActive",
          "screenFocused: isFocused",
          "canScan: canTakeHardwareScan",
          "onScan: handleHardwareScan",
          "sameCode: sameCodeMemory",
        ]) {
          assert.ok(call.includes(wiring), wiring);
        }
        assert.match(call, /scope: /);
        assert.match(
          flat(constNamed(source, "sameCodeMemory")),
          /lastScanRef, cancel: cancelCooldown/
        );
      });

      it("hand the queue and scope to every units or count sheet", () => {
        const sheets = elements(source, "QuantityInputSheet");
        assert.ok(sheets.length > 0);
        for (const sheet of sheets) {
          assert.equal(attr(sheet, "hardwareScanQueue"), "{hardwareScans}");
          assert.ok(attr(sheet, "hardwareScanScope"), "a scope");
        }
      });
    });
  }
});

describe("booking scanner wiring", () => {
  const source = parse(BOOKING);

  it("resets on a workspace or action switch and refocuses after a card", () => {
    const [catcher] = elements(source, "HardwareScanCatcher");
    assert.equal(attr(catcher, "resetKey"), "{hardwareScanScope}");
    assert.equal(attr(catcher, "reclaimKey"), "{scanResult === null}");
    assert.ok(
      flat(constNamed(source, "hardwareScanScope")).includes(
        '`${currentOrg?.id ?? ""}:${action}`'
      )
    );
  });

  it("switches the catcher off by the shared decision", () => {
    const active = flat(constNamed(source, "hardwareScanActive"));
    assert.match(active, /^bookingScannerCatcherActive\(/);
    // The "Enter code" field blocks only while it is on screen: a result
    // card hides it, and a trigger press during that card must still land.
    assert.ok(
      active.includes("manualEntryShown: devScanVisible && !scanResult")
    );
    // The row units sheet counts only while its row is listed: a row that
    // leaves the list hides the sheet without closing it.
    assert.ok(
      active.includes(
        "quantityEditOpen: quantityEditQrId !== null && scannedItems.some((item) => item.qrId === quantityEditQrId)"
      )
    );
    // And a sheet whose row left the list is closed for good, so a later scan
    // of that code cannot bring it back unasked.
    assert.ok(
      flat(source).includes(
        "if ( quantityEditQrId !== null && !scannedItems.some((item) => item.qrId === quantityEditQrId) ) { setQuantityEditQrId(null); }"
      )
    );
  });

  it("decides when a code may start by the shared decision", () => {
    assert.match(
      flat(constNamed(source, "canTakeHardwareScan")),
      /bookingScannerCanTakeScan\(/
    );
  });

  it("leaves a units sheet a hardware scan opened unfocused", () => {
    const sheets = elements(source, "QuantityInputSheet").filter(
      (s) => attr(s, "focusOnOpen") !== null
    );
    assert.ok(
      sheets.some((s) => attr(s, "focusOnOpen") === "{!qtyPrompt.fromHardware}")
    );
    const prompts = findAll(
      source,
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        n.expression.getText() === "promptQuantityForScan"
    );
    assert.ok(prompts.length > 0);
    for (const call of prompts) {
      assert.ok(flat(call).includes('source === "hardware"'));
    }
  });

  it("marks a scan's units sheet as opening before it is set", () => {
    // Every setQtyPrompt a scan can reach carries fromHardware from the scan;
    // each must say the sheet is opening first, or a waiting code can start
    // between the lookup ending and the sheet appearing.
    const calls = findAll(
      source,
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        n.expression.getText() === "setQtyPrompt" &&
        /fromHardware(,| ?\}|: (?!false))/.test(flat(n))
    );
    assert.ok(calls.length > 0);
    for (const call of calls) {
      assert.equal(
        previousStatement(call),
        "qtyPromptOpeningRef.current = true;",
        flat(call).slice(0, 80)
      );
    }
  });

  it("counts a units sheet's lookup until it settles", () => {
    const prompt = constNamed(source, "promptQuantityForScan");
    assert.ok(
      statementsOf(prompt).includes("qtyPromptLookupsRef.current += 1;")
    );
    assert.ok(
      flat(prompt).includes(
        ".finally(() => { qtyPromptLookupsRef.current -= 1; })"
      )
    );
  });

  it("clears the opening flag in the commit that shows the sheet", () => {
    const resets = findAll(
      source,
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        n.expression.getText() === "useLayoutEffect" &&
        n.arguments[1]?.getText() === "[qtyPrompt]"
    );
    assert.equal(resets.length, 1);
    assert.deepEqual(statementsOf(resets[0]), [
      "qtyPromptOpeningRef.current = false;",
    ]);
  });

  it("marks only the drawer chip's units sheet as not opened by a scan", () => {
    // A scan's sheet carries the scan's source; only a chip tap passes false.
    const scanSheets = findAll(
      constNamed(source, "handleBarCodeScanned"),
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) && n.expression.getText() === "setQtyPrompt"
    );
    assert.ok(scanSheets.length > 0);
    for (const call of scanSheets) {
      assert.ok(flat(call).includes('fromHardware: source === "hardware"'));
    }
    const promptSheet = flat(constNamed(source, "promptQuantityForScan"));
    assert.match(promptSheet, /fromHardware(,| \})/);
    const chip = flat(constNamed(source, "editBookingItemQuantity"));
    assert.ok(chip.includes("fromHardware: false"));
  });

  it("refuses each booking submit by the shared decision", () => {
    assert.match(
      flat(constNamed(source, "refuseWhileScanning")),
      /bookingSubmitRefusal\(/
    );
    for (const handler of [
      "handleBookingAdd",
      "handleBookingFulfil",
      "handleBookingCheckin",
      "handleBookingCheckout",
      "submitBookingFulfil",
      "submitBookingCheckout",
    ]) {
      assert.ok(
        statementsOf(constNamed(source, handler)).includes(
          "if (refuseWhileScanning()) return;"
        ),
        handler
      );
    }
    // Again when the confirm is tapped: a scan may have started meanwhile.
    for (const [handler, button] of [
      ["handleBookingAdd", "Add"],
      ["handleBookingCheckin", "Check In"],
    ]) {
      const onPress = onPressOf(constNamed(source, handler), button);
      assert.equal(
        statementsOf(onPress)[0],
        "if (refuseWhileScanning()) return;",
        `${handler} ${button}`
      );
    }
  });

  it("holds scanner codes from each booking result until its OK", () => {
    // The OK clears the list: a code looked up while the dialog is up would
    // be added and then dropped unsent.
    for (const [handler, title] of [
      ["handleBookingAdd", "Done"],
      ["submitBookingFulfil", "Checked out"],
      ["handleBookingCheckin", "Checked In"],
      ["submitBookingCheckout", "Checked Out"],
    ]) {
      const dialog = alertTitled(constNamed(source, handler), title);
      assert.equal(
        previousStatement(dialog.expression),
        "ackPendingRef.current = true;",
        title
      );
      assert.equal(
        statementsOf(onPressOf(dialog, "OK"))[0],
        "ackPendingRef.current = false;",
        title
      );
    }
  });

  it("holds scanner codes in the commit that starts a send", () => {
    const effects = findAll(
      source,
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        n.expression.getText() === "useLayoutEffect" &&
        flat(n).includes(
          "sendingRef.current = isSubmitting || isBookingSubmitting"
        )
    );
    assert.equal(effects.length, 1);
  });

  it("drops camera frames while the post-send refresh is pending", () => {
    const statements = statementsOf(constNamed(source, "handleBarCodeScanned"));
    const hold = statements.indexOf(
      "if (bookingRefreshPendingRef.current) return;"
    );
    const lock = statements.findIndex((s) => s.includes("tryBeginScan("));
    assert.ok(hold !== -1 && hold < lock);
  });

  it("counts settling codes and keeps the post-send hold until a booking applies", () => {
    const leave = constNamed(source, "leaveAfterSubmit");
    const statements = statementsOf(leave);
    const flush = statements.indexOf("queue?.flushSources();");
    const check = statements.findIndex((s) =>
      s.includes("queue.backlog() > 0")
    );
    assert.ok(flush !== -1 && flush < check, "flush before the backlog check");
    // A flushed code the queue starts at once must already see the hold, and
    // a departure with nothing waiting lifts it again.
    const hold = statements.indexOf("bookingRefreshPendingRef.current = true;");
    assert.ok(hold !== -1 && hold < flush, "hold before the flush");
    assert.equal(
      statements[check + 1],
      "bookingRefreshPendingRef.current = false;"
    );

    const text = flat(leave);
    const refresh = functionNamed(leave, "refreshAfterSend");
    const body = refresh.body!.statements.map(flat);
    assert.equal(body[0], "bookingRefreshPendingRef.current = true;");
    // Marked applied right before the booking is set, never after.
    const refreshText = flat(refresh);
    assert.ok(
      refreshText.includes(
        "const onApply = () => { postSendBookingAppliedRef.current = true; };"
      )
    );
    assert.ok(refreshText.includes("fetchBookingCtx({ onApply })"));
    assert.ok(
      refreshText.includes(
        'if (step === "read-again") { refreshAfterSend(); return; }'
      )
    );
    assert.ok(
      refreshText.includes(
        "if (activeOrgIdRef.current !== originOrgId) { bookingRefreshPendingRef.current = false; return; }"
      )
    );
    const fetchText = flat(constNamed(source, "fetchBookingCtx"));
    const apply = fetchText.indexOf("options?.onApply?.();");
    assert.ok(
      apply !== -1 &&
        apply < fetchText.indexOf("applyBookingCtx(data, originOrgId);")
    );
    assert.ok(text.includes("const step = postSendNextStep(result);"));
    assert.ok(text.includes("if (!scannerMountedRef.current) return;"));
    assert.ok(
      !text.includes("queue.clear()"),
      "waiting codes are never dropped up front"
    );
    assert.equal(flat(onPressOf(leave, "Try again")), "refreshAfterSend");
    assert.ok(
      text.includes("{ cancelable: false }"),
      "no dismiss without a choice"
    );

    const releases = findAll(
      source,
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        n.expression.getText() === "useEffect" &&
        n.arguments[1]?.getText() === "[bookingCtx]"
    );
    assert.equal(releases.length, 1);
    assert.deepEqual(statementsOf(releases[0]), [
      "if (!postSendBookingAppliedRef.current) return;",
      "postSendBookingAppliedRef.current = false;",
      "bookingRefreshPendingRef.current = false;",
    ]);
  });

  it("drops the post-send hold on a workspace switch", () => {
    const effects = findAll(
      source,
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        n.expression.getText() === "useEffect" &&
        flat(n).includes("activeOrgIdRef.current = currentOrg?.id;")
    );
    assert.equal(effects.length, 1);
    const statements = statementsOf(effects[0]);
    assert.ok(statements.includes("bookingRefreshPendingRef.current = false;"));
    assert.ok(
      statements.includes("postSendBookingAppliedRef.current = false;")
    );
    // An open row units sheet belongs to the previous workspace's list.
    assert.ok(statements.includes("setQuantityEditQrId(null);"));
  });

  it("applies only the newest booking read", () => {
    const fetch = flat(constNamed(source, "fetchBookingCtx"));
    assert.ok(fetch.includes("bookingReads.begin()"));
    assert.ok(fetch.includes("bookingReads.abandon(read)"));
    assert.ok(
      fetch.includes('if (!bookingReads.isLatest(read)) return "superseded";')
    );
    // A send whose result the screen patched in itself outranks every read
    // started before it (check-in and check-out stay on the scanner).
    for (const handler of ["handleBookingCheckin", "submitBookingCheckout"]) {
      assert.ok(
        flat(constNamed(source, handler)).includes(
          "bookingReads.supersedeAll(); "
        ),
        handler
      );
    }
    for (const handler of ["handleBookingFulfil", "handleBookingCheckout"]) {
      const text = flat(constNamed(source, handler));
      assert.ok(
        text.includes("if (!fresh) bookingReads.abandon(freshRead);"),
        handler
      );
      assert.ok(
        text.includes("if (bookingReads.isLatest(freshRead)) {"),
        handler
      );
    }
  });
});

describe("audit scanner wiring", () => {
  const source = parse(AUDIT);

  it("switches the catcher off and holds codes by the shared decisions", () => {
    assert.match(
      flat(constNamed(source, "hardwareScanActive")),
      /^auditCatcherActive\(/
    );
    assert.match(
      flat(constNamed(source, "canTakeHardwareScan")),
      /auditCanTakeScan\(/
    );
  });

  it("leaves the count field unfocused when a hardware scan opened it", () => {
    const sheet = elements(source, "QuantityInputSheet")[0];
    assert.equal(attr(sheet, "focusOnOpen"), "{!countFromHardware}");
    const requests = findAll(
      source,
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        n.expression.getText() === "setCountRequest" &&
        n.arguments[0] !== undefined &&
        ts.isObjectLiteralExpression(n.arguments[0])
    );
    assert.ok(requests.length > 0);
    for (const call of requests) {
      assert.equal(
        previousStatement(call),
        'setCountFromHardware(source === "hardware");'
      );
    }
  });

  it("counts settling and waiting scanner codes in both completion guards", () => {
    // Completing with codes not looked up yet would mark those assets missing.
    const run = statementsOf(constNamed(source, "runCompletion"));
    const complete = statementsOf(constNamed(source, "handleComplete"));
    for (const statements of [run, complete]) {
      const flush = statements.indexOf("hardwareScans.flushSources();");
      const backlog = statements.findIndex((s) =>
        s.includes("hardwareScans.backlog()")
      );
      assert.ok(flush !== -1 && flush < backlog);
    }
    assert.ok(
      run.some((s) =>
        s.includes("scanQueueRef.current.length > 0 || hardwarePending > 0")
      )
    );
    assert.ok(
      complete.some((s) =>
        s.includes("scanQueueRef.current.length + hardwareScans.backlog()")
      )
    );
  });
});

describe("scroll containers on the scan screens", () => {
  // The hidden field is focused there; on Android 10 and older React Native
  // treats a focused field as an open keyboard, and a list without this
  // swallows the tap that should reach a control.
  for (const [file, tag] of [
    ["components/scanner/action-pills.tsx", "ScrollView"],
    ["components/scanner/batch-drawer.tsx", "FlatList"],
    ["components/scanner/batch-drawer.tsx", "ScrollView"],
    ["components/scanner/scanner-screen.tsx", "ScrollView"],
    ["components/audit/remaining-assets-list.tsx", "FlatList"],
    ["components/audit/scanned-items-list.tsx", "FlatList"],
  ]) {
    it(`${file} ${tag} keeps taps`, () => {
      const lists = elements(parse(file), tag);
      assert.ok(lists.length > 0);
      for (const list of lists) {
        assert.equal(attr(list, "keyboardShouldPersistTaps"), '"always"');
      }
    });
  }
});

describe("QuantityInputSheet", () => {
  const source = parse("components/quantity-input-sheet.tsx");

  it("focuses its field on open only when asked to", () => {
    assert.match(
      flat(source),
      /if \(focusOnOpen\) inputRef\.current\?\.focus\(\)/
    );
  });

  it("catches hardware scans inside the sheet while it is open", () => {
    const [catcher] = elements(source, "HardwareScanCatcher");
    assert.ok(catcher);
    assert.equal(attr(catcher, "active"), "{visible && !isSubmitting}");
    assert.equal(attr(catcher, "queue"), "{hardwareScanQueue}");
    assert.equal(attr(catcher, "reclaimKey"), "{shownCount}");
    assert.equal(attr(catcher, "resetKey"), "{hardwareScanScope}");
    assert.equal(attr(catcher, "touches"), "{touches}");
    const [root] = elements(source, "SafeAreaView");
    assert.equal(attr(root, "onTouchStartCapture"), "{touches.touched}");
    // Its catcher takes focus once the sheet is on screen.
    assert.match(
      flat(source),
      /else setShownCount\(\(count\) => count \+ 1\);/
    );
  });
});

describe("HardwareScanCatcher", () => {
  const source = parse("components/scanner/hardware-scan-catcher.tsx");
  const catcher = findAll(
    source,
    (n): n is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(n) && n.name?.getText() === "HardwareScanCatcher"
  )[0];

  it("feeds the collector from the field and never opens a keyboard", () => {
    const [field] = elements(source, "TextInput");
    assert.equal(attr(field, "showSoftInputOnFocus"), "{false}");
    assert.equal(attr(field, "submitBehavior"), '"submit"');
    assert.equal(attr(field, "onSubmitEditing"), "{collector.submit}");
    assert.equal(attr(field, "onChangeText"), "{collector.change}");
    assert.equal(attr(field, "onFocus"), "{keeper.focused}");
    assert.match(attr(field, "onBlur") ?? "", /keeper\.blurred\(/);
  });

  it("hands codes to the queue with their Enter time and lets it flush them", () => {
    const text = flat(catcher);
    assert.ok(text.includes("queueRef.current.push(code, at)"));
    assert.ok(text.includes("queue.registerSource(collector.flush)"));
  });

  it("follows its keys, the app state, touches and other keyboards", () => {
    const text = flat(catcher);
    for (const wiring of [
      "collector.reset();", // resetKey changed
      "keeper.reclaim();", // reclaimKey changed
      "touches?.subscribe(keeper.touched)",
      'setAppActive(next === "active")',
      "if (!holdsFocus) { collector.flush(); collector.reset(); }",
      "keeper.setActive(holdsFocus);",
      'Keyboard.addListener( "keyboardDidHide", keeper.reclaim )',
      'Keyboard.addListener("keyboardDidShow"',
    ]) {
      assert.ok(text.includes(wiring), wiring);
    }
  });

  it("releases an unwanted keyboard on Android only, at most once a second", () => {
    const text = flat(catcher);
    for (const guard of [
      'if (Platform.OS !== "android") return;',
      "if (!input?.isFocused() || now - lastRelease < 1_000) return;",
      "if (!field || !holdsFocusRef.current) return;",
      "if (focused != null && focused !== field) return;",
    ]) {
      assert.ok(text.includes(guard), guard);
    }
  });

  it("reopens the input connection after releasing an unwanted keyboard", () => {
    assert.match(flat(catcher), /field\.blur\(\); field\.focus\(\);/);
  });
});

describe("useHardwareScanQueue", () => {
  const source = parse("components/scanner/hardware-scan-catcher.tsx");
  const hook = findAll(
    source,
    (n): n is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(n) &&
      n.name?.getText() === "useHardwareScanQueue"
  )[0];

  it("holds codes while the screen is inactive and resets same-code memory first", () => {
    const text = flat(hook);
    assert.ok(text.includes("isActive: () => activeRef.current"));
    // A code held while a sheet was open runs when the screen is active again.
    assert.ok(text.includes("if (active) queue.wake();"));
    // Nothing runs against a screen that is gone.
    assert.ok(text.includes("activeRef.current = false; queue.dispose();"));
    const submit = text.indexOf(
      "clearSameCodeMemory(memory.lastScanRef, memory.cancel);"
    );
    const scan = text.indexOf("return scan(code);");
    assert.ok(submit !== -1 && submit < scan);
  });

  it("drops waiting codes on a scope change and when the screen loses focus", () => {
    const text = flat(hook);
    assert.ok(text.includes("queue.clear(); }, [scope, queue]);"));
    assert.ok(text.includes("if (!screenFocused) queue.clear();"));
  });
});
