/**
 * Hardware scanner mode: scans from a rugged Android handheld (Zebra,
 * Honeywell, Datalogic, Urovo...) or a Bluetooth barcode scanner that types
 * each code as keyboard input and presses Enter.
 *
 * Three pieces, React-free so Node's test runner covers them:
 * - the Settings preference (off by default, persisted like scan sound);
 * - the scan queue, which turns typed codes into calls to the screen's scan
 *   handler, one at a time;
 * - the focus keeper, which decides when the hidden input takes focus back.
 *
 * The input itself is `components/scanner/hardware-scan-input.tsx`.
 *
 * @see {@link file://./hardware-scanner.test.ts}
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

// ── Preference ──────────────────────────────────────────

const PREFERENCE_KEY = "shelf_hardware_scanner_enabled";

let enabled = false;
let loading: Promise<boolean> | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

/**
 * Reads the stored preference once; later calls share the first read.
 *
 * @returns Whether hardware scanner mode is on.
 */
export function loadHardwareScannerPreference(): Promise<boolean> {
  loading ??= AsyncStorage.getItem(PREFERENCE_KEY)
    .then((stored) => stored === "true")
    .catch(() => false)
    .then((stored) => {
      enabled = stored;
      notify();
      return enabled;
    });
  return loading;
}

/**
 * Turns hardware scanner mode on or off and persists the choice.
 *
 * @param next - The new value.
 */
export async function setHardwareScannerEnabled(next: boolean): Promise<void> {
  enabled = next;
  // A load still in flight must not overwrite the user's choice.
  loading = Promise.resolve(next);
  notify();
  await AsyncStorage.setItem(PREFERENCE_KEY, next ? "true" : "false");
}

/** The current value; false until the stored preference has loaded. */
export function isHardwareScannerEnabled(): boolean {
  return enabled;
}

/**
 * Subscribes to preference changes (`useSyncExternalStore` shape).
 *
 * @returns The unsubscribe function.
 */
export function subscribeHardwareScanner(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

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

export type HardwareScanQueue = {
  /** Adds a typed code. Blank codes and double sends are dropped. */
  push: (raw: string) => void;
  /** Tries to send waiting codes now, e.g. when a sheet has closed. */
  wake: () => void;
  /** Drops waiting codes and stops retrying (on unmount). */
  dispose: () => void;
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
  let retry: ReturnType<typeof setTimeout> | null = null;
  let last: { code: string; at: number } | null = null;

  const pause = () =>
    new Promise<void>((resolve) => setTimeout(resolve, settleMs));

  async function drain() {
    if (draining) return;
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
        try {
          await submit(code);
        } catch {
          // The screen reports its own failures; the queue only moves on.
        }
        await pause();
      }
    } finally {
      draining = false;
    }
  }

  return {
    push(raw) {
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
    dispose() {
      pending.length = 0;
      if (retry) clearTimeout(retry);
      retry = null;
    },
  };
}

// ── Focus keeper ────────────────────────────────────────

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
