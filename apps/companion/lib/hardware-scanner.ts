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
 * The same code typed again this soon after the last one ended is one trigger
 * press the scanner sent twice, not a second press. A person cannot press a
 * trigger twice on purpose this fast; the camera's 3 s same-code cooldown
 * does not apply to hardware scans.
 */
export const HARDWARE_REPEAT_MS = 500;

/**
 * The longest pause between two keys of one label. After a longer one, more
 * text may be the same label or the next one, so the label is refused.
 *
 * On Android it is also how long after Enter a label's last keys may arrive:
 * the keyboard app commits typed characters on its own schedule, while Enter
 * goes straight to the field and can overtake them.
 */
export const KEYSTROKE_SETTLE_MS = 200;

/** Text left in the field this long with no Enter is refused and dropped. */
export const KEYSTROKE_STALE_MS = 1_500;

/**
 * How long after a clear the field may still report its old text. React
 * Native ignores a clear when a key reached the field first, and a stuck
 * device handles both late. A label inserted whole that begins with all of the
 * previous one is refused within this time, so it can be generous.
 */
export const CLEAR_LANDS_MS = 1_500;

/**
 * Text that starts this soon after the field took focus, or after an Enter,
 * may belong to the label before it: a scanner's keys come a few to tens of
 * milliseconds apart, and a person hardly ever presses the trigger that fast.
 */
export const LABEL_JOINED_MS = 100;

/**
 * How many characters must match before text after an Enter is known to start
 * like the label before it, and so to be the next label and not its end.
 */
const SAME_START_CHARS = 8;

/**
 * What createKeystrokeCollector returns: the hidden field's event handlers.
 * `at` is always the event's own time (`timeStamp`), so a busy JS thread that
 * handles an event late does not change what the event means.
 */
export type KeystrokeCollector = {
  /** The field's text changed (`onChange`). */
  change: (fieldText: string, at: number) => void;
  /** Enter was pressed (`onSubmitEditing`). */
  submit: (at: number) => void;
  /** The field took focus (`onFocus`): keys arrive here from now on. */
  focused: (at: number) => void;
  /**
   * The field lost focus (`onBlur`), or a switch of workspace or action
   * happened: the rest of an unfinished label is lost, so the label is
   * refused.
   */
  cut: () => void;
  /** Takes keys again after `close` (a new collector already does). */
  open: () => void;
  /**
   * The field stops being the one scans go to (a sheet opens, the screen goes
   * inactive, the field unmounts): an unfinished label is refused, and
   * anything the field still reports is ignored.
   */
  close: () => void;
  /**
   * True while the field holds text that was not handed over or refused yet:
   * a label still being typed, or one whose Enter has arrived and that waits
   * for its last keys, or for all of them.
   */
  holdsCode: () => boolean;
};

/** Runs something once nothing restarted it for a while. */
function createQuietTimer(run: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return function restart(ms: number) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      // One more turn: after a busy stretch a due timer can run before the
      // key events that already wait, and those restart it.
      timer = setTimeout(run, 1);
    }, ms);
  };
}

/**
 * Turns what a keyboard-wedge scanner types into whole codes, and owns the
 * hidden field's text: nothing else reads or clears it.
 *
 * A code ends at Enter or at a line break typed into the text. On iOS, and
 * for a line break everywhere, the events come in the order of the keys, so
 * the code is taken at once. On Android a label's last keys, or all of them,
 * can arrive after its Enter (`keysFollowEnter`), so an Enter waits:
 * - Nothing more arrives for `KEYSTROKE_SETTLE_MS`: the text is the code.
 * - Keys follow within `LABEL_JOINED_MS` and then stop: they are its end. With
 *   no text before the Enter they are the whole label, however long it takes.
 * - Keys follow without a pause among them, and start after
 *   `LABEL_JOINED_MS` or like the label itself, and go on for longer than
 *   `KEYSTROKE_SETTLE_MS` or up to their own Enter: they are the next label.
 * - Anything else fits both: neither text is looked up. So does a label that
 *   comes `LABEL_JOINED_MS` or more after its Enter, with no Enter after it.
 *
 * Only a whole label becomes a code. When it cannot be told that a text is
 * one, it is refused (`onCut`), so the operator can scan it again: a label
 * with no Enter, one cut by a lost focus or a switch, one with a pause in it,
 * and text that starts within `LABEL_JOINED_MS` of the field taking focus,
 * which is the rest of a label that started elsewhere.
 *
 * What the events cannot tell apart, so a wrong code can still result:
 * - A label that stops for longer than `KEYSTROKE_STALE_MS`: it is refused,
 *   and its rest then looks like a new label.
 * - A label without an Enter followed by the next one within
 *   `KEYSTROKE_SETTLE_MS`.
 * - On Android, a label that stops for `KEYSTROKE_SETTLE_MS` after its Enter
 *   overtook its keys: what came until then is taken for all of it.
 * - On Android, two labels less than `LABEL_JOINED_MS` apart when the first
 *   one's Enter overtook its last keys.
 * - On Android, last keys that come `LABEL_JOINED_MS` or more after an Enter
 *   that overtook them, and that still arrive `KEYSTROKE_SETTLE_MS` after it:
 *   they look like the next label, so what came before the Enter is taken.
 * - On Android, the same late last keys when a second Enter follows within
 *   `KEYSTROKE_SETTLE_MS` of them (two Enters within about 0.4 s): both parts
 *   are taken, like two short labels in a burst, mostly with no message.
 * - On Android, a label whose second half repeats its first
 *   `SAME_START_CHARS` or more characters, when the Enter lands exactly there.
 *
 * Text that was taken or refused may stay in the field: the collector knows
 * how much of it is done with and reads only what follows. The field is
 * emptied only once no change came for a while: React Native ignores a clear
 * that is asked for before it has taken in the last change. It also ignores a
 * clear when a newer key reached the field first; the field then reports its
 * old text with the new keys after it.
 *
 * @param onCode - Receives each whole code, trimmed and non-empty, with the
 *   time of its first key and of its Enter (or line break).
 * @param onCut - A label was refused; called once per label.
 * @param clearField - Empties the field; fires no change.
 * @param keysFollowEnter - Enter can overtake a label's last keys (Android).
 * @param now - The clock event times are on (`performance.now`).
 * @returns The field's handlers, see `KeystrokeCollector`.
 */
export function createKeystrokeCollector({
  onCode,
  onCut,
  clearField,
  keysFollowEnter,
  now = () => performance.now(),
}: {
  onCode: (code: string, times: { startedAt: number; endedAt: number }) => void;
  onCut: () => void;
  clearField: () => void;
  keysFollowEnter: boolean;
  now?: () => number;
}): KeystrokeCollector {
  /** The field's text, as last reported. */
  let shown = "";
  /** The start of `shown` that was taken or refused. */
  let done = "";
  /** When the field was last asked to empty; null once a change answered. */
  let clearedAt: number | null = null;
  /** The label being typed: what follows `done`. */
  let label = { startedAt: 0, whole: true, told: false };
  /** The last change added several characters at once. */
  let inserted = false;
  /** An Enter that waits for keys it may have overtaken. */
  let enter: {
    /** Where it arrived in the typed text. */
    pos: number;
    at: number;
    /** When the last key before it came. */
    keyAt: number;
    /** When the first key after it came. */
    nextAt?: number;
    /** The keys after it cannot simply be the label's end: there is a pause. */
    paused?: boolean;
  } | null = null;
  /** When the last key or Enter happened. */
  let lastAt = -Infinity;
  /** When keys began to arrive here, or a label was cut. */
  let joinedAt = -Infinity;
  let closed = false;

  /** What was typed and not taken or refused yet. */
  const typed = () => shown.slice(done.length);

  /** Refuses the label being typed, once. */
  function refuse() {
    if (!label.told) onCut();
    label.told = true;
  }

  /**
   * Takes in the field's text, leaving out what is done with.
   *
   * @returns False when the text may be the old one with keys after it, or a
   *   new label that starts with the old one.
   */
  function read(fieldText: string, at: number): boolean {
    // An ignored clear is always followed by more than the old text.
    const follows =
      fieldText.length > done.length && fieldText.startsWith(done);
    const cleared = clearedAt;
    clearedAt = null;
    shown = fieldText;
    if (cleared === null) {
      // Something else emptied the field.
      if (!fieldText.startsWith(done)) done = "";
      return true;
    }
    if (!follows || at - cleared >= CLEAR_LANDS_MS) {
      done = "";
      return true;
    }
    // A key from before the clear, or one more key after typed ones: the old
    // text is still there. A scanner that inserts whole labels leaves both.
    // After a label of one character, one more can be a new label of two.
    const typedOne = !inserted && done.length > 1 && typed().length === 1;
    return at < cleared || typedOne;
  }

  /** Hands over the first `length` typed characters, or refuses them. */
  function take(length: number, endedAt: number) {
    const code = typed().slice(0, length).trim();
    done = shown.slice(0, done.length + length);
    if (code && label.whole) {
      onCode(code, { startedAt: label.startedAt, endedAt });
    } else if (code) {
      refuse();
    }
    label = { startedAt: endedAt, whole: true, told: false };
  }

  /**
   * True when the text after a waiting Enter starts like the label before it.
   * A label's last keys do not repeat its start, so it is another label. A
   * text that is not a whole label has no known start to compare with.
   */
  function startsAgain(pos: number): boolean {
    const start = typed().slice(0, Math.min(pos, SAME_START_CHARS));
    return (
      label.whole &&
      start.length === SAME_START_CHARS &&
      typed().slice(pos).startsWith(start)
    );
  }

  /** The text after a waiting Enter is another label: ends the first one. */
  function endAtEnter() {
    if (!enter) return;
    const { pos, at, nextAt = at, paused } = enter;
    enter = null;
    const soon = nextAt - at < LABEL_JOINED_MS;
    if (pos === 0) {
      // Nothing to end: the text is one label. When the Enter was that
      // label's own, a pause in the text can be where the next one starts.
      if (soon && paused) label.whole = false;
      return;
    }
    const apart = !paused && (!soon || startsAgain(pos));
    if (!apart) label.whole = false;
    take(pos, at);
    // One refusal speaks for both labels.
    label = { startedAt: nextAt, whole: apart, told: !apart };
  }

  /** Nothing followed a waiting Enter for a while: its label is over. */
  function settled() {
    if (!enter) return;
    const { pos, at, nextAt = at, paused } = enter;
    const again = startsAgain(pos);
    if (paused || nextAt - at >= LABEL_JOINED_MS || again) {
      // The start of a next label that stopped, or very late last keys: the
      // rest may still come, so the text stays the label being typed.
      enter.paused ||= !again;
      endAtEnter();
      return;
    }
    enter = null;
    take(typed().length, at);
  }

  const restartSettle = createQuietTimer(() => {
    settled();
    restartQuiet();
  });

  /**
   * The only place that empties the field: no change came for a while, so
   * React Native has taken in the last one and does not ignore the clear.
   */
  const restartClear = createQuietTimer(() => {
    if (typed().trim() !== "") refuse();
    done = shown;
    // Asking again would move the time that tells old text from new.
    if (shown === "" || clearedAt !== null) return;
    clearedAt = now();
    clearField();
  });

  /** Empties the field soon after a label, later while one is being typed. */
  function restartQuiet() {
    restartClear(typed() === "" ? KEYSTROKE_SETTLE_MS : KEYSTROKE_STALE_MS);
  }

  /** Ends what was over before `at`, when JS was too busy to see it end. */
  function catchUp(at: number) {
    if (enter && at - lastAt >= KEYSTROKE_SETTLE_MS) settled();
    if (!enter && typed().trim() !== "" && at - lastAt >= KEYSTROKE_STALE_MS) {
      refuse();
      done = shown;
    }
  }

  function cut() {
    if (typed().trim() !== "") {
      refuse();
      // Keys that go on right after are the rest of the label.
      joinedAt = now();
    }
    enter = null;
    done = shown;
    restartQuiet();
  }

  return {
    change(fieldText, at) {
      catchUp(at);
      const before = typed();
      const certain = read(fieldText, at);
      if (closed) {
        // Typed before the field closed, heard after it.
        if (typed().trim() !== "") refuse();
        done = shown;
        return;
      }
      const gap = at - lastAt;
      lastAt = at;
      if (before === "") {
        const joined = at - joinedAt < LABEL_JOINED_MS;
        label = { startedAt: at, whole: certain && !joined, told: false };
        // Uncertain text may be one whole label that starts with the old one.
        inserted = !certain || typed().length > 1;
        if (enter) enter.nextAt = at;
      } else {
        inserted ||= typed().length - before.length > 1;
        if (!enter) {
          if (gap >= KEYSTROKE_SETTLE_MS) {
            label.whole = false;
            // This may be the next label: it needs a message of its own.
            label.told = false;
          }
        } else if (enter.nextAt === undefined) {
          enter.nextAt = at;
          // Late keys follow the ones before the Enter without a pause.
          enter.paused =
            at - enter.at < LABEL_JOINED_MS &&
            at - enter.keyAt >= LABEL_JOINED_MS;
        } else if (gap >= LABEL_JOINED_MS) {
          enter.paused = true;
        }
      }
      // Some scanners end a code with a line break instead of the Enter key.
      if (enter && /\S[^]*[\r\n]/.test(typed().slice(enter.pos))) endAtEnter();
      const text = typed();
      const breaks = [...text.matchAll(/\r\n|\r|\n/g)];
      if (breaks.length > 0) {
        enter = null;
        let from = 0;
        for (const { 0: mark, index } of breaks) {
          take(index + mark.length - from, at);
          from = index + mark.length;
        }
        // What came before is over: the next key starts a label.
        joinedAt = -Infinity;
      } else if (enter) {
        // A label's end never takes this long: these are the next label's.
        if (enter.pos > 0 && at - enter.at >= KEYSTROKE_SETTLE_MS) endAtEnter();
        else restartSettle(KEYSTROKE_SETTLE_MS);
      }
      restartQuiet();
    },
    submit(at) {
      catchUp(at);
      if (enter && typed().length === enter.pos) {
        // A second Enter right after the first ends nothing. A later one may
        // come before the next label: the first one's label is over.
        if (at - enter.at < LABEL_JOINED_MS) return;
        settled();
      }
      endAtEnter();
      // Too late to belong to a text that was refused.
      if (label.told && at - lastAt >= LABEL_JOINED_MS) {
        take(typed().length, at);
      }
      if (keysFollowEnter) {
        // The Enter of a label cut elsewhere: its last keys may still follow.
        if (at - joinedAt < LABEL_JOINED_MS) joinedAt = at;
        enter = { pos: typed().length, at, keyAt: lastAt };
        lastAt = at;
        restartSettle(KEYSTROKE_SETTLE_MS);
      } else {
        // In order, so the next key starts a label.
        joinedAt = -Infinity;
        take(typed().length, at);
      }
      restartQuiet();
    },
    focused(at) {
      joinedAt = at;
    },
    cut,
    open() {
      closed = false;
    },
    close() {
      cut();
      closed = true;
    },
    holdsCode: () => enter !== null || typed().trim() !== "",
  };
}

/** What createHardwareScanQueue returns: where catchers hand over codes. */
export type HardwareScanQueue = {
  /**
   * Adds a typed code. Blank codes and double sends are dropped.
   *
   * @param raw - The code as typed.
   * @param times - When its first key and its Enter arrived (default: now).
   *   A code that starts right after the same code ended is a double send.
   */
  push: (raw: string, times?: { startedAt: number; endedAt: number }) => void;
  /**
   * Adds a label that was refused because it did not arrive whole. The
   * operator is told in its turn, like a code: when the screen is free.
   */
  pushCut: () => void;
  /**
   * Registers something that may hold a code it has not pushed yet, such as a
   * catcher's collector while a label is typed or settles. Returns its unregister.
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
   * over afterwards, e.g. by a catcher that unmounts later, is ignored.
   */
  dispose: () => void;
  /**
   * Codes and refused labels waiting, being handled, or still being typed or
   * settling in a source. Those are counted, never cut short: more keys may still arrive.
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
 * @param showCut - Tells the operator that a label must be scanned again.
 * @param canSubmit - True when the screen can take a scan now.
 * @param isActive - True while the screen wants scans at all.
 * @param now - The clock of the codes' times, for tests.
 * @param settleMs - The pause after each scan.
 * @param retryMs - The interval between checks while the screen is busy.
 * @returns The queue: `push` codes in, `backlog` to count them, sources that
 *   may hold one, `wake`, `clear`, `start` and `dispose`.
 */
export function createHardwareScanQueue({
  submit,
  showCut,
  canSubmit,
  isActive = () => true,
  now = () => performance.now(),
  settleMs = HARDWARE_SETTLE_MS,
  retryMs = HARDWARE_RETRY_MS,
}: {
  submit: (code: string) => unknown;
  showCut: () => void;
  canSubmit: () => boolean;
  isActive?: () => boolean;
  now?: () => number;
  settleMs?: number;
  retryMs?: number;
}): HardwareScanQueue {
  /** Codes in order; null stands for a label that was refused. */
  const pending: (string | null)[] = [];
  const sources = new Set<() => boolean>();
  let draining = false;
  let submitting = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let last: { code: string; endedAt: number } | null = null;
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
        const code = pending.shift();
        submitting = true;
        try {
          if (code == null) showCut();
          else await submit(code);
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
    push(raw, { startedAt, endedAt } = { startedAt: now(), endedAt: now() }) {
      if (disposed) return;
      const code = raw.trim();
      if (!code) return;
      if (
        last?.code === code &&
        startedAt - last.endedAt < HARDWARE_REPEAT_MS
      ) {
        return;
      }
      last = { code, endedAt };
      pending.push(code);
      void drain();
    },
    pushCut() {
      // One message is enough for labels refused right after each other.
      if (disposed || pending.at(-1) === null) return;
      pending.push(null);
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
      const held = [...sources].filter((holdsCode) => holdsCode()).length;
      return pending.length + (submitting ? 1 : 0) + held;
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
