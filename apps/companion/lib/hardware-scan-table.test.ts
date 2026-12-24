/**
 * The hardware scan behaviour table: every way a label can end against every
 * state it can arrive in, on both scan screens and both platforms.
 *
 * | Label ends with     | Enter key, typed            | Line break, inserted or typed | Nothing (silence)       |
 * | ------------------- | --------------------------- | ----------------------------- | ----------------------- |
 * | idle                | looked up once, in order    | same                          | refused after 1.5 s     |
 * | JS busy, or the     | looked up; a label with a   | same                          | refused                 |
 * |   scanner pauses    | pause in it is refused      |                               |                         |
 * | one still typing    | both looked up, in order    | same                          | refused; the label      |
 * |                     | (Android: see below)        |                               | next to it is not cut   |
 * | several waiting     | all looked up, in order     | same                          | refused in its turn     |
 * | booking or audit    | waits, then looked up       | same                          | refused once loaded     |
 * |   loading           |                             |                               |                         |
 * | units or count      | waits until it closes       | same                          | refused once it closes  |
 * |   sheet open        |                             |                               |                         |
 * | sheet opens or      | whole or refused            | same                          | refused                 |
 * |   closes mid-label  |                             |                               |                         |
 * | "Enter code" open   | types into that field;      | same                          | same                    |
 * |                     | waiting codes stay held     |                               |                         |
 * | submit tapped       | not sent until the label    | same                          | not sent until it is    |
 * |                     | was looked up               |                               | refused                 |
 * | screen left and     | dropped, waiting codes too  | same                          | dropped                 |
 * |   returned          |                             |                               |                         |
 * | workspace switched  | dropped; one still typing   | same                          | refused                 |
 * |                     | is refused                  |                               |                         |
 * | field loses focus   | whole or refused            | same                          | refused                 |
 * |   for a moment      |                             |                               |                         |
 *
 * "Refused" means not looked up, with a message to scan the label again.
 * "Dropped" means not looked up, with no message: the operator chose to go.
 * A label cut by a switch says so when the screen is free, or when more of its
 * keys arrive after the switch. While the screen is busy (a lookup, a booking
 * or audit that loads) the switch drops that message with the waiting codes.
 *
 * The rows hold for scanners that leave 200 ms or more after a label with no
 * Enter. On Android a label's Enter can arrive before its last keys, or before
 * all of them. The next label is then told apart by a pause of 100 ms or by
 * starting the same; when neither fits, both are refused. Not covered, because nothing tells:
 * - keys typed while no field has focus, or into a sheet's field that is gone
 *   before JS hears of them. A label sent whole in that moment is lost with no
 *   message; the sheet rows leave it out. On Android, with the on-screen
 *   keyboard shown next to a physical one, the field is also without focus for
 *   about 150 ms right after a scan;
 * - the cases listed at `createKeystrokeCollector`, where a wrong code can
 *   still result, such as two Enters within about 0.4 s when the first one
 *   came before its label's last keys;
 * - a good label that comes while the end of a refused one, with no Enter of
 *   its own, is still in the field (up to 1.5 s): it can be refused too.
 *
 * The screens cannot be rendered under Node, so a small screen is built from
 * the same parts: the real catcher, queue hook and gates. Its text field
 * follows React Native's order of events: the field changes first, JS hears
 * later and in order, each event carries the time it happened, `onChange` runs
 * before the event count is updated, and a clear that carries an old count is
 * ignored. JS can also stop for a while, with due timers before or after the
 * waiting events. Changes are not merged: React Native merges only neighbours
 * of the same kind, and a selection event sits between two changes. How the
 * real screens connect the parts is checked in `hardware-scan-mounts.test.ts`.
 *
 * @see {@link file://../components/scanner/hardware-scan-catcher.tsx}
 * @see {@link file://./hardware-scanner.ts}
 */
import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it, mock } from "node:test";
import {
  act,
  createElement,
  Fragment,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import {
  auditCanTakeScan,
  auditCatcherActive,
  bookingScannerCanTakeScan,
  bookingScannerCatcherActive,
  bookingSubmitRefusal,
} from "./hardware-scan-gates";
import type { HardwareScanQueue } from "./hardware-scanner";

// ── The device: a native text field and a scanner that types ──

/** What the catcher reads from a text field's event. */
type FieldEvent = { timeStamp: number; nativeEvent: { text: string } };
/** A native text field as React Native drives it. */
type NativeField = {
  testID: string;
  text: string;
  /** Changes made in the field so far. */
  nativeCount: number;
  /** The newest change JS had taken in at its last render. */
  jsCount: number;
  props: Record<string, unknown>;
  /** Unmounted: React delivers nothing to it any more. */
  gone: boolean;
  setCount: (count: number) => void;
  focus: () => void;
  blur: () => void;
  isFocused: () => boolean;
  clear: () => void;
};

let focused: NativeField | null = null;
const fields: NativeField[] = [];
/** How long an event takes from the field to JS, and a clear back. */
let eventLag = 0;
/** Until when JS is busy: no timer runs and no event is handled. */
let busyUntil = 0;
/** After a busy stretch React Native may run due timers before events. */
let timersFirst = false;
/** Events on their way to JS, in order. */
let events: { at: number; deliver: () => void }[] = [];
/** What the device does next: it goes on while JS is busy. */
let device: { at: number; run: () => void }[] = [];
/** Until when the device itself is stuck: no key or clear reaches a field. */
let frozenUntil = 0;
/** Clears that wait for the device; keys that waited too go first. */
let clears: (() => void)[] = [];

/** Does `run` on the device after `ms`. */
function later(ms: number, run: () => void) {
  device.push({ at: Date.now() + ms, run });
}

/** Sends an event to JS; it carries the time it happened on the device. */
function emit(field: NativeField, name: string, after?: () => void) {
  const event: FieldEvent = {
    timeStamp: Date.now(),
    nativeEvent: { text: field.text },
  };
  const deliver = () => {
    if (field.gone) return;
    const call = (prop: string, value: unknown) =>
      (field.props[prop] as ((v: unknown) => void) | undefined)?.(value);
    call(name, event);
    if (name === "onChange") call("onChangeText", event.nativeEvent.text);
    after?.();
  };
  events.push({ at: Date.now() + eventLag, deliver });
}

function FakeTextInput(
  props: Record<string, unknown> & { ref?: Ref<unknown> }
) {
  const [count, setCount] = useState(0);
  const [field] = useState(() => {
    const made: NativeField = {
      testID: String(props.testID),
      text: "",
      nativeCount: 0,
      jsCount: 0,
      props: {},
      gone: false,
      setCount,
      isFocused: () => focused === made,
      focus() {
        if (focused === made) return;
        focused?.blur();
        focused = made;
        emit(made, "onFocus");
      },
      blur() {
        if (focused !== made) return;
        focused = null;
        emit(made, "onBlur");
      },
      clear() {
        const known = made.jsCount;
        const land = () => {
          if (known >= made.nativeCount) made.text = "";
        };
        if (Date.now() < frozenUntil) clears.push(land);
        else if (eventLag > 0) later(eventLag, land);
        else land();
      },
    };
    fields.push(made);
    return made;
  });
  useLayoutEffect(() => {
    field.props = props;
    field.jsCount = count;
  });
  useImperativeHandle(props.ref, () => field, [field]);
  useLayoutEffect(
    () => () => {
      field.gone = true;
      if (focused === field) focused = null;
    },
    [field]
  );
  return null;
}
FakeTextInput.State = { currentlyFocusedInput: () => focused };

/** Inserts text into the focused field; with none focused it goes nowhere. */
function insert(chars: string) {
  const field = focused;
  if (!field) return;
  field.text += chars;
  field.nativeCount += 1;
  const { nativeCount } = field;
  // React Native counts a change only after its handlers returned.
  emit(field, "onChange", () => field.setCount(nativeCount));
}

/** The Enter key: submits the focused field. */
function pressEnter() {
  if (focused) emit(focused, "onSubmitEditing");
}

type Listener = (value?: unknown) => void;
const keyboardShown = new Set<Listener>();
const platform = { OS: "android" };

// why: react-native's TextInput, Keyboard and AppState are native modules;
// the fake field follows their event order and the tests drive it.
mock.module("react-native", {
  namedExports: {
    TextInput: FakeTextInput,
    View: ({ children }: { children?: unknown }) => children ?? null,
    Platform: platform,
    StyleSheet: { create: <T>(styles: T) => styles },
    Keyboard: {
      addListener(event: string, listener: Listener) {
        if (event === "keyboardDidShow") keyboardShown.add(listener);
        return { remove: () => keyboardShown.delete(listener) };
      },
    },
    AppState: { addEventListener: () => ({ remove: () => {} }) },
  },
});

let parts: typeof import("../components/scanner/hardware-scan-catcher");
before(async () => {
  parts = await import("../components/scanner/hardware-scan-catcher");
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

let tree: ReactTestRenderer | null = null;
const realNow = performance.now;
/** Closes the open screen, so a test can open the next one. */
function closeScreen() {
  act(() => tree?.unmount());
  tree = null;
  focused = null;
  busyUntil = 0;
  events = [];
  device = [];
  clears = [];
  frozenUntil = 0;
}
beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  // why: event times and performance.now() share one clock on a device.
  performance.now = () => Date.now();
  eventLag = 0;
  timersFirst = false;
  platform.OS = "android";
  fields.length = 0;
  keyboardShown.clear();
});
afterEach(() => {
  closeScreen();
  mock.timers.reset();
  performance.now = realNow;
  // React's development build records every render, which adds up here.
  performance.clearMeasures();
  performance.clearMarks();
});

/** Makes JS busy for `ms`, from now. */
function busy(ms: number) {
  busyUntil = Date.now() + ms;
}

/** JS handles the events that reached it, in order. */
function handleEvents() {
  while (events.length > 0 && events[0].at <= Date.now()) {
    events.shift()?.deliver();
  }
}

/** Does what is due on the device. */
function runDevice() {
  if (Date.now() < frozenUntil) return;
  const due = device.filter((step) => step.at <= Date.now());
  device = device.filter((step) => step.at > Date.now());
  for (const { run } of due.sort((a, b) => a.at - b.at)) run();
  for (const land of clears.splice(0)) land();
}

/** Lets time pass; React commits between steps, as it does between events. */
async function wait(ms: number) {
  for (let left = ms; left > 0; ) {
    // Small steps while the scanner types or JS is busy, larger ones after.
    const quiet =
      device.length === 0 && events.length === 0 && Date.now() >= busyUntil;
    const step = Math.min(quiet ? 25 : 10, left);
    left -= step;
    await act(async () => {
      if (Date.now() + step < busyUntil) {
        // Time passes without running a timer.
        mock.timers.setTime(Date.now() + step);
        runDevice();
        return;
      }
      if (!timersFirst) handleEvents();
      mock.timers.tick(step);
      if (timersFirst) handleEvents();
      runDevice();
      await Promise.resolve();
      await Promise.resolve();
    });
  }
}

// ── The screen ──────────────────────────────────────────

type Kind = "booking" | "audit";
type Platform = "ios" | "android";
/** Both screens on both platforms: they differ in when Enter arrives. */
const SETUPS = (["android", "ios"] as const).flatMap((os) =>
  (["booking", "audit"] as const).map((kind) => ({ os, kind }))
);

type ScreenState = {
  screenFocused: boolean;
  loading: boolean;
  sheetOpen: boolean;
  enterCodeOpen: boolean;
  scope: string;
};

/** A label whose lookup opens the units (or count) sheet. */
const QTY = "QTY-LABEL-0000000001";
const A = "https://app.shelf.nu/qr/aaaaaaaaaa";
const B = "https://app.shelf.nu/qr/bbbbbbbbbb";
const C = "https://app.shelf.nu/qr/cccccccccc";

/** Renders the screen; `lookupMs` is how long each lookup holds the lock. */
async function openScreen(kind: Kind, { lookupMs = 20 } = {}) {
  const lookups: string[] = [];
  /** How often the operator was told to scan again. */
  let cuts = 0;
  /** When the last such message may be replaced. */
  let readUntil = 0;
  let state: ScreenState = {
    screenFocused: true,
    loading: false,
    sheetOpen: false,
    enterCodeOpen: false,
    scope: "org-a",
  };
  let render: (next: ScreenState) => void = () => {};
  const made: { queue?: HardwareScanQueue } = {};
  let processing = false;

  function Screen() {
    const [s, setS] = useState(state);
    useLayoutEffect(() => {
      render = setS;
    }, []);
    const now = useRef(s);
    useLayoutEffect(() => {
      now.current = s;
    }, [s]);
    const active =
      kind === "booking"
        ? bookingScannerCatcherActive({
            isFocused: s.screenFocused,
            manualEntryShown: s.enterCodeOpen,
            showCustodyPicker: false,
            showLocationPicker: false,
            qtyPromptOpen: s.sheetOpen,
            quantityEditOpen: false,
            sourcePromptOpen: false,
          })
        : auditCatcherActive({
            isFocused: s.screenFocused,
            manualEntryShown: s.enterCodeOpen,
            countSheetOpen: s.sheetOpen,
            completeSheetOpen: false,
            completing: false,
            evidenceOpen: false,
          });
    const canScan = useCallback(
      () =>
        kind === "booking"
          ? bookingScannerCanTakeScan({
              processing,
              qtyLookups: 0,
              qtyPromptOpening: false,
              ackPending: false,
              sending: false,
              refreshPending: false,
              bookingLoading: now.current.loading,
              refusalShown: Date.now() < readUntil,
            })
          : auditCanTakeScan({
              processing,
              recoveryPending: now.current.loading,
              completing: false,
              refusalShown: Date.now() < readUntil,
            }),
      []
    );
    const onScan = useCallback(async (code: string) => {
      lookups.push(code);
      processing = true;
      await new Promise<void>((resolve) => setTimeout(resolve, lookupMs));
      processing = false;
      if (code === QTY) set({ sheetOpen: true });
    }, []);
    const onCutScan = useCallback(() => {
      cuts += 1;
      readUntil = Date.now() + parts.REFUSAL_READ_MS;
    }, []);
    const [sameCode] = useState({
      lastScanRef: { current: "" },
      cancel: () => {},
    });
    const queue = parts.useHardwareScanQueue({
      active,
      screenFocused: s.screenFocused,
      canScan,
      onScan,
      onCutScan,
      scope: s.scope,
      sameCode,
    });
    useLayoutEffect(() => {
      made.queue = queue;
    }, [queue]);
    return createElement(
      Fragment,
      null,
      createElement(parts.HardwareScanCatcher, {
        active,
        queue,
        resetKey: s.scope,
      }),
      s.enterCodeOpen
        ? createElement(FakeTextInput, { testID: "enter-code" })
        : null,
      s.sheetOpen
        ? createElement(parts.HardwareScanCatcher, {
            active: true,
            queue,
            resetKey: s.scope,
            testID: "sheet-catcher",
          })
        : null
    );
  }

  /** Changes the screen's state, as a tap or an answered request does. */
  function set(next: Partial<ScreenState>) {
    state = { ...state, ...next };
    render(state);
  }

  await act(async () => {
    tree = create(createElement(Screen));
  });
  await wait(400);
  return {
    lookups,
    cuts: () => cuts,
    set: (next: Partial<ScreenState>) => act(async () => set(next)),
    /** What a tapped submit or Complete answers: null lets it go. */
    submit: () =>
      bookingSubmitRefusal({
        refreshPending: false,
        processing,
        cameraLookupAtTap: false,
        qtyLookups: 0,
        unitsSheetOpen: false,
        backlog: made.queue?.backlog() ?? 0,
        listChanged: false,
      }),
  };
}

type Screen = Awaited<ReturnType<typeof openScreen>>;

// ── The ways a label ends ───────────────────────────────

/** Milliseconds between two keys of a slow Bluetooth scanner. */
const KEY_MS = 20;

type Ending = {
  name: string;
  /** Starts sending a label; it goes on as time passes. */
  send: (label: string) => void;
  /** How long sending takes. */
  takes: (label: string) => number;
};

/**
 * Types a label key by key, then does `end`. With `pause`, the scanner stops
 * that long after the tenth key.
 */
function typeKeys(label: string, end: () => void, pause = 0) {
  const at = (i: number) => (i + 1) * KEY_MS + (i >= 10 ? pause : 0);
  [...label].forEach((char, i) => later(at(i), () => insert(char)));
  later(at(label.length), end);
}
const typedFor = (label: string) => (label.length + 1) * KEY_MS;

const ENTER: Ending = {
  name: "Enter after typed keys",
  send: (label) => typeKeys(label, pressEnter),
  takes: typedFor,
};
const ENTER_WHOLE: Ending = {
  name: "Enter after one insert",
  send: (label) => {
    insert(label);
    pressEnter();
  },
  takes: () => 0,
};
/** Android only: iOS delivers Enter after every key before it. */
const EARLY_ENTER: Ending = {
  name: "Enter before the last keys arrive",
  send: (label) => {
    insert(label.slice(0, -4));
    pressEnter();
    later(60, () => insert(label.slice(-4)));
  },
  takes: () => 60,
};
/** Android only: the keyboard app commits a whole label after its Enter. */
const ENTER_FIRST_WHOLE: Ending = {
  name: "Enter before the whole label, one insert",
  send: (label) => {
    pressEnter();
    later(5, () => insert(label));
  },
  takes: () => 10,
};
const ENTER_FIRST_TYPED: Ending = {
  name: "Enter before the whole label, typed keys",
  send: (label) => {
    pressEnter();
    typeKeys(label, () => {});
  },
  takes: typedFor,
};
const BREAK_WHOLE: Ending = {
  name: "a line break in one insert",
  send: (label) => insert(`${label}\n`),
  takes: () => 0,
};
const BREAK_TYPED: Ending = {
  name: "a typed line break",
  send: (label) => typeKeys(label, () => insert("\n")),
  takes: typedFor,
};
/** A label with nothing after it. */
const SILENT: Ending = {
  name: "silence",
  send: (label) => typeKeys(label, () => {}),
  takes: typedFor,
};
const SILENT_WHOLE: Ending = {
  name: "silence after one insert",
  send: (label) => insert(label),
  takes: () => 0,
};

/** Endings where an Enter overtakes keys, which only Android does. */
const OVERTAKEN = [EARLY_ENTER, ENTER_FIRST_WHOLE, ENTER_FIRST_TYPED];
const ENDINGS = [ENTER, ENTER_WHOLE, ...OVERTAKEN, BREAK_WHOLE, BREAK_TYPED];
const SILENCES = [SILENT, SILENT_WHOLE];
/** Endings of labels that take time, so something can happen in between. */
const TYPED = [ENTER, BREAK_TYPED];
/** Longer than text without an Enter is kept. */
const DROPPED_MS = 1_600;

/**
 * Runs `cell` for every ending, on both screens and both platforms.
 * `everyMoment` rows open a screen for each moment of a label: they run on
 * one screen per platform.
 */
function eachEnding(
  what: string,
  cell: (kind: Kind, ending: Ending, os: Platform) => Promise<void>,
  endings: Ending[] = ENDINGS,
  { everyMoment = false } = {}
) {
  for (const { os, kind } of SETUPS) {
    if (everyMoment && (os === "ios") !== (kind === "audit")) continue;
    for (const ending of endings) {
      if (os === "ios" && OVERTAKEN.includes(ending)) continue;
      it(`${os} ${kind}, ${ending.name}: ${what}`, async () => {
        platform.OS = os;
        await cell(kind, ending, os);
      });
    }
  }
}

/** Sends a label and waits until it is sent and handled. */
async function scan(ending: Ending, label: string) {
  ending.send(label);
  await wait(ending.takes(label) + 700);
}

/** Every label was looked up once, in order, and no message came up. */
function assertAll(screen: Screen, labels: string[], note = "") {
  assert.deepEqual(screen.lookups, labels, note);
  assert.equal(screen.cuts(), 0, `${note} told to scan again`);
}

/**
 * Only labels that were scanned are looked up, once each and in order; when
 * one is missing the operator was told to scan again.
 */
function assertNoneLost(screen: Screen, labels: string[], note = "") {
  let from = 0;
  for (const code of screen.lookups) {
    const at = labels.indexOf(code, from);
    assert.notEqual(at, -1, `${note} looked up ${JSON.stringify(code)}`);
    from = at + 1;
  }
  if (screen.lookups.length < labels.length) {
    assert.ok(screen.cuts() > 0, `${note} a label is lost with no message`);
  }
}

/** The label never ran and the operator was told so. */
function assertRefused(screen: Screen, others: string[], note = "") {
  assert.deepEqual(screen.lookups, others, note);
  assert.ok(screen.cuts() > 0, `${note} no message`);
}

describe("scan table: idle", () => {
  for (const gap of [250, 1_000, 3_000]) {
    for (const lag of [0, 80]) {
      eachEnding(
        `each label once, ${gap} ms apart, JS ${lag} ms behind`,
        async (kind, ending) => {
          const screen = await openScreen(kind);
          eventLag = lag;
          for (const label of [A, B, C]) {
            ending.send(label);
            await wait(ending.takes(label) + gap);
          }
          await wait(1_000);
          assertAll(screen, [A, B, C]);
        }
      );
    }
  }

  eachEnding("the same label again is a new scan", async (kind, ending) => {
    const screen = await openScreen(kind);
    await scan(ending, A);
    await scan(ending, A);
    assertAll(screen, [A, A]);
  });

  eachEnding(
    "one press sent twice is one scan",
    async (kind, ending) => {
      const screen = await openScreen(kind);
      ending.send(A);
      await wait(ending.takes(A) + 40);
      await scan(ending, A);
      assertAll(screen, [A]);
    },
    [ENTER, ENTER_WHOLE, BREAK_WHOLE, BREAK_TYPED]
  );

  eachEnding(
    "refused, and never joins the next label",
    async (kind, ending) => {
      const screen = await openScreen(kind);
      await scan(ending, A);
      await wait(DROPPED_MS);
      await scan(ENTER, B);
      assertRefused(screen, [B]);
    },
    SILENCES
  );

  // The start of the next label is what the field held before.
  for (const gap of [210, 250, 600]) {
    eachEnding(
      `a label that begins with the last one, ${gap} ms later`,
      async (kind, ending) => {
        const screen = await openScreen(kind);
        ending.send("LABEL-1");
        await wait(ending.takes("LABEL-1") + gap);
        await scan(ending, "LABEL-12");
        await wait(1_000);
        assertNoneLost(screen, ["LABEL-1", "LABEL-12"]);
      }
    );
  }
});

describe("scan table: the scanner or the app pauses", () => {
  for (const pause of [230, 500, 1_000]) {
    for (const kind of ["booking", "audit"] as const) {
      for (const os of ["android", "ios"] as const) {
        it(`${os} ${kind}: the next label pauses ${pause} ms midway`, async () => {
          platform.OS = os;
          const screen = await openScreen(kind);
          typeKeys(A, pressEnter);
          await wait(typedFor(A) + 120);
          typeKeys(B, pressEnter, pause);
          await wait(typedFor(B) + pause + DROPPED_MS);
          await scan(ENTER, C);
          assert.equal(screen.lookups[0], A);
          assertNoneLost(screen, [A, B, C]);
        });
      }
    }
  }

  for (const [stall, after] of [
    [150, 200],
    [250, 300],
    [400, 300],
    [400, 450],
  ]) {
    for (const first of [false, true]) {
      eachEnding(
        `a label ${after} ms after focus, JS busy ${stall} ms (${
          first ? "timers" : "events"
        } first)`,
        async (kind, ending) => {
          timersFirst = first;
          const screen = await openScreen(kind);
          await screen.set({ enterCodeOpen: true });
          await wait(500);
          await screen.set({ enterCodeOpen: false });
          // The field takes focus back, then JS is busy.
          while (focused?.testID !== "hardware-scan-catcher") await wait(5);
          busy(stall);
          later(after, () => ending.send(A));
          await wait(after + ending.takes(A) + 1_000);
          assertAll(screen, [A]);
        }
      );
      eachEnding(
        `JS busy ${stall} ms from any moment of a label (${
          first ? "timers" : "events"
        } first)`,
        async (kind, ending) => {
          timersFirst = first;
          for (let into = 0; into <= ending.takes(A) + 60; into += 60) {
            const screen = await openScreen(kind);
            ending.send(A);
            await wait(into);
            busy(stall);
            await wait(ending.takes(A) + stall + 1_000);
            await scan(ending, B);
            assertAll(screen, [A, B], `${into} ms into the label`);
            closeScreen();
          }
        },
        ENDINGS,
        { everyMoment: true }
      );
    }
  }

  eachEnding(
    "the device stuck while the field is being emptied",
    async (kind, ending) => {
      // From just after the label to after the field was emptied.
      for (let after = 0; after <= 480; after += 60) {
        const note = `stuck ${after} ms after the label`;
        const screen = await openScreen(kind);
        ending.send("SAM-0001");
        await wait(ending.takes("SAM-0001") + after);
        frozenUntil = Date.now() + 700;
        await wait(600);
        ending.send("SAM-0002");
        await wait(DROPPED_MS + 1_500);
        await scan(ending, C);
        assertNoneLost(screen, ["SAM-0001", "SAM-0002", C], note);
        closeScreen();
      }
    },
    [ENTER, BREAK_TYPED, EARLY_ENTER, ENTER_FIRST_TYPED],
    { everyMoment: true }
  );

  eachEnding(
    "the same label twice, 700 ms apart, JS busy meanwhile",
    async (kind, ending) => {
      const screen = await openScreen(kind);
      busy(ending.takes(A) + 760);
      ending.send(A);
      await wait(ending.takes(A) + 700);
      ending.send(A);
      await wait(ending.takes(A) + 2_000);
      assertAll(screen, [A, A]);
    }
  );
});

describe("scan table: one still typing", () => {
  for (const gap of [0, 40, 120]) {
    eachEnding(
      `a label ${gap} ms after the last one stays apart`,
      async (kind, ending, os) => {
        const screen = await openScreen(kind);
        for (const label of [A, B]) {
          ending.send(label);
          await wait(ending.takes(label) + gap);
        }
        await wait(1_500);
        await scan(ending, C);
        if (os === "ios" || !OVERTAKEN.includes(ending)) {
          assertAll(screen, [A, B, C]);
        } else {
          assertNoneLost(screen, [A, B, C]);
        }
      }
    );
    eachEnding(
      `short labels ${gap} ms apart never become another code`,
      async (kind, ending) => {
        const screen = await openScreen(kind);
        for (const label of ["AB-12", "XY-34"]) {
          ending.send(label);
          await wait(ending.takes(label) + gap);
        }
        await wait(1_500);
        assertNoneLost(screen, ["AB-12", "XY-34"]);
      },
      [ENTER, ENTER_WHOLE, BREAK_WHOLE, BREAK_TYPED]
    );
  }

  for (const gap of [120, 160, 210, 400, 1_000, 2_000]) {
    eachEnding(
      `short labels ${gap} ms apart never join when Enter comes first`,
      async (kind, ending) => {
        const screen = await openScreen(kind);
        const labels = ["AB-12", "XY-34", "CD-56"];
        for (const label of labels) {
          ending.send(label);
          await wait(ending.takes(label) + gap);
        }
        await wait(DROPPED_MS);
        if (gap > 200) assertAll(screen, labels);
        else assertNoneLost(screen, labels);
      },
      [ENTER_FIRST_WHOLE, ENTER_FIRST_TYPED]
    );
  }

  for (const gap of [40, 120, 250, 500, 1_000]) {
    eachEnding(
      `a label ${gap} ms before it is still looked up`,
      async (kind, ending) => {
        const screen = await openScreen(kind);
        ENTER.send(A);
        await wait(ENTER.takes(A) + gap);
        ending.send(B);
        await wait(ending.takes(B) + 2_000);
        await scan(ENTER, C);
        assertRefused(screen, [A, C]);
      },
      SILENCES
    );
  }
  for (const gap of [300, 500, 1_000]) {
    eachEnding(
      `a label ${gap} ms after it does not join it`,
      async (kind, ending) => {
        const screen = await openScreen(kind);
        ending.send(A);
        await wait(ending.takes(A) + gap);
        ENTER.send(B);
        await wait(ENTER.takes(B) + 2_000);
        await scan(ENTER, C);
        assertNoneLost(screen, [B, C]);
        assert.ok(screen.cuts() > 0);
      },
      SILENCES
    );
  }
});

describe("scan table: several waiting", () => {
  eachEnding("all are looked up, in order", async (kind, ending) => {
    const screen = await openScreen(kind, { lookupMs: 3_000 });
    for (const label of [A, B, C]) {
      ending.send(label);
      await wait(ending.takes(label) + 300);
    }
    await wait(10_000);
    assertAll(screen, [A, B, C]);
  });

  eachEnding(
    "refused in its turn",
    async (kind, ending) => {
      const screen = await openScreen(kind, { lookupMs: 3_000 });
      await scan(ENTER, A);
      await scan(ending, B);
      await wait(DROPPED_MS);
      await scan(ENTER, C);
      await wait(8_000);
      assertRefused(screen, [A, C]);
    },
    SILENCES
  );
});

describe("scan table: booking or audit loading", () => {
  eachEnding("waits, then is looked up", async (kind, ending) => {
    const screen = await openScreen(kind);
    await screen.set({ loading: true });
    await scan(ending, A);
    await scan(ending, B);
    assert.deepEqual(screen.lookups, []);
    await screen.set({ loading: false });
    await wait(1_000);
    assertAll(screen, [A, B]);
  });

  eachEnding(
    "refused once it has loaded",
    async (kind, ending) => {
      const screen = await openScreen(kind);
      await screen.set({ loading: true });
      await scan(ending, A);
      await wait(DROPPED_MS);
      assert.equal(screen.cuts(), 0);
      await screen.set({ loading: false });
      await wait(1_000);
      assertRefused(screen, []);
    },
    SILENCES
  );
});

describe("scan table: units or count sheet", () => {
  eachEnding("waits while it is open", async (kind, ending) => {
    const screen = await openScreen(kind);
    await scan(ENTER, QTY);
    await scan(ending, A);
    await scan(ending, B);
    assert.deepEqual(screen.lookups, [QTY]);
    await screen.set({ sheetOpen: false });
    await wait(1_000);
    assertAll(screen, [QTY, A, B]);
  });

  eachEnding(
    "refused once it closes",
    async (kind, ending) => {
      const screen = await openScreen(kind);
      await scan(ENTER, QTY);
      await scan(ending, A);
      await wait(DROPPED_MS);
      assert.equal(screen.cuts(), 0);
      await screen.set({ sheetOpen: false });
      await wait(1_000);
      assertRefused(screen, [QTY]);
    },
    SILENCES
  );

  for (const change of ["opens", "closes"] as const) {
    for (const lag of [0, 80]) {
      for (const before of lag === 0 ? [undefined, 40, 120] : [undefined]) {
        eachEnding(
          `whole or refused when it ${change} mid-label, JS ${lag} ms behind${
            before === undefined ? "" : `, ${before} ms after another label`
          }`,
          async (kind, ending) => {
            const silent = SILENCES.includes(ending);
            const sent = before === undefined ? [B] : [A, B];
            // Every moment of the label, from just before the next field
            // takes focus to just after the label ended.
            for (let into = -400; into <= ending.takes(B) + 200; into += 60) {
              const note = `${into} ms into the label`;
              const screen = await openScreen(kind);
              eventLag = lag;
              if (change === "closes") {
                await screen.set({ sheetOpen: true });
                await wait(400);
              }
              if (before !== undefined) {
                ENTER.send(A);
                await wait(ENTER.takes(A) + before);
              }
              const flip = () => screen.set({ sheetOpen: change === "opens" });
              if (into < 0) {
                await flip();
                await wait(-into);
                ending.send(B);
              } else {
                ending.send(B);
                await wait(into);
                await flip();
              }
              // Until dropped text has surely left the field.
              await wait(ending.takes(B) + DROPPED_MS + 500);
              // The next label is always taken.
              await scan(ENTER, C);
              await screen.set({ sheetOpen: false });
              await wait(5_000);
              assert.equal(screen.lookups.at(-1), C, note);
              // Keys typed while no field has focus, or into a sheet's field
              // that is gone before JS hears of them, reach nothing: a label
              // sent whole in that moment leaves no trace.
              const unseen =
                (into < 0 && into > -200) ||
                (change === "closes" && into >= 0 && into <= lag);
              const whole = ending.takes(B) < 100 && unseen;
              if (silent) {
                assertNoneLost(screen, [...sent.slice(0, -1), C], note);
              } else if (whole) {
                const known = screen.lookups.filter((code) => code !== B);
                assertNoneLost(
                  { ...screen, lookups: known },
                  [...sent.slice(0, -1), C],
                  note
                );
              } else {
                assertNoneLost(screen, [...sent, C], note);
              }
              closeScreen();
            }
          },
          [...ENDINGS, ...SILENCES],
          { everyMoment: true }
        );
      }
    }
  }
});

describe('scan table: "Enter code" open', () => {
  eachEnding(
    "types into that field only",
    async (kind, ending) => {
      const screen = await openScreen(kind);
      await screen.set({ enterCodeOpen: true });
      // The visible field has focus; the hidden one must not take it back.
      const visible = fields.find((field) => field.testID === "enter-code");
      assert.ok(visible);
      act(() => visible.focus());
      await scan(ending, A);
      await screen.set({ enterCodeOpen: false });
      await wait(400);
      await scan(ENTER, B);
      assertAll(screen, [B]);
    },
    [...ENDINGS, ...SILENCES]
  );

  eachEnding("a waiting code stays held", async (kind, ending) => {
    const screen = await openScreen(kind);
    await screen.set({ loading: true });
    await scan(ending, A);
    await screen.set({ enterCodeOpen: true });
    await screen.set({ loading: false });
    await wait(1_000);
    assert.deepEqual(screen.lookups, []);
    await screen.set({ enterCodeOpen: false });
    await wait(1_000);
    assertAll(screen, [A]);
  });
});

describe("scan table: submit tapped", () => {
  eachEnding("refused until the label was looked up", async (kind, ending) => {
    const screen = await openScreen(kind, { lookupMs: 200 });
    ending.send(A);
    // From the first key to the lookup's answer, at every moment.
    let sawLookup = false;
    await wait(KEY_MS + 5);
    for (let t = 0; t < ending.takes(A) + 380; t += 20) {
      if (!sawLookup || t < ending.takes(A)) {
        assert.equal(screen.submit(), "scanning", `${t} ms after the start`);
      }
      sawLookup = screen.lookups.length > 0;
      await wait(20);
    }
    await wait(1_000);
    assertAll(screen, [A]);
    assert.equal(screen.submit(), null);
  });

  eachEnding(
    "refused until the operator was told",
    async (kind, ending) => {
      const screen = await openScreen(kind);
      ending.send(A);
      await wait(ending.takes(A) + 5);
      assert.equal(screen.submit(), "scanning");
      await wait(DROPPED_MS);
      assertRefused(screen, []);
      assert.equal(screen.submit(), null);
    },
    SILENCES
  );
});

describe("scan table: screen left and returned", () => {
  for (const away of [100, 500, 3_000]) {
    eachEnding(
      `a label cut by leaving never runs, ${away} ms away`,
      async (kind, ending) => {
        for (let into = 60; into < ending.takes(A); into += 60) {
          const screen = await openScreen(kind);
          ending.send(A);
          await wait(into);
          await screen.set({ screenFocused: false });
          await wait(away);
          await screen.set({ screenFocused: true });
          await wait(ending.takes(A) + DROPPED_MS);
          await scan(ENTER, C);
          assert.deepEqual(screen.lookups, [C], `${into} ms into the label`);
          closeScreen();
        }
      },
      [...TYPED, SILENT],
      { everyMoment: true }
    );
  }

  eachEnding("a waiting code is dropped", async (kind, ending) => {
    const screen = await openScreen(kind);
    await screen.set({ loading: true });
    await scan(ending, A);
    await screen.set({ screenFocused: false });
    await wait(300);
    await screen.set({ screenFocused: true, loading: false });
    await wait(1_000);
    await scan(ending, C);
    assertAll(screen, [C]);
  });
});

describe("scan table: workspace switched", () => {
  eachEnding(
    "a label cut by the switch never runs",
    async (kind, ending) => {
      for (let into = 60; into < ending.takes(A); into += 60) {
        const screen = await openScreen(kind);
        ending.send(A);
        await wait(into);
        await screen.set({ scope: "org-b" });
        await wait(ending.takes(A) + DROPPED_MS);
        await scan(ENTER, C);
        assert.deepEqual(screen.lookups, [C], `${into} ms into the label`);
        closeScreen();
      }
    },
    [...TYPED, SILENT],
    { everyMoment: true }
  );

  eachEnding(
    "a label right after it is not cut by the old one",
    async (kind, ending) => {
      const screen = await openScreen(kind);
      insert("12");
      await wait(5);
      await screen.set({ scope: "org-b" });
      await wait(150);
      ending.send("123456");
      await wait(ending.takes("123456") + DROPPED_MS);
      assertNoneLost(screen, ["123456"]);
    }
  );
});

describe("scan table: the field loses focus for a moment", () => {
  eachEnding(
    "whole or refused",
    async (kind, ending) => {
      for (let into = 0; into < ending.takes(A) + 200; into += 60) {
        const note = `${into} ms into the label`;
        const screen = await openScreen(kind);
        ending.send(A);
        await wait(into);
        // Android shows its keyboard for the field: it lets go and comes back.
        act(() => {
          for (const listener of keyboardShown) listener();
        });
        await wait(ending.takes(A) + DROPPED_MS);
        await scan(ENTER, C);
        // Its only insert came while no field had focus.
        const unseen = ending === ENTER_FIRST_WHOLE && into === 0;
        assertNoneLost(
          screen,
          unseen || SILENCES.includes(ending) ? [C] : [A, C],
          note
        );
        assert.equal(screen.lookups.at(-1), C, note);
        closeScreen();
      }
    },
    [...ENDINGS, ...SILENCES],
    { everyMoment: true }
  );
});
