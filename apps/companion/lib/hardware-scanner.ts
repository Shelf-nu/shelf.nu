/**
 * Hardware scans: codes from a rugged Android handheld (Zebra, Honeywell,
 * Datalogic, Urovo...) or a Bluetooth barcode scanner that types each code as
 * keyboard input and presses Enter.
 *
 * Four pieces, React-free so Node's test runner covers them:
 * - the keystroke collector, which turns typed text into whole codes;
 * - the scan queue, which hands codes to the screen's scan handler one at a
 *   time, in order;
 * - the focus keeper, which decides when the hidden field takes focus back;
 * - the touch signal, which tells a blur after a touch from keyboard navigation.
 *
 * The field itself is `components/scanner/hardware-scan-catcher.tsx`.
 *
 * @see {@link file://./hardware-scanner.test.ts}
 */
/**
 * Where a scan came from. Both reach the same scan handler; the source only
 * changes what happens around the lookup (a hardware scan does not focus the
 * units field of a sheet it opens).
 */
export type ScanSource = "camera" | "hardware";

// ── Scan queue ──────────────────────────────────────────

/**
 * The same code typed again within this window is one trigger press the
 * scanner sent twice, not a second press. A person cannot press a trigger
 * twice on purpose this fast; the camera's 3 s same-code cooldown does not
 * apply to hardware scans.
 */
export const HARDWARE_REPEAT_MS = 500;

/**
 * Splits typed text into finished codes and the unfinished rest. Most
 * scanners press Enter, which submits the field; some insert the code with a
 * trailing line break instead, which lands here as text.
 *
 * @param text - The field's text.
 * @returns The trimmed, non-empty codes before each line break, and the text
 *   after the last one.
 */
export function takeCompleteScans(text: string): {
  scans: string[];
  rest: string;
} {
  const parts = text.split(/\r\n|\r|\n/);
  const rest = parts.pop() ?? "";
  return {
    scans: parts.map((part) => part.trim()).filter(Boolean),
    rest,
  };
}

/**
 * How long the field must stay unchanged after Enter before its text is taken
 * as one code. On Android the keyboard app commits typed characters on its
 * own schedule, while Enter goes straight to the field, so Enter can arrive
 * before the last characters of the same scan.
 */
export const KEYSTROKE_SETTLE_MS = 200;

/**
 * Text left in the field this long with no Enter is dropped. Only a scanner
 * types into the hidden field, and it finishes a code well within this time;
 * a stray tail must not become the start of the next code.
 */
export const KEYSTROKE_STALE_MS = 1_500;

/**
 * How long after a clear the field may still report its old text. React
 * Native ignores a clear when a key reached the field first, and that key's
 * change arrives right after. Added to the settle time this is
 * `HARDWARE_REPEAT_MS`, so it is over before a person presses again.
 */
export const CLEAR_LANDS_MS = HARDWARE_REPEAT_MS - KEYSTROKE_SETTLE_MS;

/** What createKeystrokeCollector returns: the hidden field's event handlers. */
export type KeystrokeCollector = {
  /** The field's text changed (`onChangeText`). */
  change: (fieldText: string) => void;
  /** Enter was pressed (`onSubmitEditing`). */
  submit: () => void;
  /** True while a code whose Enter has arrived waits out the settle time. */
  settling: () => boolean;
  /**
   * Hands over a code whose Enter has arrived without waiting for the
   * settle time: the field is about to stop receiving keys (a sheet closes,
   * the screen goes inactive, the field unmounts), so late characters can no
   * longer arrive.
   */
  flush: () => void;
  /** Drops everything typed so far (workspace or action switch). */
  reset: () => void;
};

/**
 * Turns what a keyboard-wedge scanner types into whole codes.
 *
 * A code ends at Enter or at a line break typed into the text. After Enter
 * the collector waits until the field has been quiet for `settleMs`, then
 * takes the whole text and clears the field. Clearing from JS fires no change
 * event, so the collector resets its own copy of the text. Text that waits
 * `staleMs` with no Enter is dropped.
 *
 * A clear may not land: React Native ignores one when a key reached the field
 * before it. The field then reports its old text with the new keys after it,
 * so for `CLEAR_LANDS_MS` a change that continues the old text counts only
 * from where that text ends.
 *
 * A second Enter inside the settle time ends a second code: the text is split
 * where each earlier Enter arrived, and characters that arrive after the last
 * Enter belong to the last code.
 *
 * @param onCode - Receives each finished code, trimmed and non-empty, with the
 *   time its Enter (or line break) arrived: two codes handed over together
 *   still carry the moments they were pressed.
 * @param clearField - Empties the field.
 * @param settleMs - The quiet time after Enter.
 * @param staleMs - How long text may wait for an Enter.
 * @param now - Clock, for tests.
 * @returns The field's handlers `change`, `submit`, `flush` and `reset`, and
 *   `settling`.
 */
export function createKeystrokeCollector({
  onCode,
  clearField,
  settleMs = KEYSTROKE_SETTLE_MS,
  staleMs = KEYSTROKE_STALE_MS,
  now = Date.now,
}: {
  onCode: (code: string, at: number) => void;
  clearField: () => void;
  settleMs?: number;
  staleMs?: number;
  now?: () => number;
}): KeystrokeCollector {
  /** Text typed after a line break, kept when the field was cleared. */
  let carry = "";
  /** The text typed since the last clear, as last reported. */
  let field = "";
  /** All the text the field last reported, old text of an ignored clear included. */
  let reported = "";
  /** What the field held at the last clear, while it may still hold it. */
  let uncleared = "";
  /** Ends the wait for a clear to land. */
  let clearTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Where each Enter arrived in `carry + field`, while a settle wait runs.
   * Every mark but the last splits two codes.
   */
  let marks: { pos: number; at: number }[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Drops text that waited too long for an Enter (cleared on every change). */
  let staleTimer: ReturnType<typeof setTimeout> | undefined;

  function clearStale() {
    clearTimeout(staleTimer);
  }

  function dropStale() {
    // A settle wait owns the text: its Enter already arrived.
    if (timer) return;
    carry = "";
    emptyField();
  }

  function emptyField() {
    if (field === "") return;
    clearField();
    field = "";
    uncleared = reported;
    clearTimer = setTimeout(() => {
      uncleared = "";
    }, CLEAR_LANDS_MS);
  }

  /** Takes a report of the field's text, leaving out what an ignored clear left. */
  function readField(fieldText: string) {
    // This report settles whether the last clear landed: the old text is still
    // there, and stays until the next clear, or it is gone.
    clearTimeout(clearTimer);
    reported = fieldText;
    // Exactly the old text is the same label again, inserted whole: an ignored
    // clear is always followed by more than the old text.
    if (fieldText !== uncleared && fieldText.startsWith(uncleared)) {
      field = fieldText.slice(uncleared.length);
      return;
    }
    field = fieldText;
    uncleared = "";
  }

  function finish() {
    if (timer) clearTimeout(timer);
    timer = null;
    // Line breaks in the text already handed over every code this wait was
    // for: what is left is the start of the next code, which waits for its
    // own Enter (or is dropped as stale).
    if (marks.length === 0) return;
    const text = carry + field;
    const ends = marks.map((mark, i) => ({
      pos: i === marks.length - 1 ? text.length : mark.pos,
      at: mark.at,
    }));
    marks = [];
    carry = "";
    emptyField();
    let start = 0;
    for (const end of ends) {
      const code = text.slice(start, end.pos).trim();
      start = end.pos;
      if (code) onCode(code, end.at);
    }
  }

  function restartTimer() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(finish, settleMs);
  }

  return {
    change(fieldText) {
      readField(fieldText);
      const { scans, rest } = takeCompleteScans(carry + field);
      if (scans.length > 0) {
        // Line breaks ended these codes; earlier Enter positions no longer
        // point into the text that is left.
        carry = rest;
        marks = [];
        emptyField();
        const at = now();
        for (const scan of scans) onCode(scan, at);
      }
      if (timer) restartTimer();
      clearStale();
      if (carry + field !== "") staleTimer = setTimeout(dropStale, staleMs);
    },
    submit() {
      marks.push({ pos: (carry + field).length, at: now() });
      restartTimer();
    },
    settling() {
      return marks.length > 0 && (carry + field).trim() !== "";
    },
    flush() {
      if (timer) finish();
    },
    reset() {
      // A settle wait still running finds no marks and hands over nothing; a
      // stale wait finds no text.
      marks = [];
      carry = "";
      emptyField();
    },
  };
}

/** What createHardwareScanQueue returns: where catchers hand over codes. */
export type HardwareScanQueue = {
  /**
   * Adds a typed code. Blank codes and double sends are dropped.
   *
   * @param raw - The code as typed.
   * @param at - When its Enter arrived (default: now); the double-send check
   *   compares these.
   */
  push: (raw: string, at?: number) => void;
  /**
   * Registers something that may hold a code it has not pushed yet, such as a
   * catcher's collector settling after Enter. Returns its unregister.
   *
   * @param holdsCode - True while it holds one; `backlog` then counts it.
   */
  registerSource: (holdsCode: () => boolean) => () => void;
  /** Tries to send waiting codes now, e.g. when a sheet has closed. */
  wake: () => void;
  /** Drops waiting codes and the double-send memory (workspace or action switch). */
  clear: () => void;
  /** Takes codes again after `dispose` (a new queue already does). */
  start: () => void;
  /**
   * Drops waiting codes and stops (on unmount) until `start`: a code handed
   * over afterwards, e.g. one a catcher flushes as it unmounts, is ignored.
   */
  dispose: () => void;
  /**
   * Codes waiting, being looked up or still settling in a source. A settling
   * code is counted, never cut short: late characters may still arrive.
   */
  backlog: () => number;
};

/** How long the queue waits after a scan before sending the next code. */
export const HARDWARE_SETTLE_MS = 50;
/** How often a waiting code checks again whether the screen is free. */
export const HARDWARE_RETRY_MS = 200;

/**
 * Hands typed codes to `submit` one at a time, in order.
 *
 * A trigger press is a single event: unlike the camera, the scanner does not
 * keep reading the label until the app is free. So a code typed while the
 * screen is busy (a lookup running, a sheet the last scan opened) waits
 * instead of being refused by the screen's processing lock.
 *
 * After each scan the queue pauses briefly, so a sheet that scan opens is on
 * screen, and `canSubmit` says no, before the next code is considered. While
 * `canSubmit` says no, it checks again every `retryMs`. While `isActive` says
 * no (a sheet or picker is in front, the screen is not), it does not check at
 * all: `wake()` starts it again.
 *
 * @param submit - The screen's scan handler.
 * @param canSubmit - True when the screen can take a scan now.
 * @param isActive - True while the screen wants scans at all.
 * @param now - Clock, for tests.
 * @param settleMs - The pause after each scan.
 * @param retryMs - The interval between checks while the screen is busy.
 * @returns The queue: `push` codes in, `backlog` to count them, sources that
 *   may hold one, `wake`, `clear`, `start` and `dispose`.
 */
export function createHardwareScanQueue({
  submit,
  canSubmit,
  isActive = () => true,
  now = Date.now,
  settleMs = HARDWARE_SETTLE_MS,
  retryMs = HARDWARE_RETRY_MS,
}: {
  submit: (code: string) => unknown;
  canSubmit: () => boolean;
  isActive?: () => boolean;
  now?: () => number;
  settleMs?: number;
  retryMs?: number;
}): HardwareScanQueue {
  const pending: string[] = [];
  const sources = new Set<() => boolean>();
  let draining = false;
  let submitting = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let last: { code: string; at: number } | null = null;
  /** Set by `dispose()`: the screen is gone and nothing may run until `start()`. */
  let disposed = false;

  const pause = () =>
    new Promise<void>((resolve) => setTimeout(resolve, settleMs));

  async function drain() {
    if (draining || disposed) return;
    draining = true;
    try {
      while (pending.length > 0) {
        if (!isActive()) return;
        if (!canSubmit()) {
          retry ??= setTimeout(() => {
            retry = null;
            void drain();
          }, retryMs);
          return;
        }
        const code = pending.shift() as string;
        submitting = true;
        try {
          await submit(code);
        } catch {
          // The screen reports its own failures; the queue only moves on.
        } finally {
          submitting = false;
        }
        await pause();
      }
    } finally {
      draining = false;
    }
  }

  return {
    push(raw, at = now()) {
      if (disposed) return;
      const code = raw.trim();
      if (!code) return;
      if (last && last.code === code && at - last.at < HARDWARE_REPEAT_MS) {
        return;
      }
      last = { code, at };
      pending.push(code);
      void drain();
    },
    wake() {
      void drain();
    },
    registerSource(holdsCode) {
      sources.add(holdsCode);
      return () => {
        sources.delete(holdsCode);
      };
    },
    clear() {
      pending.length = 0;
      // A press in the new workspace or action is a new press, even of the
      // same code.
      last = null;
    },
    start() {
      disposed = false;
    },
    dispose() {
      // `push` and `drain` check this first; a retry timer still pending
      // finds it set and stops.
      disposed = true;
      pending.length = 0;
    },
    backlog() {
      const settling = [...sources].filter((holdsCode) => holdsCode()).length;
      return pending.length + (submitting ? 1 : 0) + settling;
    },
  };
}

// ── Focus keeper ────────────────────────────────────────

/** What createFocusKeeper returns: the hidden field's focus decisions. */
export type FocusKeeper = {
  /** The screen wants scans (focused, no sheet, manual entry closed). */
  setActive: (active: boolean) => void;
  /** The keyboard of another field closed, or the screen asked for the
   *  field again: take focus back if nothing else has it. */
  reclaim: () => void;
  /**
   * The hidden input lost focus. After a touch (a tap elsewhere, a list that
   * blurred it) focus is taken back. Without one, focus moved by keyboard or
   * D-pad navigation to a button: the keeper parks and leaves it there until
   * the next touch, so the button keeps focus and Enter presses it.
   */
  blurred: (afterTouch: boolean) => void;
  /** The screen was touched: a parked keeper takes focus back. */
  touched: () => void;
  /** The hidden input has focus again (it is no longer parked). */
  focused: () => void;
};

/**
 * Keeps the hidden input focused while the screen is active, without taking
 * focus from a field the user is typing in.
 *
 * Reclaims are deferred: a sheet that just closed, or a screen that just came
 * back, is still animating, and a field focused during that is not the one
 * that gets the keys. The check runs when the delay ends. While parked (focus
 * moved by keyboard navigation) no reclaim runs until a touch.
 *
 * @param focus - Focuses the hidden input.
 * @param blur - Blurs the hidden input (no-op if it is not focused).
 * @param otherInputFocused - True while another text field has focus.
 * @param defer - Runs a callback after the settle delay; returns a cancel.
 * @returns The keeper's decisions: `setActive`, `reclaim`, `blurred`,
 *   `touched` and `focused`.
 */
export function createFocusKeeper({
  focus,
  blur,
  otherInputFocused,
  defer,
}: {
  focus: () => void;
  blur: () => void;
  otherInputFocused: () => boolean;
  defer: (run: () => void) => () => void;
}): FocusKeeper {
  let active = false;
  let parked = false;
  /** Cancels the last deferred check; does nothing once it has run. */
  let cancel: (() => void) | undefined;

  function reclaim() {
    if (!active || parked) return;
    cancel?.();
    cancel = defer(() => {
      if (active && !otherInputFocused()) focus();
    });
  }

  return {
    setActive(next) {
      if (next === active) return;
      active = next;
      if (active) {
        parked = false;
        reclaim();
      } else {
        // Keys typed while a sheet is open or another screen is in front
        // must not land in this screen.
        blur();
      }
    },
    reclaim,
    blurred(afterTouch) {
      // While inactive, `reclaim` does nothing and activating unparks, so
      // neither branch has an effect.
      if (afterTouch) {
        reclaim();
        return;
      }
      parked = true;
      cancel?.();
    },
    touched() {
      parked = false;
      reclaim();
    },
    focused() {
      parked = false;
    },
  };
}

// ── Touch signal ────────────────────────────────────────

/**
 * How recent a touch must be for a blur to count as caused by it. Longer than
 * a tap, shorter than a pause before a keyboard Tab.
 */
export const TOUCH_BLUR_WINDOW_MS = 600;

/** What createTouchSignal returns. */
export type TouchSignal = {
  /** A touch started on the screen (`onTouchStartCapture`). */
  touched: () => void;
  /** True when a touch started within `TOUCH_BLUR_WINDOW_MS`. */
  recentlyTouched: () => boolean;
  /** Calls `listener` on every touch; returns the unsubscribe. */
  subscribe: (listener: () => void) => () => void;
};

/**
 * Tells the hidden field whether a blur came from a touch or from keyboard
 * navigation. A screen calls `touched` from its root `onTouchStartCapture`.
 *
 * @param now - Clock, for tests.
 * @returns The signal.
 */
export function createTouchSignal(now: () => number = Date.now): TouchSignal {
  let lastAt = -Infinity;
  const listeners = new Set<() => void>();
  return {
    touched() {
      lastAt = now();
      for (const listener of listeners) listener();
    },
    recentlyTouched() {
      return now() - lastAt < TOUCH_BLUR_WINDOW_MS;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
