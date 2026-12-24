/**
 * Wiring checks for hardware scans on the scan screens.
 *
 * The decisions (when a screen's hidden field may hold focus, when it may
 * take a waiting code, why a booking submit waits, what follows a post-send
 * read) are pure functions with behaviour tests in `hardware-scan-gates.test.ts`
 * and `hardware-scanner.test.ts`, and the catcher and queue hook are rendered
 * in `hardware-scan-catcher.test.ts`. The two screens cannot be mounted under
 * Node's test runner, so this file checks that they are wired to those
 * decisions where a missing line would lose a scan silently.
 *
 * Every check compares syntax trees, not text: an expected snippet is parsed
 * and compared node by node (kinds, names, operators, literals), so a
 * reformat passes and a changed argument or condition fails. Each gate call's
 * argument object is compared property by property.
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

/** The one node that passes `match`. */
function findOne<T extends ts.Node>(
  root: ts.Node,
  match: (node: ts.Node) => node is T,
  what: string
): T {
  const found = findAll(root, match);
  assert.equal(found.length, 1, `one ${what}`);
  return found[0];
}

/**
 * A node's shape: its kind, operator, name or literal text, and the shapes
 * of its children. Parentheses and formatting are not part of it.
 */
type Shape = [string, string, Shape[]];

/** The shape of a node (see {@link Shape}). */
function shapeOf(node: ts.Node): Shape {
  if (ts.isParenthesizedExpression(node)) return shapeOf(node.expression);
  const children: Shape[] = [];
  ts.forEachChild(node, (child) => {
    // Line breaks and indentation between JSX children are formatting.
    if (ts.isJsxText(child) && child.containsOnlyTriviaWhiteSpaces) return;
    children.push(shapeOf(child));
  });
  let detail = "";
  if (
    ts.isIdentifier(node) ||
    ts.isPrivateIdentifier(node) ||
    ts.isLiteralExpression(node) ||
    ts.isTemplateLiteralToken(node) ||
    ts.isJsxText(node)
  ) {
    detail = node.text.trim();
  } else if (
    ts.isPrefixUnaryExpression(node) ||
    ts.isPostfixUnaryExpression(node)
  ) {
    detail = ts.SyntaxKind[node.operator];
  }
  return [ts.SyntaxKind[node.kind], detail, children];
}

/** Parses statements, in a function body so `return` is allowed. */
function statementsFrom(code: string): ts.Statement[] {
  const file = ts.createSourceFile(
    "snippet.tsx",
    `function snippet() {\n${code}\n}`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const fn = file.statements[0] as ts.FunctionDeclaration;
  return [...fn.body!.statements];
}

/** Parses one statement, or one expression when it has no `;`. */
function snippet(code: string): ts.Node {
  const statements = statementsFrom(code);
  assert.equal(statements.length, 1, `one statement in: ${code}`);
  const [statement] = statements;
  if (ts.isExpressionStatement(statement) && !code.trim().endsWith(";")) {
    return statement.expression;
  }
  return statement;
}

/** The shape of a snippet, serialized for comparison. */
function shapeKey(node: ts.Node): string {
  return JSON.stringify(shapeOf(node));
}

/** True when `node` has the same shape as the code. */
function same(node: ts.Node, code: string): boolean {
  return shapeKey(node) === shapeKey(snippet(code));
}

/** Asserts `node` has the same shape as the code. */
function assertSame(node: ts.Node, code: string, message?: string) {
  assert.deepEqual(shapeOf(node), shapeOf(snippet(code)), message ?? code);
}

/** How many nodes under `root` have the same shape as the code. */
function countShape(root: ts.Node, code: string): number {
  const want = shapeKey(snippet(code));
  return findAll(root, (n): n is ts.Node => shapeKey(n) === want).length;
}

/** Asserts some node under `root` has the same shape as the code. */
function assertHas(root: ts.Node, code: string, message?: string) {
  assert.ok(countShape(root, code) > 0, message ?? `has: ${code}`);
}

/** Asserts no node under `root` has the same shape as the code. */
function assertHasNot(root: ts.Node, code: string, message?: string) {
  assert.equal(countShape(root, code), 0, message ?? `has not: ${code}`);
}

/** The initializer of the variable declared as `name` (exactly one). */
function constNamed(root: ts.Node, name: string): ts.Expression {
  const decl = findOne(
    root,
    (n): n is ts.VariableDeclaration =>
      ts.isVariableDeclaration(n) && n.name.getText() === name,
    `declaration of ${name}`
  );
  assert.ok(decl.initializer, `${name} has a value`);
  return decl.initializer;
}

/** The statements of a function value, unwrapping `useCallback(fn, deps)`. */
function statementsOf(value: ts.Node): ts.Statement[] {
  let fn: ts.Node = value;
  if (ts.isCallExpression(fn)) fn = fn.arguments[0];
  assert.ok(
    ts.isArrowFunction(fn) ||
      ts.isFunctionExpression(fn) ||
      ts.isFunctionDeclaration(fn),
    "a function value"
  );
  const body = fn.body;
  assert.ok(body && ts.isBlock(body), "a block body");
  return [...body.statements];
}

/** Index of the statement with the code's shape, or -1. */
function indexOfStatement(statements: ts.Statement[], code: string): number {
  return statements.findIndex((s) => same(s, code));
}

/** Asserts the statements are exactly the given ones, in order. */
function assertStatements(statements: ts.Statement[], codes: string[]) {
  assert.equal(statements.length, codes.length, codes.join(" "));
  statements.forEach((s, i) => assertSame(s, codes[i]));
}

/** The `onPress` function of the Alert button labelled `text`. */
function onPressOf(root: ts.Node, text: string): ts.Expression {
  const button = findOne(
    root,
    (n): n is ts.ObjectLiteralExpression =>
      ts.isObjectLiteralExpression(n) &&
      n.properties.some(
        (p) =>
          ts.isPropertyAssignment(p) &&
          p.name.getText() === "text" &&
          ts.isStringLiteral(p.initializer) &&
          p.initializer.text === text
      ),
    `"${text}" button`
  );
  const onPress = button.properties.find(
    (p): p is ts.PropertyAssignment =>
      ts.isPropertyAssignment(p) && p.name.getText() === "onPress"
  );
  assert.ok(onPress, `"${text}" has an onPress`);
  return onPress.initializer;
}

type JsxTag = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

/** Every JSX element (opening or self-closing) named `tag`. */
function elements(root: ts.Node, tag: string): JsxTag[] {
  return findAll(
    root,
    (n): n is JsxTag =>
      (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) &&
      n.tagName.getText() === tag
  );
}

/** The value of a JSX attribute, or undefined when it is not set. */
function attrValue(el: JsxTag, name: string): ts.Node | undefined {
  const found = el.attributes.properties.find(
    (a): a is ts.JsxAttribute =>
      ts.isJsxAttribute(a) && a.name.getText() === name
  );
  if (!found?.initializer) return undefined;
  return ts.isJsxExpression(found.initializer)
    ? found.initializer.expression
    : found.initializer;
}

/** Asserts a JSX attribute's value has the code's shape. */
function assertAttr(el: JsxTag, name: string, code: string) {
  const value = attrValue(el, name);
  assert.ok(value, `${name} is set`);
  assertSame(value, code, `${name}={${code}}`);
}

/** The one call of `callee` under `root`. */
function callOf(root: ts.Node, callee: string): ts.CallExpression {
  return findOne(
    root,
    (n): n is ts.CallExpression =>
      ts.isCallExpression(n) && n.expression.getText() === callee,
    `call of ${callee}`
  );
}

/**
 * Asserts the object passed to `callee` (its one call under `root`) has
 * exactly these properties, each with the given value.
 */
function assertCallArgs(
  root: ts.Node,
  callee: string,
  expected: Record<string, string>
) {
  const [arg] = callOf(root, callee).arguments;
  assert.ok(arg && ts.isObjectLiteralExpression(arg), `${callee}({...})`);
  const actual = new Map<string, ts.Node>();
  for (const p of arg.properties) {
    if (ts.isPropertyAssignment(p)) {
      actual.set(p.name.getText(), p.initializer);
    } else if (ts.isShorthandPropertyAssignment(p)) {
      actual.set(p.name.text, p.name);
    } else {
      assert.fail(`${callee}: unexpected ${p.getText()}`);
    }
  }
  assert.deepEqual(
    [...actual.keys()].sort(),
    Object.keys(expected).sort(),
    `${callee} properties`
  );
  for (const [name, code] of Object.entries(expected)) {
    assertSame(actual.get(name)!, code, `${callee} ${name}: ${code}`);
  }
}

/** The hook call (`useEffect` or `useLayoutEffect`) with these dependencies. */
function effectWithDeps(
  root: ts.Node,
  hook: string,
  deps: string
): ts.CallExpression {
  return findOne(
    root,
    (n): n is ts.CallExpression =>
      ts.isCallExpression(n) &&
      n.expression.getText() === hook &&
      n.arguments[1] !== undefined &&
      same(n.arguments[1], deps),
    `${hook} with ${deps}`
  );
}

/** The statement right before the statement holding `node`. */
function previousStatement(node: ts.Node): ts.Statement {
  let stmt: ts.Node = node;
  while (stmt.parent && !ts.isBlock(stmt.parent)) stmt = stmt.parent;
  const block = stmt.parent as ts.Block | undefined;
  assert.ok(block, "inside a block");
  const i = block.statements.indexOf(stmt as ts.Statement);
  assert.ok(i > 0, "a statement before it");
  return block.statements[i - 1];
}

/** The `Alert.alert(...)` call titled `title` inside `root`. */
function alertTitled(root: ts.Node, title: string): ts.CallExpression {
  return findOne(
    root,
    (n): n is ts.CallExpression =>
      ts.isCallExpression(n) &&
      n.expression.getText() === "Alert.alert" &&
      n.arguments[0] !== undefined &&
      ts.isStringLiteral(n.arguments[0]) &&
      n.arguments[0].text === title,
    `"${title}" alert`
  );
}

/** An alert's buttons and options come from `untilClosed` with this hold. */
function assertHeldBy(alert: ts.CallExpression, hold: string) {
  const [, , last] = alert.arguments;
  assert.equal(alert.arguments.length, 3, "title, message and the held rest");
  assert.ok(ts.isSpreadElement(last), "buttons and options from untilClosed");
  const call = last.expression;
  assert.ok(ts.isCallExpression(call));
  assertSame(call.expression, "untilClosed");
  assertSame(call.arguments[0], hold);
}

/** Where a scan handler takes the processing lock. */
function lockIndex(statements: ts.Statement[]): number {
  return statements.findIndex(
    (s) =>
      findAll(
        s,
        (n): n is ts.CallExpression =>
          ts.isCallExpression(n) && n.expression.getText() === "tryBeginScan"
      ).length > 0
  );
}

/** The function declared as `name` (a `function` statement). */
function functionNamed(root: ts.Node, name: string): ts.FunctionDeclaration {
  return findOne(
    root,
    (n): n is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(n) && n.name?.getText() === name,
    `function ${name}`
  );
}

const BOOKING = "components/scanner/scanner-screen.tsx";
const AUDIT = "app/(tabs)/audits/scan.tsx";

describe("both scan screens", () => {
  for (const [file, scope, rootStyle] of [
    [BOOKING, "hardwareScanScope", "styles.container"],
    [
      AUDIT,
      'currentOrg?.id ?? ""',
      "[styles.container, sideBySide && styles.containerBeside]",
    ],
  ]) {
    describe(file, () => {
      const source = parse(file);

      it("mount a catcher fed by the screen's queue and touch signal", () => {
        const [catcher, ...more] = elements(source, "HardwareScanCatcher");
        assert.ok(catcher, "a catcher is mounted");
        assert.deepEqual(more, [], "and only one");
        assertAttr(catcher, "active", "hardwareScanActive");
        assertAttr(catcher, "queue", "hardwareScans");
        assertAttr(catcher, "touches", "hardwareTouches");
        // Text typed before a workspace (or action) switch never runs after.
        assertAttr(catcher, "resetKey", scope);
        const [root, ...roots] = elements(source, "ScanScreenRoot");
        assert.ok(root, "the screen root");
        assert.deepEqual(roots, []);
        assertAttr(root, "fieldActive", "hardwareScanActive");
        assertAttr(root, "onTouchStartCapture", "hardwareTouches.touched");
        assertAttr(root, "style", rootStyle);
      });

      it("treat a scan with no source as the camera's", () => {
        const handler = constNamed(source, "handleBarCodeScanned");
        assert.ok(ts.isCallExpression(handler));
        const fn = handler.arguments[0];
        assert.ok(ts.isArrowFunction(fn));
        const [param] = fn.parameters;
        assert.ok(ts.isObjectBindingPattern(param.name));
        const sourceBinding = param.name.elements.find(
          (e) => e.name.getText() === "source"
        );
        assert.ok(sourceBinding?.initializer);
        assertSame(sourceBinding.initializer, '"camera"');
      });

      it("send hardware scans through the scan handler marked as hardware", () => {
        assertSame(
          constNamed(source, "handleHardwareScan"),
          'useCallback((code: string) => handleBarCodeScanned({ data: code, source: "hardware" }), [handleBarCodeScanned])'
        );
      });

      it("give the queue the screen's state, scope and same-code memory", () => {
        assertCallArgs(source, "useHardwareScanQueue", {
          active: "hardwareScanActive",
          screenFocused: "isFocused",
          canScan: "canTakeHardwareScan",
          onScan: "handleHardwareScan",
          onCutScan: "showCutScan",
          scope,
          sameCode: "sameCodeMemory",
        });
        assertSame(
          constNamed(source, "sameCodeMemory"),
          "useMemo(() => ({ lastScanRef, cancel: cancelCooldown }), [lastScanRef, cancelCooldown])"
        );
      });

      it("hand the queue and scope to every units or count sheet", () => {
        const sheets = elements(source, "QuantityInputSheet");
        assert.ok(sheets.length > 0);
        for (const sheet of sheets) {
          assertAttr(sheet, "hardwareScanQueue", "hardwareScans");
          assertAttr(sheet, "hardwareScanScope", scope);
        }
      });
    });
  }
});

describe("booking scanner wiring", () => {
  const source = parse(BOOKING);

  it("resets on a workspace or action switch and refocuses after a card", () => {
    const [catcher] = elements(source, "HardwareScanCatcher");
    assertAttr(catcher, "reclaimKey", "scanResult === null");
    assertSame(
      constNamed(source, "hardwareScanScope"),
      '`${currentOrg?.id ?? ""}:${action}`'
    );
  });

  it("switches the catcher off by the shared decision", () => {
    assertCallArgs(source, "bookingScannerCatcherActive", {
      isFocused: "isFocused",
      // The "Enter code" field blocks only while it is on screen: a result
      // card hides it, and a trigger press during that card must land.
      manualEntryShown: "devScanVisible && !scanResult",
      showCustodyPicker: "showCustodyPicker",
      showLocationPicker: "showLocationPicker",
      qtyPromptOpen: "qtyPrompt !== null",
      // Only while its row is listed: a row that leaves the list hides the
      // sheet without closing it.
      quantityEditOpen: "editedRowListed(quantityEditQrId, scannedItems)",
      sourcePromptOpen: "sourcePrompt !== null",
    });
    // A sheet whose row left the list is closed for good, so a later scan of
    // that code cannot bring it back unasked.
    assertStatements(
      statementsOf(
        effectWithDeps(source, "useEffect", "[quantityEditQrId, scannedItems]")
      ),
      [
        "if (!editedRowListed(quantityEditQrId, scannedItems)) { setQuantityEditQrId(null); }",
      ]
    );
  });

  it("starts every hold released and every count at zero", () => {
    for (const code of [
      "const ackPendingRef: AlertHold = useRef(null);",
      "const confirmOpenRef: AlertHold = useRef(null);",
      "const [listedLabels] = useState(createLabelMemory);",
      "const qtyPromptLookupsRef = useRef(0);",
      "const qtyPromptOpeningRef = useRef(false);",
      "const sendingRef = useRef(false);",
      "const bookingRefreshPendingRef = useRef(false);",
      "const postSendBookingAppliedRef = useRef(false);",
      "const [refreshingBooking, setRefreshingBooking] = useState(false);",
      "const scannerMountedRef = useRef(true);",
      "const bookingItemsRef = useRef(bookingCheckinItems);",
      "const [hardwareTouches] = useState(createTouchSignal);",
    ]) {
      assertHas(source, code);
    }
    // leaveAfterSubmit reads the queue through this ref.
    assertStatements(
      statementsOf(effectWithDeps(source, "useEffect", "[hardwareScans]")),
      ["hardwareQueueRef.current = hardwareScans;"]
    );
    assertHas(source, "const queue = hardwareQueueRef.current;");
  });

  it("shows that the booking is refreshing unless a result card is up", () => {
    const status = constNamed(source, "scanStatus");
    assert.ok(ts.isConditionalExpression(status));
    assertSame(status.condition, "refreshingBooking && !scanResult");
    assertSame(
      status.whenTrue,
      '<View style={styles.statusRow}><ActivityIndicator size="small" color="#fff" /><Text style={styles.instructionText}>Refreshing booking...</Text></View>'
    );
  });

  it("decides when a code may start by the shared decision", () => {
    assertSame(
      constNamed(source, "canTakeHardwareScan"),
      "useCallback(() => bookingScannerCanTakeScan({ processing: isProcessingRef.current, qtyLookups: qtyPromptLookupsRef.current, qtyPromptOpening: qtyPromptOpeningRef.current, ackPending: ackPendingRef.current !== null, sending: sendingRef.current, refreshPending: bookingRefreshPendingRef.current, bookingLoading: bookingMissingRef.current && bookingLoad.onItsWay(), refusalShown: refusalShown() }), [isProcessingRef, bookingLoad, refusalShown])"
    );
    assertCallArgs(source, "bookingScannerCanTakeScan", {
      processing: "isProcessingRef.current",
      qtyLookups: "qtyPromptLookupsRef.current",
      qtyPromptOpening: "qtyPromptOpeningRef.current",
      ackPending: "ackPendingRef.current !== null",
      sending: "sendingRef.current",
      refreshPending: "bookingRefreshPendingRef.current",
      bookingLoading: "bookingMissingRef.current && bookingLoad.onItsWay()",
      refusalShown: "refusalShown()",
    });
    // The booking a check-in or check-out judges scans against: every read is
    // tracked, and the hold lifts in the commit that shows it.
    assertStatements(
      statementsOf(
        effectWithDeps(
          source,
          "useLayoutEffect",
          "[isBookingMode, isBookingAddMode, bookingCtx]"
        )
      ),
      [
        "bookingMissingRef.current = isBookingMode && !isBookingAddMode && bookingCtx === null;",
      ]
    );
    assertSame(
      constNamed(source, "[bookingLoad]"),
      "useState(createBookingLoad)"
    );
    const reads = statementsOf(constNamed(source, "fetchBookingCtx"));
    assert.ok(
      ts.isVariableStatement(reads.at(-3)!) &&
        callOf(reads.at(-3)!, "readBookingForScanner")
    );
    assertStatements(reads.slice(-2), [
      "bookingLoad.track(read);",
      "return read;",
    ]);
    // The value the gate reads: set in the commit that starts a send, before
    // any timer, so a waiting code cannot start in between.
    assertStatements(
      statementsOf(
        effectWithDeps(
          source,
          "useLayoutEffect",
          "[isSubmitting, isBookingSubmitting]"
        )
      ),
      ["sendingRef.current = isSubmitting || isBookingSubmitting;"]
    );
  });

  it("keeps taps in its status list only while the hidden field may be focused", () => {
    const [list, ...more] = elements(source, "ScrollView");
    assert.deepEqual(more, []);
    assertAttr(
      list,
      "keyboardShouldPersistTaps",
      "scanListTaps(hardwareScanActive)"
    );
  });

  it("leaves a units sheet a hardware scan opened unfocused", () => {
    const sheets = elements(source, "QuantityInputSheet").filter(
      (s) => attrValue(s, "focusOnOpen") !== undefined
    );
    assert.equal(sheets.length, 1);
    assertAttr(sheets[0], "focusOnOpen", "!qtyPrompt.fromHardware");
    const prompt = callOf(source, "promptQuantityForScan");
    assertSame(prompt.arguments[2], 'source === "hardware"');
  });

  it("marks a scan's units sheet as opening before it is set", () => {
    // Every setQtyPrompt a scan can reach must say the sheet is opening
    // first, or a waiting code can start between the lookup ending and the
    // sheet appearing. Only the drawer chip's sheet is not opened by a scan.
    const chip = constNamed(source, "editBookingItemQuantity");
    const calls = findAll(
      source,
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        n.expression.getText() === "setQtyPrompt" &&
        n.arguments[0] !== undefined &&
        ts.isObjectLiteralExpression(n.arguments[0])
    );
    let fromScans = 0;
    for (const call of calls) {
      const arg = call.arguments[0] as ts.ObjectLiteralExpression;
      const fromHardware = arg.properties.find(
        (p) => p.name?.getText() === "fromHardware"
      );
      assert.ok(fromHardware, `fromHardware in ${call.getText().slice(0, 60)}`);
      const inChip =
        findAll(chip, (n): n is ts.CallExpression => n === call).length === 1;
      if (inChip) {
        assert.ok(ts.isPropertyAssignment(fromHardware));
        assertSame(fromHardware.initializer, "false");
        continue;
      }
      fromScans += 1;
      if (ts.isPropertyAssignment(fromHardware)) {
        assertSame(fromHardware.initializer, 'source === "hardware"');
      }
      assertSame(
        previousStatement(call),
        "qtyPromptOpeningRef.current = true;"
      );
    }
    assert.equal(fromScans, 2, "a scan's two units sheets");
  });

  it("counts a units sheet's lookup until it settles", () => {
    const prompt = constNamed(source, "promptQuantityForScan");
    assert.ok(
      indexOfStatement(
        statementsOf(prompt),
        "qtyPromptLookupsRef.current += 1;"
      ) !== -1
    );
    const settle = findOne(
      prompt,
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "finally",
      ".finally()"
    );
    assertSame(
      settle.arguments[0],
      "() => { qtyPromptLookupsRef.current -= 1; }"
    );
  });

  it("clears the opening flag in the commit that shows the sheet", () => {
    assertStatements(
      statementsOf(effectWithDeps(source, "useLayoutEffect", "[qtyPrompt]")),
      [
        "qtyPromptOpeningRef.current = false;",
        "qtyPromptShownRef.current = qtyPrompt !== null;",
      ]
    );
  });

  it("refuses each booking submit by the shared decision", () => {
    const refuse = constNamed(source, "refuseWhileScanning");
    const statements = statementsOf(refuse);
    // "Enter code" holds waiting codes: it closes, so they can run.
    assertSame(
      statements[0],
      "if (hardwareScans.backlog() > 0) setDevScanVisible(false);"
    );
    assertCallArgs(refuse, "bookingSubmitRefusal", {
      refreshPending: "bookingRefreshPendingRef.current",
      processing: "isProcessingRef.current",
      qtyLookups: "qtyPromptLookupsRef.current",
      unitsSheetOpen:
        "qtyPromptOpeningRef.current || qtyPromptShownRef.current",
      backlog: "hardwareScans.backlog()",
      listChanged:
        "shown !== undefined && submitListChanged(shown, bookingItemsRef.current)",
    });
    assertSame(statements[2], "if (refusal === null) return false;");
    assertStatements(statements.slice(3), [
      "Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);",
      "const { title, message } = submitRefusalAlert(refusal);",
      "Alert.alert(title, message);",
      "return true;",
    ]);
    // The list the confirm-time check compares against: the newest commit.
    assertStatements(
      statementsOf(
        effectWithDeps(source, "useLayoutEffect", "[bookingCheckinItems]")
      ),
      ["bookingItemsRef.current = bookingCheckinItems;"]
    );

    // When the drawer's submit is tapped.
    for (const handler of [
      "handleBookingAdd",
      "handleBookingFulfil",
      "handleBookingCheckin",
      "handleBookingCheckout",
      "submitBookingFulfil",
      "submitBookingCheckout",
    ]) {
      assert.ok(
        indexOfStatement(
          statementsOf(constNamed(source, handler)),
          "if (refuseWhileScanning()) return;"
        ) !== -1,
        handler
      );
    }
    // Again when the confirm is answered, against the list it named.
    for (const [handler, button] of [
      ["handleBookingAdd", "Add"],
      ["handleBookingCheckin", "Check In"],
    ]) {
      assertSame(
        statementsOf(onPressOf(constNamed(source, handler), button))[0],
        "if (refuseWhileScanning(bookingCheckinItems)) return;",
        `${handler} ${button}`
      );
    }
    for (const handler of ["handleBookingFulfil", "handleBookingCheckout"]) {
      const fn = constNamed(source, handler);
      assertHas(fn, "const shown = bookingCheckinItems;", handler);
      const send = constNamed(fn, "send");
      assertSame(
        statementsOf(send)[0],
        "if (refuseWhileScanning(shown)) return;",
        `${handler} send`
      );
      // And after the source sheet, which closes on a refusal.
      const ask = callOf(send, "askSourcesThen");
      assertSame(ask.arguments[0], "questions");
      assertStatements(statementsOf(ask.arguments[1]), [
        "if (refuseWhileScanning(shown)) { setSourcePrompt(null); return; }",
        handler === "handleBookingFulfil"
          ? "void submitBookingFulfil(assetIds, kitIds, match.matched, sourceLocations);"
          : "void submitBookingCheckout(batch, assetIds, sourceLocations);",
      ]);
    }
  });

  it("sends every check-out confirm through the guarded send", () => {
    for (const handler of ["handleBookingFulfil", "handleBookingCheckout"]) {
      const confirms = findAll(
        constNamed(source, handler),
        (n): n is ts.CallExpression =>
          ts.isCallExpression(n) &&
          ["Alert.alert", "unassignedConfirm"].includes(n.expression.getText())
      );
      const presses = confirms.flatMap((call) =>
        findAll(
          call,
          (n): n is ts.PropertyAssignment =>
            ts.isPropertyAssignment(n) && n.name.getText() === "onPress"
        )
      );
      assert.equal(presses.length, 2, `${handler} confirm buttons`);
      for (const press of presses) {
        assertSame(press.initializer, "send", handler);
      }
    }
  });

  it("gives each result its time on screen", () => {
    // A refusal holds the next scanner code; an earlier scan's timer never
    // clears a later result (`clearResultAfter`, behaviour-tested).
    assertSame(
      constNamed(source, "refusalShown"),
      'useRefusalHold(scanResult && scanResult.type !== "success" ? scanResult : null)'
    );
    const ownTimers = findAll(
      source,
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        n.expression.getText() === "setTimeout" &&
        same(n.arguments[0], "() => setScanResult(null)")
    );
    assert.equal(ownTimers.length, 0);
    // Which results clear themselves, in source order: an added row soon, a
    // refused archived or out-of-service asset after a longer read.
    const cleared = findAll(
      source,
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) && n.expression.getText() === "clearResultAfter"
    ).map((call) => {
      const shown = callOf(previousStatement(call), "setScanResult");
      const result = shown.arguments[0];
      assert.ok(ts.isObjectLiteralExpression(result));
      const type = result.properties.find(
        (p): p is ts.PropertyAssignment =>
          ts.isPropertyAssignment(p) && p.name.getText() === "type"
      );
      return `${type?.initializer.getText()} ${call.arguments[0].getText()}`;
    });
    const added = '"success" 1200';
    const refused = '"error" 1800';
    assert.deepEqual(cleared, [
      ...[added, added, added, added],
      ...[refused, added, added, added],
      // The last two: a refused scanner label, an answered units sheet.
      ...[refused, added, refused, added],
    ]);
  });

  it("says when a scanner label did not arrive whole", () => {
    const show = constNamed(source, "showCutScan");
    assert.ok(ts.isCallExpression(show));
    assertStatements(statementsOf(show.arguments[0]), [
      'flashFrame("error");',
      "Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);",
      "announce(`${CUT_SCAN.title}. ${CUT_SCAN.message}`);",
      'setScanResult({ type: "error", ...CUT_SCAN });',
      "clearResultAfter(1800);",
    ]);
  });

  it("opens a viewed item only when no scanner code waits", () => {
    const open = constNamed(source, "openAfterCard");
    const [timer] = statementsOf(open);
    assertSame(
      timer,
      'setTimeout(() => { if (!hardwareQueueRef.current?.backlog()) { pushIntoTab("/(tabs)/assets", detailPath); } setScanResult(null); finalizeScan(); }, 950);'
    );
    const opened = findAll(
      source,
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) && n.expression.getText() === "openAfterCard"
    ).map((call) => call.arguments[0].getText());
    assert.deepEqual(opened, [
      "`/(tabs)/assets/kits/${kit.id}`",
      "`/(tabs)/assets/${asset.id}`",
    ]);
  });

  it("keeps a typed code in its field while the booking refreshes", () => {
    assertSame(
      statementsOf(constNamed(source, "submitManualCode"))[0],
      "if (bookingRefreshPendingRef.current) return;"
    );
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
      assertHeldBy(dialog, "ackPendingRef");
      assertHas(onPressOf(dialog, "OK"), "setBookingCheckinItems([])", title);
    }
  });

  it("reads nothing with the camera while a submit is confirmed", () => {
    for (const [handler, confirms] of [
      ["handleBookingAdd", 1],
      ["handleBookingCheckin", 1],
      ["handleBookingFulfil", 2],
      ["handleBookingCheckout", 2],
    ] as const) {
      const held = findAll(
        constNamed(source, handler),
        (n): n is ts.CallExpression =>
          ts.isCallExpression(n) &&
          n.expression.getText() === "Alert.alert" &&
          findAll(n, ts.isStringLiteral).some((t) => t.text === "Cancel")
      );
      assert.equal(held.length, confirms, handler);
      for (const alert of held) assertHeldBy(alert, "confirmOpenRef");
    }
    const statements = statementsOf(constNamed(source, "handleBarCodeScanned"));
    const hold = indexOfStatement(
      statements,
      'if (source === "camera" && confirmOpenRef.current !== null) return;'
    );
    assert.ok(hold !== -1 && hold < lockIndex(statements));
    // The source sheet is a state of the screen, so the frame gate reads it.
    assertSame(
      callOf(source, "useCameraScanHandler").arguments[1],
      'Boolean(scanResult && action === "view" && !isBookingMode) || sourcePrompt !== null'
    );
  });

  it("answers a listed label the camera reads again before any lookup", () => {
    const handler = constNamed(source, "handleBarCodeScanned");
    assertSame(
      constNamed(handler, "listedRows"),
      'source === "camera" && isBookingMode ? listedLabels.rowsOf(data, bookingCheckinItems) : null'
    );
    const answer = findOne(
      handler,
      (n): n is ts.IfStatement =>
        ts.isIfStatement(n) && same(n.expression, "listedRows"),
      "answer for a listed label"
    );
    assertSame(answer, "if (listedRows) { answerListed(listedRows); return; }");
    const lookup = callOf(handler, "runScanPlan");
    assert.ok(answer.end < lookup.getStart(), "before the lookup");
    // It releases the lock in the same turn, so no submit can meet it.
    const answered = constNamed(handler, "answerListed");
    assertHas(answered, "finalizeScan()");
    assert.equal(findAll(answered, ts.isAwaitExpression).length, 0);
    // Scanning a quantity row again still reopens its amount.
    assertHas(
      answered,
      'isBookingQuantityMode && row.assetType === "QUANTITY_TRACKED"'
    );
    // Every kind of label is remembered: kits by their members (check-out,
    // check-in) or as a row (add), and assets.
    const members =
      "listedLabels.remember(data, [...eligible.map((a) => a.id), ...listedMemberIds(kit.id)])";
    assert.equal(countShape(handler, members), 2);
    assertHas(handler, "listedLabels.remember(data, [kit.id])");
    assertHas(handler, "listedLabels.remember(data, [asset.id])");
    assertHas(
      source,
      "useEffect(() => { if (isFocused) listedLabels.forget(); }, [isFocused, listedLabels]);"
    );
  });

  it("drops camera frames while the post-send refresh is pending", () => {
    const statements = statementsOf(constNamed(source, "handleBarCodeScanned"));
    const hold = indexOfStatement(
      statements,
      "if (bookingRefreshPendingRef.current) return;"
    );
    assert.ok(hold !== -1 && hold < lockIndex(statements));
  });

  it("counts settling codes and keeps the post-send hold until a booking applies", () => {
    const leave = constNamed(source, "leaveAfterSubmit");
    const statements = statementsOf(leave);
    const hold = indexOfStatement(
      statements,
      "bookingRefreshPendingRef.current = true;"
    );
    const check = indexOfStatement(
      statements,
      "if (queue && queue.backlog() > 0) { refreshAfterSend(); return; }"
    );
    // A code that settles during the check must already see the hold.
    assert.ok(hold !== -1 && hold < check, "hold before the backlog check");
    // A departure with nothing waiting lifts it again.
    assertSame(
      statements[check + 1],
      "bookingRefreshPendingRef.current = false;"
    );
    assertHasNot(leave, "queue.clear()", "waiting codes are never dropped");

    // The refresh loop itself is runPostSendRefresh (behaviour-tested);
    // this is what the screen hands it.
    const refresh = functionNamed(leave, "refreshAfterSend");
    assertSame(
      statementsOf(refresh)[0],
      "const originOrgId = activeOrgIdRef.current;"
    );
    assertCallArgs(refresh, "runPostSendRefresh", {
      read: "() => { postSendBookingAppliedRef.current = false; const onApply = () => { postSendBookingAppliedRef.current = true; }; return fetchBookingCtx({ onApply }); }",
      hold: "(on) => { bookingRefreshPendingRef.current = on; }",
      setRefreshing: "setRefreshingBooking",
      stillMounted: "() => scannerMountedRef.current",
      workspaceChanged: "() => activeOrgIdRef.current !== originOrgId",
      ask: `(retry) => Alert.alert("Could not refresh the booking", refreshFailedMessage(bookingLeaveRef.current.itemCount), [{ text: "Back to booking", style: "destructive", onPress: () => { bookingLeaveRef.current = BOOKING_SCAN_SENT; returnToBooking(navigation); } }, { text: "Try again", onPress: retry }], { cancelable: false })`,
    });
    // stillMounted turns false when the scanner unmounts.
    assertHas(
      source,
      "useEffect(() => { scannerMountedRef.current = true; return () => { scannerMountedRef.current = false; }; }, []);"
    );

    // The booking read: readBookingForScanner (behaviour-tested) marks the
    // post-send read applied only when its booking was set.
    const fetch = constNamed(source, "fetchBookingCtx");
    assertCallArgs(fetch, "readBookingForScanner", {
      read: "() => api.booking(bookingId, originOrgId)",
      workspaceChanged: "() => activeOrgIdRef.current !== originOrgId",
      apply:
        "(data) => { if (!applyBookingCtx(data, originOrgId, ticket)) return false; options?.onApply?.(); return true; }",
    });
    assertHas(
      fetch,
      'if (!isBookingMode || !bookingId || !currentOrg) { return Promise.resolve("failed"); }'
    );
    assertHas(fetch, "const originOrgId = currentOrg.id;");
    assertHas(fetch, "const ticket = bookingCtxWrites.begin();");

    assertStatements(
      statementsOf(effectWithDeps(source, "useEffect", "[bookingCtx]")),
      [
        "if (!postSendBookingAppliedRef.current) return;",
        "postSendBookingAppliedRef.current = false;",
        "bookingRefreshPendingRef.current = false;",
      ]
    );
  });

  it("drops every hold on a workspace switch", () => {
    const effect = findOne(
      source,
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        n.expression.getText() === "useEffect" &&
        n.arguments[0] !== undefined &&
        ts.isArrowFunction(n.arguments[0]) &&
        ts.isBlock(n.arguments[0].body) &&
        indexOfStatement(
          [...n.arguments[0].body.statements],
          "activeOrgIdRef.current = currentOrg?.id;"
        ) !== -1,
      "workspace switch effect"
    );
    const statements = statementsOf(effect);
    for (const code of [
      "bookingRefreshPendingRef.current = false;",
      "postSendBookingAppliedRef.current = false;",
      "ackPendingRef.current = null;",
      "confirmOpenRef.current = null;",
      "listedLabels.forget();",
      // An open row units sheet belongs to the previous workspace's list.
      "setQuantityEditQrId(null);",
      "setRefreshingBooking(false);",
    ]) {
      assert.ok(indexOfStatement(statements, code) !== -1, code);
    }
  });
});

describe("audit scanner wiring", () => {
  const source = parse(AUDIT);

  it("switches the catcher off and holds codes by the shared decisions", () => {
    assertSame(
      constNamed(source, "canTakeHardwareScan"),
      "useCallback(() => auditCanTakeScan({ processing: isProcessingRef.current, recoveryPending: recoveryPendingRef.current, completing: isCompletingRef.current, refusalShown: refusalShown() }), [recoveryPendingRef, refusalShown])"
    );
    assertHas(source, "const [hardwareTouches] = useState(createTouchSignal);");
    assertHas(
      source,
      "const [countFromHardware, setCountFromHardware] = useState(false);"
    );
    assertCallArgs(source, "auditCatcherActive", {
      isFocused: "isFocused",
      manualEntryShown: "devScanVisible",
      countSheetOpen: "countRequest !== null",
      completeSheetOpen: "showCompleteSheet",
      completing: "isCompleting",
      evidenceOpen: "evidenceModalVisible",
    });
    assertCallArgs(source, "auditCanTakeScan", {
      processing: "isProcessingRef.current",
      recoveryPending: "recoveryPendingRef.current",
      completing: "isCompletingRef.current",
      refusalShown: "refusalShown()",
    });
  });

  it("lets an error be read before the next scanner code", () => {
    assertSame(
      constNamed(source, "refusalShown"),
      'useRefusalHold(toast?.type === "error" || toast?.type === "duplicate" ? toast : null)'
    );
  });

  it("says when a scanner label did not arrive whole", () => {
    const show = constNamed(source, "showCutScan");
    assert.ok(ts.isCallExpression(show));
    assertStatements(statementsOf(show.arguments[0]), [
      "Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);",
      "announce(`${CUT_SCAN.title}. ${CUT_SCAN.message}`);",
      'showToast("error", CUT_SCAN.title, CUT_SCAN.message);',
    ]);
  });

  it("leaves the count field unfocused when a hardware scan opened it", () => {
    const [sheet] = elements(source, "QuantityInputSheet");
    assertAttr(sheet, "focusOnOpen", "!countFromHardware");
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
      assertSame(
        previousStatement(call),
        'setCountFromHardware(source === "hardware");'
      );
    }
  });

  it("counts settling and waiting scanner codes in both completion guards", () => {
    // Completing with codes not looked up yet would mark those assets missing.
    const run = constNamed(source, "runCompletion");
    const complete = constNamed(source, "handleComplete");
    for (const [fn, pending] of [
      [run, "const hardwarePending = hardwareScans.backlog();"],
      [
        complete,
        "const pendingCount = scanQueueRef.current.length + hardwareScans.backlog();",
      ],
    ] as const) {
      assertHas(fn, pending);
    }
    // "Enter code" holds waiting codes: it closes, so they can run.
    assertHas(
      complete,
      "if (hardwareScans.backlog() > 0) setDevScanVisible(false);"
    );
    assertHas(run, "scanQueueRef.current.length > 0 || hardwarePending > 0");
    // The durability report counts the scanner's waiting codes too.
    const report = callOf(run, "reportAuditDurabilityEvent");
    const fields = report.arguments[1];
    assert.ok(fields && ts.isObjectLiteralExpression(fields));
    const pending = fields.properties.find(
      (p): p is ts.PropertyAssignment =>
        ts.isPropertyAssignment(p) && p.name.getText() === "pending"
    );
    assert.ok(pending);
    assertSame(
      pending.initializer,
      "scanQueueRef.current.length + hardwarePending"
    );
  });
});

describe("scroll containers on the scan screens", () => {
  // Taps reach the controls while the hidden field may be focused (see
  // scanListTaps); each list reads that from the screen.
  for (const [file, tag] of [
    ["components/scanner/action-pills.tsx", "ScrollView"],
    ["components/scanner/batch-drawer.tsx", "FlatList"],
    ["components/scanner/batch-drawer.tsx", "ScrollView"],
    ["components/audit/remaining-assets-list.tsx", "FlatList"],
    ["components/audit/scanned-items-list.tsx", "FlatList"],
  ] as const) {
    it(`${file} ${tag} keeps taps by the screen's field`, () => {
      const source = parse(file);
      const lists = elements(source, tag);
      assert.equal(lists.length, 1);
      assertAttr(lists[0], "keyboardShouldPersistTaps", "listTaps");
      assertHas(source, "const listTaps = useScanListTaps();");
    });
  }
});

describe("QuantityInputSheet", () => {
  const source = parse("components/quantity-input-sheet.tsx");

  it("focuses its field on open unless told otherwise", () => {
    // Callers that pass nothing (camera scans, chips) focus the field on open.
    const binding = findOne(
      source,
      (n): n is ts.BindingElement =>
        ts.isBindingElement(n) && n.name.getText() === "focusOnOpen",
      "focusOnOpen parameter"
    );
    assert.ok(binding.initializer);
    assertSame(binding.initializer, "true");
    assertHas(source, "const [shownCount, setShownCount] = useState(0);");
    assertHas(source, "const [touches] = useState(createTouchSignal);");
  });

  it("focuses its field on open only when asked to", () => {
    const [modal] = elements(source, "Modal");
    assertAttr(
      modal,
      "onShow",
      "() => { if (focusOnOpen) inputRef.current?.focus(); else setShownCount((count) => count + 1); }"
    );
  });

  it("catches hardware scans inside the sheet while it is open", () => {
    const [catcher] = elements(source, "HardwareScanCatcher");
    assert.ok(catcher);
    assertAttr(catcher, "active", "visible && !isSubmitting");
    assertAttr(catcher, "queue", "hardwareScanQueue");
    assertAttr(catcher, "reclaimKey", "shownCount");
    assertAttr(catcher, "resetKey", "hardwareScanScope");
    assertAttr(catcher, "touches", "touches");
    // e2e flows find it by this id.
    assertAttr(catcher, "testID", '"quantity-sheet-scan-catcher"');
    const [root] = elements(source, "SafeAreaView");
    assertAttr(root, "onTouchStartCapture", "touches.touched");
  });
});
