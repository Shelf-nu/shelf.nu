/**
 * Hardware scans: codes from a rugged Android handheld (Zebra, Honeywell,
 * Datalogic, Urovo...) or a Bluetooth barcode scanner that types each code as
 * keyboard input and presses Enter.
 *
 * Three pieces, React-free so Node's test runner covers them:
 * - the keystroke collector, which turns typed text into whole codes;
 * - the scan queue, which hands codes to the screen's scan handler one at a
 *   time, in order;
 * - the focus keeper, which decides when the hidden field takes focus back.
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

/** What createKeystrokeCollector returns: the hidden field's event handlers. */
export type KeystrokeCollector = {
  /** The field's text changed (`onChangeText`). */
  change: (fieldText: string) => void;
  /** Enter was pressed (`onSubmitEditing`). */
  submit: () => void;
  /**
   * Hands over a code whose Enter has arrived without waiting for the
   * settle time: the field is about to stop receiving keys (a sheet closes,
   * the screen goes inactive), so late characters can no longer arrive.
   */
  flush: () => void;
  /** Drops everything typed so far (workspace or action switch). */
  reset: () => void;
  /** Hands over a code whose Enter has arrived, then stops (on unmount). */
  dispose: () => void;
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
 * A second Enter inside the settle time ends a second code: the text is split
 * where each earlier Enter arrived, and characters that arrive after the last
 * Enter belong to the last code.
 *
 * @param onCode - Receives each finished code, trimmed and non-empty.
 * @param clearField - Empties the field.
 * @param settleMs - The quiet time after Enter.
 * @param staleMs - How long text may wait for an Enter.
 */
export function createKeystrokeCollector({
  onCode,
  clearField,
  settleMs = KEYSTROKE_SETTLE_MS,
  staleMs = KEYSTROKE_STALE_MS,
}: {
  onCode: (code: string) => void;
  clearField: () => void;
  settleMs?: number;
  staleMs?: number;
}): KeystrokeCollector {
  /** Text typed after a line break, kept when the field was cleared. */
  let carry = "";
  /** The field's text as last reported. */
  let field = "";
  /**
   * Where each Enter arrived in `carry + field`, while a settle wait runs.
   * Every mark but the last splits two codes.
   */
  let marks: number[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let staleTimer: ReturnType<typeof setTimeout> | null = null;

  function clearStale() {
    if (staleTimer) clearTimeout(staleTimer);
    staleTimer = null;
  }

  function dropStale() {
    staleTimer = null;
    if (timer) return;
    carry = "";
    emptyField();
  }

  function emptyField() {
    if (field !== "") clearField();
    field = "";
  }

  function finish() {
    if (timer) clearTimeout(timer);
    timer = null;
    clearStale();
    const text = carry + field;
    const bounds = [0, ...marks.slice(0, -1), text.length];
    marks = [];
    carry = "";
    emptyField();
    for (let i = 0; i < bounds.length - 1; i++) {
      const code = text.slice(bounds[i], bounds[i + 1]).trim();
      if (code) onCode(code);
    }
  }

  function restartTimer() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(finish, settleMs);
  }

  return {
    change(fieldText) {
      field = fieldText;
      const { scans, rest } = takeCompleteScans(carry + field);
      if (scans.length > 0) {
        // Line breaks ended these codes; earlier Enter positions no longer
        // point into the text that is left.
        carry = rest;
        marks = [];
        emptyField();
        scans.forEach(onCode);
      }
      if (timer) restartTimer();
      clearStale();
      if (carry + field !== "") staleTimer = setTimeout(dropStale, staleMs);
    },
    submit() {
      marks.push((carry + field).length);
      restartTimer();
    },
    flush() {
      if (timer) finish();
    },
    reset() {
      if (timer) clearTimeout(timer);
      timer = null;
      clearStale();
      marks = [];
      carry = "";
      emptyField();
    },
    dispose() {
      if (timer) finish();
      clearStale();
    },
  };
}

/** What createHardwareScanQueue returns: where catchers hand over codes. */
export type HardwareScanQueue = {
  /** Adds a typed code. Blank codes and double sends are dropped. */
  push: (raw: string) => void;
  /** Tries to send waiting codes now, e.g. when a sheet has closed. */
  wake: () => void;
  /** Drops waiting codes and the double-send memory (workspace or action switch). */
  clear: () => void;
  /**
   * Drops waiting codes and stops for good (on unmount): a code handed over
   * afterwards, e.g. one a catcher flushes as it unmounts, is ignored.
   */
  dispose: () => void;
  /** Codes waiting or being looked up right now. */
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
 * `canSubmit` says no, it checks again every `retryMs`.
 *
 * @param submit - The screen's scan handler.
 * @param canSubmit - True when the screen can take a scan now.
 * @param now - Clock, for tests.
 * @param settleMs - The pause after each scan.
 * @param retryMs - The interval between checks while the screen is busy.
 */
export function createHardwareScanQueue({
  submit,
  canSubmit,
  now = Date.now,
  settleMs = HARDWARE_SETTLE_MS,
  retryMs = HARDWARE_RETRY_MS,
}: {
  submit: (code: string) => unknown;
  canSubmit: () => boolean;
  now?: () => number;
  settleMs?: number;
  retryMs?: number;
}): HardwareScanQueue {
  const pending: string[] = [];
  let draining = false;
  let submitting = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let last: { code: string; at: number } | null = null;
  /** Set by `dispose()`: the screen is gone and nothing may run any more. */
  let disposed = false;

  const pause = () =>
    new Promise<void>((resolve) => setTimeout(resolve, settleMs));

  async function drain() {
    if (draining || disposed) return;
    draining = true;
    try {
      while (pending.length > 0) {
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
    push(raw) {
      if (disposed) return;
      const code = raw.trim();
      if (!code) return;
      const at = now();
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
    clear() {
      pending.length = 0;
      // A press in the new workspace or action is a new press, even of the
      // same code.
      last = null;
    },
    dispose() {
      disposed = true;
      last = null;
      pending.length = 0;
      if (retry) clearTimeout(retry);
      retry = null;
    },
    backlog() {
      return pending.length + (submitting ? 1 : 0);
    },
  };
}

// ── Focus keeper ────────────────────────────────────────

/** What createFocusKeeper returns: the hidden field's focus decisions. */
export type FocusKeeper = {
  /** The screen wants scans (focused, no sheet, manual entry closed). */
  setActive: (active: boolean) => void;
  /** The hidden input lost focus, the app came to the foreground, or the
   *  keyboard of another field closed: take focus back if nothing else has
   *  it. */
  reclaim: () => void;
  /** Cancels a pending reclaim. */
  dispose: () => void;
};

/**
 * Keeps the hidden input focused while the screen is active, without taking
 * focus from a field the user is typing in.
 *
 * Reclaims are deferred: a sheet that just closed, or a screen that just came
 * back, is still animating, and a field focused during that is not the one
 * that gets the keys. The check runs when the delay ends.
 *
 * @param focus - Focuses the hidden input.
 * @param blur - Blurs the hidden input (no-op if it is not focused).
 * @param otherInputFocused - True while another text field has focus.
 * @param defer - Runs a callback after the settle delay; returns a cancel.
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
  let cancel: (() => void) | null = null;

  function reclaim() {
    if (!active) return;
    cancel?.();
    cancel = defer(() => {
      cancel = null;
      if (active && !otherInputFocused()) focus();
    });
  }

  return {
    setActive(next) {
      if (next === active) return;
      active = next;
      if (active) {
        reclaim();
      } else {
        cancel?.();
        cancel = null;
        // Keys typed while a sheet is open or another screen is in front
        // must not land in this screen.
        blur();
      }
    },
    reclaim,
    dispose() {
      cancel?.();
      cancel = null;
    },
  };
}
