/**
 * Behaviour tests for the hardware scan catcher and the screen queue hook,
 * rendered in a plain React test tree with a fake `react-native`: a fake
 * text field that tracks focus the way React Native reports it, and keyboard
 * and app-state events the tests fire by hand.
 *
 * Covers what the screens rely on: codes reach the queue, focus is kept and
 * given up at the right moments, typed text is dropped on a switch, and the
 * queue reads the screen's newest state on every attempt.
 *
 * @see {@link file://../components/scanner/hardware-scan-catcher.tsx}
 * @see {@link file://./hardware-scanner.ts}
 */
import assert from "node:assert/strict";
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  it,
  mock,
} from "node:test";
import {
  act,
  createElement,
  StrictMode,
  useEffect,
  useImperativeHandle,
  useState,
  type Ref,
} from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import type { HardwareScanQueue, TouchSignal } from "./hardware-scanner";

/** A fake native text field: focus as React Native reports it. */
type FakeField = {
  testID: string;
  focused: boolean;
  /** The text in the field, as the scanner typed it. */
  text: string;
  focus: () => void;
  blur: () => void;
  isFocused: () => boolean;
  clear: () => void;
  /** The newest props the component rendered with. */
  props: Record<string, unknown>;
};

/** What the catcher reads from a text field's event. */
type FieldHandler = (event: {
  timeStamp: number;
  nativeEvent: { text: string };
}) => void;
const fieldEvent = (field: FakeField) => ({
  timeStamp: Date.now(),
  nativeEvent: { text: field.text },
});

/** The field React Native reports as focused, or null. */
let currentlyFocused: FakeField | null = null;
const fields: FakeField[] = [];

/** Creates a field; focusing one blurs the one focused before. */
function makeField(testID: string): FakeField {
  const field: FakeField = {
    testID,
    focused: false,
    text: "",
    props: {},
    isFocused: () => field.focused,
    focus() {
      if (field.focused) return;
      if (currentlyFocused && currentlyFocused !== field) {
        currentlyFocused.blur();
      }
      field.focused = true;
      currentlyFocused = field;
      (field.props.onFocus as FieldHandler | undefined)?.(fieldEvent(field));
    },
    blur() {
      if (!field.focused) return;
      field.focused = false;
      if (currentlyFocused === field) currentlyFocused = null;
      (field.props.onBlur as FieldHandler | undefined)?.(fieldEvent(field));
    },
    clear: () => {
      field.text = "";
    },
  };
  return field;
}

/** The fake `TextInput`: renders nothing native, exposes a fake field. */
function FakeTextInput(
  props: Record<string, unknown> & { ref?: Ref<unknown> }
) {
  const [field] = useState(() => {
    const made = makeField(String(props.testID));
    fields.push(made);
    return made;
  });
  field.props = props;
  useImperativeHandle(props.ref, () => field, [field]);
  return null;
}
FakeTextInput.State = { currentlyFocusedInput: () => currentlyFocused };

type Listener = (value?: unknown) => void;
const keyboardListeners = new Map<string, Set<Listener>>();
const appStateListeners = new Set<Listener>();
const platform = { OS: "android" };

// why: react-native's TextInput, Keyboard and AppState are native modules;
// the fakes let a test focus fields and fire keyboard and app-state events.
mock.module("react-native", {
  namedExports: {
    TextInput: FakeTextInput,
    View: ({ children }: { children?: unknown }) => children ?? null,
    Platform: platform,
    StyleSheet: { create: <T>(styles: T) => styles },
    Keyboard: {
      addListener(event: string, listener: Listener) {
        const set = keyboardListeners.get(event) ?? new Set<Listener>();
        set.add(listener);
        keyboardListeners.set(event, set);
        return { remove: () => set.delete(listener) };
      },
    },
    AppState: {
      addEventListener(_event: string, listener: Listener) {
        appStateListeners.add(listener);
        return { remove: () => appStateListeners.delete(listener) };
      },
    },
  },
});

// why: haptics are a native module; the scan result hook only calls them.
mock.module("expo-haptics", {
  namedExports: {
    impactAsync: () => {},
    ImpactFeedbackStyle: { Light: "light" },
  },
});

let catcherModule: typeof import("../components/scanner/hardware-scan-catcher");

before(async () => {
  catcherModule = await import("../components/scanner/hardware-scan-catcher");
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  // Event times and performance.now() share one clock on a device.
  performance.now = () => Date.now();
  currentlyFocused = null;
  fields.length = 0;
  keyboardListeners.clear();
  appStateListeners.clear();
  platform.OS = "android";
});

/** Trees rendered by the running test, unmounted after it. */
const mounted: ReactTestRenderer[] = [];
const realNow = performance.now;
afterEach(() => {
  for (const tree of mounted.splice(0)) {
    try {
      act(() => tree.unmount());
    } catch {
      // Already unmounted by the test.
    }
  }
  mock.timers.reset();
  performance.now = realNow;
});

after(() => mock.timers.reset());

/** The field has taken focus, and a label may start. */
const READY_MS = 300;

/** Moves the fake clock, letting promises and React updates settle. */
async function advance(ms: number) {
  await act(async () => {
    for (let left = ms; left > 0; left -= 10) {
      mock.timers.tick(Math.min(10, left));
      await Promise.resolve();
      await Promise.resolve();
    }
  });
}

/** Fires a keyboard event to every listener. */
function keyboard(event: string) {
  act(() => {
    for (const listener of keyboardListeners.get(event) ?? []) listener();
  });
}

/** Fires an app-state change. */
function appState(next: string) {
  act(() => {
    for (const listener of appStateListeners) listener(next);
  });
}

/** The catcher's field. */
function catcherField(testID = "hardware-scan-catcher"): FakeField {
  const field = fields.find((f) => f.testID === testID);
  assert.ok(field, `a field ${testID}`);
  return field;
}

/**
 * Types text into a field as a scanner does (after what the field already
 * holds), then presses Enter.
 */
function type(field: FakeField, text: string, enter = true) {
  act(() => {
    field.text += text;
    (field.props.onChange as FieldHandler)(fieldEvent(field));
    if (enter) (field.props.onSubmitEditing as FieldHandler)(fieldEvent(field));
  });
}

/** A queue that records what reaches it. */
function recordingQueue() {
  const pushed: { code: string; at: number | undefined }[] = [];
  /** Labels the operator is told to scan again. */
  const cuts: number[] = [];
  const sources: (() => boolean)[] = [];
  const queue: HardwareScanQueue = {
    push: (code, times) => pushed.push({ code, at: times?.endedAt }),
    pushCut: () => cuts.push(Date.now()),
    registerSource: (holdsCode) => {
      sources.push(holdsCode);
      return () => sources.splice(sources.indexOf(holdsCode), 1);
    },
    wake: () => {},
    clear: () => {},
    start: () => {},
    dispose: () => {},
    backlog: () => 0,
  };
  return { queue, pushed, cuts, sources };
}

type CatcherProps = Parameters<
  typeof import("../components/scanner/hardware-scan-catcher").HardwareScanCatcher
>[0];

/** Renders a catcher; returns the tree and a rerender with new props. */
function renderCatcher(props: CatcherProps) {
  let tree: ReactTestRenderer | undefined;
  act(() => {
    tree = create(createElement(catcherModule.HardwareScanCatcher, props));
  });
  assert.ok(tree);
  mounted.push(tree);
  const rendered = tree;
  return {
    tree: rendered,
    update(next: Partial<CatcherProps>) {
      act(() => {
        rendered.update(
          createElement(catcherModule.HardwareScanCatcher, {
            ...props,
            ...next,
          })
        );
      });
    },
  };
}

/** A touch signal the test sets by hand. */
function manualTouches() {
  let recent = false;
  const listeners = new Set<() => void>();
  const touches: TouchSignal = {
    touched: () => listeners.forEach((l) => l()),
    recentlyTouched: () => recent,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    touches,
    setRecent: (value: boolean) => {
      recent = value;
    },
  };
}

describe("HardwareScanCatcher", () => {
  it("takes focus when active and never asks for the on-screen keyboard", async () => {
    const { queue } = recordingQueue();
    renderCatcher({ active: true, queue });
    const field = catcherField();
    // The scanner is the keyboard; the field is invisible, untouchable,
    // hidden from screen readers and never edits what is typed.
    assert.deepEqual(
      {
        showSoftInputOnFocus: field.props.showSoftInputOnFocus,
        submitBehavior: field.props.submitBehavior,
        autoCapitalize: field.props.autoCapitalize,
        autoCorrect: field.props.autoCorrect,
        autoComplete: field.props.autoComplete,
        spellCheck: field.props.spellCheck,
        importantForAutofill: field.props.importantForAutofill,
        caretHidden: field.props.caretHidden,
        contextMenuHidden: field.props.contextMenuHidden,
        disableFullscreenUI: field.props.disableFullscreenUI,
        importantForAccessibility: field.props.importantForAccessibility,
        accessibilityElementsHidden: field.props.accessibilityElementsHidden,
        style: field.props.style,
      },
      {
        showSoftInputOnFocus: false,
        submitBehavior: "submit",
        autoCapitalize: "none",
        autoCorrect: false,
        autoComplete: "off",
        spellCheck: false,
        importantForAutofill: "no",
        caretHidden: true,
        contextMenuHidden: true,
        disableFullscreenUI: true,
        importantForAccessibility: "no-hide-descendants",
        accessibilityElementsHidden: true,
        style: {
          position: "absolute",
          top: 0,
          left: 0,
          width: 1,
          height: 1,
          opacity: 0,
          pointerEvents: "none",
        },
      }
    );
    await advance(200);
    assert.equal(field.focused, true);
  });

  it("hands each code to the queue with its Enter time after the settle", async () => {
    const { queue, pushed } = recordingQueue();
    renderCatcher({ active: true, queue });
    await advance(READY_MS);
    type(catcherField(), "ABC123");
    const enterAt = Date.now();
    assert.deepEqual(pushed, []);
    await advance(250);
    assert.deepEqual(pushed, [{ code: "ABC123", at: enterAt }]);
  });

  it("tells the queue about a settling code without cutting it short", async () => {
    const { queue, pushed, sources } = recordingQueue();
    renderCatcher({ active: true, queue });
    await advance(READY_MS);
    const field = catcherField();
    type(field, "ABC1");
    assert.equal(sources[0](), true);
    // Android can commit characters after the Enter.
    type(field, "23", false);
    await advance(250);
    assert.deepEqual(
      pushed.map((p) => p.code),
      ["ABC123"]
    );
    assert.equal(sources[0](), false);
  });

  it("refuses text typed before a reset key change", async () => {
    const { queue, pushed, cuts } = recordingQueue();
    const catcher = renderCatcher({ active: true, queue, resetKey: "org-a" });
    await advance(READY_MS);
    type(catcherField(), "HALF", false);
    catcher.update({ resetKey: "org-b" });
    assert.equal(cuts.length, 1);
    await advance(READY_MS);
    type(catcherField(), "NEXT");
    await advance(250);
    assert.deepEqual(
      pushed.map((p) => p.code),
      ["NEXT"]
    );
  });

  it("keeps typed text when the reset key stays the same", async () => {
    const { queue, pushed } = recordingQueue();
    const catcher = renderCatcher({ active: true, queue, resetKey: "org-a" });
    await advance(READY_MS);
    type(catcherField(), "HAL", false);
    catcher.update({ resetKey: "org-a", reclaimKey: 1 });
    type(catcherField(), "F");
    await advance(250);
    assert.deepEqual(
      pushed.map((p) => p.code),
      ["HALF"]
    );
  });

  it("on going inactive, refuses a half label and lets go of focus", async () => {
    const { queue, pushed, cuts } = recordingQueue();
    const catcher = renderCatcher({ active: true, queue });
    await advance(READY_MS);
    type(catcherField(), "DONE");
    await advance(250);
    catcher.update({ active: false });
    assert.equal(cuts.length, 0);
    assert.deepEqual(
      pushed.map((p) => p.code),
      ["DONE"]
    );
    assert.equal(catcherField().focused, false);

    catcher.update({ active: true });
    await advance(READY_MS);
    type(catcherField(), "HALF", false);
    catcher.update({ active: false });
    assert.equal(cuts.length, 1);
    catcher.update({ active: true });
    await advance(READY_MS);
    type(catcherField(), "FRESH");
    await advance(250);
    assert.deepEqual(
      pushed.map((p) => p.code),
      ["DONE", "FRESH"]
    );
  });

  it("refuses a label that is heard only after it went inactive", async () => {
    const { queue, pushed, cuts } = recordingQueue();
    const catcher = renderCatcher({ active: true, queue });
    await advance(READY_MS);
    catcher.update({ active: false });
    type(catcherField(), "LATE");
    await advance(250);
    assert.deepEqual(pushed, []);
    assert.equal(cuts.length, 1);
  });

  it("takes focus back after a blur that followed a touch", async () => {
    const { queue } = recordingQueue();
    const { touches, setRecent } = manualTouches();
    renderCatcher({ active: true, queue, touches });
    await advance(200);
    setRecent(true);
    act(() => catcherField().blur());
    await advance(200);
    assert.equal(catcherField().focused, true);
  });

  it("parks after a blur with no touch, until the next touch", async () => {
    const { queue } = recordingQueue();
    const { touches, setRecent } = manualTouches();
    renderCatcher({ active: true, queue, touches });
    await advance(200);
    setRecent(false);
    act(() => catcherField().blur());
    await advance(500);
    assert.equal(catcherField().focused, false);
    act(() => touches.touched());
    await advance(200);
    assert.equal(catcherField().focused, true);
  });

  it("takes every blur back when the screen passes no touch signal", async () => {
    const { queue } = recordingQueue();
    renderCatcher({ active: true, queue });
    await advance(200);
    act(() => catcherField().blur());
    await advance(200);
    assert.equal(catcherField().focused, true);
  });

  it("never takes focus from another field, and takes it back when that keyboard closes", async () => {
    const { queue } = recordingQueue();
    const { touches, setRecent } = manualTouches();
    renderCatcher({ active: true, queue, touches });
    await advance(200);
    const other = makeField("units");
    setRecent(true);
    act(() => other.focus());
    await advance(500);
    assert.equal(catcherField().focused, false);
    assert.equal(other.focused, true);

    act(() => other.blur());
    keyboard("keyboardDidHide");
    await advance(200);
    assert.equal(catcherField().focused, true);
  });

  it("lets go of focus in the background and takes it back in front", async () => {
    const { queue, pushed } = recordingQueue();
    renderCatcher({ active: true, queue });
    await advance(READY_MS);
    type(catcherField(), "HALF", false);
    appState("background");
    assert.equal(catcherField().focused, false);
    appState("active");
    await advance(READY_MS);
    assert.equal(catcherField().focused, true);
    type(catcherField(), "AFTER");
    await advance(250);
    assert.deepEqual(
      pushed.map((p) => p.code),
      ["AFTER"]
    );
  });

  it("takes focus back after a touch once it was refocused by navigation", async () => {
    const { queue } = recordingQueue();
    const { touches, setRecent } = manualTouches();
    renderCatcher({ active: true, queue, touches });
    await advance(200);
    const field = catcherField();
    setRecent(false);
    act(() => field.blur()); // parked: the D-pad moved to a button
    act(() => field.focus()); // and back to the field
    setRecent(true);
    act(() => field.blur()); // a tap elsewhere
    await advance(200);
    assert.equal(field.focused, true);
  });

  it("drops a pending reclaim when keyboard navigation parks it", async () => {
    const { queue } = recordingQueue();
    const { touches, setRecent } = manualTouches();
    const catcher = renderCatcher({
      active: true,
      queue,
      touches,
      reclaimKey: 0,
    });
    await advance(200);
    catcher.update({ reclaimKey: 1 }); // a reclaim is now pending
    setRecent(false);
    act(() => catcherField().blur()); // the D-pad moves to a button
    await advance(300);
    assert.equal(catcherField().focused, false);
  });

  it("when it unmounts right after an Enter, keeps the code on iOS", async () => {
    platform.OS = "ios";
    const { queue, pushed, cuts } = recordingQueue();
    const catcher = renderCatcher({ active: true, queue });
    await advance(READY_MS);
    type(catcherField(), "LAST");
    act(() => catcher.tree.unmount());
    assert.deepEqual(
      pushed.map((p) => p.code),
      ["LAST"]
    );
    assert.equal(cuts.length, 0);
  });

  it("when it unmounts right after an Enter, refuses the code on Android", async () => {
    // Its last keys may still have been on their way.
    const { queue, pushed, cuts } = recordingQueue();
    const catcher = renderCatcher({ active: true, queue });
    await advance(READY_MS);
    type(catcherField(), "LAST");
    act(() => catcher.tree.unmount());
    assert.deepEqual(pushed, []);
    assert.equal(cuts.length, 1);
  });

  it("takes focus back when the reclaim key changes", async () => {
    const { queue } = recordingQueue();
    const catcher = renderCatcher({ active: true, queue, reclaimKey: 0 });
    await advance(200);
    const field = catcherField();
    // Focus moved without a blur reaching the field (a sheet was shown).
    field.focused = false;
    currentlyFocused = null;
    catcher.update({ reclaimKey: 1 });
    await advance(200);
    assert.equal(field.focused, true);
  });

  it("sends codes to the newest queue", async () => {
    const first = recordingQueue();
    const second = recordingQueue();
    const catcher = renderCatcher({ active: true, queue: first.queue });
    await advance(READY_MS);
    catcher.update({ queue: second.queue });
    type(catcherField(), "NEWQ");
    await advance(250);
    assert.deepEqual(first.pushed, []);
    assert.deepEqual(
      second.pushed.map((p) => p.code),
      ["NEWQ"]
    );
  });

  it("blurs and refocuses a field Android refocused natively after a release", async () => {
    const { queue } = recordingQueue();
    renderCatcher({ active: true, queue });
    await advance(200);
    const field = catcherField();
    const calls: string[] = [];
    const focus = field.focus;
    const blur = field.blur;
    field.focus = () => {
      calls.push("focus");
      focus();
    };
    field.blur = () => {
      calls.push("blur");
      blur();
    };
    keyboard("keyboardDidShow");
    // Android gives the focus back natively, without a new connection.
    field.focused = true;
    currentlyFocused = field;
    await advance(200);
    assert.deepEqual(calls, ["blur", "blur", "focus"]);
    assert.equal(field.focused, true);
  });

  it("releases an on-screen keyboard on Android and reopens the field's connection", async () => {
    const { queue } = recordingQueue();
    renderCatcher({ active: true, queue });
    await advance(200);
    const field = catcherField();
    const calls: string[] = [];
    const focus = field.focus;
    const blur = field.blur;
    field.focus = () => {
      calls.push("focus");
      focus();
    };
    field.blur = () => {
      calls.push("blur");
      blur();
    };
    keyboard("keyboardDidShow");
    assert.deepEqual(calls, ["blur"]);
    await advance(200);
    assert.equal(field.focused, true);
    assert.ok(calls.length >= 2, "focused again after the release");
    assert.equal(calls[calls.length - 1], "focus");
  });

  it("keeps focus while a label is typed, then releases the keyboard its keys opened", async () => {
    const { queue, pushed, cuts } = recordingQueue();
    renderCatcher({ active: true, queue });
    await advance(READY_MS);
    const field = catcherField();
    type(field, "AB", false);
    keyboard("keyboardDidShow");
    await advance(80);
    assert.equal(field.focused, true, "the label is still being typed");
    type(field, "12");
    let released = false;
    const blur = field.blur;
    field.blur = () => {
      released = true;
      blur();
    };
    await advance(1_000);
    assert.deepEqual(
      pushed.map(({ code }) => code),
      ["AB12"]
    );
    assert.equal(cuts.length, 0);
    assert.equal(released, true, "the keyboard is closed after the label");
    assert.equal(field.focused, true);
  });

  it("leaves the keyboard open when the label never gets its Enter", async () => {
    const { queue, pushed, cuts } = recordingQueue();
    renderCatcher({ active: true, queue });
    await advance(READY_MS);
    const field = catcherField();
    type(field, "AB", false);
    keyboard("keyboardDidShow");
    let blurs = 0;
    field.blur = () => {
      blurs += 1;
    };
    await advance(3_000);
    assert.equal(cuts.length, 1);
    assert.equal(blurs, 0);
    type(field, "CD");
    await advance(300);
    assert.deepEqual(
      pushed.map(({ code }) => code),
      ["CD"]
    );
  });

  it("releases the keyboard at most once a second", async () => {
    const { queue } = recordingQueue();
    renderCatcher({ active: true, queue });
    await advance(200);
    keyboard("keyboardDidShow");
    await advance(200);
    assert.equal(catcherField().focused, true);
    keyboard("keyboardDidShow");
    assert.equal(catcherField().focused, true, "no second release yet");
    await advance(799);
    keyboard("keyboardDidShow");
    assert.equal(catcherField().focused, true, "999 ms after: not yet");
    await advance(1);
    keyboard("keyboardDidShow");
    assert.equal(catcherField().focused, false, "1 s after: released again");
  });

  it("leaves the keyboard alone on iOS", async () => {
    platform.OS = "ios";
    const { queue } = recordingQueue();
    renderCatcher({ active: true, queue });
    await advance(200);
    keyboard("keyboardDidShow");
    assert.equal(catcherField().focused, true);
  });

  it("leaves another field's focus alone after releasing a keyboard", async () => {
    const { queue } = recordingQueue();
    renderCatcher({ active: true, queue });
    await advance(200);
    keyboard("keyboardDidShow");
    const other = makeField("units");
    act(() => other.focus());
    await advance(200);
    assert.equal(other.focused, true);
    assert.equal(catcherField().focused, false);
  });

  it("does not refocus after a release once it is inactive", async () => {
    const { queue } = recordingQueue();
    const catcher = renderCatcher({ active: true, queue });
    await advance(200);
    keyboard("keyboardDidShow");
    catcher.update({ active: false });
    await advance(200);
    assert.equal(catcherField().focused, false);
  });

  it("stops listening when unmounted", async () => {
    const { queue } = recordingQueue();
    const catcher = renderCatcher({ active: true, queue });
    await advance(200);
    act(() => catcher.tree.unmount());
    assert.equal(keyboardListeners.get("keyboardDidShow")?.size ?? 0, 0);
    assert.equal(keyboardListeners.get("keyboardDidHide")?.size ?? 0, 0);
    assert.equal(appStateListeners.size, 0);
  });
});

describe("useHardwareScanQueue", () => {
  type HookProps = {
    active: boolean;
    screenFocused: boolean;
    canScan: () => boolean;
    onScan: (code: string) => unknown;
    onCutScan: () => void;
    scope: string;
    sameCode: { lastScanRef: { current: string }; cancel: () => void };
  };

  /** Renders the hook; returns its queue and a rerender. */
  function renderQueue(props: HookProps) {
    const holder: { queue: HardwareScanQueue | null } = { queue: null };
    function Harness(p: HookProps) {
      const queue = catcherModule.useHardwareScanQueue(p);
      useEffect(() => {
        holder.queue = queue;
      }, [queue]);
      return null;
    }
    let tree: ReactTestRenderer | undefined;
    act(() => {
      tree = create(createElement(Harness, props));
    });
    assert.ok(tree && holder.queue);
    mounted.push(tree);
    const rendered = tree;
    let current = props;
    return {
      queue: () => holder.queue as HardwareScanQueue,
      tree: rendered,
      update(next: Partial<HookProps>) {
        current = { ...current, ...next };
        act(() => rendered.update(createElement(Harness, current)));
      },
    };
  }

  /** Props that take every code at once, recording the codes. */
  function baseProps(scanned: string[]): HookProps {
    return {
      active: true,
      screenFocused: true,
      canScan: () => true,
      onScan: (code) => {
        scanned.push(code);
      },
      onCutScan: () => {
        scanned.push("CUT");
      },
      scope: "org-a:view",
      sameCode: { lastScanRef: { current: "" }, cancel: () => {} },
    };
  }

  it("shows a refused label through the newest handler", async () => {
    const scanned: string[] = [];
    const hook = renderQueue({ ...baseProps([]), canScan: () => false });
    hook.queue().pushCut();
    hook.update(baseProps(scanned));
    await advance(400);
    assert.deepEqual(scanned, ["CUT"]);
  });

  it("still takes codes after React re-runs its effects", async () => {
    // Strict Mode runs each effect's cleanup and then the effect again on a
    // component that stays: the queue must not stay stopped.
    const scanned: string[] = [];
    let queue: HardwareScanQueue | undefined;
    const props = baseProps(scanned);
    function Harness() {
      queue = catcherModule.useHardwareScanQueue(props);
      return null;
    }
    act(() => {
      mounted.push(
        create(createElement(StrictMode, null, createElement(Harness)))
      );
    });
    act(() => queue?.push("AFTER"));
    await advance(100);
    assert.deepEqual(scanned, ["AFTER"]);
  });

  it("asks the newest canScan on every attempt", async () => {
    const scanned: string[] = [];
    const hook = renderQueue({ ...baseProps(scanned), canScan: () => false });
    act(() => hook.queue().push("WAITS"));
    await advance(500);
    assert.deepEqual(scanned, [], "held while the screen is busy");
    hook.update({ canScan: () => true });
    await advance(300);
    assert.deepEqual(scanned, ["WAITS"]);
  });

  it("sends to the newest onScan", async () => {
    const first: string[] = [];
    const second: string[] = [];
    const hook = renderQueue(baseProps(first));
    hook.update({ onScan: (code) => second.push(code) });
    act(() => hook.queue().push("NEW"));
    await advance(100);
    assert.deepEqual(first, []);
    assert.deepEqual(second, ["NEW"]);
  });

  it("holds codes while inactive and sends them when it turns active", async () => {
    const scanned: string[] = [];
    const hook = renderQueue({ ...baseProps(scanned), active: false });
    act(() => hook.queue().push("HELD"));
    await advance(500);
    assert.deepEqual(scanned, []);
    hook.update({ active: true });
    await advance(100);
    assert.deepEqual(scanned, ["HELD"]);
  });

  it("holds codes once it turns inactive", async () => {
    const scanned: string[] = [];
    const hook = renderQueue(baseProps(scanned));
    hook.update({ active: false });
    act(() => hook.queue().push("HELD"));
    await advance(500);
    assert.deepEqual(scanned, []);
  });

  it("clears the newest same-code memory before each scan", async () => {
    const order: string[] = [];
    const lastScanRef = { current: "OLD" };
    const hook = renderQueue({
      ...baseProps([]),
      onScan: (code) =>
        order.push(`scan ${code} after "${lastScanRef.current}"`),
    });
    hook.update({
      sameCode: { lastScanRef, cancel: () => order.push("cancel") },
    });
    act(() => hook.queue().push("SAME"));
    await advance(100);
    assert.deepEqual(order, ["cancel", 'scan SAME after ""']);
  });

  it("drops waiting codes when the scope changes", async () => {
    const scanned: string[] = [];
    const hook = renderQueue({ ...baseProps(scanned), canScan: () => false });
    act(() => hook.queue().push("OLD"));
    hook.update({ scope: "org-b:view", canScan: () => true });
    await advance(500);
    assert.deepEqual(scanned, []);
  });

  it("drops a code that arrived while the screen was away", async () => {
    const scanned: string[] = [];
    const hook = renderQueue(baseProps(scanned));
    hook.update({ screenFocused: false, active: false });
    act(() => hook.queue().push("LATE"));
    hook.update({ screenFocused: true, active: true });
    await advance(100);
    assert.deepEqual(scanned, []);
    act(() => hook.queue().push("NEW"));
    await advance(100);
    assert.deepEqual(scanned, ["NEW"]);
  });

  it("drops waiting codes when the screen loses focus", async () => {
    const scanned: string[] = [];
    const hook = renderQueue({ ...baseProps(scanned), canScan: () => false });
    act(() => hook.queue().push("OLD"));
    hook.update({ screenFocused: false });
    assert.equal(hook.queue().backlog(), 0, "dropped on leaving");
    hook.update({ screenFocused: true, canScan: () => true });
    await advance(500);
    assert.deepEqual(scanned, []);
  });

  it("stops for good when the screen unmounts", async () => {
    const scanned: string[] = [];
    const hook = renderQueue({ ...baseProps(scanned), canScan: () => false });
    const queue = hook.queue();
    act(() => queue.push("OLD"));
    act(() => hook.tree.unmount());
    act(() => queue.push("LATE"));
    await advance(500);
    assert.deepEqual(scanned, []);
    assert.equal(queue.backlog(), 0);
  });
});

describe("useRefusalHold", () => {
  it("holds for the reading time of each error, not once it is gone", async () => {
    let held = () => false;
    function Harness({ refusal }: { refusal: object | null }) {
      const reads = catcherModule.useRefusalHold(refusal);
      useEffect(() => {
        held = reads;
      }, [reads]);
      return null;
    }
    const first = createElement(Harness, { refusal: null });
    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(first);
    });
    mounted.push(tree);
    const show = (refusal: object | null) =>
      act(() => tree.update(createElement(Harness, { refusal })));
    assert.equal(held(), false);
    show({ title: "Not in This Booking" });
    await advance(catcherModule.REFUSAL_READ_MS - 10);
    assert.equal(held(), true);
    show({ title: "Not Found" });
    await advance(catcherModule.REFUSAL_READ_MS - 10);
    assert.equal(held(), true, "a new error has its own time");
    await advance(10);
    assert.equal(held(), false);
    show({ title: "Not Found" });
    show(null);
    assert.equal(held(), false, "dismissed");
  });
});

describe("useScanProcessing results", () => {
  type Processing = ReturnType<
    typeof import("../hooks/use-scan-processing").useScanProcessing
  >;

  it("never clears a later result with an earlier one's timer", async () => {
    const { useScanProcessing } = await import("../hooks/use-scan-processing");
    let screen!: Processing;
    function Harness() {
      const processing = useScanProcessing({ resetTimer: () => {} });
      useEffect(() => {
        screen = processing;
      });
      return null;
    }
    act(() => {
      mounted.push(create(createElement(Harness)));
    });
    const shown = () => screen.scanResult?.title ?? null;
    const result = (title: string) => ({
      type: "error" as const,
      title,
      message: "",
    });
    act(() => {
      screen.setScanResult(result("A"));
      screen.clearResultAfter(1_200);
    });
    await advance(400);
    act(() => screen.setScanResult(result("B")));
    await advance(2_000);
    assert.equal(shown(), "B", "A's timer left B alone");
    act(() => {
      screen.clearResultAfter(1_800);
      screen.clearResultAfter(1_200);
    });
    await advance(1_190);
    assert.equal(shown(), "B");
    await advance(20);
    assert.equal(shown(), null);
    act(() => screen.setScanResult(result("C")));
    await advance(1_000);
    assert.equal(shown(), "C", "one timer, not two");
  });
});

describe("useScanListTaps", () => {
  /** Renders a list under `root` and returns its setting. */
  function listTapsUnder(fieldActive: boolean | null): string {
    let seen = "";
    function List() {
      const taps = catcherModule.useScanListTaps();
      useEffect(() => {
        seen = taps;
      }, [taps]);
      return null;
    }
    const list = createElement(List);
    const element =
      fieldActive === null
        ? list
        : createElement(catcherModule.ScanScreenRoot, { fieldActive }, list);
    let tree: ReactTestRenderer | undefined;
    act(() => {
      tree = create(element);
    });
    assert.ok(tree);
    mounted.push(tree);
    return seen;
  }

  it("keeps taps on a scan screen while its hidden field may hold focus", () => {
    assert.equal(listTapsUnder(true), "always");
  });

  it("lets the first tap close a keyboard otherwise", () => {
    assert.equal(listTapsUnder(false), "never");
    assert.equal(listTapsUnder(null), "never");
  });
});
